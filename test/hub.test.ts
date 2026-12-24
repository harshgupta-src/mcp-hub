import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fake, makeHub, sleep, textOf, until, writeConfig } from "./helpers.js";

let ctx: Awaited<ReturnType<typeof makeHub>> | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe("lifecycle", () => {
  it("starts a server only when first called", async () => {
    ctx = await makeHub({ a: fake() });
    expect(ctx.hub.status()[0].state).toBe("cold");
    const r = await ctx.hub.child("a").call("echo", { text: "hi" });
    expect(textOf(r)).toBe("echo:hi");
    expect(ctx.hub.status()[0].state).toBe("warm");
  });

  it("shares one process between concurrent calls during startup", async () => {
    ctx = await makeHub({ a: fake({ env: { FAKE_START_DELAY_MS: "300" } }) });
    const c = ctx.hub.child("a");
    const pids = await Promise.all(Array.from({ length: 5 }, () => c.call("pid", {}).then(textOf)));
    expect(new Set(pids).size).toBe(1);
    expect(c.starts).toBe(1);
  });

  it("stops after the idle timeout and restarts on the next call", async () => {
    ctx = await makeHub({ a: fake({ idleTimeout: 0.3 }) });
    const c = ctx.hub.child("a");
    const pid1 = textOf(await c.call("pid", {}));
    await until(() => c.state === "cold");
    const pid2 = textOf(await c.call("pid", {}));
    expect(pid2).not.toBe(pid1);
  });

  it("does not idle-stop while a call is in flight", async () => {
    ctx = await makeHub({ a: fake({ idleTimeout: 0.2 }) });
    const c = ctx.hub.child("a");
    expect(textOf(await c.call("sleep", { ms: 600 }))).toBe("slept");
    expect(c.state).toBe("warm");
  });

  it("backs off after a crash right after start, then recovers", async () => {
    ctx = await makeHub({ a: fake() });
    const c = ctx.hub.child("a");
    await c.call("crash", {});
    await until(() => c.state === "error");
    await expect(c.call("echo", { text: "x" })).rejects.toThrow(/retrying in/);
    await sleep(1100);
    expect(textOf(await c.call("echo", { text: "x" }))).toBe("echo:x");
  });

  it("reports stderr when a server fails to start", async () => {
    ctx = await makeHub({ a: fake({ env: { FAKE_FAIL_START: "1" } }) });
    await expect(ctx.hub.child("a").call("echo", { text: "x" })).rejects.toThrow(/refusing to start/);
  });

  it("waits for an in-progress stop before starting again (no orphaned process)", async () => {
    ctx = await makeHub({ a: fake({ env: { FAKE_SLOW_EXIT: "1" } }) });
    const c = ctx.hub.child("a");
    const pid1 = Number(textOf(await c.call("pid", {})));
    const stopping = c.stop("idle");
    await sleep(50);
    const pid2 = Number(textOf(await c.call("pid", {})));
    await stopping;
    expect(pid2).not.toBe(pid1);
    expect(c.state).toBe("warm");
    expect(c.pid).toBe(pid2);
    await c.stop("test");
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(() => !alive(pid1) && !alive(pid2), 8000);
  });

  it("evicts the least recently used server at maxWarm", async () => {
    ctx = await makeHub({ a: fake(), b: fake() }, { maxWarm: 1 });
    await ctx.hub.child("a").call("pid", {});
    await ctx.hub.child("b").call("pid", {});
    expect(ctx.hub.child("a").state).toBe("cold");
    expect(ctx.hub.child("b").state).toBe("warm");
  });

  it("refuses to start when memory is low and nothing can be evicted", async () => {
    ctx = await makeHub({ a: fake() }, { minAvailableMemoryMB: 1024 }, { memoryMB: () => 100 });
    await expect(ctx.hub.child("a").call("pid", {})).rejects.toThrow(/only 100 MB available/);
  });

  it("gives per-session servers their own process and stops them with the session", async () => {
    ctx = await makeHub({ a: fake({ isolation: "per-session" }) });
    const p1 = textOf(await ctx.hub.child("a", "s1").call("pid", {}));
    const p2 = textOf(await ctx.hub.child("a", "s2").call("pid", {}));
    expect(p1).not.toBe(p2);
    await ctx.hub.stopSession("s1");
    expect(ctx.hub.allChildren().map((c) => c.key)).toEqual(["a#s2"]);
  });

  it("resolves ${VAR} and ${file:} references in env", async () => {
    process.env.MCP_HUB_TEST_SECRET = "s3cret";
    ctx = await makeHub({});
    const secretFile = join(ctx.paths.dir, "secret");
    writeFileSync(secretFile, "from-file\n");
    await ctx.hub.addServer("a", fake({ env: { A: "${MCP_HUB_TEST_SECRET}", B: `\${file:${secretFile}}` } }));
    const c = ctx.hub.child("a");
    expect(textOf(await c.call("env", { name: "A" }))).toBe("s3cret");
    expect(textOf(await c.call("env", { name: "B" }))).toBe("from-file");
  });
});

describe("catalog", () => {
  it("indexes new servers in the background and serves search without starting them", async () => {
    ctx = await makeHub({ a: fake({ description: "Fake test server" }) }, { indexOnAdd: true });
    await ctx.hub.waitForIndexing();
    const c = ctx.hub.child("a");
    expect(c.state).toBe("cold");
    expect(c.starts).toBe(1);
    const { hits } = ctx.hub.search("echo text");
    expect(hits[0]).toMatchObject({ server: "a", tool: "echo" });
    expect((await ctx.hub.tools("a")).map((t) => t.name)).toContain("pid");
    expect(c.starts).toBe(1);
  });

  it("re-indexes when the server's command or env changes", async () => {
    ctx = await makeHub({ a: fake() }, { indexOnAdd: true });
    await ctx.hub.waitForIndexing();
    await ctx.hub.updateServer("a", { env: { FAKE_TOOL_PREFIX: "v2_" } });
    await ctx.hub.waitForIndexing();
    expect(ctx.hub.cachedTools("a")?.map((t) => t.name)).toContain("v2_echo");
  });
});

describe("config", () => {
  it("applies file edits on the fly: add, restart on change, remove", async () => {
    ctx = await makeHub({ a: fake() }, {}, { watch: true });
    const pidA = textOf(await ctx.hub.child("a").call("pid", {}));

    writeConfig(ctx.paths.configFile, { a: fake(), b: fake() });
    await until(() => !!ctx!.hub.config.servers.b);
    expect(textOf(await ctx.hub.child("b").call("echo", { text: "new" }))).toBe("echo:new");
    expect(ctx.hub.child("a").state).toBe("warm");

    writeConfig(ctx.paths.configFile, { a: fake({ env: { X: "1" } }), b: fake() });
    await until(() => ctx!.hub.allChildren().every((c) => c.name !== "a"));
    expect(textOf(await ctx.hub.child("a").call("pid", {}))).not.toBe(pidA);

    const b = ctx.hub.child("b");
    writeConfig(ctx.paths.configFile, { a: fake({ env: { X: "1" } }) });
    await until(() => !ctx!.hub.config.servers.b && b.state === "cold");
    expect(() => ctx!.hub.child("b")).toThrow(/unknown server/);
  });

  it("keeps the previous config when the file becomes invalid", async () => {
    ctx = await makeHub({ a: fake() });
    writeFileSync(ctx.paths.configFile, "{ not json");
    await expect(ctx.hub.reload()).rejects.toThrow(/invalid config/);
    expect(Object.keys(ctx.hub.config.servers)).toEqual(["a"]);
  });

  it("disabling stops a server and enabling brings it back", async () => {
    ctx = await makeHub({ a: fake() });
    const c = ctx.hub.child("a");
    await c.call("pid", {});
    await ctx.hub.updateServer("a", { enabled: false });
    expect(c.state).toBe("cold");
    expect(() => ctx!.hub.child("a")).toThrow(/disabled/);
    await ctx.hub.updateServer("a", { enabled: null as any });
    expect(textOf(await ctx.hub.child("a").call("echo", { text: "back" }))).toBe("echo:back");
  });
});

describe("harness config compatibility", () => {
  it("accepts an mcpServers-style file with Copilot's local type and tools key", async () => {
    const { parseConfig } = await import("../src/config.js");
    const cfg = parseConfig({ servers: { a: { type: "local", command: "x", tools: ["*"] }, b: { type: "streamable-http", url: "http://h/mcp" } } });
    expect(cfg.servers.a.type).toBe("stdio");
    expect(cfg.servers.b.type).toBe("http");
  });
});

describe("memory", () => {
  it("counts reclaimable pages from macOS vm_stat", async () => {
    const { parseVmStat } = await import("../src/hub.js");
    const out = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                3000.
Pages active:                            500000.
Pages inactive:                          200000.
Pages speculative:                         5000.
Pages purgeable:                          10000.`;
    expect(Math.round(parseVmStat(out)!)).toBe(Math.round((218000 * 16384) / 1048576));
    expect(parseVmStat("garbage")).toBeUndefined();
  });
});
