import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

export const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const seconds = z.number().nonnegative();

export const ServerConfigSchema = z
  .object({
    type: z.enum(["stdio", "http", "sse"]).optional(),
    description: z.string().optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    inheritEnv: z.boolean().optional(),
    cwd: z.string().optional(),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    policy: z.enum(["lazy", "warm", "prewarm"]).optional(),
    idleTimeout: seconds.optional(),
    startupTimeout: seconds.optional(),
    callTimeout: seconds.optional(),
    expose: z.boolean().optional(),
    isolation: z.enum(["shared", "per-session"]).optional(),
  })
  .passthrough()
  .superRefine((s, ctx) => {
    const type = resolveType(s);
    if (type === "stdio" && !s.command) ctx.addIssue({ code: "custom", message: "stdio servers need 'command'" });
    if (type !== "stdio" && !s.url) ctx.addIssue({ code: "custom", message: `${type} servers need 'url'` });
  });

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

export const SettingsSchema = z
  .object({
    host: z.string().default("127.0.0.1"),
    port: z.number().int().min(0).max(65535).default(8765),
    auth: z.boolean().default(true),
    idleTimeout: seconds.default(600),
    startupTimeout: seconds.default(60),
    callTimeout: seconds.default(600),
    maxWarm: z.number().int().positive().default(8),
    minAvailableMemoryMB: z.number().nonnegative().default(1024),
    adminTools: z.boolean().default(true),
    indexOnAdd: z.boolean().default(true),
    sessionTtl: seconds.default(86400),
  })
  .passthrough();

export type Settings = z.infer<typeof SettingsSchema>;

export const HubConfigSchema = z.object({
  settings: SettingsSchema.default(SettingsSchema.parse({})),
  servers: z.record(z.string().regex(SERVER_NAME_RE, "invalid server name"), ServerConfigSchema).default({}),
});

export type HubConfig = z.infer<typeof HubConfigSchema>;

export function resolveType(s: { type?: string; url?: string; command?: string }): "stdio" | "http" | "sse" {
  if (s.type === "stdio" || s.type === "http" || s.type === "sse") return s.type;
  return s.url && !s.command ? "http" : "stdio";
}

export interface Paths {
  configFile: string;
  tokenFile: string;
  cacheFile: string;
  stateDir: string;
}

export function defaultPaths(env = process.env): Paths {
  const home = homedir();
  const configFile = env.MCP_HUB_CONFIG
    ? resolve(expandHome(env.MCP_HUB_CONFIG))
    : join(env.XDG_CONFIG_HOME || join(home, ".config"), "mcp-hub", "servers.json");
  const cacheDir = env.MCP_HUB_CACHE_DIR || join(env.XDG_CACHE_HOME || join(home, ".cache"), "mcp-hub");
  const stateDir = env.MCP_HUB_STATE_DIR || join(env.XDG_STATE_HOME || join(home, ".local", "state"), "mcp-hub");
  return {
    configFile,
    tokenFile: join(dirname(configFile), "token"),
    cacheFile: join(cacheDir, "catalog.json"),
    stateDir,
  };
}

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

/** Reads the raw JSON (preserving unknown keys); returns an empty config if missing. */
export function readRawConfig(file: string): Record<string, any> {
  if (!existsSync(file)) return { settings: {}, servers: {} };
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return { settings: {}, servers: {} };
  const raw = JSON.parse(text);
  if (raw && typeof raw === "object" && !raw.servers && raw.mcpServers) {
    raw.servers = raw.mcpServers;
    delete raw.mcpServers;
  }
  return raw;
}

export function parseConfig(raw: unknown): HubConfig {
  if (raw && typeof raw === "object" && (raw as any).servers && typeof (raw as any).servers === "object") {
    const servers = Object.fromEntries(
      Object.entries((raw as any).servers).map(([k, v]) => [k, v && typeof v === "object" ? normalizeType(v as any) : v]),
    );
    raw = { ...raw, servers };
  }
  return HubConfigSchema.parse(raw);
}

/** Maps harness-specific transport names ("local", "streamable-http", …) to stdio/http/sse. */
function normalizeType(entry: Record<string, any>): Record<string, any> {
  const t = entry.type;
  if (t === undefined || t === "stdio" || t === "http" || t === "sse") return entry;
  if (t === "local") return { ...entry, type: "stdio" };
  if (t === "streamable-http" || t === "streamableHttp") return { ...entry, type: "http" };
  return entry;
}

export function loadConfig(file: string): HubConfig {
  return parseConfig(readRawConfig(file));
}

export function writeJsonAtomic(file: string, data: unknown, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  renameSync(tmp, file);
}

/** Read-modify-write of the config file; validates before saving. */
export function updateConfigFile(file: string, mutate: (raw: Record<string, any>) => void): HubConfig {
  const raw = readRawConfig(file);
  raw.servers ??= {};
  raw.settings ??= {};
  mutate(raw);
  const parsed = parseConfig(raw);
  writeJsonAtomic(file, raw);
  return parsed;
}

/** Expands ${VAR}, ${env:VAR} and ${file:path} references. Unknown variables become "". */
export function interpolate(value: string, env = process.env): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, ref: string) => {
    if (ref.startsWith("file:")) {
      const p = expandHome(ref.slice(5).trim());
      return readFileSync(p, "utf8").trim();
    }
    const name = ref.startsWith("env:") ? ref.slice(4) : ref;
    return env[name] ?? "";
  });
}

export function interpolateRecord(rec: Record<string, string> | undefined, env = process.env) {
  if (!rec) return undefined;
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, interpolate(v, env)]));
}

/** Fields that change which process/endpoint is used; a change requires a restart. */
export function runtimeFingerprint(s: ServerConfig): string {
  const { type, command, args, env, inheritEnv, cwd, url, headers, isolation } = s;
  const key = JSON.stringify({ type: resolveType(s), command, args, env, inheritEnv, cwd, url, headers, isolation });
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export function isEnabled(s: ServerConfig): boolean {
  return s.enabled !== false;
}

/** Converts an entry from a Copilot/Claude/VS Code style config to a hub server config. */
export function fromHarnessEntry(entry: Record<string, any>): Record<string, unknown> {
  const { tools: _tools, type, ...rest } = entry;
  const out: Record<string, unknown> = { ...rest };
  if (type === "http" || type === "sse") out.type = type;
  else if (type === "streamable-http" || type === "streamableHttp") out.type = "http";
  return out;
}

