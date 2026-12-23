#!/usr/bin/env node
// Minimal MCP server used by the tests. FAKE_TOOL_PREFIX changes tool names; FAKE_START_DELAY_MS delays startup.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const prefix = process.env.FAKE_TOOL_PREFIX ?? "";
const delay = Number(process.env.FAKE_START_DELAY_MS ?? 0);
if (process.env.FAKE_FAIL_START) {
  console.error("fake server refusing to start");
  process.exit(3);
}
if (delay) await new Promise((r) => setTimeout(r, delay));

const server = new McpServer({ name: "fake", version: "1.0.0" });
server.registerTool(`${prefix}echo`, { description: "Echo text back", inputSchema: { text: z.string() } }, async ({ text }) => ({
  content: [{ type: "text", text: `echo:${text}` }],
}));
server.registerTool(`${prefix}pid`, { description: "Return the process id" }, async () => ({
  content: [{ type: "text", text: String(process.pid) }],
}));
server.registerTool(`${prefix}sleep`, { description: "Sleep for ms", inputSchema: { ms: z.number() } }, async ({ ms }) => {
  await new Promise((r) => setTimeout(r, ms));
  return { content: [{ type: "text", text: "slept" }] };
});
server.registerTool(`${prefix}crash`, { description: "Exit the process" }, async () => {
  setTimeout(() => process.exit(1), 10);
  return { content: [{ type: "text", text: "bye" }] };
});
server.registerTool(`${prefix}env`, { description: "Read an env var", inputSchema: { name: z.string() } }, async ({ name }) => ({
  content: [{ type: "text", text: process.env[name] ?? "" }],
}));
if (process.env.FAKE_SLOW_EXIT) setInterval(() => {}, 1000); // ignore stdin close; only signals stop it
console.error("fake server ready");
await server.connect(new StdioServerTransport());
