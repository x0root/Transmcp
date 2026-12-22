<p align="center">
  <img src="assets/logo.svg" alt="Transmcp — gateway console" width="520">
</p>

<p align="center">
  <a href="https://nodejs.org"><img alt="Node.js 20 or newer" src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white"></a>
  <a href="https://www.typescriptlang.org"><img alt="TypeScript 5.7" src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white"></a>
  <a href="https://modelcontextprotocol.io"><img alt="MCP gateway" src="https://img.shields.io/badge/MCP-gateway-c9f776?style=flat-square&amp;labelColor=11160a"></a>
  <img alt="Clients: Claude, ChatGPT, and any MCP client" src="https://img.shields.io/badge/clients-Claude%20%7C%20ChatGPT%20%7C%20MCP-8a2be2?style=flat-square">
  <img alt="262 tests passing" src="https://img.shields.io/badge/tests-262%20passing-2ea043?style=flat-square">
</p>

# Transmcp

**One MCP connection. Every AI client. Every MCP server.**

Transmcp is a self-hosted MCP gateway with a live dashboard. Most AI clients offer only a small number of custom MCP connector slots — often just one — and each client keeps its own separate configuration. Transmcp gives the client a single MCP endpoint and aggregates every server you configure behind it. Point Claude, ChatGPT, or any MCP-capable client at that one endpoint, add downstream servers from the browser, and their tools appear in the client's tool list, namespaced as `<serverId>__<tool>`.

<p align="center">
  <img src="assets/dashboard.png" alt="Transmcp dashboard showing one connected AI client and four MCP servers" width="860">
</p>

## Contents

- [Why Transmcp](#why-transmcp)
- [Quick start](#quick-start)
- [Connect an AI client](#connect-an-ai-client)
- [Add a server](#add-a-server)
- [Features](#features)
- [Authentication](#authentication)
- [Transports](#transports)
- [Dashboard](#dashboard)
- [Admin tools](#admin-tools)
- [Configuration](#configuration)
- [CLI and environment](#cli-and-environment)
- [HTTP API](#http-api)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Why Transmcp

### The problem

MCP servers have multiplied faster than the connection model most clients provide. A typical client exposes a single custom connector slot, or a short list of them, and each client maintains its own configuration. Anyone who relies on more than one or two MCP servers — source control, issue tracking, documentation, a database, internal services — ends up choosing which servers to drop, or repeating the same setup in every client. The servers are rarely the constraint; the number of connections a client will hold is.

### The approach

Transmcp is an aggregation gateway rather than another server. The client connects once, over stdio or Streamable HTTP, and Transmcp presents the tools of every configured server through that single connection, namespaced per server. Adding a server becomes a dashboard action instead of a client reconfiguration, and the same gateway serves every client you use, so one catalog stays consistent across Claude, ChatGPT, Cursor, and the rest.

What that gives you:

- **One connection per client.** Use stdio for Claude Code and local clients, or Streamable HTTP for hosted clients, regardless of how many servers sit behind the gateway.
- **Add servers without editing client config.** Paste a URL; Transmcp performs the handshake, detects the transport, works out authentication, and imports the tools.
- **One live tool list.** Every downstream tool is namespaced and callable through the gateway, with no client restart.
- **See what is happening.** Live status, tool schemas, a playground, logs, and AI client connection notifications.

## Quick start

Requires Node.js 20 or newer. `ssh` is only needed for the temporary public URL.

```bash
git clone https://github.com/x0root/Transmcp.git
cd Transmcp
npm install
npm run build
npm run dashboard
```

Open <http://127.0.0.1:4100>. The process prints:

```text
INFO dashboard: listening at http://127.0.0.1:4100
INFO mcp-http: Streamable HTTP MCP endpoint at http://127.0.0.1:4100/mcp
```

Click **Add server**, paste an MCP server URL, and press **Add server**. The server connects and its tools appear in the dashboard immediately.

## Connect an AI client

Open **Quick setup** in the dashboard first. It shows the exact **Name** and **Remote MCP server URL** to paste into your client.

### Claude Code

```bash
claude mcp add transmcp -- node /absolute/path/to/Transmcp/dist/index.js
```

### Claude Desktop and claude.ai

Both use Claude's connector UI. There is no config file to edit.

1. Open **Settings → Connectors**.
2. Click **Add custom connector** (or **Add MCP server**).
3. Paste the **Name** and **Remote MCP server URL** shown in Transmcp's **Quick setup** dialog.
4. Save, then paste the **Gateway token** if Claude asks you to sign in.

If the client requires a public URL, click **Start public HTTPS URL** in Quick setup first and use the `https://…/mcp` URL it provides.

### Other clients

- **ChatGPT** — Settings → Connectors → Create, then paste the same name and URL.
- **Cursor, Windsurf, VS Code** — add a remote MCP server in the client's MCP settings.
- **Anything else** — use the Streamable HTTP endpoint `https://…/mcp` and the gateway token for OAuth.

Cloud-hosted clients cannot reach `127.0.0.1`. Use **Quick setup** to start a temporary public HTTPS URL, or set `TRANSMCP_PUBLIC_URL` to your own domain.

## Add a server

You need a name and an MCP server URL.

1. In the dashboard, click **Add server**.
2. Paste the URL. Leave the name blank to use the server's advertised name, then the URL host.
3. Press **Add server** (or **Test** first). Transmcp performs a real MCP handshake, detects Streamable HTTP or legacy SSE, identifies the auth scheme, and imports the tool list. The id and transport are filled in automatically.
4. If authentication is required, enter the detected credentials and add again. OAuth servers save first and then open the browser sign-in.

| Result | Meaning |
| --- | --- |
| **Connected** | The handshake succeeded and the tools are live. |
| **Authentication required** | The detected scheme is revealed so you can supply credentials. |
| **Could not reach the server** | DNS, connection, TLS, or handshake details. A new server is not saved until the URL works. |

**Advanced settings** holds the tool prefix, transport override, extra headers, timeout, auto-connect, and the local command fields: command, one argument per line, working directory, and `KEY=VALUE` environment variables. Editing a server keeps stored secrets unless you replace them.

## Features

- **URL-first setup** — paste an MCP URL; transport, auth, id, and tools are discovered automatically.
- **Every transport** — Streamable HTTP, legacy HTTP+SSE, and local stdio processes.
- **Every common auth scheme** — none, bearer token, HTTP Basic, custom headers, and OAuth 2.1 with PKCE and refresh.
- **Live aggregation** — downstream tools join the client's tool list as `<serverId>__<tool>` without a restart.
- **Dashboard** — server status, tool counts, schemas, a playground, logs, and connected AI clients.
- **Fleet management from the AI** — nine `gateway_*` admin tools for adding, editing, connecting, and calling servers.
- **Hosted-client ready** — a temporary public HTTPS URL or your own domain.
- **Token protection** — the dashboard and `/mcp` endpoint can require a bearer token.

## Authentication

| Type | Detected from | Credentials |
| --- | --- | --- |
| `none` | no challenge, handshake succeeds | — |
| `bearer` | `WWW-Authenticate: Bearer …` | token |
| `basic` | `WWW-Authenticate: Basic …` | username, password |
| `headers` | any other auth scheme, for example `ApiKey` | one or more custom headers |
| `oauth` | Bearer challenge plus OAuth metadata | browser sign-in |

OAuth support covers protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414 or OpenID Connect discovery). The gateway uses authorization code + PKCE (`S256`), registers a client dynamically when the server advertises a registration endpoint (RFC 7591), persists tokens, refreshes expired tokens automatically, and completes the redirect on `/oauth/callback`. A server with no access token is marked **sign-in required** and skipped during auto-start.

Extra **Headers** are composed first for remote servers; auth headers win if both set the same name. Secret values may use `${VAR}` references, which expand from the gateway's environment at connect time.

## Transports

| Transport | Use it for | Fields |
| --- | --- | --- |
| `stdio` | Local processes: `npx`, `uvx`, Node scripts, binaries | `command`, `args`, `env`, `cwd` |
| `http` | Streamable HTTP MCP endpoints | `url`, `headers` |
| `sse` | Legacy HTTP+SSE MCP endpoints | `url`, `headers` |
| `auto` | Unknown or mixed servers (the default) | `url`, `headers` |

`auto` tries Streamable HTTP first and falls back to legacy SSE when the endpoint does not answer as a Streamable HTTP server. The resolved transport is shown in the dashboard and stored in the live server state.

## Dashboard

- **Overview** — the fleet topology, connected AI client count, and quick actions.
- **Server list** — live status, tool counts, sign-in state, and instant filtering. Press `/` to search.
- **Server view** — status, target, resolved transport, auth state, server info, and errors.
- **Tools** — parameter chips, expandable schemas, and a **Run** shortcut for every bridged tool.
- **Playground** — generate a JSON argument template from a schema and inspect text, images, structured content, or raw JSON.
- **Configuration** — stored JSON with secrets redacted, copy-to-clipboard, edit, sign in, connect/disconnect, and delete.
- **Connected AI clients** — a header badge counts live sessions. A toast appears on connect and disconnect; the dialog shows client name, version, transport, id, and tool calls.
- **Logs** — a live drawer with level filters, text filtering, pause, copy, and clear.

The page is a single self-contained HTML file with no external assets, fonts, or CDNs, served with a strict Content-Security-Policy.

## Admin tools

The gateway exposes nine MCP tools so the connected AI can manage the fleet without opening the dashboard:

```text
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

Example: ask the AI to call `gateway_add_server` with:

```json
{ "id": "fs", "transport": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
```

The next tool listing includes `fs__read_file`, `fs__write_file`, and so on.

## Configuration

Configuration lives at `~/.transmcp/config.json` and is written atomically whenever servers change. The file is created with mode `0600` because it can contain OAuth tokens and credentials. Set `TRANSMCP_DATA_DIR` to use another directory.

Server ids are 1–24 characters: lowercase letters, digits, `-`, and `_`, starting with a letter or digit. The id is also the tool prefix, so keep it short. `autoStart: false` keeps a server configured but disconnected at startup.

`${VAR}` references in `command`, `args`, `env` values, `cwd`, `url`, `headers`, and auth values expand from the gateway's environment. This keeps secrets out of `config.json` where practical.

<details>
<summary><strong>Full configuration example</strong></summary>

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

</details>

## CLI and environment

```text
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

<details>
<summary><strong>Endpoint reference</strong></summary>

```text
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

</details>

## Security

- The dashboard binds to `127.0.0.1` by default. Local mode has no authentication until you set `TRANSMCP_TOKEN`; if you bind it to a non-loopback address, set a token.
- Public hosting always enables token auth, even when `TRANSMCP_TOKEN` is unset. The generated one-time token is printed in the local and public links — treat that public URL as a password and stop the process when you are done.
- With a token configured, every `/api` route requires `Authorization: Bearer <token>` or `?token=<token>`. The dashboard asks for the token once and keeps it in `sessionStorage`.
- Manage the dashboard over a trusted network. It can spawn processes and configure arbitrary MCP servers, which is equivalent to local code execution by design. The temporary tunnel terminates TLS at localhost.run, so traffic passes through that third party; it is a convenience for short sessions, not a hardened public deployment.
- Prefer environment variables and `${VAR}` references over stored secrets. OAuth tokens and other credentials that are stored live in the config file, which is created with mode `0600`.
- The dashboard is served with a strict CSP (`default-src 'self'`, no external assets), `X-Frame-Options: DENY`, `nosniff`, and `no-referrer`.
- OAuth callbacks are authenticated by the one-time `state` value, not the dashboard token, because the browser arrives from the authorization server. The dashboard token is only echoed back after a successful, state-verified callback; error and unauthenticated callbacks never expose it. Pending sign-ins expire after 10 minutes.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Dashboard will not start | Another process is on port 4100. Stop it or run `TRANSMCP_PORT=4200 npm run dashboard`. |
| Hosted client cannot connect | Use the public `https://…/mcp` URL from Quick setup. `127.0.0.1` is not reachable from the cloud. |
| Client connects but sees no downstream tools | Check the server's status in the dashboard. It may need authentication or a reconnect. |
| OAuth sign-in fails | Retry from the dashboard, confirm the redirect URI and system clock, and check that the OAuth endpoints are reachable. |
| Tools missing after an edit | Press **Refresh** in the server view, or ask the AI to call `gateway_refresh_tools`. |

## Development

```bash
npm run build     # type-check, compile, copy the dashboard into dist/
npm test          # build + end-to-end test
npm run stress    # build + concurrent load / stress test
```

The end-to-end suite starts fixture MCP servers for every transport and auth mode and runs the real gateway over stdio. It covers admin tools, probing and auth detection, every auth flow, OAuth registration/PKCE/refresh, token persistence, secret redaction, the dashboard API, SSE logs, token auth, restart behavior, and public-hosting mode. It uses a temporary data directory and never touches `~/.transmcp`.

The stress suite runs 32 concurrent `/mcp` sessions over a 153-tool fixture, 200 dashboard API requests, ten SSE reconnects, and eight add/connect/remove cycles. It reports p50/p95/p99 latency and exits non-zero on any failed request. Load is configurable through `STRESS_SESSIONS`, `STRESS_CALLS`, `STRESS_API`, `STRESS_TOOLS`, `STRESS_CHURN`, and `STRESS_SSE`.

<details>
<summary><strong>Project structure</strong></summary>

```text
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

</details>

## Contributing

Issues and pull requests are welcome. Run `npm test` before opening a PR, keep changes focused, and open an issue first for new transports or auth flows. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full guide.

## License

Released under the [MIT License](LICENSE).
