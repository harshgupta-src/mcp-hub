import { existsSync, readFileSync } from "node:fs";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { writeJsonAtomic } from "./config.js";
import { errMsg, log } from "./log.js";

export interface CatalogEntry {
  fingerprint: string;
  indexedAt: string;
  serverVersion?: { name: string; version: string };
  instructions?: string;
  tools: Tool[];
}

export interface SearchHit {
  server: string;
  tool: string;
  description: string;
  score: number;
}

/** On-disk cache of each server's tools/list so discovery never needs a cold server to start. */
export class Catalog {
  private entries: Record<string, CatalogEntry> = {};
  private saveTimer?: NodeJS.Timeout;

  constructor(private file: string) {
    try {
      if (existsSync(file)) this.entries = JSON.parse(readFileSync(file, "utf8")).servers ?? {};
    } catch (e) {
      log("warn", "catalog unreadable, starting empty", { file, error: errMsg(e) });
    }
  }

  get(server: string, fingerprint?: string): CatalogEntry | undefined {
    const e = this.entries[server];
    if (!e || (fingerprint && e.fingerprint !== fingerprint)) return undefined;
    return e;
  }

  set(server: string, entry: CatalogEntry): void {
    this.entries[server] = entry;
    this.scheduleSave();
  }

  delete(server: string): void {
    if (this.entries[server]) {
      delete this.entries[server];
      this.scheduleSave();
    }
  }

  servers(): string[] {
    return Object.keys(this.entries);
  }

  flush(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try {
      writeJsonAtomic(this.file, { version: 1, servers: this.entries }, 0o644);
    } catch (e) {
      log("warn", "catalog save failed", { error: errMsg(e) });
    }
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref();
  }
}

const tokenize = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Simple keyword scoring: name matches weigh more than description matches. */
export function searchTools(
  servers: { name: string; description?: string; tools: Tool[] }[],
  query: string,
  limit = 20,
): SearchHit[] {
  const terms = tokenize(query);
  const hits: SearchHit[] = [];
  for (const s of servers) {
    const serverText = `${s.name} ${s.description ?? ""}`.toLowerCase();
    for (const t of s.tools) {
      const name = t.name.toLowerCase();
      const desc = `${t.title ?? ""} ${t.description ?? ""}`.toLowerCase();
      let score = terms.length === 0 ? 1 : 0;
      for (const term of terms) {
        if (name === term) score += 5;
        else if (name.includes(term)) score += 3;
        if (desc.includes(term)) score += 1;
        if (serverText.includes(term)) score += 1;
      }
      if (score > 0) hits.push({ server: s.name, tool: t.name, description: summarize(t.description), score });
    }
  }
  return hits.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server)).slice(0, limit);
}

export function summarize(text: string | undefined, max = 200): string {
  if (!text) return "";
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}
