import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { execFileSync } from "node:child_process";
import { freemem, platform } from "node:os";
import { basename, dirname } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Catalog, searchTools } from "./catalog.js";
import { Child } from "./child.js";
import {
  type HubConfig,
  isEnabled,
  loadConfig,
  parseConfig,
  type Paths,
  runtimeFingerprint,
  type ServerConfig,
  type Settings,
  updateConfigFile,
} from "./config.js";
import { errMsg, log } from "./log.js";

/** Parses `vm_stat` output: free + inactive + speculative + purgeable pages, in MB (what macOS can hand out). */
export function parseVmStat(out: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(out)?.[1]);
  if (!pageSize) return undefined;
  const pages = (label: string) => Number(new RegExp(`Pages ${label}:\\s+(\\d+)`).exec(out)?.[1] ?? 0);
  return ((pages("free") + pages("inactive") + pages("speculative") + pages("purgeable")) * pageSize) / 1024 / 1024;
}

export function availableMemoryMB(): number {
  if (platform() === "linux") {
    try {
      const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"));
      if (m) return Number(m[1]) / 1024;
    } catch {
      // fall through
    }
  }
  if (platform() === "darwin") {
    try {
      const mb = parseVmStat(execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: 2000 }));
      if (mb !== undefined) return mb;
    } catch {
      // fall through
    }
  }
  return freemem() / 1024 / 1024;
}

export interface HubOptions {
  paths: Paths;
  /** Override for tests. */
  memoryMB?: () => number;
  watch?: boolean;
}

/**
 * Owns the configured servers: lazily starts them, stops idle ones, keeps the tool catalog,
 * and reloads the config file when it changes. Emits "toolsChanged" when the visible tool set changes.
 */
export class Hub extends EventEmitter {
  config!: HubConfig;
  readonly catalog: Catalog;
  private children = new Map<string, Child>();
  private watcher?: FSWatcher;
  private reloadTimer?: NodeJS.Timeout;
  private indexQueue: string[] = [];
  private indexing = false;
  private lastConfigText?: string;
  private closed = false;

  constructor(private opts: HubOptions) {
    super();
    this.catalog = new Catalog(opts.paths.cacheFile);
  }

  get settings(): Settings {
    return this.config.settings;
  }

  get paths(): Paths {
    return this.opts.paths;
  }

  async start(): Promise<void> {
    const file = this.paths.configFile;
    mkdirSync(dirname(file), { recursive: true });
    this.config = parseConfig({});
    await this.reload();
    if (this.opts.watch !== false) this.watchConfig();
  }

  private watchConfig() {
    const file = this.paths.configFile;
    const name = basename(file);
    this.watcher = watch(dirname(file), (_event, changed) => {
      if (changed && changed.toString() !== name) return;
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => this.reload().catch(() => {}), 250);
    });
    this.watcher.on("error", (e) => log("warn", "config watcher error", { error: errMsg(e) }));
  }

  /** Re-reads the config file and applies the difference. Keeps the old config if the file is invalid. */
  async reload(): Promise<{ added: string[]; removed: string[]; restarted: string[]; updated: string[] }> {
    const file = this.paths.configFile;
    const text = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (text === this.lastConfigText) return { added: [], removed: [], restarted: [], updated: [] };
    let next: HubConfig;
    try {
      next = loadConfig(file);
    } catch (e) {
      log("error", "invalid config; keeping previous", { file, error: errMsg(e) });
      throw new Error(`invalid config ${file}: ${errMsg(e)}`);
    }
    this.lastConfigText = text;
    return this.apply(next);
  }

  async apply(next: HubConfig) {
    const prev = this.config?.servers ?? {};
    this.config = next;
    const added: string[] = [];
    const removed: string[] = [];
    const restarted: string[] = [];
    const updated: string[] = [];

    for (const name of Object.keys(prev)) {
      const cfg = next.servers[name];
      if (!cfg || !isEnabled(cfg)) {
        removed.push(name);
        await this.stopServer(name, cfg ? "disabled" : "removed", true);
        if (!cfg) this.catalog.delete(name);
      }
    }
    for (const [name, cfg] of Object.entries(next.servers)) {
      if (!isEnabled(cfg)) continue;
      const old = prev[name];
      if (!old || !isEnabled(old)) {
        added.push(name);
      } else if (runtimeFingerprint(old) !== runtimeFingerprint(cfg)) {
        restarted.push(name);
        await this.stopServer(name, "config changed", true);
      } else if (JSON.stringify(old) !== JSON.stringify(cfg)) {
        updated.push(name);
        for (const c of this.childrenOf(name)) {
          c.cfg = cfg;
          c.armIdle();
        }
      }
      if (cfg.policy === "warm") this.child(name).ensure().catch(() => {});
      else if (this.settings.indexOnAdd && !this.catalog.get(name, runtimeFingerprint(cfg))) this.queueIndex(name);
    }
    if (added.length || removed.length || restarted.length || updated.length) {
      log("info", "config applied", { added, removed, restarted, updated });
      this.emit("toolsChanged");
    }
    return { added, removed, restarted, updated };
  }

  serverConfig(name: string): ServerConfig {
    const cfg = this.config.servers[name];
    if (!cfg) throw new Error(`unknown server '${name}'. Known: ${Object.keys(this.config.servers).join(", ") || "(none)"}`);
    if (!isEnabled(cfg)) throw new Error(`server '${name}' is disabled`);
    return cfg;
  }

  /** Returns (creating if needed) the child for a server; per-session servers get one child per session. */
  child(name: string, sessionId?: string): Child {
    const cfg = this.serverConfig(name);
    const key = cfg.isolation === "per-session" && sessionId ? `${name}#${sessionId}` : name;
    let c = this.children.get(key);
    if (!c) {
      c = new Child(key, name, cfg, {
        settings: () => this.settings,
        beforeStart: (ch) => this.beforeStart(ch),
        onTools: (ch, tools, info) => this.onTools(ch, tools, info),
      });
      this.children.set(key, c);
    }
    return c;
  }

  private childrenOf(name: string): Child[] {
    return [...this.children.values()].filter((c) => c.name === name);
  }

  allChildren(): Child[] {
    return [...this.children.values()];
  }

  private onTools(ch: Child, tools: Tool[], info: { serverVersion?: { name: string; version: string }; instructions?: string }) {
    const fingerprint = runtimeFingerprint(ch.cfg);
    const prev = this.catalog.get(ch.name);
    this.catalog.set(ch.name, { fingerprint, indexedAt: new Date().toISOString(), tools, ...info });
    if (!prev || JSON.stringify(prev.tools) !== JSON.stringify(tools)) this.emit("toolsChanged");
  }

  /** Enforces the memory floor and the maxWarm cap (evicting least-recently-used idle servers). */
  private async beforeStart(starting: Child) {
    const s = this.settings;
    const running = () => this.allChildren().filter((c) => c !== starting && (c.state === "warm" || c.state === "starting"));
    const evictable = () =>
      running()
        .filter((c) => c.state === "warm" && c.inflight === 0 && c.policy !== "warm")
        .sort((a, b) => a.lastUsed - b.lastUsed);
    while (running().length >= s.maxWarm) {
      const victim = evictable()[0];
      if (!victim) break;
      await victim.stop("evicted (maxWarm)");
    }
    const mem = this.opts.memoryMB ?? availableMemoryMB;
    if (starting.type === "stdio" && s.minAvailableMemoryMB > 0) {
      while (mem() < s.minAvailableMemoryMB) {
        const victim = evictable()[0];
        if (!victim) {
          throw new Error(
            `not starting '${starting.name}': only ${Math.round(mem())} MB available (minimum ${s.minAvailableMemoryMB} MB)`,
          );
        }
        await victim.stop("evicted (low memory)");
      }
    }
  }

  async stopServer(name: string, reason: string, forget = false) {
    for (const c of this.childrenOf(name)) {
      await c.stop(reason);
      if (forget) this.children.delete(c.key);
    }
  }

  async stopSession(sessionId: string) {
    for (const c of this.allChildren()) {
      if (c.key.endsWith(`#${sessionId}`)) {
        await c.stop("session closed");
        this.children.delete(c.key);
      }
    }
  }

  async restartServer(name: string) {
    this.serverConfig(name);
    await this.stopServer(name, "restart requested", true);
    const c = this.child(name);
    c.failures = 0;
    c.nextRetryAt = 0;
    await c.ensure();
  }

  /** Tools for a server: from the catalog if current, else by starting it. */
  async tools(name: string, sessionId?: string): Promise<Tool[]> {
    const cfg = this.serverConfig(name);
    const cached = this.catalog.get(name, runtimeFingerprint(cfg));
    if (cached) return cached.tools;
    const c = this.child(name, sessionId);
    return c.use(() => c.refreshTools());
  }

  cachedTools(name: string): Tool[] | undefined {
    const cfg = this.config.servers[name];
    return cfg ? this.catalog.get(name, runtimeFingerprint(cfg))?.tools : undefined;
  }

  enabledServers(): [string, ServerConfig][] {
    return Object.entries(this.config.servers).filter(([, c]) => isEnabled(c));
  }

  search(query: string, server?: string, limit?: number) {
    const servers = this.enabledServers()
      .filter(([n]) => !server || n === server)
      .map(([name, cfg]) => ({ name, description: cfg.description, tools: this.cachedTools(name) ?? [] }));
    const hits = searchTools(servers, query, limit);
    const unindexed = servers.filter((s) => !this.cachedTools(s.name)).map((s) => s.name);
    for (const n of unindexed) this.queueIndex(n);
    for (const n of new Set(hits.map((h) => h.server))) {
      if (this.config.servers[n]?.policy === "prewarm") this.child(n).ensure().catch(() => {});
    }
    return { hits, unindexed };
  }

  /** Starts a server in the background just to record its tools, then lets it go cold again. */
  queueIndex(name: string) {
    if (this.closed || this.indexQueue.includes(name)) return;
    this.indexQueue.push(name);
    if (!this.indexing) void this.drainIndex();
  }

  private async drainIndex() {
    this.indexing = true;
    while (this.indexQueue.length && !this.closed) {
      const name = this.indexQueue.shift()!;
      const cfg = this.config.servers[name];
      if (!cfg || !isEnabled(cfg) || this.catalog.get(name, runtimeFingerprint(cfg))) continue;
      const c = this.child(name);
      const wasCold = c.state === "cold" || c.state === "error";
      try {
        await c.use(async () => {});
        log("info", "indexed server", { server: name, tools: this.catalog.get(name)?.tools.length });
        if (wasCold && c.inflight === 0 && c.policy === "lazy" && c.calls === 0) await c.stop("indexed");
      } catch (e) {
        log("warn", "indexing failed", { server: name, error: errMsg(e).split("\n")[0] });
      }
    }
    this.indexing = false;
  }

  async waitForIndexing(timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    while ((this.indexing || this.indexQueue.length) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  // ---- config mutations (persisted to the config file, then applied) ----

  async addServer(name: string, cfg: ServerConfig, replace = false) {
    updateConfigFile(this.paths.configFile, (raw) => {
      if (raw.servers[name] && !replace) throw new Error(`server '${name}' already exists (use hub_update_server)`);
      raw.servers[name] = cfg;
    });
    return this.reload();
  }

  async updateServer(name: string, patch: Partial<ServerConfig>) {
    updateConfigFile(this.paths.configFile, (raw) => {
      if (!raw.servers[name]) throw new Error(`unknown server '${name}'`);
      const merged = { ...raw.servers[name], ...patch };
      for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
      raw.servers[name] = merged;
    });
    return this.reload();
  }

  async removeServer(name: string) {
    updateConfigFile(this.paths.configFile, (raw) => {
      if (!raw.servers[name]) throw new Error(`unknown server '${name}'`);
      delete raw.servers[name];
    });
    return this.reload();
  }

  status(name?: string) {
    const names = name ? [name] : Object.keys(this.config.servers);
    return names.map((n) => {
      const cfg = this.config.servers[n];
      if (!cfg) throw new Error(`unknown server '${n}'`);
      const children = this.childrenOf(n);
      const cached = this.catalog.get(n, runtimeFingerprint(cfg));
      return {
        server: n,
        enabled: isEnabled(cfg),
        description: cfg.description,
        state: !isEnabled(cfg) ? "disabled" : (children.find((c) => c.state !== "cold")?.state ?? "cold"),
        tools: cached?.tools.length,
        indexedAt: cached?.indexedAt,
        instances: children.map((c) => c.status()),
        stderrTail: name ? children.flatMap((c) => c.stderr.slice(-30)) : undefined,
      };
    });
  }

  async close() {
    this.closed = true;
    this.watcher?.close();
    clearTimeout(this.reloadTimer);
    await Promise.all(this.allChildren().map((c) => c.stop("shutdown")));
    this.catalog.flush();
  }
}
