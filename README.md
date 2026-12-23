# mcp-hub

**One MCP endpoint that runs many MCP servers on demand.**

Agent harnesses (Copilot CLI, Claude Code, VS Code, Cursor, …) start every configured MCP server at launch and put
every tool definition in the model's context. With 10–15 servers that you only use now and then, this slows startup,
uses a lot of memory, and bloats the prompt.

mcp-hub replaces them with a single server. It knows about all of them but only runs the ones in use:

- **Lazy start**: a server's process starts when an agent first calls one of its tools.
- **Kept warm, then stopped**: it stays up while in use and stops after an idle timeout.
- **Small context**: agents see four discovery tools instead of hundreds of tool definitions. Tools are found through a
  search over a cached catalog, so finding a tool never starts a server.
- **Changeable on the fly**: add, change or remove servers with the CLI, by editing the config file, or by asking the
  agent (admin tools). Running sessions pick up the change immediately.
- **Shared daemon**: one process serves every agent session on the machine. Ten sessions share one warm server instead
  of starting ten copies.

```
 Copilot CLI ─┐                          ┌─ github      (http, remote)    warm
 Claude Code ─┼─ http://127.0.0.1:8765 ──┤─ playwright  (stdio)           cold → starts on first call
 VS Code ─────┘        mcp-hub daemon    ├─ fetch       (stdio, exposed)  warm, stops after 10 min idle
                                         └─ postgres    (stdio, per-session)
```

## Install

Requires Node.js 22 or newer.

```sh
git clone https://github.com/harshgupta-src/mcp-hub && cd mcp-hub
npm install            # also builds dist/
npm link               # puts `mcp-hub` on your PATH
```

## Quick start

```sh
# 1. Move servers you rarely use out of your harness config and into the hub
#    (--move removes them from the source file, keeping a .bak)
mcp-hub import ~/.copilot/mcp-config.json playwright fetch postgres --move

#    …or add servers directly
mcp-hub add fetch --desc "Fetch a URL as markdown" -- uvx mcp-server-fetch
mcp-hub add github --url https://api.githubcopilot.com/mcp/ --header 'Authorization=Bearer ${GITHUB_TOKEN}'

# 2. Run the daemon as a service (systemd user unit on Linux, launchd agent on macOS)
mcp-hub install-service

# 3. Point your harness at the hub
mcp-hub register                                    # ~/.copilot/mcp-config.json
mcp-hub register --file ~/.cursor/mcp.json          # any mcpServers-style file
```

`register` writes an HTTP entry that includes the bearer token. For harnesses that only support stdio, use
`mcp-hub register --stdio`, or configure the command `mcp-hub connect` by hand. `connect` starts the daemon if it isn't
running, and re-attaches transparently if the daemon restarts.

## How agents use it

The hub's MCP `instructions` list every managed server with its description, so the agent knows what's available
without any extra tool definitions. The tools are:

| Tool                 | Purpose                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------- |
| `hub_list_servers`   | Servers, descriptions, state (`cold` / `starting` / `warm` / `error` / `disabled`) and tool counts |
| `hub_search_tools`   | Keyword search across all servers' tools, served from the catalog (no server is started)      |
| `hub_describe_tools` | Full descriptions and input schemas for a server's tools                                      |
| `hub_call`           | `{server, tool, arguments}`: starts the server if needed and returns the tool's own result     |

A typical exchange: `hub_search_tools {query: "screenshot"}` → `hub_describe_tools {server: "playwright", tools:
["browser_take_screenshot"]}` → `hub_call {...}`.

A server you use often can set `"expose": true`. Its tools are then also listed directly as `<server>__<tool>`
(for example `fetch__fetch`), from the catalog, and the server still starts lazily on the first call.

### Admin tools

These are on by default. Set `settings.adminTools: false` to hide them.

`hub_add_server`, `hub_update_server`, `hub_remove_server`, `hub_set_enabled`, `hub_restart`, `hub_stop`,
`hub_status`, `hub_reload`. Changes are written to the config file and applied immediately, and connected sessions
receive `notifications/tools/list_changed`.

## Configuration

`~/.config/mcp-hub/servers.json` (override with `MCP_HUB_CONFIG`). The daemon watches the file. Valid edits are applied
within a fraction of a second. An invalid edit is logged and the previous config is kept. See
[`examples/servers.json`](examples/servers.json).

```jsonc
{
  "settings": {
    "host": "127.0.0.1",          // bind address
    "port": 8765,
    "auth": true,                 // require the bearer token (~/.config/mcp-hub/token)
    "idleTimeout": 600,           // seconds before an unused server is stopped (0 = never)
    "startupTimeout": 60,
    "callTimeout": 600,           // per call; reset by progress notifications
    "maxWarm": 8,                 // max running servers; the least recently used idle one is evicted
    "minAvailableMemoryMB": 1024, // don't start stdio servers below this (evicts idle ones first)
    "adminTools": true,
    "indexOnAdd": true,           // briefly start new or changed servers to cache their tool list
    "sessionTtl": 86400           // drop client sessions idle this long
  },
  "servers": {
    "<name>": {
      // stdio
      "command": "npx", "args": ["-y", "some-mcp"], "env": {}, "cwd": "~/dir", "inheritEnv": false,
      // or remote
      "type": "http" /* or "sse" */, "url": "https://…/mcp", "headers": {},

      "description": "Shown to agents; say what the server is for",
      "policy": "lazy",           // lazy | warm (always running) | prewarm (start when its tools are searched or described)
      "idleTimeout": 300,         // per-server override; also startupTimeout, callTimeout
      "expose": false,            // also list its tools directly as <name>__<tool>
      "isolation": "shared",      // or "per-session": one process per client session
      "enabled": true
    }
  }
}
```

The `servers` key also accepts `mcpServers`, so an existing harness config can be used as-is. The Copilot/VS Code
`"tools"` key is ignored, and `"type": "local"` means stdio.

**Secrets.** Any string in `args`, `env`, `url` or `headers` can use `${VAR}` (taken from the daemon's environment) or
`${file:~/path}` (contents of a file). References are resolved each time the server starts, so the config file never
needs to contain secrets.

**Environment.** stdio servers get a minimal safe environment (`PATH`, `HOME`, `USER`, …) plus their `env`. Set
`inheritEnv: true` to pass the daemon's whole environment.

## Lifecycle details

- **Concurrent first calls** share a single startup.
- **Idle stop**: the idle timer runs only while no calls are in flight, and counts activity from every session.
- **Crashes and failed starts**: a crash, or a failure within 10 seconds of starting, triggers exponential backoff
  (1 s, 2 s, 4 s, … up to 5 minutes). Calls made during the backoff fail fast with the last error and the tail of the
  server's stderr. `hub_restart` clears the backoff. `warm` servers are restarted automatically.
- **Config changes**: changing `command`, `args`, `env`, `cwd`, `url`, `headers` or `isolation` restarts the server and
  re-indexes its tools. Other fields (description, timeouts, policy, expose) apply without a restart.
- **Catalog**: tool lists are cached in `~/.cache/mcp-hub/catalog.json`, keyed by a fingerprint of the server's command
  and connection settings. A server's runtime `tools/list_changed` notifications refresh the cache.
- **Shutdown**: stopping the daemon (SIGTERM/SIGINT) stops all children cleanly.

## CLI

```
mcp-hub serve [--port N] [--host H]     run the daemon in the foreground
mcp-hub connect [--no-autostart]        stdio bridge to the daemon
mcp-hub install-service                 systemd user unit / launchd agent
mcp-hub status [name]                   runtime state (from the running daemon)
mcp-hub ls                              configured servers
mcp-hub add <name> [opts] -- <cmd> …    add a stdio server
mcp-hub add <name> --url URL [--sse]    add a remote server
        --desc --env K=V --header K=V --policy --idle S --expose --per-session --cwd --inherit-env --replace
mcp-hub rm | enable | disable <name>
mcp-hub import <file> [names…] [--move] import from an mcpServers-style config
mcp-hub register [--file F] [--stdio]   add the hub to a harness config
mcp-hub token | paths | version
```

Environment variables: `MCP_HUB_CONFIG`, `MCP_HUB_URL` (CLI target), `MCP_HUB_TOKEN`, `MCP_HUB_CACHE_DIR`,
`MCP_HUB_STATE_DIR`, `MCP_HUB_LOG_LEVEL` (`debug` | `info` | `warn` | `error`).

Logs are JSON lines on stderr: `journalctl --user -u mcp-hub -f` with systemd, or `~/.local/state/mcp-hub/hub.log` when
the daemon was started by `connect` or launchd. Call logs include the tool name, server and duration, but never
arguments or results.

## Security

- **Local by default.** The daemon binds to `127.0.0.1`, and every `/mcp` request needs the bearer token from
  `~/.config/mcp-hub/token` (created with mode `0600`; override with `MCP_HUB_TOKEN`). `/health` is unauthenticated
  and reports only the version and the number of sessions.
- **The admin tools can run arbitrary commands**, because adding a stdio server means spawning a program. Anyone with
  the token can therefore run code as the daemon's user. Treat the token like an SSH key. Set `adminTools: false` if
  agents shouldn't change the hub.
- **Network binding.** If you bind to a non-loopback address, put the hub behind TLS (Caddy, nginx, Tailscale serve).
- **Per-session isolation.** Child servers run with the daemon's privileges. Use `isolation: "per-session"` for servers
  that keep per-client state.

## Development

```sh
npm install
npm test           # vitest: lifecycle, catalog, hot reload, HTTP daemon end to end
npm run build
```

## License

MIT
