import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Paths } from "../src/config.js";
import { Hub } from "../src/hub.js";

export const FAKE = fileURLToPath(new URL("./fixtures/fake-server.mjs", import.meta.url));

export const fake = (extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FAKE], ...extra });

export function tempPaths(): Paths & { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "mcp-hub-test-"));
  return {
    dir,
    configFile: join(dir, "servers.json"),
    tokenFile: join(dir, "token"),
    cacheFile: join(dir, "cache", "catalog.json"),
    stateDir: join(dir, "state"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function writeConfig(file: string, servers: Record<string, unknown>, settings: Record<string, unknown> = {}) {
  writeFileSync(file, JSON.stringify({ settings: { indexOnAdd: false, ...settings }, servers }, null, 2));
}

export async function makeHub(
  servers: Record<string, unknown>,
  settings: Record<string, unknown> = {},
  opts: { memoryMB?: () => number; watch?: boolean } = {},
) {
  const paths = tempPaths();
  writeConfig(paths.configFile, servers, settings);
  const hub = new Hub({ paths, memoryMB: opts.memoryMB ?? (() => 1e6), watch: opts.watch ?? false });
  await hub.start();
  return {
    hub,
    paths,
    async close() {
      await hub.close();
      paths.cleanup();
    },
  };
}

export const textOf = (r: any): string => r.content?.[0]?.text ?? "";
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(25);
  }
}
