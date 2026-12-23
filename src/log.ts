export type Level = "debug" | "info" | "warn" | "error";

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.MCP_HUB_LOG_LEVEL as Level) ?? "info"] ?? 20;

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (order[level] < threshold || process.env.MCP_HUB_SILENT) return;
  process.stderr.write(JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }) + "\n");
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
