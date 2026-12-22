# Contributing to Transmcp

Thanks for taking the time to contribute. This guide covers the local setup, the checks a change needs to pass, and what to expect from review.

## Ways to contribute

- **Bug reports** — include the version (`transmcp --version`), OS, Node version, the transport and auth type of the downstream server, and the relevant log lines from the dashboard's **Logs** drawer.
- **Feature requests** — describe the problem first, then the proposed behaviour. New transports and auth flows are worth an issue before any code.
- **Documentation** — fixes to the README, clearer error messages, and troubleshooting entries are all useful.
- **Code** — bug fixes, dashboard improvements, new tests, and support for additional MCP transports or auth schemes.

## Development setup

Transmcp requires Node.js 20 or newer. There are no native dependencies.

```bash
git clone https://github.com/x0root/Transmcp.git
cd Transmcp
npm install
npm run build
npm run dashboard
```

`npm run dashboard` starts the dashboard only, on <http://127.0.0.1:4100>. Point it at a scratch config directory while you develop so your real configuration is untouched:

```bash
TRANSMCP_DATA_DIR=./.dev-data npm run dashboard
```

On PowerShell:

```powershell
$env:TRANSMCP_DATA_DIR = "./.dev-data"; npm run dashboard
```

## Project layout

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
  web/
    index.html    self-contained dashboard (no external assets or CDNs)
scripts/
  e2e.mjs         end-to-end test suite
  stress.mjs      concurrent load / stress test
  fixtures/       MCP and tunnel fixtures
```

`stdout` is reserved for the MCP stdio protocol. All logging goes to `stderr`, so never add `console.log` to code that runs while the gateway is serving a stdio client.

## Checks before opening a pull request

```bash
npm test          # build + end-to-end suite
npm run stress    # build + concurrent load test
```

`npm test` is required for every change. Run `npm run stress` as well when you touch session handling, the manager, the HTTP transport, SSE, or anything on the request path.

Both suites are self-contained: they start their own fixture servers, use a temporary data directory, and never touch `~/.transmcp`.

## Adding tests

The end-to-end suite in `scripts/e2e.mjs` runs the real gateway over stdio against fixture servers in `scripts/fixtures/`. Fixtures already cover open, bearer, basic, custom-header, OAuth, SSE-only, and stdio servers, plus a fake localhost.run process for public-hosting tests.

When you add behaviour, add a check for it:

- new endpoint or status code → assert the response in the API phase;
- new auth or transport handling → extend the relevant fixture and the flow that uses it;
- new admin tool → cover both the tool call and the resulting tool list;
- dashboard change → keep the page self-contained and verify it under the strict CSP.

Keep new checks deterministic. Do not depend on the network, on wall-clock timing, or on state left behind by another phase.

## Code guidelines

- TypeScript is compiled in strict mode. Avoid `any` where a real type is practical.
- Follow the existing structure and naming rather than introducing a new pattern for one module.
- Keep the dashboard a single self-contained HTML file: no external fonts, scripts, styles, or CDNs.
- Prefer the standard library and the dependencies already present. Open an issue before adding a runtime dependency.
- Treat stored credentials carefully: redact secrets in API responses and logs, and use `${VAR}` expansion rather than persisting plaintext where possible.
- Keep diffs focused. Unrelated refactors make review slower and are better as a separate pull request.

## Commits and pull requests

- Write commit messages in the imperative mood, for example `fix: refresh tokens before expiry skew` or `docs: clarify hosted client setup`.
- One logical change per pull request. Describe what changed, why, and how you verified it.
- Link the issue the change addresses when there is one.
- Expect review comments about tests and edge cases. Small, well-tested pull requests merge fastest.

## Reporting security issues

Please do not open a public issue for a vulnerability. Report it privately to the maintainer through GitHub's security advisory feature on the repository (**Security → Report a vulnerability**), including reproduction steps and the affected version.

Remember that the dashboard can spawn processes and configure arbitrary MCP servers. That is intentional, and it is why the gateway binds to `127.0.0.1` by default. Changes that weaken that boundary need a clear justification.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
