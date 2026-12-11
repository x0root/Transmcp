#!/usr/bin/env node
/**
 * Test fixture: an MCP server over Streamable HTTP and/or legacy SSE.
 *
 * Environment:
 *   FIXTURE_MODE        open | bearer | basic | headers | oauth  (default: open)
 *   FIXTURE_TRANSPORTS  http | sse | both                       (default: http)
 *   FIXTURE_TOKEN_TTL   access-token lifetime in seconds        (default: 3600)
 *   FIXTURE_NAME        MCP server name                         (default: fixture)
 *   PORT                listen port (default: 0 -> ephemeral)
 *
 * Prints one JSON line on stdout: {"port":<n>,"origin":"http://127.0.0.1:<n>"}
 */
import { createHash, randomUUID } from "node:crypto";
import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";

const MODE = process.env.FIXTURE_MODE || "open";
const TRANSPORTS = process.env.FIXTURE_TRANSPORTS || "http";
const TOKEN_TTL = Number(process.env.FIXTURE_TOKEN_TTL || "3600");
const SERVER_NAME = process.env.FIXTURE_NAME || `fixture-${MODE}-${TRANSPORTS}`;
const PORT = Number(process.env.PORT || "0");

const validAccessTokens = new Set();
const validRefreshTokens = new Set();
const pendingCodes = new Map();
const clients = new Map();
const sseSessions = new Map();
const stats = {
  mode: MODE,
  transports: TRANSPORTS,
  registrations: 0,
  authorizations: 0,
  tokenRequests: 0,
  refreshes: 0,
  accessTokensIssued: 0,
};

function nowBase(req) {
  return `http://${req.headers.host}`;
}

function challengeFor(req) {
  const base = nowBase(req);
  if (MODE === "oauth") {
    return `Bearer realm="fixture", resource_metadata="${base}/.well-known/oauth-protected-resource"`;
  }
  if (MODE === "bearer") return 'Bearer realm="fixture", scope="mcp:read"';
  if (MODE === "basic") return 'Basic realm="fixture"';
  if (MODE === "headers") return 'ApiKey realm="fixture"';
  return "";
}

function isAuthorized(req) {
  if (MODE === "open") return true;
  const auth = req.headers.authorization || "";
  if (MODE === "bearer") return auth === "Bearer fixture-token";
  if (MODE === "oauth") return auth.startsWith("Bearer ") && validAccessTokens.has(auth.slice(7));
  if (MODE === "basic") {
    const expected = `Basic ${Buffer.from("demo:secret", "utf8").toString("base64")}`;
    return auth === expected;
  }
  if (MODE === "headers") return req.headers["x-api-key"] === "fixture-key";
  return false;
}

function unauthorized(req, res) {
  const challenge = challengeFor(req);
  res.writeHead(401, {
    "Content-Type": "application/json",
    ...(challenge ? { "WWW-Authenticate": challenge } : {}),
  });
  res.end(JSON.stringify({ error: "unauthorized", mode: MODE }));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function issueTokens(scope) {
  const accessToken = `access-${randomUUID()}`;
  const refreshToken = `refresh-${randomUUID()}`;
  validAccessTokens.add(accessToken);
  validRefreshTokens.add(refreshToken);
  stats.accessTokensIssued += 1;
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: TOKEN_TTL,
    scope: scope || "mcp:read",
  };
}

function makeServer() {
  const server = new McpServer({ name: SERVER_NAME, version: "1.0.0" });

  server.registerTool(
    "echo",
    {
      description: "Echo a message back.",
      inputSchema: { message: z.string().describe("Text to echo") },
    },
    async ({ message }) => ({
      content: [{ type: "text", text: `echo:${message}` }],
    }),
  );

  server.registerTool(
    "add",
    {
      description: "Add two numbers.",
      inputSchema: { a: z.number(), b: z.number() },
    },
    async ({ a, b }) => ({
      content: [{ type: "text", text: String(a + b) }],
    }),
  );

  server.registerTool(
    "whoami",
    {
      description: "Describe the fixture and the auth header it received.",
      inputSchema: {},
    },
    async (_args, extra) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            server: SERVER_NAME,
            mode: MODE,
            transport: extra?.sessionId ? "session" : "stateless",
            authorization: MODE === "open" ? null : "present",
          }),
        },
      ],
    }),
  );

  const extraTools = Math.max(0, Math.min(2000, Number(process.env.FIXTURE_TOOL_COUNT || "0")));
  for (let index = 0; index < extraTools; index += 1) {
    const name = `tool_${index}`;
    server.registerTool(
      name,
      {
        description: `Synthetic tool ${index} for load testing.`,
        inputSchema: { value: z.number().optional() },
      },
      async ({ value }) => ({
        content: [{ type: "text", text: `${name}:${value ?? index}` }],
      }),
    );
  }

  return server;
}

async function handleStreamable(req, res, body) {
  if (!isAuthorized(req)) return unauthorized(req, res);
  const server = makeServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });
}

async function handleSse(req, res) {
  if (!isAuthorized(req)) return unauthorized(req, res);
  const transport = new SSEServerTransport("/messages", res);
  sseSessions.set(transport.sessionId, transport);
  transport.onclose = () => {
    sseSessions.delete(transport.sessionId);
  };
  const server = makeServer();
  await server.connect(transport);
  res.on("close", () => {
    sseSessions.delete(transport.sessionId);
    void server.close().catch(() => undefined);
  });
}

async function handleMessages(req, res, body) {
  if (!isAuthorized(req)) return unauthorized(req, res);
  const url = new URL(req.url, nowBase(req));
  const sessionId = url.searchParams.get("sessionId");
  const transport = sessionId ? sseSessions.get(sessionId) : undefined;
  if (!transport) {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unknown session" }));
    return;
  }
  await transport.handlePostMessage(req, res, body);
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", nowBase(req));
  const base = nowBase(req);

  try {
    if (req.method === "GET" && url.pathname === "/__test/state") {
      sendJson(res, 200, {
        ...stats,
        sseSessions: sseSessions.size,
        validAccessTokens: validAccessTokens.size,
        validRefreshTokens: validRefreshTokens.size,
      });
      return;
    }

    if (MODE === "oauth" && req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
      sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ["mcp:read", "mcp:write"],
        bearer_methods_supported: ["header"],
      });
      return;
    }

    if (MODE === "oauth" && req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp:read", "mcp:write"],
      });
      return;
    }

    if (MODE === "oauth" && req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      // Not advertised; present so a fallback probe still succeeds if used.
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
      });
      return;
    }

    if (MODE === "oauth" && req.method === "POST" && url.pathname === "/oauth/register") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const clientId = `client-${randomUUID()}`;
      clients.set(clientId, { redirectUris: body.redirect_uris || [] });
      stats.registrations += 1;
      sendJson(res, 201, {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        redirect_uris: body.redirect_uris || [],
      });
      return;
    }

    if (MODE === "oauth" && req.method === "GET" && url.pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const state = url.searchParams.get("state") || "";
      const challenge = url.searchParams.get("code_challenge") || "";
      const method = url.searchParams.get("code_challenge_method") || "S256";
      if (!redirectUri || !state || !challenge) {
        sendJson(res, 400, { error: "invalid_request", error_description: "missing redirect_uri, state or code_challenge" });
        return;
      }
      if (clientId && !clients.has(clientId)) {
        sendJson(res, 400, { error: "invalid_client" });
        return;
      }
      const code = `code-${randomUUID()}`;
      pendingCodes.set(code, {
        clientId,
        redirectUri,
        challenge,
        method,
        scope: url.searchParams.get("scope") || "mcp:read",
        resource: url.searchParams.get("resource") || "",
      });
      stats.authorizations += 1;
      const location = new URL(redirectUri);
      location.searchParams.set("code", code);
      location.searchParams.set("state", state);
      res.writeHead(302, { Location: location.toString() });
      res.end();
      return;
    }

    if (MODE === "oauth" && req.method === "POST" && url.pathname === "/oauth/token") {
      const form = new URLSearchParams(await readBody(req));
      stats.tokenRequests += 1;
      const grantType = form.get("grant_type") || "";
      if (grantType === "authorization_code") {
        const code = form.get("code") || "";
        const entry = pendingCodes.get(code);
        if (!entry) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "unknown code" });
          return;
        }
        pendingCodes.delete(code);
        if (form.get("redirect_uri") !== entry.redirectUri) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
          return;
        }
        const verifier = form.get("code_verifier") || "";
        const computed = createHash("sha256").update(verifier).digest("base64url");
        if (computed !== entry.challenge) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return;
        }
        sendJson(res, 200, issueTokens(entry.scope));
        return;
      }
      if (grantType === "refresh_token") {
        const refreshToken = form.get("refresh_token") || "";
        if (!validRefreshTokens.has(refreshToken)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "unknown refresh token" });
          return;
        }
        validRefreshTokens.delete(refreshToken);
        stats.refreshes += 1;
        sendJson(res, 200, issueTokens("mcp:read"));
        return;
      }
      sendJson(res, 400, { error: "unsupported_grant_type" });
      return;
    }

    if (url.pathname === "/mcp") {
      if (TRANSPORTS === "sse") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "streamable HTTP disabled on this fixture" }));
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      const raw = await readBody(req);
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "parse error" }, id: null });
        return;
      }
      await handleStreamable(req, res, body);
      return;
    }

    if (url.pathname === "/sse") {
      if (TRANSPORTS === "http") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "SSE disabled on this fixture" }));
        return;
      }
      if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "method not allowed" }));
        return;
      }
      await handleSse(req, res);
      return;
    }

    if (url.pathname === "/messages" && req.method === "POST") {
      const raw = await readBody(req);
      let body;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        sendJson(res, 400, { error: "parse error" });
        return;
      }
      await handleMessages(req, res, body);
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, 500, { error: String(error && error.message ? error.message : error) });
    } else {
      res.end();
    }
  }
});

server.listen(PORT, "127.0.0.1", () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : PORT;
  process.stdout.write(JSON.stringify({ port, origin: `http://127.0.0.1:${port}` }) + "\n");
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
