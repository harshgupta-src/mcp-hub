import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { env: { MCP_HUB_SILENT: "1" }, testTimeout: 20_000, hookTimeout: 20_000 },
});
