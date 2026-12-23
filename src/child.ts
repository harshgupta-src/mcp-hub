import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  type CallToolResult,
  CallToolResultSchema,
  type Tool,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { expandHome, interpolate, interpolateRecord, resolveType, type ServerConfig, type Settings } from "./config.js";
import { errMsg, log } from "./log.js";
import { VERSION } from "./version.js";

export type ChildState = "cold" | "starting" | "warm" | "stopping" | "error";

export interface ChildHooks {
  settings(): Settings;
  /** Called before spawning; may evict other children or throw (e.g. low memory). */
  beforeStart(child: Child): Promise<void>;
  onTools(child: Child, tools: Tool[], info: { serverVersion?: { name: string; version: string }; instructions?: string }): void;
  onStateChange?(child: Child): void;
}

const STDERR_LINES = 200;
const MAX_BACKOFF_MS = 5 * 60_000;
/** A process that dies sooner than this after starting counts as a failed start. */
const CRASH_WINDOW_MS = 10_000;

export class Child {
  state: ChildState = "cold";
  client?: Client;
  private transport?: Transport;
  private starting?: Promise<Client>;
  private stopping?: Promise<void>;
  private idleTimer?: NodeJS.Timeout;
  private restartTimer?: NodeJS.Timeout;
  inflight = 0;
  lastUsed = 0;
  startedAt = 0;
  calls = 0;
  starts = 0;
  failures = 0;
  nextRetryAt = 0;
  lastError?: string;
  pid?: number | null;
  readonly stderr: string[] = [];

  constructor(
    readonly key: string,
    readonly name: string,
    public cfg: ServerConfig,
    private hooks: ChildHooks,
  ) {}

  get type() {
    return resolveType(this.cfg);
  }

  get policy() {
    return this.cfg.policy ?? "lazy";
  }

  private get idleTimeoutMs() {
    return (this.cfg.idleTimeout ?? this.hooks.settings().idleTimeout) * 1000;
  }

  private setState(s: ChildState) {
    this.state = s;
    this.hooks.onStateChange?.(this);
  }

  /** Returns a connected client, starting the server if needed. Concurrent callers share one start. */
  async ensure(): Promise<Client> {
    if (this.stopping) await this.stopping;
    if (this.state === "warm" && this.client) return this.client;
    if (this.starting) return this.starting;
    if (this.state === "error" && Date.now() < this.nextRetryAt) {
      const wait = Math.ceil((this.nextRetryAt - Date.now()) / 1000);
      throw new Error(`server '${this.name}' failed recently; retrying in ${wait}s. Last error: ${this.lastError}`);
    }
    this.starting = (async () => {
      await this.hooks.beforeStart(this);
      return this.start();
    })().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private buildTransport(): Transport {
    const c = this.cfg;
    const type = this.type;
    if (type === "stdio") {
      const env = interpolateRecord(c.env) ?? {};
      const t = new StdioClientTransport({
        command: expandHome(c.command!),
        args: (c.args ?? []).map((a) => interpolate(a)),
        env: c.inheritEnv ? ({ ...process.env, ...env } as Record<string, string>) : env,
        cwd: c.cwd ? expandHome(c.cwd) : undefined,
        stderr: "pipe",
      });
      let partial = "";
      t.stderr?.on("data", (chunk: Buffer) => {
        const lines = (partial + chunk.toString("utf8")).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines) this.pushStderr(line);
      });
      return t;
    }
    const url = new URL(interpolate(c.url!));
    const headers = interpolateRecord(c.headers);
    const requestInit = headers ? { headers } : undefined;
    return type === "sse"
      ? new SSEClientTransport(url, { requestInit })
      : new StreamableHTTPClientTransport(url, { requestInit });
  }

  private pushStderr(line: string) {
    if (!line) return;
    this.stderr.push(line.length > 2000 ? line.slice(0, 2000) + "…" : line);
    if (this.stderr.length > STDERR_LINES) this.stderr.shift();
  }

  private async start(): Promise<Client> {
    clearTimeout(this.restartTimer);
    this.setState("starting");
    this.starts++;
    const settings = this.hooks.settings();
    const timeoutMs = (this.cfg.startupTimeout ?? settings.startupTimeout) * 1000;
    let transport: Transport | undefined;
    const client = new Client({ name: "mcp-hub", version: VERSION }, { capabilities: {} });
    try {
      transport = this.buildTransport();
      client.onclose = () => this.onClosed(client);
      client.onerror = (e) => log("debug", "child transport error", { server: this.key, error: errMsg(e) });
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        this.refreshTools().catch((e) => log("warn", "tool refresh failed", { server: this.key, error: errMsg(e) }));
      });
      await withTimeout(client.connect(transport, { timeout: timeoutMs }), timeoutMs, `startup of '${this.name}' timed out`);
      const previous = this.client;
      if (previous && previous !== client) {
        previous.onclose = undefined;
        previous.close().catch(() => {});
      }
      this.client = client;
      this.transport = transport;
      this.pid = transport instanceof StdioClientTransport ? transport.pid : undefined;
      this.startedAt = Date.now();
      this.lastUsed = Date.now();
      this.lastError = undefined;
      this.setState("warm");
      log("info", "server started", { server: this.key, pid: this.pid, type: this.type });
      await this.refreshTools();
      this.armIdle();
      return client;
    } catch (e) {
      this.client = undefined;
      this.transport = undefined;
      client.onclose = undefined;
      await client.close().catch(() => {});
      const tail = this.stderr.slice(-5).join("\n");
      this.fail(`${errMsg(e)}${tail ? `\nstderr:\n${tail}` : ""}`);
      throw new Error(`could not start server '${this.name}': ${this.lastError}`);
    }
  }

  private fail(message: string) {
    this.failures++;
    this.lastError = message;
    this.nextRetryAt = Date.now() + Math.min(1000 * 2 ** (this.failures - 1), MAX_BACKOFF_MS);
    this.setState("error");
    log("warn", "server failed", { server: this.key, failures: this.failures, error: message.split("\n")[0] });
    if (this.policy === "warm") this.scheduleRestart();
  }

  private scheduleRestart() {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(
      () => this.ensure().catch(() => {}),
      Math.max(0, this.nextRetryAt - Date.now()) + 10,
    );
    this.restartTimer.unref();
  }

  private onClosed(client: Client) {
    if (this.client !== client || this.state === "stopping") return;
    this.client = undefined;
    this.transport = undefined;
    clearTimeout(this.idleTimer);
    const uptime = Date.now() - this.startedAt;
    const tail = this.stderr.slice(-5).join("\n");
    if (uptime < CRASH_WINDOW_MS) {
      this.fail(`exited ${Math.round(uptime / 1000)}s after start${tail ? `\nstderr:\n${tail}` : ""}`);
    } else {
      this.failures = 0;
      this.lastError = `exited unexpectedly after ${Math.round(uptime / 1000)}s`;
      this.setState("cold");
      log("warn", "server exited", { server: this.key });
      if (this.policy === "warm") this.ensure().catch(() => {});
    }
  }

  async refreshTools(): Promise<Tool[]> {
    const client = this.client;
    if (!client) throw new Error("not running");
    const tools: Tool[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    this.hooks.onTools(this, tools, {
      serverVersion: client.getServerVersion() as { name: string; version: string } | undefined,
      instructions: client.getInstructions(),
    });
    return tools;
  }

  /** Runs fn with a live client while keeping the idle timer paused. */
  async use<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    this.inflight++;
    clearTimeout(this.idleTimer);
    try {
      const client = await this.ensure();
      this.lastUsed = Date.now();
      return await fn(client);
    } finally {
      this.inflight--;
      this.lastUsed = Date.now();
      this.armIdle();
    }
  }

  async call(tool: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<CallToolResult> {
    const timeout = (this.cfg.callTimeout ?? this.hooks.settings().callTimeout) * 1000;
    return this.use(async (client) => {
      this.calls++;
      return (await client.callTool({ name: tool, arguments: args ?? {} }, CallToolResultSchema, {
        signal,
        timeout,
        resetTimeoutOnProgress: true,
      })) as CallToolResult;
    });
  }

  armIdle() {
    clearTimeout(this.idleTimer);
    if (this.state !== "warm" || this.inflight > 0 || this.policy === "warm") return;
    const ms = this.idleTimeoutMs;
    if (ms <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.inflight === 0) this.stop("idle").catch(() => {});
    }, ms);
    this.idleTimer.unref();
  }

  async stop(reason: string): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.doStop(reason).finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async doStop(reason: string): Promise<void> {
    clearTimeout(this.restartTimer);
    clearTimeout(this.idleTimer);
    if (this.starting) await this.starting.catch(() => {});
    const client = this.client;
    if (!client) {
      if (this.state === "error") this.setState("cold");
      return;
    }
    this.setState("stopping");
    this.client = undefined;
    this.transport = undefined;
    try {
      await client.close();
    } catch {
      // already gone
    }
    if (this.state === "stopping" && !this.client) {
      this.pid = undefined;
      this.setState("cold");
    }
    log("info", "server stopped", { server: this.key, reason });
  }

  status() {
    return {
      server: this.name,
      key: this.key,
      state: this.state,
      type: this.type,
      policy: this.policy,
      pid: this.pid ?? undefined,
      uptimeSec: this.state === "warm" ? Math.round((Date.now() - this.startedAt) / 1000) : undefined,
      idleSec: this.lastUsed ? Math.round((Date.now() - this.lastUsed) / 1000) : undefined,
      inflight: this.inflight,
      calls: this.calls,
      starts: this.starts,
      failures: this.failures,
      lastError: this.lastError,
      retryInSec:
        this.state === "error" ? Math.max(0, Math.ceil((this.nextRetryAt - Date.now()) / 1000)) : undefined,
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  if (!ms) return p;
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
