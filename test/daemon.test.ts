import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Daemon, startDaemon } from "../src/daemon.js";
import { fake, tempPaths, textOf, until, writeConfig } from "./helpers.js";

let daemon: Daemon;
let paths: ReturnType<typeof tempPaths>;
let token: string;
const clients: Client[] = [];

beforeEach(async () => {
  paths = tempPaths();
  writeConfig(paths.configFile, { a: fake({ description: "first fake" }) });
  daemon = await startDaemon({ paths, port: 0, memoryMB: () => 1e6, watch: false });
  token = (await import("node:fs")).readFileSync(paths.tokenFile, "utf8").trim();
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await daemon.close();
  paths.cleanup();
});

async function connect() {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(daemon.url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
  );
  clients.push(client);
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args });

describe("daemon", () => {
  it("rejects requests without the bearer token", async () => {
    const r = await fetch(daemon.url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(r.status).toBe(401);
    expect((await fetch(new URL("/health", daemon.url))).status).toBe(200);
  });

  it("exposes discovery tools and proxies calls to a lazily started server", async () => {
    const c = await connect();
    expect(c.getInstructions()).toContain("- a: first fake");
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["hub_list_servers", "hub_search_tools", "hub_describe_tools", "hub_call", "hub_add_server"]));
    expect(names.some((n) => n.startsWith("a__"))).toBe(false);

    const described = JSON.parse(textOf(await call(c, "hub_describe_tools", { server: "a", tools: ["echo"] })));
    expect(described[0].inputSchema.properties.text).toBeTruthy();
    const r = await call(c, "hub_call", { server: "a", tool: "echo", arguments: { text: "via hub" } });
    expect(textOf(r)).toBe("echo:via hub");
    const servers = JSON.parse(textOf(await call(c, "hub_list_servers")));
    expect(servers[0]).toMatchObject({ server: "a", state: "warm" });
  });

  it("returns clean errors for unknown servers and tools", async () => {
    const c = await connect();
    const r1: any = await call(c, "hub_call", { server: "nope", tool: "x" });
    expect(r1.isError).toBe(true);
    expect(textOf(r1)).toMatch(/unknown server 'nope'/);
    const r2: any = await call(c, "hub_call", { server: "a", tool: "missing" });
    expect(r2.isError).toBe(true);
  });

  it("shares warm servers across sessions", async () => {
    const [c1, c2] = [await connect(), await connect()];
    const p1 = textOf(await call(c1, "hub_call", { server: "a", tool: "pid" }));
    const p2 = textOf(await call(c2, "hub_call", { server: "a", tool: "pid" }));
    expect(p1).toBe(p2);
  });

  it("adds an exposed server at runtime and notifies sessions that tools changed", async () => {
    const c = await connect();
    let changed = 0;
    c.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      changed++;
    });
    const r = await call(c, "hub_add_server", { name: "b", config: fake({ expose: true, description: "exposed" }) });
    expect((r as any).isError).toBeFalsy();
    await until(() => changed > 0);
    await call(c, "hub_describe_tools", { server: "b" });
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("b__echo");
    expect(textOf(await call(c, "b__echo", { text: "direct" }))).toBe("echo:direct");

    await call(c, "hub_remove_server", { name: "b" });
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain("b__echo");
  });

  it("rejects invalid server configs from admin tools", async () => {
    const c = await connect();
    const r: any = await call(c, "hub_add_server", { name: "bad", config: { type: "http" } });
    expect(r.isError).toBe(true);
    expect(daemon.hub.config.servers.bad).toBeUndefined();
  });
});
