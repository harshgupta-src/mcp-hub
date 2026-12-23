import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { Hub, type HubOptions } from "./hub.js";
import { errMsg, log } from "./log.js";
import { createSessionServer } from "./tools.js";
import { VERSION } from "./version.js";

const MAX_BODY = 4 * 1024 * 1024;

export function loadOrCreateToken(file: string): string {
  if (process.env.MCP_HUB_TOKEN) return process.env.MCP_HUB_TOKEN;
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  mkdirSync(dirname(file), { recursive: true });
  const token = randomBytes(32).toString("base64url");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  chmodSync(file, 0o600);
  return token;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: Server;
  lastSeen: number;
}

export interface Daemon {
  hub: Hub;
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startDaemon(opts: HubOptions & { host?: string; port?: number }): Promise<Daemon> {
  const hub = new Hub(opts);
  await hub.start();
  const settings = hub.settings;
  const host = opts.host ?? settings.host;
  const port = opts.port ?? settings.port;
  const token = settings.auth ? loadOrCreateToken(opts.paths.tokenFile) : undefined;
  const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
  const sessions = new Map<string, Session>();

  hub.on("toolsChanged", () => {
    for (const s of sessions.values()) s.server.sendToolListChanged().catch(() => {});
  });

  const authorized = (req: IncomingMessage) => {
    if (!expected) return true;
    const got = Buffer.from(req.headers.authorization ?? "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  };

  const rpcError = (res: ServerResponse, status: number, message: string) =>
    json(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });

  const readBody = (req: IncomingMessage) =>
    new Promise<unknown>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error("request body too large"));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined);
        } catch {
          reject(new Error("invalid JSON"));
        }
      });
      req.on("error", reject);
    });

  const handleMcp = async (req: IncomingMessage, res: ServerResponse) => {
    const sid = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    const body = req.method === "POST" ? await readBody(req) : undefined;

    if (sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return rpcError(res, 404, "Session not found; re-initialize");
      s.lastSeen = Date.now();
      return s.transport.handleRequest(req, res, body);
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) {
      return rpcError(res, 400, "Missing mcp-session-id (send initialize first)");
    }
    let id: string | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newId) => {
        id = newId;
        sessions.set(newId, { transport, server, lastSeen: Date.now() });
        log("info", "session opened", { session: newId, sessions: sessions.size });
      },
    });
    const server = createSessionServer(hub, () => id);
    transport.onclose = () => {
      if (id && sessions.delete(id)) {
        log("info", "session closed", { session: id, sessions: sessions.size });
        hub.stopSession(id).catch(() => {});
      }
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };

  const http: HttpServer = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    try {
      if (path === "/health" && req.method === "GET") {
        return json(res, 200, { ok: true, version: VERSION, sessions: sessions.size });
      }
      if (path !== "/mcp") return json(res, 404, { error: "not found" });
      if (!authorized(req)) {
        log("warn", "auth rejected", { remote: req.socket.remoteAddress });
        return json(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
      }
      await handleMcp(req, res);
    } catch (e) {
      log("error", "request failed", { error: errMsg(e) });
      if (!res.headersSent) rpcError(res, 400, errMsg(e));
      else res.end();
    }
  });

  const sweep = setInterval(() => {
    const ttl = hub.settings.sessionTtl * 1000;
    if (!ttl) return;
    for (const [id, s] of sessions) {
      if (Date.now() - s.lastSeen > ttl) {
        log("info", "session expired", { session: id });
        s.transport.close().catch(() => {});
      }
    }
  }, 60_000);
  sweep.unref();

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, host, () => resolve());
  });
  const actualPort = (http.address() as AddressInfo).port;
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}/mcp`;
  log("info", "mcp-hub listening", { url, version: VERSION, servers: Object.keys(hub.config.servers).length, auth: !!token });

  return {
    hub,
    url,
    port: actualPort,
    async close() {
      clearInterval(sweep);
      for (const s of sessions.values()) await s.transport.close().catch(() => {});
      const closed = new Promise<void>((r) => http.close(() => r()));
      http.closeAllConnections();
      await closed;
      await hub.close();
    },
  };
}
