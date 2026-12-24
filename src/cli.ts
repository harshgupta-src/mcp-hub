#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  defaultPaths,
  expandHome,
  loadConfig,
  fromHarnessEntry,
  SERVER_NAME_RE,
  ServerConfigSchema,
  updateConfigFile,
  writeJsonAtomic,
} from "./config.js";
import { loadOrCreateToken, startDaemon } from "./daemon.js";
import { errMsg } from "./log.js";
import { VERSION } from "./version.js";

const paths = defaultPaths();
const CLI_PATH = fileURLToPath(import.meta.url);

const HELP = `mcp-hub ${VERSION}: one MCP endpoint that lazily runs many MCP servers

Usage: mcp-hub <command> [options]

Daemon
  serve [--port N] [--host H]       Run the hub daemon (Streamable HTTP on /mcp)
  connect [--no-autostart]          stdio <-> daemon bridge for stdio-only harnesses
  install-service                   Install & start a systemd user unit (Linux) or launchd agent (macOS)
  status [name]                     Runtime status from the running daemon

Servers (edits the config file; a running daemon applies changes immediately)
  ls                                List configured servers
  add <name> [opts] -- <cmd> [args] Add a stdio server
  add <name> --url <url> [opts]     Add a remote server (--sse for legacy SSE)
      opts: --desc TEXT --env K=V --header K=V --policy lazy|warm|prewarm
            --idle SECONDS --expose --per-session --cwd DIR --inherit-env --replace
  rm <name>                         Remove a server
  enable <name> | disable <name>    Toggle a server
  import <file> [names...] [--move] Import servers from an mcp-config.json / claude config
                                    (--move also removes them from <file>, keeping a .bak)
  register [--file F] [--stdio]     Add the hub to a harness config (default ~/.copilot/mcp-config.json)

Info
  token | paths | version

Config: ${paths.configFile}  (override with MCP_HUB_CONFIG)`;

function hubUrl(): string {
  if (process.env.MCP_HUB_URL) return process.env.MCP_HUB_URL;
  const s = loadConfig(paths.configFile).settings;
  const host = s.host === "0.0.0.0" || s.host === "::" ? "127.0.0.1" : s.host;
  return `http://${host}:${s.port}/mcp`;
}

function authHeaders(): Record<string, string> {
  const s = loadConfig(paths.configFile).settings;
  return s.auth ? { authorization: `Bearer ${loadOrCreateToken(paths.tokenFile)}` } : {};
}

async function healthy(url: string): Promise<boolean> {
  try {
    const r = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureDaemon(url: string): Promise<void> {
  if (await healthy(url)) return;
  mkdirSync(paths.stateDir, { recursive: true });
  const logFile = join(paths.stateDir, "hub.log");
  const fd = openSync(logFile, "a");
  const child = spawn(process.execPath, [CLI_PATH, "serve"], { detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await healthy(url)) return;
  }
  throw new Error(`daemon did not become healthy at ${url}; see ${logFile}`);
}

async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const url = hubUrl();
  const client = new Client({ name: "mcp-hub-cli", version: VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: authHeaders() } });
  try {
    await client.connect(transport);
  } catch (e) {
    throw new Error(`cannot reach daemon at ${url} (${errMsg(e)}). Start it with 'mcp-hub serve' or 'mcp-hub install-service'.`);
  }
  try {
    return await fn(client);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

async function callHub(tool: string, args: Record<string, unknown> = {}): Promise<any> {
  return withClient(async (c) => {
    const r: any = await c.callTool({ name: tool, arguments: args });
    const t = r.content?.[0]?.text ?? "";
    if (r.isError) throw new Error(t);
    return JSON.parse(t);
  });
}

/** Bridges a stdio MCP client to the daemon, transparently re-initializing if the daemon restarted. */
async function connect(autostart: boolean) {
  const url = hubUrl();
  if (autostart) await ensureDaemon(url);
  const stdio = new StdioServerTransport();
  let initMsg: JSONRPCMessage | undefined;
  let remote: StreamableHTTPClientTransport;

  const open = async () => {
    const t = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: authHeaders() } });
    t.onmessage = (m) => {
      if ("id" in m && m.id === "__mcp_hub_reinit__") return;
      stdio.send(m).catch(() => {});
    };
    t.onerror = () => {};
    await t.start();
    return t;
  };

  let reiniting: Promise<void> | undefined;
  const reinit = () =>
    (reiniting ??= (async () => {
      const t = await open();
      if (initMsg) {
        await t.send({ ...(initMsg as any), id: "__mcp_hub_reinit__" });
        await t.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      }
      const old = remote;
      remote = t;
      old.close().catch(() => {});
    })().finally(() => {
      reiniting = undefined;
    }));

  const forward = async (m: JSONRPCMessage) => {
    if ("method" in m && m.method === "initialize") initMsg = m;
    if (reiniting) await reiniting.catch(() => {});
    const used = remote;
    try {
      await used.send(m);
    } catch (e) {
      const msg = errMsg(e);
      if (initMsg && m !== initMsg && /404|session|ECONNREFUSED|fetch failed/i.test(msg)) {
        // Only the first failure on a transport re-initializes; others wait for it and retry.
        if (remote === used) {
          if (autostart) await ensureDaemon(url).catch(() => {});
          await reinit();
        } else if (reiniting) {
          await reiniting;
        }
        await remote.send(m);
        return;
      }
      throw e;
    }
  };

  remote = await open();
  stdio.onmessage = (m) => {
    forward(m).catch((e) => {
      if ("id" in m && "method" in m) {
        stdio.send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: `mcp-hub: ${errMsg(e)}` } }).catch(() => {});
      }
    });
  };
  stdio.onclose = () => {
    remote.terminateSession().catch(() => {}).finally(() => process.exit(0));
  };
  await stdio.start();
}

function kv(list: string[] | undefined): Record<string, string> | undefined {
  if (!list?.length) return undefined;
  return Object.fromEntries(
    list.map((s) => {
      const i = s.indexOf("=");
      if (i < 1) throw new Error(`expected KEY=VALUE, got '${s}'`);
      return [s.slice(0, i), s.slice(i + 1)];
    }),
  );
}

/** PATH for the service: node's own bin dir plus the caller's PATH minus cache dirs and duplicates. */
export function servicePath(path = process.env.PATH ?? ""): string {
  const parts = [dirname(process.execPath), ...path.split(":")];
  const keep = parts.filter((p) => p && !/\/(Library\/Caches|\.cache)\//.test(p));
  return [...new Set(keep)].join(":");
}

function service() {
  const exec = [process.execPath, CLI_PATH, "serve"];
  if (platform() === "darwin") {
    const plist = join(homedir(), "Library", "LaunchAgents", "dev.mcp-hub.plist");
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    mkdirSync(paths.stateDir, { recursive: true });
    const log = join(paths.stateDir, "hub.log");
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.mcp-hub</string>
  <key>ProgramArguments</key><array>${exec.map((a) => `<string>${a}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${servicePath()}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`,
    );
    run("launchctl", ["unload", plist], true);
    run("launchctl", ["load", "-w", plist]);
    console.log(`Installed ${plist}`);
    return;
  }
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  mkdirSync(dir, { recursive: true });
  const unit = join(dir, "mcp-hub.service");
  const q = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  writeFileSync(
    unit,
    `[Unit]
Description=mcp-hub: lazy MCP gateway
After=network-online.target

[Service]
ExecStart=${exec.map(q).join(" ")}
Environment=PATH=${servicePath()}
${process.env.MCP_HUB_CONFIG ? `Environment=MCP_HUB_CONFIG=${resolve(expandHome(process.env.MCP_HUB_CONFIG))}\n` : ""}Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=20

[Install]
WantedBy=default.target
`,
  );
  run("systemctl", ["--user", "daemon-reload"]);
  run("systemctl", ["--user", "enable", "--now", "mcp-hub.service"]);
  run("systemctl", ["--user", "restart", "mcp-hub.service"]);
  console.log(`Installed ${unit}\nLogs: journalctl --user -u mcp-hub -f`);
  console.log("Tip: run 'loginctl enable-linger $USER' so it keeps running when you're logged out.");
}

function run(cmd: string, args: string[], ignoreFailure = false) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0 && !ignoreFailure) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr}`);
}

function printTable(rows: Record<string, unknown>[]) {
  if (!rows.length) return console.log("(no servers)");
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  console.log(cols.map((c, i) => c.toUpperCase().padEnd(w[i])).join("  "));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? "").padEnd(w[i])).join("  "));
}

async function main(argv: string[]) {
  const dashdash = argv.indexOf("--");
  const tail = dashdash >= 0 ? argv.slice(dashdash + 1) : [];
  const head = dashdash >= 0 ? argv.slice(0, dashdash) : argv;
  const { values: o, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      url: { type: "string" },
      sse: { type: "boolean" },
      desc: { type: "string" },
      env: { type: "string", multiple: true },
      header: { type: "string", multiple: true },
      policy: { type: "string" },
      idle: { type: "string" },
      expose: { type: "boolean" },
      "per-session": { type: "boolean" },
      cwd: { type: "string" },
      "inherit-env": { type: "boolean" },
      replace: { type: "boolean" },
      move: { type: "boolean" },
      file: { type: "string" },
      stdio: { type: "boolean" },
      "no-autostart": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;

  switch (cmd) {
    case undefined:
    case "help":
      return console.log(HELP);
    case "version":
      return console.log(VERSION);
    case "paths":
      return console.log(JSON.stringify(paths, null, 2));
    case "token":
      return console.log(loadOrCreateToken(paths.tokenFile));
    case "serve": {
      const d = await startDaemon({
        paths,
        host: o.host,
        port: o.port ? Number(o.port) : undefined,
      });
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        await d.close();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }
    case "connect":
      return connect(!o["no-autostart"]);
    case "install-service":
      return service();
    case "status": {
      const rows: any[] = await callHub("hub_status", rest[0] ? { name: rest[0] } : {});
      if (rest[0]) return console.log(JSON.stringify(rows[0], null, 2));
      return printTable(
        rows.map((r) => ({
          server: r.server,
          state: r.state,
          tools: r.tools ?? "-",
          pid: r.instances.map((i: any) => i.pid).filter(Boolean).join(",") || "-",
          idle: r.instances[0]?.idleSec !== undefined ? `${r.instances[0].idleSec}s` : "-",
          calls: r.instances.reduce((n: number, i: any) => n + i.calls, 0),
          error: (r.instances.find((i: any) => i.lastError)?.lastError ?? "").split("\n")[0].slice(0, 60),
        })),
      );
    }
    case "ls": {
      const cfg = loadConfig(paths.configFile);
      return printTable(
        Object.entries(cfg.servers).map(([name, s]) => ({
          server: name,
          enabled: s.enabled !== false,
          policy: s.policy ?? "lazy",
          target: s.url ?? [s.command, ...(s.args ?? [])].join(" "),
          description: (s.description ?? "").slice(0, 50),
        })),
      );
    }
    case "add": {
      const name = rest[0];
      if (!name || !SERVER_NAME_RE.test(name)) throw new Error("usage: mcp-hub add <name> ... (name: letters, digits, _ or -)");
      const entry: Record<string, unknown> = o.url
        ? { type: o.sse ? "sse" : "http", url: o.url, headers: kv(o.header) }
        : { command: tail[0], args: tail.length > 1 ? tail.slice(1) : undefined, env: kv(o.env), cwd: o.cwd };
      if (!o.url && !tail.length) throw new Error("give a command after '--' or use --url");
      Object.assign(entry, {
        description: o.desc,
        policy: o.policy,
        idleTimeout: o.idle !== undefined ? Number(o.idle) : undefined,
        expose: o.expose || undefined,
        isolation: o["per-session"] ? "per-session" : undefined,
        inheritEnv: o["inherit-env"] || undefined,
      });
      for (const k of Object.keys(entry)) if (entry[k] === undefined) delete entry[k];
      ServerConfigSchema.parse(entry);
      updateConfigFile(paths.configFile, (raw) => {
        if (raw.servers[name] && !o.replace) throw new Error(`'${name}' exists; use --replace`);
        raw.servers[name] = entry;
      });
      return console.log(`added ${name}`);
    }
    case "rm":
    case "remove":
      updateConfigFile(paths.configFile, (raw) => {
        if (!raw.servers[rest[0]]) throw new Error(`unknown server '${rest[0]}'`);
        delete raw.servers[rest[0]];
      });
      return console.log(`removed ${rest[0]}`);
    case "enable":
    case "disable":
      updateConfigFile(paths.configFile, (raw) => {
        if (!raw.servers[rest[0]]) throw new Error(`unknown server '${rest[0]}'`);
        if (cmd === "enable") delete raw.servers[rest[0]].enabled;
        else raw.servers[rest[0]].enabled = false;
      });
      return console.log(`${cmd}d ${rest[0]}`);
    case "import": {
      const file = rest[0] ? resolve(expandHome(rest[0])) : undefined;
      if (!file || !existsSync(file)) throw new Error("usage: mcp-hub import <mcp-config.json> [names...] [--move]");
      const src = JSON.parse(readFileSync(file, "utf8"));
      const entries: Record<string, any> = src.mcpServers ?? src.servers ?? {};
      const hubUrlNow = hubUrl();
      const names = (rest.length > 1 ? rest.slice(1) : Object.keys(entries)).filter((n) => {
        const e = entries[n];
        if (!e) throw new Error(`'${n}' not found in ${file}`);
        const isHub = e.url === hubUrlNow || ((e.args ?? []).includes("connect") && /mcp-hub/.test(`${e.command} ${(e.args ?? []).join(" ")}`));
        return !isHub;
      });
      const imported: string[] = [];
      updateConfigFile(paths.configFile, (raw) => {
        for (const n of names) {
          if (!SERVER_NAME_RE.test(n)) {
            console.warn(`skipping '${n}': invalid name for the hub`);
            continue;
          }
          if (raw.servers[n] && !o.replace) {
            console.warn(`skipping '${n}': already in hub (use --replace)`);
            continue;
          }
          const entry = fromHarnessEntry(entries[n]);
          ServerConfigSchema.parse(entry);
          raw.servers[n] = entry;
          imported.push(n);
        }
      });
      if (o.move && imported.length) {
        copyFileSync(file, `${file}.bak`);
        const container = src.mcpServers ? "mcpServers" : "servers";
        for (const n of imported) delete src[container][n];
        writeJsonAtomic(file, src);
        console.log(`removed ${imported.length} from ${file} (backup: ${file}.bak)`);
      }
      return console.log(`imported: ${imported.join(", ") || "(none)"}`);
    }
    case "register": {
      const file = resolve(expandHome(o.file ?? "~/.copilot/mcp-config.json"));
      const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      const container = raw.servers && !raw.mcpServers ? "servers" : "mcpServers";
      raw[container] ??= {};
      raw[container]["mcp-hub"] = o.stdio
        ? { type: "local", command: process.execPath, args: [CLI_PATH, "connect"], tools: ["*"] }
        : { type: "http", url: hubUrl(), headers: authHeaders(), tools: ["*"] };
      if (existsSync(file)) copyFileSync(file, `${file}.bak`);
      writeJsonAtomic(file, raw);
      return console.log(`registered mcp-hub in ${file}${existsSync(`${file}.bak`) ? ` (backup: ${file}.bak)` : ""}`);
    }
    default:
      throw new Error(`unknown command '${cmd}'\n\n${HELP}`);
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error(`mcp-hub: ${errMsg(e)}`);
  process.exit(1);
});
