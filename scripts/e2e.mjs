#!/usr/bin/env node
/**
 * End-to-end test for transmcp.
 *
 * Boots the real gateway as an MCP server over stdio (exactly like Claude
 * would), runs local fixture MCP servers for every transport/auth mode, and
 * exercises the dashboard HTTP API against the same process. A second
 * dashboard-only instance then checks bearer/query token auth and that OAuth
 * tokens and server config survive a restart.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");
const httpFixture = join(root, "scripts", "fixtures", "mcp-http-server.mjs");
const stdioFixture = join(root, "scripts", "fixtures", "stdio-server.mjs");
const fakeTunnel = join(root, "scripts", "fixtures", "fake-tunnel.mjs");

const ADMIN_TOOLS = [
  "gateway_list_servers",
  "gateway_add_server",
  "gateway_update_server",
  "gateway_remove_server",
  "gateway_connect",
  "gateway_disconnect",
  "gateway_list_tools",
  "gateway_call_tool",
  "gateway_refresh_tools",
];

let checks = 0;
const children = new Set();
let tempDir = "";
let mcpPid = null;

function assert(condition, message) {
  checks++;
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
  checks++;
  if (actual !== expected) {
    throw new Error(`assertion failed: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
}

function assertIncludes(haystack, needle, message) {
  checks++;
  if (!String(haystack).includes(needle)) {
    throw new Error(
      `assertion failed: ${message} (missing ${JSON.stringify(needle)} in ${JSON.stringify(String(haystack).slice(0, 900))})`,
    );
  }
}

function textOf(result) {
  const content = result && Array.isArray(result.content) ? result.content : [];
  return content
    .filter((part) => part && part.type === "text")
    .map((part) => String(part.text ?? ""))
    .join("\n");
}

function childEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...extra };
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitFor(label, timeoutMs, probe) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function fetchJson(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10000), ...options });
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { status: response.status, data, headers: response.headers };
}

async function api(base, path, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  return fetchJson(`${base}${path}`, { method: options.method || "GET", headers, body });
}

function dashboardUrlFrom(stderr) {
  return new Promise((resolveUrl, rejectUrl) => {
    let buffer = "";
    const timer = setTimeout(
      () => rejectUrl(new Error(`dashboard never logged its URL; stderr so far:\n${buffer}`)),
      20000,
    );
    const onData = (chunk) => {
      buffer += chunk.toString();
      const match = buffer.match(/listening at (http:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        stderr.off("data", onData);
        resolveUrl(match[1]);
      }
    };
    stderr.on("data", onData);
    stderr.on("end", () => {
      clearTimeout(timer);
      rejectUrl(new Error(`gateway stderr ended before the dashboard started:\n${buffer}`));
    });
  });
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }, 2000).unref();
}

function startFixture({ mode, transports, name, env = {} }) {
  const child = spawn(process.execPath, [httpFixture], {
    cwd: root,
    env: childEnv({
      FIXTURE_MODE: mode,
      FIXTURE_TRANSPORTS: transports,
      FIXTURE_NAME: name,
      PORT: "0",
      ...env,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.stderr.on("data", () => {
    /* drained; failures surface as an early exit or a failed probe */
  });

  return new Promise((resolveFixture, rejectFixture) => {
    let out = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killChild(child);
      rejectFixture(new Error(`fixture ${name} did not print its port`));
    }, 10000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      const line = out.split("\n")[0].trim();
      if (!line || done) return;
      try {
        const info = JSON.parse(line);
        done = true;
        clearTimeout(timer);
        resolveFixture({
          child,
          origin: info.origin,
          port: info.port,
          httpUrl: `${info.origin}/mcp`,
          sseUrl: `${info.origin}/sse`,
          state: async () => (await fetchJson(`${info.origin}/__test/state`)).data,
        });
      } catch {
        /* wait for a complete line */
      }
    });
    child.once("exit", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rejectFixture(new Error(`fixture ${name} exited early with code ${code}`));
    });
  });
}

function oauthAuthFromProbe(probe) {
  const auth = probe.auth || {};
  return {
    type: "oauth",
    oauth: {
      authorizationEndpoint: auth.authorizationEndpoint,
      tokenEndpoint: auth.tokenEndpoint,
      registrationEndpoint: auth.registrationEndpoint,
      issuer: auth.issuer,
      resource: auth.resource,
      scopes: auth.scopes,
      tokenEndpointAuthMethod: auth.tokenEndpointAuthMethod,
    },
  };
}

async function signIn(base, id) {
  const start = await api(base, `/api/servers/${encodeURIComponent(id)}/oauth/start`, { method: "POST" });
  assertEqual(start.status, 200, "OAuth start responds");
  assert(typeof start.data?.url === "string" && start.data.url.includes("response_type=code"), "OAuth start returns an authorization URL");
  assertIncludes(start.data?.redirectUri ?? "", "/oauth/callback", "OAuth start reports the redirect URI");

  const authorize = await fetch(start.data.url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  assertEqual(authorize.status, 302, "authorization endpoint redirects back");
  const callbackLocation = authorize.headers.get("location");
  assert(callbackLocation, "authorization endpoint sends a callback location");
  const callback = new URL(callbackLocation);
  assertIncludes(callback.pathname, "/oauth/callback", "authorization redirects to the dashboard callback");

  const done = await fetch(callback, { redirect: "manual", signal: AbortSignal.timeout(15000) });
  assertEqual(done.status, 302, "OAuth callback redirects to the dashboard");
  const finalLocation = new URL(done.headers.get("location"), base);
  assertEqual(finalLocation.searchParams.get("oauth"), "success", "OAuth callback reports success");
  assertEqual(finalLocation.searchParams.get("server"), id, "OAuth callback reports the server id");
  return { start, callback, finalLocation };
}

async function toolNames(client) {
  const listed = await client.listTools();
  return (listed.tools || []).map((tool) => tool.name);
}

async function call(client, name, args = {}) {
  return client.callTool({ name, arguments: args });
}

async function getServer(base, id) {
  const response = await api(base, `/api/servers/${encodeURIComponent(id)}`);
  return response;
}

async function phaseFixturesAndGateway() {
  console.log("• fixtures + MCP gateway + dashboard");

  const open = await startFixture({ mode: "open", transports: "http", name: "open-fixture" });
  const legacy = await startFixture({ mode: "bearer", transports: "sse", name: "legacy-sse-fixture" });
  const bearer = await startFixture({ mode: "bearer", transports: "http", name: "bearer-fixture" });
  const basic = await startFixture({ mode: "basic", transports: "http", name: "basic-fixture" });
  const headers = await startFixture({ mode: "headers", transports: "http", name: "headers-fixture" });
  const oauth = await startFixture({
    mode: "oauth",
    transports: "http",
    name: "oauth-fixture",
    env: { FIXTURE_TOKEN_TTL: "2" },
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: childEnv({
      TRANSMCP_DATA_DIR: tempDir,
      TRANSMCP_PORT: "0",
      TRANSMCP_HOST: "127.0.0.1",
    }),
    stderr: "pipe",
  });

  const client = new Client({ name: "transmcp-e2e", version: "0.0.1" }, { capabilities: {} });
  const stderr = transport.stderr;
  assert(stderr, "gateway stderr is piped");
  stderr.on("data", () => {
    /* drained; the URL waiter attaches separately */
  });

  const urlPromise = dashboardUrlFrom(stderr);
  await client.connect(transport);
  mcpPid = transport.pid ?? null;
  const base = await urlPromise;

  // --- admin surface ------------------------------------------------------
  assertIncludes(client.getServerVersion()?.name ?? "", "transmcp", "MCP server identifies itself");
  const initialNames = await toolNames(client);
  for (const admin of ADMIN_TOOLS) assert(initialNames.includes(admin), `tool list exposes ${admin}`);
  assertEqual(initialNames.filter((name) => name.startsWith("gateway_")).length, ADMIN_TOOLS.length, "exactly nine admin tools");

  const empty = await call(client, "gateway_list_servers");
  assertIncludes(textOf(empty), "No MCP servers are configured yet", "clean-slate server listing");
  const emptyServers = await api(base, "/api/servers");
  assertEqual(emptyServers.data?.servers?.length, 0, "dashboard starts with zero servers");

  // --- probe every fixture and auth mode ----------------------------------
  const probeOpen = await api(base, "/api/probe", { method: "POST", body: { url: open.httpUrl } });
  assertEqual(probeOpen.status, 200, "open probe responds");
  assertEqual(probeOpen.data?.connected, true, "open probe connects");
  assertEqual(probeOpen.data?.transport, "http", "open probe resolves Streamable HTTP");
  assertEqual(probeOpen.data?.requiresAuth, false, "open probe needs no auth");
  assertEqual(probeOpen.data?.tools?.length, 3, "open probe lists fixtures tools");

  const probeLegacyNoAuth = await api(base, "/api/probe", { method: "POST", body: { url: legacy.sseUrl } });
  assertEqual(probeLegacyNoAuth.data?.connected, false, "SSE auth probe does not connect without credentials");
  assertEqual(probeLegacyNoAuth.data?.requiresAuth, true, "SSE auth probe detects the challenge");
  assertEqual(probeLegacyNoAuth.data?.auth?.type, "bearer", "SSE auth probe detects bearer auth");

  const probeLegacy = await api(base, "/api/probe", {
    method: "POST",
    body: { url: legacy.sseUrl, auth: { type: "bearer", token: "fixture-token" } },
  });
  assertEqual(probeLegacy.data?.connected, true, "SSE auth probe connects with a token");
  assertEqual(probeLegacy.data?.transport, "sse", "SSE probe resolves the legacy transport");

  const probeBearer = await api(base, "/api/probe", { method: "POST", body: { url: bearer.httpUrl } });
  assertEqual(probeBearer.data?.auth?.type, "bearer", "bearer challenge is detected");
  assertIncludes(probeBearer.data?.hint ?? "", "token", "bearer hint mentions a token");

  const probeBearerWrong = await api(base, "/api/probe", {
    method: "POST",
    body: { url: bearer.httpUrl, auth: { type: "bearer", token: "wrong-token" } },
  });
  assertEqual(probeBearerWrong.data?.requiresAuth, true, "wrong bearer token is still auth-required");
  assertIncludes(probeBearerWrong.data?.error ?? "", "rejected", "wrong bearer token is reported as rejected");

  const probeBasic = await api(base, "/api/probe", { method: "POST", body: { url: basic.httpUrl } });
  assertEqual(probeBasic.data?.auth?.type, "basic", "Basic challenge is detected");
  assertIncludes(probeBasic.data?.hint ?? "", "password", "Basic hint mentions a password");

  const probeHeaders = await api(base, "/api/probe", { method: "POST", body: { url: headers.httpUrl } });
  assertEqual(probeHeaders.data?.auth?.type, "headers", "custom scheme is detected as headers");
  assertIncludes(probeHeaders.data?.auth?.scheme ?? "", "ApiKey", "custom auth scheme is reported");

  const probeOauth = await api(base, "/api/probe", { method: "POST", body: { url: oauth.httpUrl } });
  assertEqual(probeOauth.data?.requiresAuth, true, "OAuth probe requires auth");
  assertEqual(probeOauth.data?.auth?.type, "oauth", "OAuth challenge is detected as OAuth");
  assertIncludes(probeOauth.data?.auth?.authorizationEndpoint ?? "", "/oauth/authorize", "OAuth authorization endpoint discovered");
  assertIncludes(probeOauth.data?.auth?.tokenEndpoint ?? "", "/oauth/token", "OAuth token endpoint discovered");
  assertIncludes(probeOauth.data?.auth?.registrationEndpoint ?? "", "/oauth/register", "OAuth registration endpoint discovered");

  const probeInvalid = await api(base, "/api/probe", { method: "POST", body: { url: "not-a-url" } });
  assertEqual(probeInvalid.status, 200, "invalid URL probe still responds");
  assertEqual(probeInvalid.data?.ok, false, "invalid URL probe reports not ok");
  const probeMissing = await api(base, "/api/probe", { method: "POST", body: {} });
  assertEqual(probeMissing.status, 400, "probe without a URL is a 400");

  // --- add every server through the MCP admin tools -----------------------
  const added = [];
  async function add(args, expectedTarget) {
    const result = await call(client, "gateway_add_server", args);
    const text = textOf(result);
    assert(!result.isError, `add ${args.id} does not error`);
    assertIncludes(text, `Server "${args.id}" added`, `add reports ${args.id}`);
    assertIncludes(text, `status: ${expectedTarget}`, `add reports ${expectedTarget} for ${args.id}`);
    added.push(args.id);
    return text;
  }

  await add({ id: "open", name: "Open fixture", transport: "auto", url: open.httpUrl }, "connected");
  await add(
    {
      id: "legacy",
      name: "Legacy SSE fixture",
      transport: "auto",
      url: legacy.sseUrl,
      auth: { type: "bearer", token: "fixture-token" },
    },
    "connected",
  );
  await add(
    { id: "local", name: "Local stdio fixture", transport: "stdio", command: process.execPath, args: [stdioFixture] },
    "connected",
  );
  await add(
    { id: "bear", name: "Bearer fixture", transport: "http", url: bearer.httpUrl, auth: { type: "bearer", token: "fixture-token" } },
    "connected",
  );
  await add(
    {
      id: "basic",
      name: "Basic fixture",
      transport: "auto",
      url: basic.httpUrl,
      auth: { type: "basic", username: "demo", password: "secret" },
    },
    "connected",
  );
  await add(
    {
      id: "hdr",
      name: "Header fixture",
      transport: "http",
      url: headers.httpUrl,
      auth: { type: "headers", headers: { "X-Api-Key": "fixture-key" } },
    },
    "connected",
  );
  const oauthAddText = await add(
    {
      id: "oauth",
      name: "OAuth fixture",
      transport: "auto",
      url: oauth.httpUrl,
      auth: oauthAuthFromProbe(probeOauth.data),
    },
    "disconnected",
  );
  assertIncludes(oauthAddText, "OAuth", "OAuth add explains sign-in is needed");

  const namesAfterAdd = await toolNames(client);
  for (const name of ["open__echo", "legacy__echo", "local__echo", "bear__echo", "basic__echo", "hdr__echo"]) {
    assert(namesAfterAdd.includes(name), `bridged tool ${name} is live`);
  }
  assert(!namesAfterAdd.includes("oauth__echo"), "OAuth tools stay hidden until sign-in");

  const legacyState = await getServer(base, "legacy");
  assertEqual(legacyState.data?.server?.status, "connected", "legacy SSE server is connected");
  assertEqual(legacyState.data?.server?.transportResolved, "sse", "auto resolved to legacy SSE");
  assertEqual(legacyState.data?.server?.signInRequired, false, "bearer SSE is not treated as OAuth");

  const listText = textOf(await call(client, "gateway_list_servers"));
  assertIncludes(listText, "auto → sse", "server listing shows the resolved SSE transport");

  // --- bridged and admin tool calls ---------------------------------------
  assertEqual(textOf(await call(client, "open__echo", { message: "hello" })), "echo:hello", "namespaced tool round-trips");
  assertEqual(textOf(await call(client, "open__add", { a: 2, b: 5 })), "7", "typed arguments are bridged");
  assertEqual(textOf(await call(client, "local__echo", { message: "stdio" })), "stdio:stdio", "stdio tool round-trips");
  assertIncludes(textOf(await call(client, "legacy__whoami")), '"mode":"bearer"', "SSE auth reaches the fixture");
  assertIncludes(textOf(await call(client, "basic__whoami")), '"mode":"basic"', "Basic auth reaches the fixture");
  assertIncludes(textOf(await call(client, "hdr__whoami")), '"mode":"headers"', "custom headers reach the fixture");

  const viaAdmin = await call(client, "gateway_call_tool", {
    serverId: "open",
    tool: "open__echo",
    arguments: { message: "admin" },
  });
  assertEqual(textOf(viaAdmin), "echo:admin", "gateway_call_tool accepts a namespaced name");
  const viaAdminBare = await call(client, "gateway_call_tool", {
    serverId: "open",
    tool: "echo",
    arguments: { message: "bare" },
  });
  assertEqual(textOf(viaAdminBare), "echo:bare", "gateway_call_tool accepts an unprefixed name");

  const schemas = await call(client, "gateway_list_tools", { id: "open" });
  assertIncludes(textOf(schemas), "open__add", "per-server schema listing shows namespaced tool names");
  assertIncludes(textOf(schemas), "input:", "per-server schema listing includes input schemas");

  // --- OAuth sign-in ------------------------------------------------------
  const oauthSignedOut = await getServer(base, "oauth");
  assertEqual(oauthSignedOut.data?.server?.status, "disconnected", "OAuth server waits disconnected");
  assertEqual(oauthSignedOut.data?.server?.signInRequired, true, "OAuth server reports sign-in required");
  assertEqual(oauthSignedOut.data?.server?.signedIn, false, "OAuth server reports signed out");
  assertEqual(oauthSignedOut.data?.server?.config?.auth?.oauth?.accessToken, undefined, "public config hides the access token");
  assertEqual(oauthSignedOut.data?.server?.config?.auth?.clientSecret, undefined, "public config hides the client secret");

  const signInRefused = await call(client, "gateway_connect", { id: "oauth" });
  assertEqual(signInRefused.isError, true, "gateway_connect refuses OAuth before sign-in");
  assertIncludes(textOf(signInRefused), "requires OAuth sign-in", "OAuth connect error explains sign-in");

  const oauthStartOnOpen = await api(base, "/api/servers/open/oauth/start", { method: "POST" });
  assertEqual(oauthStartOnOpen.status, 400, "OAuth start on a non-OAuth server is a 400");

  const callbackMissing = await fetch(`${base}/oauth/callback`, { redirect: "manual" });
  assertEqual(callbackMissing.status, 302, "callback without code redirects");
  assertIncludes(callbackMissing.headers.get("location") ?? "", "oauth=error", "callback without code reports an error");

  const oauthBefore = await oauth.state();
  const { callback } = await signIn(base, "oauth");
  assertIncludes(callback.searchParams.get("code") ?? "", "code-", "authorization code is present on the callback");

  const oauthSignedIn = await getServer(base, "oauth");
  assertEqual(oauthSignedIn.data?.server?.status, "connected", "OAuth server connects after sign-in");
  assertEqual(oauthSignedIn.data?.server?.signedIn, true, "OAuth server reports signed in");
  assertEqual(oauthSignedIn.data?.server?.signInRequired, false, "OAuth server no longer needs sign-in");
  assertEqual(oauthSignedIn.data?.server?.toolCount, 3, "OAuth tools are exposed after sign-in");
  assertEqual(oauthSignedIn.data?.server?.config?.auth?.oauth?.accessToken, undefined, "signed-in public config still hides tokens");
  assertIncludes(textOf(await call(client, "oauth__echo", { message: "authorized" })), "echo:authorized", "OAuth-bridged tools are callable");

  const oauthAfter = await oauth.state();
  assert(oauthAfter.refreshes > oauthBefore.refreshes, "expiring token is refreshed before connecting");
  assert(oauthAfter.accessTokensIssued >= 2, "fixture issued initial and refreshed tokens");

  const configFile = join(tempDir, "config.json");
  const saved = JSON.parse(readFileSync(configFile, "utf8"));
  const savedOauth = saved.servers.find((server) => server.id === "oauth");
  assert(typeof savedOauth?.auth?.oauth?.accessToken === "string", "access token is persisted");
  assert(typeof savedOauth?.auth?.oauth?.refreshToken === "string", "refresh token is persisted");
  assert(typeof savedOauth?.auth?.oauth?.clientId === "string", "OAuth client registration is persisted");
  if (process.platform === "win32") {
    // Windows filesystems do not expose POSIX permission bits; chmod only maps
    // to the read-only attribute. Assert the file was written instead.
    assert(statSync(configFile).size > 0, "config file is written");
  } else {
    assertEqual(statSync(configFile).mode & 0o777, 0o600, "config file is mode 0600");
  }

  const oauthText = textOf(await call(client, "gateway_list_servers"));
  assertIncludes(oauthText, "signed in", "server listing shows the OAuth server is signed in");

  const refreshBefore = (await oauth.state()).refreshes;
  const disconnectedOauth = await api(base, "/api/servers/oauth/disconnect", { method: "POST" });
  assertEqual(disconnectedOauth.data?.server?.status, "disconnected", "OAuth server disconnects");
  const reconnectedOauth = await api(base, "/api/servers/oauth/connect", { method: "POST" });
  assertEqual(reconnectedOauth.status, 200, "OAuth server reconnects");
  assertEqual(reconnectedOauth.data?.server?.status, "connected", "OAuth reconnect lands connected");
  const refreshAfter = (await oauth.state()).refreshes;
  assert(refreshAfter > refreshBefore, "reconnect refreshes an expiring access token");

  // --- dashboard API ------------------------------------------------------
  const home = await fetch(`${base}/`);
  assertEqual(home.status, 200, "dashboard HTML is served");
  assertIncludes(home.headers.get("content-security-policy") ?? "", "default-src 'self'", "dashboard sends a CSP");
  const html = await home.text();
  assertIncludes(html, "transmcp", "dashboard HTML is the real page");
  for (const marker of ["srvProbeBtn", "srvAuthType", "srvOAuthAuthorize", "srvAuthSection", "clientsBtn", "Sign in"]) {
    assertIncludes(html, marker, `dashboard includes the URL-first wiring: ${marker}`);
  }
  for (const marker of ["dashboardNav", "crumbHome", "sideBrandHome", "mobileBrandHome"]) {
    assertIncludes(html, marker, `dashboard exposes a route-home control: ${marker}`);
  }
  assertIncludes(html, "ready for any MCP client", "dashboard advertises every MCP client");
  assertIncludes(html, "ChatGPT", "dashboard mentions ChatGPT");
  assertIncludes(html, "Transmcp", "dashboard uses the Transmcp brand");
  assert(!html.includes("ready for claude.ai"), "dashboard no longer claims Claude-only readiness");
  assert(!/anythingmcp/i.test(html), "dashboard carries no pre-rename branding");
  assertIncludes(html, '<span id="srvProbeLabel">Test</span>', "dashboard labels the probe button");
  assert(!html.includes("Try the demo"), "dashboard has no demo callout");
  assert(!html.includes("emptyDemo"), "dashboard has no demo button");
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert(scriptMatch, "dashboard contains an inline script");
  new Function(scriptMatch[1]);
  checks++;

  // --- connected AI client tracking --------------------------------------
  const clientsStdio = await fetchJson(`${base}/api/clients`);
  assertEqual(clientsStdio.status, 200, "clients endpoint responds");
  assertEqual(clientsStdio.data?.clients?.length, 1, "stdio AI client is tracked");
  const stdioClient = clientsStdio.data?.clients?.[0];
  assertEqual(stdioClient?.name, "transmcp-e2e", "stdio client name is tracked");
  assertEqual(stdioClient?.transport, "stdio", "stdio client transport is tracked");
  assert(
    (clientsStdio.data?.events ?? []).some((event) => event.type === "connected"),
    "stdio connect event is recorded",
  );

  const initResponse = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "Claude Desktop", version: "1.2.3" },
      },
    }),
  });
  assertEqual(initResponse.status, 200, "HTTP /mcp accepts initialize");
  const httpSession = initResponse.headers.get("mcp-session-id");
  assert(Boolean(httpSession), "HTTP /mcp issues a session id");
  await initResponse.text();

  const clientsHttp = await waitFor("tracked HTTP client", 3000, async () => {
    const data = await fetchJson(`${base}/api/clients`);
    return data.data?.clients?.length === 2 ? data.data : undefined;
  });
  const httpClient = (clientsHttp.clients ?? []).find((entry) => entry.transport === "http");
  assertEqual(httpClient?.name, "Claude Desktop", "HTTP client name is tracked");
  assertEqual(httpClient?.version, "1.2.3", "HTTP client version is tracked");
  assertEqual(httpClient?.sessionId, httpSession, "HTTP client session id is tracked");

  if (httpSession) {
    const deleted = await fetch(`${base}/mcp`, { method: "DELETE", headers: { "mcp-session-id": httpSession } });
    assertEqual(deleted.status, 200, "HTTP MCP session can be closed");
  }
  const clientsClosed = await waitFor("HTTP client disconnect", 3000, async () => {
    const data = await fetchJson(`${base}/api/clients`);
    return data.data?.clients?.length === 1 ? data.data : undefined;
  });
  assert(
    (clientsClosed.events ?? []).some((event) => event.type === "disconnected"),
    "HTTP disconnect event is recorded",
  );

  const health = await fetchJson(`${base}/healthz`);
  assertEqual(health.status, 200, "healthz responds");
  assertEqual(health.data?.ok, true, "healthz reports ok");
  assertEqual(health.data?.servers, 7, "healthz counts every server");

  const self = await fetchJson(`${base}/api/self`);
  assertEqual(self.status, 200, "self endpoint responds");
  assertEqual(self.data?.name, "transmcp", "self reports the app name");
  assertEqual(self.data?.dashboardOnly, false, "self reports stdio bridge mode");
  assertEqual(self.data?.demo, undefined, "self no longer carries a demo config");
  assert(self.data?.claude?.config?.mcpServers?.transmcp, "self includes a Claude config snippet");
  assertIncludes(self.data?.oauth?.redirectUri ?? "", "/oauth/callback", "self includes the OAuth redirect URI");

  const servers = await api(base, "/api/servers");
  assertEqual(servers.data?.servers?.length, 7, "dashboard lists all seven servers");
  const openState = servers.data.servers.find((server) => server.config.id === "open");
  assertEqual(openState?.config?.name, "Open fixture", "server state carries the name");
  assertEqual(openState?.toolCount, 3, "server state carries the tool count");

  const single = await getServer(base, "open");
  assertEqual(single.status, 200, "single server endpoint responds");
  assertEqual(single.data?.server?.config?.name, "Open fixture", "single server returns the stored config");
  const missing = await getServer(base, "nope");
  assertEqual(missing.status, 404, "unknown server is a 404");

  const duplicate = await api(base, "/api/servers", {
    method: "POST",
    body: { id: "open", transport: "stdio", command: process.execPath, args: [stdioFixture] },
  });
  assertEqual(duplicate.status, 409, "duplicate id is rejected with 409");
  assertIncludes(duplicate.data?.error ?? "", "already exists", "duplicate error explains the conflict");

  const invalid = await api(base, "/api/servers", {
    method: "POST",
    body: { id: "Bad Id", transport: "stdio", command: "node" },
  });
  assertEqual(invalid.status, 400, "invalid config is rejected with 400");

  const badConfig = await api(base, "/api/servers", {
    method: "POST",
    body: {
      id: "bad",
      transport: "http",
      url: bearer.httpUrl,
      auth: { type: "bearer", token: "wrong-token" },
      autoStart: false,
    },
  });
  assertEqual(badConfig.status, 201, "bad credential server is stored");
  assertEqual(badConfig.data?.server?.status, "disconnected", "autoStart false leaves the bad server disconnected");
  const badConnect = await api(base, "/api/servers/bad/connect", { method: "POST" });
  assertEqual(badConnect.status, 502, "connect failure is a 502");
  assertIncludes(badConnect.data?.error ?? "", "unauthorized", "connect failure reports the HTTP rejection");
  const badRemoved = await api(base, "/api/servers/bad", { method: "DELETE" });
  assertEqual(badRemoved.status, 200, "failing server can be removed");
  assertEqual(badRemoved.data?.id, "bad", "delete reports the removed id");

  const probeExisting = await api(base, "/api/probe", { method: "POST", body: { id: "bear" } });
  assertEqual(probeExisting.status, 200, "probe by id responds");
  assertEqual(probeExisting.data?.connected, true, "probe by id reuses stored auth");
  const probeExistingSparse = await api(base, "/api/probe", {
    method: "POST",
    body: { id: "bear", auth: { type: "bearer" } },
  });
  assertEqual(probeExistingSparse.data?.connected, true, "sparse probe auth keeps the stored token");
  const probeUnknownId = await api(base, "/api/probe", { method: "POST", body: { id: "nope" } });
  assertEqual(probeUnknownId.status, 404, "probe with an unknown id is a 404");

  const patched = await api(base, "/api/servers/bear", {
    method: "PATCH",
    body: { name: "Bearer renamed", timeoutMs: 45000, auth: { type: "bearer" } },
  });
  assertEqual(patched.status, 200, "patch responds");
  assertEqual(patched.data?.server?.config?.name, "Bearer renamed", "patch stores the new name");
  assertEqual(patched.data?.server?.status, "connected", "patch reconnects when autoStart is on");
  assertEqual(patched.data?.server?.config?.auth?.token, undefined, "public config hides the bearer token");
  assertEqual(patched.data?.server?.secretSet?.token, true, "secretSet reports the stored bearer token");
  assertEqual(textOf(await call(client, "bear__echo", { message: "still" })), "echo:still", "patch preserved the bearer token");

  const stored = JSON.parse(readFileSync(configFile, "utf8"));
  const savedBear = stored.servers.find((server) => server.id === "bear");
  assertEqual(savedBear?.auth?.token, "fixture-token", "patch kept the stored bearer token on disk");

  const toolsApi = await api(base, "/api/servers/open/tools");
  assertEqual(toolsApi.status, 200, "tools endpoint responds");
  assertEqual(toolsApi.data?.tools?.length, 3, "tools endpoint returns every tool");

  const disconnected = await api(base, "/api/servers/open/disconnect", { method: "POST" });
  assertEqual(disconnected.data?.server?.status, "disconnected", "disconnect updates status");
  assertEqual(disconnected.data?.server?.toolCount, 0, "disconnect clears the tool list");
  const refreshDown = await api(base, "/api/servers/open/refresh", { method: "POST" });
  assertEqual(refreshDown.status, 409, "refreshing a disconnected server is a 409");
  const reconnected = await api(base, "/api/servers/open/connect", { method: "POST" });
  assertEqual(reconnected.data?.server?.status, "connected", "connect restores the connection");
  assertEqual(reconnected.data?.server?.toolCount, 3, "connect restores the tool list");
  const refreshedApi = await api(base, "/api/servers/open/refresh", { method: "POST" });
  assertEqual(refreshedApi.status, 200, "refresh responds");
  assertEqual(refreshedApi.data?.server?.toolCount, 3, "refresh keeps all tools");

  const called = await api(base, "/api/servers/open/call", {
    method: "POST",
    body: { tool: "echo", arguments: { message: "from dashboard" } },
  });
  assertEqual(called.status, 200, "call endpoint responds");
  assertEqual(textOf(called.data?.result), "echo:from dashboard", "call endpoint bridges to the fixture");
  assert(typeof called.data?.elapsedMs === "number", "call endpoint reports elapsed time");
  const callNoTool = await api(base, "/api/servers/open/call", { method: "POST", body: {} });
  assertEqual(callNoTool.status, 400, "call without a tool is a 400");

  const refreshed = await call(client, "gateway_refresh_tools");
  assertIncludes(textOf(refreshed), "bear: 3 tools", "refresh_tools reports downstream counts");

  const updated = await call(client, "gateway_update_server", {
    id: "bear",
    name: "Bearer renamed by MCP",
    auth: { type: "bearer" },
  });
  assertIncludes(textOf(updated), "status: connected", "update reconnects the bearer server");
  assertEqual(textOf(await call(client, "bear__echo", { message: "mcp" })), "echo:mcp", "update preserved the bearer token");

  const logs = await fetchJson(`${base}/api/logs?limit=100`);
  assertEqual(logs.status, 200, "logs endpoint responds");
  assert(Array.isArray(logs.data?.logs) && logs.data.logs.length > 0, "logs endpoint returns entries");
  const logEntry = logs.data.logs[0];
  assert(
    typeof logEntry.seq === "number" &&
      typeof logEntry.time === "string" &&
      typeof logEntry.level === "string" &&
      typeof logEntry.source === "string" &&
      typeof logEntry.message === "string",
    "log entries have the expected shape",
  );

  const unknownApi = await fetchJson(`${base}/api/nope`);
  assertEqual(unknownApi.status, 404, "unknown API route is a 404");

  const controller = new AbortController();
  const sse = await fetch(`${base}/api/events`, { signal: controller.signal });
  assertEqual(sse.status, 200, "SSE endpoint accepts the connection");
  assertIncludes(sse.headers.get("content-type") ?? "", "text/event-stream", "SSE content type");
  const reader = sse.body.getReader();
  let sseText = "";
  const sseDeadline = Date.now() + 5000;
  while (!sseText.includes("event: hello") && Date.now() < sseDeadline) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += new TextDecoder().decode(value);
  }
  controller.abort();
  assertIncludes(sseText, "event: hello", "SSE stream emits a hello event");

  // --- remove through MCP; tools disappear -------------------------------
  const removed = await call(client, "gateway_remove_server", { id: "open" });
  assertIncludes(textOf(removed), 'Server "open" removed', "remove_server reports success");
  const afterRemove = await toolNames(client);
  assert(!afterRemove.some((name) => name.startsWith("open__")), "bridged tools disappear after removal");
  const remaining = await api(base, "/api/servers");
  assertEqual(remaining.data?.servers?.length, 6, "six servers remain after removal");
  const unknownTool = await call(client, "open__echo", { message: "gone" });
  assertEqual(unknownTool.isError, true, "calling a removed tool reports an error");
  assertIncludes(textOf(unknownTool), "Unknown tool", "unknown-tool error explains itself");
  const unknownAdmin = await call(client, "gateway_nope");
  assertEqual(unknownAdmin.isError, true, "unknown admin tool is an error");

  const finalStored = JSON.parse(readFileSync(configFile, "utf8"));
  assertEqual(finalStored.servers.length, 6, "config persists the six remaining servers");
  assert(!finalStored.servers.some((server) => server.id === "open"), "removed server is gone from disk");

  await client.close();
  await sleep(400);
  mcpPid = null;
  console.log("  ✓ fixtures + gateway + dashboard phase passed");
  return { base, fixtures: { legacy, oauth, bearer } };
}

async function phaseRestartAndTokenAuth(expectedOauthFixture) {
  console.log("• restart + dashboard token auth");

  const token = "e2e-secret-token";
  const child = spawn(process.execPath, [entry, "--dashboard-only"], {
    cwd: root,
    env: childEnv({
      TRANSMCP_DATA_DIR: tempDir,
      TRANSMCP_PORT: "0",
      TRANSMCP_HOST: "127.0.0.1",
      TRANSMCP_TOKEN: token,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.stderr.on("data", () => {
    /* drained */
  });

  const url = await dashboardUrlFrom(child.stderr);

  const denied = await fetchJson(`${url}/api/servers`);
  assertEqual(denied.status, 401, "API without a token is rejected");
  assertIncludes(denied.data?.error ?? "", "token", "rejection mentions the token");

  const query = await fetchJson(`${url}/api/servers?token=${encodeURIComponent(token)}`);
  assertEqual(query.status, 200, "query token is accepted");
  assertEqual(query.data?.servers?.length, 6, "restart loads every persisted server");

  const bearer = await fetchJson(`${url}/api/servers`, { headers: { Authorization: `Bearer ${token}` } });
  assertEqual(bearer.status, 200, "bearer token is accepted");
  const wrong = await fetchJson(`${url}/api/servers`, { headers: { Authorization: "Bearer wrong-token" } });
  assertEqual(wrong.status, 401, "wrong bearer token is rejected");

  const page = await fetch(`${url}/`);
  assertEqual(page.status, 200, "the HTML page stays reachable for the token gate");

  const self = await fetchJson(`${url}/api/self`, { headers: { Authorization: `Bearer ${token}` } });
  assertEqual(self.status, 200, "self requires and accepts the token");
  assertEqual(self.data?.dashboardOnly, true, "restart runs in dashboard-only mode");
  assertEqual(self.data?.authRequired, true, "self reports that auth is required");
  assertEqual(self.data?.hosting, "local", "default startup is local-only");
  assertEqual(self.data?.publicUrl, undefined, "local startup has no public URL");

  const callback = await fetch(`${url}/oauth/callback?error=access_denied`, { redirect: "manual" });
  assertEqual(callback.status, 302, "OAuth error callback redirects");
  const callbackLocation = new URL(callback.headers.get("location"));
  assertEqual(callbackLocation.searchParams.get("oauth"), "error", "OAuth callback preserves the error");
  assertEqual(callbackLocation.searchParams.get("token"), null, "an unauthenticated callback never exposes the dashboard token");

  const missingCallback = await fetch(`${url}/oauth/callback`, { redirect: "manual" });
  assertEqual(missingCallback.status, 302, "bare OAuth callback redirects");
  const missingLocation = new URL(missingCallback.headers.get("location"));
  assertEqual(missingLocation.searchParams.get("token"), null, "a bare callback never exposes the dashboard token");

  const tokenAuthorized = { headers: { Authorization: `Bearer ${token}` } };
  const oauth = await waitFor("persisted OAuth server to reconnect", 20000, async () => {
    const response = await fetchJson(`${url}/api/servers/oauth`, tokenAuthorized);
    return response.data?.server?.status === "connected" ? response.data.server : undefined;
  });
  assertEqual(oauth.signedIn, true, "OAuth tokens survive a restart");
  assertEqual(oauth.signInRequired, false, "persisted OAuth server needs no new sign-in");
  assertEqual(oauth.toolCount, 3, "OAuth tools reconnect after restart");
  assertEqual(oauth.config?.auth?.oauth?.accessToken, undefined, "restart still hides access tokens");

  const persistedState = await expectedOauthFixture.state();
  assert(persistedState.validAccessTokens >= 1, "OAuth fixture still holds a valid access token");

  const missing = await fetchJson(`${url}/api/servers/open`, tokenAuthorized);
  assertEqual(missing.status, 404, "removed server stays removed after restart");

  const local = await waitFor("persisted stdio server to reconnect", 20000, async () => {
    const response = await fetchJson(`${url}/api/servers/local`, tokenAuthorized);
    return response.data?.server?.status === "connected" ? response.data.server : undefined;
  });
  assertEqual(local.toolCount, 2, "stdio tools reconnect after restart");

  child.kill("SIGTERM");
  children.delete(child);
  await new Promise((done) => {
    if (child.exitCode !== null) return done();
    child.once("exit", done);
    setTimeout(() => {
      killChild(child);
      done();
    }, 5000).unref();
  });

  console.log("  ✓ restart + token auth phase passed");
}

async function phasePublicTunnelHosting() {
  console.log("• temporary public hosting");

  const dir = mkdtempSync(join(tmpdir(), "transmcp-tunnel-e2e-"));
  const fakeUrl = "https://transmcp-e2e.lhr.life";
  const pidFile = join(dir, "fake-tunnel.pid");
  const child = spawn(process.execPath, [entry, "--dashboard-only", "--tunnel"], {
    cwd: root,
    env: childEnv({
      TRANSMCP_DATA_DIR: dir,
      TRANSMCP_PORT: "0",
      TRANSMCP_HOST: "127.0.0.1",
      TRANSMCP_TOKEN: "",
      TRANSMCP_TUNNEL_COMMAND: JSON.stringify([process.execPath, fakeTunnel]),
      TRANSMCP_TUNNEL_VERIFY: "0",
      FAKE_TUNNEL_URL: fakeUrl,
      FAKE_TUNNEL_PID_FILE: pidFile,
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  try {
    const localUrl = await dashboardUrlFrom(child.stderr);
    const publicLink = await waitFor("public tunnel URL", 15000, () => {
      const match = stderr.match(/public dashboard: (https:\/\/[^\s]+)/);
      return match ? match[1] : undefined;
    });

    const link = new URL(publicLink);
    assertEqual(link.origin, fakeUrl, "tunnel advertises the localhost.run URL");
    const dashboardToken = link.searchParams.get("token") || "";
    assert(dashboardToken.length >= 20, "public hosting generates a strong one-time token");
    assertIncludes(publicLink, `token=${encodeURIComponent(dashboardToken)}`, "public link carries the generated token");
    assert(!localUrl.includes("token="), "the listening URL is logged without the token");

    const denied = await fetchJson(`${localUrl}/api/self`);
    assertEqual(denied.status, 401, "public hosting protects the API even without TRANSMCP_TOKEN");

    const auth = { headers: { Authorization: `Bearer ${dashboardToken}` } };
    const self = await fetchJson(`${localUrl}/api/self`, auth);
    assertEqual(self.status, 200, "the generated tunnel token authenticates");
    assertEqual(self.data?.hosting, "public", "self reports public hosting");
    assertEqual(self.data?.dashboardUrl, fakeUrl, "self advertises the public URL");
    assertEqual(self.data?.publicUrl, fakeUrl, "self includes the public URL");
    assertEqual(self.data?.localUrl, localUrl, "self keeps the local URL");
    assertEqual(self.data?.authRequired, true, "self reports token auth in public mode");
    assertEqual(self.data?.oauth.redirectUri, `${fakeUrl}/oauth/callback`, "OAuth redirect uses the public origin");

    const page = await fetch(`${localUrl}/`);
    assertEqual(page.status, 200, "the token gate still loads locally");

    const pid = await waitFor("fake tunnel pid file", 5000, () => {
      try {
        const value = Number(readFileSync(pidFile, "utf8"));
        return Number.isInteger(value) && value > 0 ? value : undefined;
      } catch {
        return undefined;
      }
    });
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    assert(alive, "the tunnel process is running");

    const exited = new Promise((done) => child.once("exit", done));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(6000)]);
    const gatewayStopped = await waitFor(
      "gateway to exit",
      6000,
      () => child.exitCode !== null || child.signalCode !== null,
    );
    assert(gatewayStopped, "gateway exits cleanly from public mode");

    const tunnelStopped = await waitFor("the tunnel process to exit during shutdown", 6000, () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    assert(tunnelStopped, "shutdown stops the tunnel process");

    console.log("  ✓ temporary public hosting phase passed");
  } finally {
    killChild(child);
    children.delete(child);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function cleanup() {
  if (mcpPid !== null) {
    try {
      process.kill(mcpPid, "SIGTERM");
    } catch {
      /* already gone */
    }
    mcpPid = null;
  }
  for (const child of children) killChild(child);
  children.clear();
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

const started = Date.now();
console.log("transmcp end-to-end test");
tempDir = mkdtempSync(join(tmpdir(), "transmcp-e2e-"));

try {
  if (!readFileSync(entry, "utf8")) throw new Error("gateway build is missing");

  const { extractTunnelUrl } = await import(pathToFileURL(join(root, "dist", "tunnel.js")).href);
  const banner =
    "read more at https://admin.localhost.run/ or https://localhost.run/docs\n" +
    "d1cc3f5fa79c73.app.lhr.life tunneled with tls termination, https://d1cc3f5fa79c73.app.lhr.life\n";
  assertEqual(
    extractTunnelUrl(banner),
    "https://d1cc3f5fa79c73.app.lhr.life",
    "tunnel URL parser prefers the real lhr.life address over admin links",
  );

  const { fixtures } = await phaseFixturesAndGateway();
  await phaseRestartAndTokenAuth(fixtures.oauth);
  await phasePublicTunnelHosting();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n✓ ${checks} checks passed in ${seconds}s`);
} catch (error) {
  console.error(`\n✗ ${error instanceof Error ? error.stack || error.message : String(error)}`);
  cleanup();
  process.exit(1);
} finally {
  cleanup();
}
