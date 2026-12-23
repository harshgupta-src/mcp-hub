import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  type CallToolResult,
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { summarize } from "./catalog.js";
import { SERVER_NAME_RE, ServerConfigSchema } from "./config.js";
import type { Hub } from "./hub.js";
import { errMsg, log } from "./log.js";
import { VERSION } from "./version.js";

const obj = (properties: Record<string, object>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  required,
  additionalProperties: false,
});
const nameProp = { name: { type: "string", description: "Server name as shown by hub_list_servers" } };
const readOnly = { readOnlyHint: true, openWorldHint: false };

const DISCOVERY_TOOLS: Tool[] = [
  {
    name: "hub_list_servers",
    description:
      "List the MCP servers managed by this hub: name, description, state (cold/starting/warm/error/disabled) and tool count. Cold servers start automatically when you call one of their tools.",
    inputSchema: obj({}),
    annotations: readOnly,
  },
  {
    name: "hub_search_tools",
    description:
      "Keyword search over the tools of all managed servers (or one server) without starting them. Returns server, tool name and a short description. Use hub_describe_tools for full input schemas.",
    inputSchema: obj(
      {
        query: { type: "string", description: "Keywords, e.g. 'create calendar event'. Empty lists everything." },
        server: { type: "string", description: "Only search this server" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
      },
      ["query"],
    ),
    annotations: readOnly,
  },
  {
    name: "hub_describe_tools",
    description:
      "Full definitions (description and JSON input schema) of a server's tools. Pass 'tools' to limit to specific tool names. Starts the server only if its tools were never indexed.",
    inputSchema: obj(
      {
        server: { type: "string" },
        tools: { type: "array", items: { type: "string" }, description: "Tool names to describe (default: all)" },
      },
      ["server"],
    ),
    annotations: readOnly,
  },
  {
    name: "hub_call",
    description:
      "Call a tool on a managed server. The server is started on demand if it is cold, kept warm while in use, and stopped after its idle timeout. Returns the tool's own result.",
    inputSchema: obj(
      {
        server: { type: "string" },
        tool: { type: "string", description: "Tool name exactly as listed by hub_describe_tools" },
        arguments: { type: "object", description: "Arguments matching the tool's input schema", additionalProperties: true },
      },
      ["server", "tool"],
    ),
  },
];

const serverConfigDoc =
  "Server config: stdio servers use {command, args?, env?, cwd?, inheritEnv?}; remote servers use {type: 'http'|'sse', url, headers?}. " +
  "Optional: description, policy ('lazy'|'warm'|'prewarm'), idleTimeout (seconds, 0 = never), startupTimeout, callTimeout, " +
  "expose (list tools directly as <server>__<tool>), isolation ('shared'|'per-session'), enabled. " +
  "Values may reference ${VAR} or ${file:/path} instead of embedding secrets.";

const ADMIN_TOOLS: Tool[] = [
  {
    name: "hub_add_server",
    description: `Add (or with replace=true, overwrite) a managed MCP server. Persisted to the hub config and applied immediately. ${serverConfigDoc}`,
    inputSchema: obj(
      {
        ...nameProp,
        config: { type: "object", additionalProperties: true },
        replace: { type: "boolean", default: false },
      },
      ["name", "config"],
    ),
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: "hub_update_server",
    description: `Merge changes into a server's config (set a field to null to remove it). Restarts the server only if its command/url/env changed. ${serverConfigDoc}`,
    inputSchema: obj({ ...nameProp, patch: { type: "object", additionalProperties: true } }, ["name", "patch"]),
  },
  {
    name: "hub_remove_server",
    description: "Stop and remove a managed server from the hub config.",
    inputSchema: obj(nameProp, ["name"]),
    annotations: { destructiveHint: true },
  },
  {
    name: "hub_set_enabled",
    description: "Enable or disable a server without removing its config. Disabling stops it.",
    inputSchema: obj({ ...nameProp, enabled: { type: "boolean" } }, ["name", "enabled"]),
  },
  {
    name: "hub_restart",
    description: "Restart a server (also clears its failure backoff) and re-index its tools.",
    inputSchema: obj(nameProp, ["name"]),
  },
  {
    name: "hub_stop",
    description: "Stop a running server now. It starts again on the next call.",
    inputSchema: obj(nameProp, ["name"]),
  },
  {
    name: "hub_status",
    description: "Detailed runtime status: state, pid, uptime, idle time, calls, failures, last error; with a name, also recent stderr.",
    inputSchema: obj({ name: { type: "string" } }),
    annotations: readOnly,
  },
  {
    name: "hub_reload",
    description: "Re-read the hub config file now (it is also watched automatically).",
    inputSchema: obj({}),
  },
];

const text = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

function str(args: Record<string, unknown>, key: string, required = true): string {
  const v = args[key];
  if (typeof v === "string" && v) return v;
  if (required) throw new Error(`'${key}' must be a non-empty string`);
  return "";
}

function passthroughName(server: string, tool: string) {
  return `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

export function buildInstructions(hub: Hub): string {
  const lines = hub
    .enabledServers()
    .map(([n, c]) => `- ${n}${c.description ? `: ${summarize(c.description, 160)}` : ""}${c.expose ? " (tools also listed directly)" : ""}`);
  return [
    "mcp-hub fronts several MCP servers that start on demand and stop when idle.",
    "To use one: hub_search_tools (or hub_describe_tools for a known server) to find the tool and its input schema, then hub_call {server, tool, arguments}.",
    "Calling a cold server just takes a little longer the first time; you don't need to start it yourself.",
    lines.length ? `Managed servers:\n${lines.join("\n")}` : "No servers are configured yet.",
  ].join("\n");
}

/** Builds the MCP server used for one client session. */
export function createSessionServer(hub: Hub, getSessionId: () => string | undefined): Server {
  const server = new Server(
    { name: "mcp-hub", version: VERSION },
    { capabilities: { tools: { listChanged: true } }, instructions: buildInstructions(hub) },
  );

  const exposedTools = () => {
    const map = new Map<string, { server: string; tool: string }>();
    const tools: Tool[] = [];
    for (const [name, cfg] of hub.enabledServers()) {
      if (!cfg.expose) continue;
      for (const t of hub.cachedTools(name) ?? []) {
        const pn = passthroughName(name, t.name);
        if (map.has(pn)) continue;
        map.set(pn, { server: name, tool: t.name });
        tools.push({ ...t, name: pn, description: `[${name}] ${t.description ?? ""}`.trim() });
      }
    }
    return { map, tools };
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...DISCOVERY_TOOLS, ...(hub.settings.adminTools ? ADMIN_TOOLS : []), ...exposedTools().tools],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name } = req.params;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const sessionId = getSessionId();
    const started = Date.now();
    try {
      const result = await dispatch(hub, name, args, sessionId, extra.signal, exposedTools);
      log("info", "call", { tool: name, server: args.server ?? args.name, ms: Date.now() - started, isError: !!result.isError });
      return result;
    } catch (e) {
      log("info", "call", { tool: name, server: args.server ?? args.name, ms: Date.now() - started, error: errMsg(e).split("\n")[0] });
      return fail(errMsg(e));
    }
  });

  return server;
}

async function dispatch(
  hub: Hub,
  name: string,
  args: Record<string, unknown>,
  sessionId: string | undefined,
  signal: AbortSignal,
  exposedTools: () => { map: Map<string, { server: string; tool: string }> },
): Promise<CallToolResult> {
  const admin = hub.settings.adminTools;
  switch (name) {
    case "hub_list_servers":
      return text(
        hub.status().map((s) => ({
          server: s.server,
          description: s.description,
          state: s.state,
          tools: s.tools ?? "not indexed yet",
        })),
      );
    case "hub_search_tools": {
      const query = typeof args.query === "string" ? args.query : "";
      const server = str(args, "server", false) || undefined;
      if (server) hub.serverConfig(server);
      const { hits, unindexed } = hub.search(query, server, typeof args.limit === "number" ? args.limit : 20);
      return text({
        results: hits.map(({ server, tool, description }) => ({ server, tool, description })),
        ...(unindexed.length
          ? { note: `Not indexed yet (indexing now; use hub_describe_tools to fetch directly): ${unindexed.join(", ")}` }
          : {}),
      });
    }
    case "hub_describe_tools": {
      const server = str(args, "server");
      let tools = await hub.tools(server, sessionId);
      if (Array.isArray(args.tools) && args.tools.length) {
        const want = new Set(args.tools.map(String));
        const missing = [...want].filter((t) => !tools.some((x) => x.name === t));
        tools = tools.filter((t) => want.has(t.name));
        if (missing.length && !tools.length) return fail(`no such tool(s) on '${server}': ${missing.join(", ")}`);
      }
      if (hub.config.servers[server]?.policy === "prewarm") hub.child(server, sessionId).ensure().catch(() => {});
      return text(
        tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })),
      );
    }
    case "hub_call": {
      const server = str(args, "server");
      const tool = str(args, "tool");
      const toolArgs = args.arguments;
      if (toolArgs !== undefined && (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs))) {
        return fail("'arguments' must be an object");
      }
      return hub.child(server, sessionId).call(tool, toolArgs as Record<string, unknown> | undefined, signal);
    }
  }

  if (admin) {
    switch (name) {
      case "hub_add_server": {
        const n = str(args, "name");
        if (!SERVER_NAME_RE.test(n)) return fail("name must match [A-Za-z0-9][A-Za-z0-9_-]{0,39}");
        const cfg = ServerConfigSchema.parse(args.config);
        const r = await hub.addServer(n, cfg, args.replace === true);
        return text({ ok: true, ...r, note: "Tools are being indexed in the background; hub_describe_tools fetches them on demand." });
      }
      case "hub_update_server":
        return text({ ok: true, ...(await hub.updateServer(str(args, "name"), (args.patch ?? {}) as object)) });
      case "hub_remove_server":
        return text({ ok: true, ...(await hub.removeServer(str(args, "name"))) });
      case "hub_set_enabled":
        if (typeof args.enabled !== "boolean") return fail("'enabled' must be a boolean");
        return text({ ok: true, ...(await hub.updateServer(str(args, "name"), { enabled: args.enabled })) });
      case "hub_restart":
        await hub.restartServer(str(args, "name"));
        return text({ ok: true, status: hub.status(str(args, "name"))[0] });
      case "hub_stop":
        hub.serverConfig(str(args, "name"));
        await hub.stopServer(str(args, "name"), "stop requested");
        return text({ ok: true });
      case "hub_status":
        return text(hub.status(str(args, "name", false) || undefined));
      case "hub_reload":
        return text({ ok: true, ...(await hub.reload()) });
    }
  }

  const target = exposedTools().map.get(name);
  if (target) return hub.child(target.server, sessionId).call(target.tool, args, signal);
  return fail(`unknown tool '${name}'`);
}
