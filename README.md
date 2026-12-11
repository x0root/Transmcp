<p align="center">
  <img src="assets/logo.svg" alt="Transmcp — gateway console" width="520">
</p>

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js 20 or newer" src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white"></a>
  <a href="https://www.typescriptlang.org"><img alt="TypeScript 5.7" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP gateway" src="https://img.shields.io/badge/MCP-gateway-c9f776?style=flat-square&amp;labelColor=11160a"></a>
  <img alt="Clients: Claude, ChatGPT, and any MCP client" src="https://img.shields.io/badge/clients-Claude%20%7C%20ChatGPT%20%7C%20MCP-8a2be2?style=flat-square">
  <img alt="262 tests passing" src="https://img.shields.io/badge/tests-262%20passing-2ea043?style=flat-square">
  <a href="https://github.com/x0root/Transmcp/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/x0root/Transmcp?style=flat-square"></a>
</p>

# Transmcp

An MCP gateway with a live dashboard. Connect **one** MCP server to your AI client and reach every downstream MCP server you have configured.

Transmcp works with Claude (claude.ai, Claude Code, Claude Desktop), ChatGPT, Cursor, Windsurf, VS Code, and any other MCP-capable client. Add remote or local servers from the dashboard and their tools appear in the client's tool list immediately, namespaced as `<serverId>__<tool>`.

```
AI client ──stdio/http──▶ Transmcp ──stdio/http/sse──▶ downstream MCP server A
                          │                             downstream MCP server B
                          └──▶ dashboard (browser)      downstream MCP server C
```

The gateway is itself an MCP server built on the official `@modelcontextprotocol/sdk`. It exposes two things to the connected client:

- **Bridged tools** — every tool from every connected downstream server, namespaced and directly callable.
- **Admin tools** — nine `gateway_*` tools that let the AI manage downstream servers without opening the dashboard.

The dashboard and the MCP server run in the same process, so changes made in the browser or through the admin tools are reflected in the live tool list right away.

## Highlights

- URL-first setup: paste an MCP URL and Transmcp probes the endpoint, detects the transport, works out authentication, and discovers the tools.
- Transports: Streamable HTTP, legacy HTTP+SSE, and local stdio processes.
- Authentication: none, bearer token, HTTP Basic, custom headers, and OAuth 2.1 with PKCE, dynamic client registration, and automatic refresh.
- Live dashboard with server status, tool counts, schemas, a tool playground, logs, and connected AI client notifications.
- Nine admin tools for managing the whole fleet from the AI client itself.
- Optional temporary public HTTPS URL for hosted clients such as claude.ai and ChatGPT.
- Token-protected dashboard and HTTP `/mcp` endpoint.

## Requirements

- Node.js 20 or newer.
- `ssh` on `PATH` only if you want the temporary localhost.run public URL.

## Quick start

```bash
git clone https://github.com/x0root/Transmcp.git
cd Transmcp
npm install
npm run build
```

Start the dashboard on its own to add a few servers:

```bash
npm run dashboard
# open http://127.0.0.1:4100
```

Click **Add server**, paste the MCP URL, and add it. Servers are stored in `~/.transmcp/config.json` as soon as they are added.

Stop the dashboard-only process with Ctrl-C, then register the gateway with your client. The client spawns `transmcp` itself and the dashboard comes back up in the same process.

## Connect an AI client

### Claude Code

```bash
claude mcp add transmcp -- node /absolute/path/to/Transmcp/dist/index.js
```

### Claude Desktop

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "transmcp": {
      "command": "node",
      "args": ["/absolute/path/to/Transmcp/dist/index.js"]
    }
  }
}
```

Restart the client after adding the server. The dashboard URL is shown in the gateway console and in the dashboard's **Quick setup** dialog.

### Hosted clients (claude.ai, ChatGPT, and others)

Cloud-hosted clients need a public HTTPS URL; `127.0.0.1` is not reachable from them. Open **Quick setup** in the dashboard and use one of these:

- Start with `--public-url https://www.example.com` (or `TRANSMCP_PUBLIC_URL`) to use your own domain.
- Click **Start public HTTPS URL (localhost.run)** to create a temporary `https://<random>.lhr.life` URL.

The dialog then shows the exact **Name** and **Remote MCP server URL** to paste into the client:

- **claude.ai** — Settings / Customize → Connectors → Add custom connector.
- **ChatGPT** — Settings → Connectors → Create (availability depends on plan and workspace settings).
- **Cursor / Windsurf / VS Code** — add a remote MCP server in the client's MCP settings.

If the client asks you to sign in, paste the **Gateway token** shown in the same dialog. The public URL is password-equivalent — stop the tunnel or the process when you are done.

Only one process can bind the dashboard port. Stop `npm run dashboard` before the client spawns the gateway, or use a different `TRANSMCP_PORT`.

## Adding a server

All you need is a name and the MCP server URL.

1. Enter a name (optional — Transmcp falls back to the name the server advertises, then the URL host) and paste the MCP server URL.
2. Press **Test** to check it immediately, or press **Add server**. Transmcp probes the endpoint with a real MCP handshake, detects Streamable HTTP or legacy SSE, determines the auth requirement, and discovers the tools. The id (tool prefix) and transport are filled in automatically.
3. The result is one of:
   - **Connected** — transport and tool count, with auth set to none.
   - **Authentication required** — the detected scheme is revealed so you can supply credentials and add the server again.
   - **Could not reach the server** — DNS, connection, TLS, or handshake details. A new server is not saved until the URL works.
4. OAuth servers save first and then open the browser sign-in flow. Bearer, Basic, and header credentials are stored in the config and used on every request.

Tool prefix, transport overrides, extra headers, timeout, and auto-connect are available under **Advanced settings**. Switch the connection type to **Local command** there to add a stdio server: command, one argument per line, working directory, and `KEY=VALUE` environment variables.

Editing a server reuses its stored URL and auth. Secret fields are blank with a **Stored — leave blank to keep** hint, so re-probing or re-saving does not require pasting the secret again.

## Authentication

| Type | Detected from | Credentials |
| --- | --- | --- |
| `none` | no challenge, handshake succeeds | — |
| `bearer` | `WWW-Authenticate: Bearer …` | token |
| `basic` | `WWW-Authenticate: Basic …` | username, password |
| `headers` | any other auth scheme, for example `ApiKey` | one or more custom headers |
| `oauth` | Bearer challenge plus OAuth metadata | browser sign-in |

OAuth support covers protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414 or OpenID Connect discovery). The gateway:

- uses authorization code + PKCE (`S256`);
- registers a client dynamically when the server advertises a registration endpoint (RFC 7591), and otherwise uses a client ID/secret supplied in the wizard;
- persists the registered client, access token, and refresh token in the config;
- refreshes expired tokens automatically with a 30-second expiry skew;
- treats a server with no access token as **sign-in required** and skips it during auto-start;
- completes the redirect on `/oauth/callback` and connects the server before returning to the dashboard.

Extra **Headers** are composed first for remote servers; auth headers win if both set the same name. Secret values may use `${VAR}` references, which expand from the gateway's environment at connect time.

## Transports

| Transport | Use it for | Fields |
| --- | --- | --- |
| `stdio` | Local processes: `npx`, `uvx`, Node scripts, binaries | `command`, `args`, `env`, `cwd` |
| `http` | Streamable HTTP MCP endpoints | `url`, `headers` |
| `sse` | Legacy HTTP+SSE MCP endpoints | `url`, `headers` |
| `auto` | Unknown or mixed servers (the default) | `url`, `headers` |

`auto` tries Streamable HTTP first and falls back to legacy SSE when the endpoint does not answer as a Streamable HTTP server. The resolved transport is shown in the dashboard and stored in the live server state.

Downstream tools stay callable while the transport is connected, whether it is Streamable HTTP, SSE, or a spawned stdio process.

## Dashboard

- **Overview** — explains the flow and offers **Add server** plus an AI client connection snippet.
- **Server list** — live status, tool counts, sign-in state, and instant filtering. Press `/` to search.
- **Server view** — status, target, resolved transport, auth state, server info, and errors for one server.
- **Tools** — every bridged tool with parameter chips, expandable schemas, and a **run** shortcut.
- **Playground** — pick a tool, get a JSON argument template derived from its schema, run it, and inspect text, images, structured content, or raw JSON.
- **Configuration** — stored JSON with secrets redacted, connection metadata, copy-to-clipboard, edit, sign in, connect/disconnect, and delete.
- **Connected AI clients** — a header badge counts live MCP sessions. A toast appears the moment an AI client completes the handshake over stdio or HTTP. The dialog lists each session's name, version, transport, id, and tool calls, plus recent connect and disconnect events.
- **Logs** — a live drawer fed by server-sent events, with level filters, text filtering, pause, copy, and clear.
- **Live updates** — the dashboard refreshes when tool lists or connection state change, whether from the UI or from the AI client through the admin tools.

The page is a single self-contained HTML file with no external assets, fonts, or CDNs, served with a strict Content-Security-Policy.

## Managing servers from the AI client

```
gateway_list_servers     list configured servers, status, and bridged tool names
gateway_add_server       add and immediately connect a new server
gateway_update_server    change a server's config; it reconnects
gateway_remove_server    disconnect and delete a server
gateway_connect          connect or reconnect a server
gateway_disconnect       disconnect without deleting it
gateway_list_tools       list bridged tools, optionally with full schemas for one server
gateway_call_tool        call a tool by server id + un-prefixed name
gateway_refresh_tools    re-read tool lists from every connected server
```

For example, an AI client can run `gateway_add_server` with:

```json
{ "id": "fs", "transport": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
```

The next tool listing then includes `fs__read_file`, `fs__write_file`, and so on.

For a remote bearer-auth server:

```json
{
  "id": "linear",
  "name": "Linear",
  "transport": "auto",
  "url": "https://mcp.linear.app/mcp",
  "auth": { "type": "bearer", "token": "${LINEAR_TOKEN}" }
}
```

OAuth servers can be added the same way with `auth.type: "oauth"` and the discovered `authorizationEndpoint`, `tokenEndpoint`, `registrationEndpoint`, `issuer`, and `resource`. The browser sign-in still happens in the dashboard.

## Configuration

Configuration lives at `~/.transmcp/config.json` and is written atomically whenever servers change. The file is created with mode `0600` because it can contain OAuth tokens and credentials. Set `TRANSMCP_DATA_DIR` to use another directory.

```json
{
  "version": 1,
  "servers": [
    {
      "id": "fs",
      "name": "Filesystem",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
      "autoStart": true
    },
    {
      "id": "remote",
      "name": "Remote MCP",
      "transport": "auto",
      "url": "https://example.com/mcp",
      "headers": { "X-Project": "my-project" },
      "auth": { "type": "bearer", "token": "${REMOTE_TOKEN}" },
      "timeoutMs": 30000,
      "autoStart": true
    },
    {
      "id": "oauth",
      "name": "OAuth MCP",
      "transport": "http",
      "url": "https://mcp.example.com/mcp",
      "auth": {
        "type": "oauth",
        "oauth": {
          "issuer": "https://auth.example.com",
          "authorizationEndpoint": "https://auth.example.com/authorize",
          "tokenEndpoint": "https://auth.example.com/token",
          "registrationEndpoint": "https://auth.example.com/register",
          "resource": "https://mcp.example.com/mcp",
          "scopes": ["mcp:read"],
          "clientId": "registered-client-id",
          "accessToken": "…",
          "refreshToken": "…",
          "expiresAt": "2026-12-08T12:00:00.000Z"
        }
      },
      "autoStart": true
    }
  ]
}
```

Server ids are 1–24 characters: lowercase letters, digits, `-`, and `_`, starting with a letter or digit. The id is also the tool prefix, so keep it short.

`autoStart: false` keeps a server configured but disconnected at startup.

`${VAR}` references in `command`, `args`, `env` values, `cwd`, `url`, `headers`, and auth values expand from the gateway's environment. This keeps secrets out of `config.json` where practical:

```json
{
  "id": "github",
  "transport": "http",
  "url": "https://api.githubcopilot.com/mcp/",
  "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
}
```

## CLI and environment

```
transmcp                     Run as an MCP server over stdio and start the dashboard
transmcp --dashboard-only    Start only the dashboard (no MCP stdio client)
transmcp --port 4100         Dashboard port (default: 4100)
transmcp --host 127.0.0.1    Dashboard bind address (default: 127.0.0.1)
transmcp --local             Dashboard on this machine only (default)
transmcp --tunnel            Also expose it at a temporary localhost.run URL
transmcp --help              Show usage
transmcp --version           Show the version
```

| Variable | Meaning |
| --- | --- |
| `TRANSMCP_PORT` | Dashboard port (default `4100`; `0` picks a free port) |
| `TRANSMCP_HOST` | Dashboard bind address (default `127.0.0.1`) |
| `TRANSMCP_TOKEN` | Dashboard/API token; required for public hosting |
| `TRANSMCP_TUNNEL` | `1` enables the temporary public host |
| `TRANSMCP_PUBLIC_URL` | Custom public base URL, for example `https://mcp.example.com` |
| `TRANSMCP_DATA_DIR` | Config directory (default `~/.transmcp`) |

`stdout` is reserved for the MCP stdio protocol. All logging goes to `stderr` and to the dashboard's log drawer.

## HTTP API

The dashboard talks to the gateway over a small JSON API. It is useful for automation too.

```
GET    /healthz
GET    /api/self
GET    /api/servers
POST   /api/servers
POST   /api/probe                 { "url": "https://…", "auth"?: { … }, "id"?: "existing" }
GET    /api/servers/:id
PATCH  /api/servers/:id
DELETE /api/servers/:id
POST   /api/servers/:id/connect
POST   /api/servers/:id/disconnect
POST   /api/servers/:id/refresh
POST   /api/servers/:id/oauth/start
GET    /api/servers/:id/tools
POST   /api/servers/:id/call      { "tool": "echo", "arguments": { "message": "hi" } }
GET    /api/logs?limit=300
GET    /api/clients               connected AI clients + recent connect/disconnect events
GET    /api/events                server-sent events: hello, log, refresh, client
GET    /oauth/callback            OAuth redirect target (state-authenticated)
```

`POST /api/probe` returns `connected`, `requiresAuth`, `auth` (type, scheme, discovered OAuth endpoints, scopes), `hint`, `error`, `transport`, `tools`, and `serverInfo`. When `id` is supplied, the probe reuses that server's stored URL and fills blank same-type secrets.

`POST /api/servers/:id/oauth/start` returns `{ url, redirectUri }`. The dashboard redirects the browser to `url`; the authorization server sends the browser back to `/oauth/callback`, which validates the one-time `state`, exchanges the code, stores the tokens, connects the server, and redirects to `/?oauth=success&server=…` (or `/?oauth=error&message=…`).

## Security

- The dashboard binds to `127.0.0.1` by default. Local mode has no authentication until you set `TRANSMCP_TOKEN`; if you bind it to a non-loopback address, set a token.
- Public hosting always enables token auth, even when `TRANSMCP_TOKEN` is unset. The generated one-time token is printed in the local and public links — treat that public URL as a password and stop the process when you are done.
- With a token configured, every `/api` route requires `Authorization: Bearer <token>` or `?token=<token>`. The dashboard asks for the token once and keeps it in `sessionStorage`.
- Manage the dashboard over a trusted network. It can spawn processes and configure arbitrary MCP servers, which is equivalent to local code execution by design. The temporary tunnel terminates TLS at localhost.run, so traffic passes through that third party; it is a convenience for short sessions, not a hardened public deployment.
- Prefer environment variables and `${VAR}` references over stored secrets. OAuth tokens and other credentials that are stored live in the config file, which is created with mode `0600`.
- The dashboard is served with a strict CSP (`default-src 'self'`, no external assets), `X-Frame-Options: DENY`, `nosniff`, and `no-referrer`.
- OAuth callbacks are authenticated by the one-time `state` value, not the dashboard token, because the browser arrives from the authorization server. The dashboard token is only echoed back after a successful, state-verified callback; error and unauthenticated callbacks never expose it. Pending sign-ins expire after 10 minutes.

## Development

```bash
npm run build     # type-check, compile, copy the dashboard into dist/
npm test          # build + end-to-end test
npm run stress    # build + concurrent load / stress test
```

The end-to-end test starts local fixture MCP servers for every transport and auth mode — open, bearer, basic, custom headers, OAuth with dynamic client registration, PKCE, and refresh, SSE-only, and stdio — and runs the real gateway over stdio. It covers the admin tools, probing and auth detection, adding/connecting/calling through every auth type, the full OAuth redirect and callback, token persistence and refresh, secret redaction, CRUD and error status codes, the dashboard API, SSE logs, token auth, and persistence across a restart. A final phase runs public-hosting mode against a fake localhost.run process to check generated-token enforcement, public URL/OAuth redirect propagation, and tunnel shutdown. It uses a temporary data directory and never touches `~/.transmcp`.

`npm run stress` starts a 153-tool fixture server and the real dashboard-only gateway, then runs 32 concurrent `/mcp` sessions (initialize, tools/list, and repeated tool calls), 200 concurrent dashboard API requests, ten SSE reconnects, and eight add/connect/remove cycles. It reports p50/p95/p99 latency and exits non-zero on any failed request. Load is configurable through `STRESS_SESSIONS`, `STRESS_CALLS`, `STRESS_API`, `STRESS_TOOLS`, `STRESS_CHURN`, and `STRESS_SSE`.

## Project structure

```
src/
  index.ts        CLI startup, dashboard + stdio wiring, graceful shutdown
  gateway.ts      MCP server: aggregated tool list, admin tools, dispatch
  manager.ts      downstream MCP clients, connect/disconnect, tool routing
  probe.ts        URL probing, transport detection, auth challenge parsing
  auth.ts         auth header composition
  oauth.ts        discovery, dynamic registration, PKCE, token exchange/refresh
  tunnel.ts       temporary localhost.run public URL lifecycle
  mcp-http.ts     Streamable HTTP /mcp sessions
  mcp-oauth.ts    OAuth authorization UI and callback handling
  web.ts          dashboard API, SSE, static page
  config.ts       config load/save with atomic writes
  types.ts        config and state types plus validation
  version.ts      app name and version
  web/
    index.html    self-contained dashboard
scripts/
  e2e.mjs         end-to-end test suite
  stress.mjs      concurrent load / stress test
  fixtures/       MCP and tunnel fixtures
```
