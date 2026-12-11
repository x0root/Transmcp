import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { dataDir } from "./config.js";
import { log } from "./logger.js";
import { errorMessage } from "./util.js";
import { APP_NAME } from "./version.js";

export interface McpOAuthOptions {
  getToken: () => string | undefined;
  getLocalOrigin: () => string;
  getPublicOrigin?: () => string | undefined;
}

interface RegisteredClient {
  client_id: string;
  client_id_issued_at?: number;
  client_secret?: string;
  client_secret_expires_at?: number;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  client_name?: string;
  client_uri?: string;
  scope?: string;
  grant_types?: string[];
  response_types?: string[];
}

interface PendingAuthRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scope: string;
  resource?: string;
  csrfNonce: string;
  createdAt: number;
}

interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource?: string;
  expiresAt: number;
}

interface AccessTokenRecord {
  token: string;
  clientId: string;
  scope: string;
  resource?: string;
  expiresAt: number;
}

interface RefreshTokenRecord {
  token: string;
  clientId: string;
  scope: string;
  resource?: string;
  expiresAt: number;
}

interface PersistedOAuthState {
  version: 1;
  tokenDigest: string;
  clients: RegisteredClient[];
  accessTokens: AccessTokenRecord[];
  refreshTokens: RefreshTokenRecord[];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SESSION_COOKIE_NAME = "transmcp_oauth_session";
const ACCESS_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const CIMD_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_REGISTERED_CLIENTS = 500;
const MAX_TOKENS = 1000;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function secureCompare(leftStr: string, rightStr: string): boolean {
  const left = Buffer.from(leftStr, "utf8");
  const right = Buffer.from(rightStr, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function isLoopbackHost(hostHeader: string): boolean {
  const host = hostHeader.trim().toLowerCase();
  if (!host) return true;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    const addr = end >= 0 ? host.slice(0, end + 1) : host;
    return LOOPBACK_HOSTS.has(addr);
  }
  const colon = host.indexOf(":");
  const hostname = colon >= 0 ? host.slice(0, colon) : host;
  return LOOPBACK_HOSTS.has(hostname) || hostname === "0.0.0.0";
}

function sanitizeHostHeader(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const first = raw.split(",")[0]?.trim();
  if (!first || /[\s/\\@?#]/.test(first)) return undefined;
  try {
    const parsed = new URL(`https://${first}`);
    return parsed.host === first.toLowerCase() || parsed.host === first ? parsed.host : first;
  } catch {
    return undefined;
  }
}

function sanitizeProtoHeader(raw: string | undefined): "http" | "https" | undefined {
  if (!raw) return undefined;
  const first = raw.split(",")[0]?.trim().toLowerCase();
  if (first === "http" || first === "https") return first;
  return undefined;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const parts = host.split(".").map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVersion === 6) {
    if (host === "::" || host === "::1") return true;
    if (/^(fc|fd|fe80)/i.test(host)) return true;
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return isPrivateOrLocalHostname(mapped[1]);
  }
  return false;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let reqUrl: URL;
  let regUrl: URL;
  try {
    reqUrl = new URL(requested);
    regUrl = new URL(registered);
  } catch {
    return false;
  }
  const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  if (!loopback.has(reqUrl.hostname) || !loopback.has(regUrl.hostname)) {
    return false;
  }
  return (
    reqUrl.protocol === regUrl.protocol &&
    reqUrl.hostname === regUrl.hostname &&
    reqUrl.pathname === regUrl.pathname &&
    reqUrl.search === regUrl.search
  );
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    if (ch === "&") return "&amp;";
    if (ch === "<") return "&lt;";
    if (ch === ">") return "&gt;";
    if (ch === '"') return "&quot;";
    return "&#39;";
  });
}

function applyOAuthCors(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
}

function stateFilePath(): string {
  return join(dataDir(), "mcp-oauth.json");
}

export class McpOAuthServer {
  private options: McpOAuthOptions;
  private clients = new Map<string, RegisteredClient>();
  private cimdCache = new Map<string, { client: RegisteredClient; expiresAt: number }>();
  private pendingAuths = new Map<string, PendingAuthRequest>();
  private authCodes = new Map<string, AuthorizationCodeRecord>();
  private accessTokens = new Map<string, AccessTokenRecord>();
  private refreshTokens = new Map<string, RefreshTokenRecord>();
  private loadedTokenDigest = "";
  private cookieSecret = randomBytes(32);

  constructor(options: McpOAuthOptions) {
    this.options = options;
    this.syncWithToken();
  }

  /** Resolve the public or local origin for an incoming HTTP request. */
  originForRequest(req: Request): string {
    const publicOrigin = this.options.getPublicOrigin?.()?.replace(/\/+$/, "");
    const forwardedHost = sanitizeHostHeader(req.get("x-forwarded-host"));
    const forwardedProto = sanitizeProtoHeader(req.get("x-forwarded-proto"));
    const hostHeader = sanitizeHostHeader(req.get("host"));
    const hasProxyHeaders = Boolean(forwardedHost || forwardedProto || req.get("x-forwarded-for"));

    if (forwardedHost && !isLoopbackHost(forwardedHost)) {
      return `${forwardedProto ?? "https"}://${forwardedHost}`;
    }
    if (publicOrigin && (hasProxyHeaders || (hostHeader && !isLoopbackHost(hostHeader)))) {
      return publicOrigin;
    }
    if (hostHeader && !isLoopbackHost(hostHeader)) {
      const proto = forwardedProto ?? (req.secure ? "https" : "http");
      return `${proto}://${hostHeader}`;
    }
    if (hostHeader && isLoopbackHost(hostHeader)) {
      const proto = forwardedProto ?? "http";
      return `${proto}://${hostHeader}`;
    }
    return this.options.getLocalOrigin().replace(/\/+$/, "");
  }

  /** Set a same-origin session cookie after the browser unlocks the dashboard API. */
  issueSessionCookie(req: Request, res: Response): void {
    const token = this.options.getToken();
    if (!token) return;
    const digest = sha256Hex(token);
    const mac = createHmac("sha256", this.cookieSecret).update(digest).digest("base64url");
    const origin = this.originForRequest(req);
    const isHttps = origin.startsWith("https://");
    const attrs = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(mac)}`,
      "Path=/oauth",
      "HttpOnly",
      "SameSite=Lax",
      "Max-Age=86400",
      ...(isHttps ? ["Secure"] : []),
    ];
    res.setHeader("Set-Cookie", attrs.join("; "));
  }

  private hasValidSessionCookie(req: Request): boolean {
    const token = this.options.getToken();
    if (!token) return false;
    const cookies = parseCookies(req.get("cookie"));
    const candidate = cookies[SESSION_COOKIE_NAME];
    if (!candidate) return false;
    const expected = createHmac("sha256", this.cookieSecret).update(sha256Hex(token)).digest("base64url");
    return secureCompare(candidate, expected);
  }

  /** Express middleware guarding `/mcp` when a gateway token is configured. */
  authenticateMcp = (req: Request, res: Response, next: NextFunction): void => {
    applyOAuthCors(res);
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    this.syncWithToken();
    const token = this.options.getToken();
    if (!token) {
      next();
      return;
    }

    const origin = this.originForRequest(req);
    const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;
    const authHeader = req.get("authorization");

    if (!authHeader) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${resourceMetadataUrl}", scope="mcp:tools"`,
      );
      res.status(401).json({ error: "unauthorized", error_description: "Bearer token or OAuth sign-in required." });
      return;
    }

    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const bearer = match?.[1]?.trim() ?? "";
    if (!bearer) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer error="invalid_token", error_description="Invalid Authorization header", resource_metadata="${resourceMetadataUrl}"`,
      );
      res.status(401).json({ error: "invalid_token", error_description: "Invalid Authorization header." });
      return;
    }

    if (secureCompare(bearer, token)) {
      next();
      return;
    }

    const record = this.accessTokens.get(bearer);
    if (record && record.expiresAt > Date.now()) {
      next();
      return;
    }

    if (record) {
      this.accessTokens.delete(bearer);
      this.persist();
    }

    res.setHeader(
      "WWW-Authenticate",
      `Bearer error="invalid_token", error_description="Token is invalid or expired", resource_metadata="${resourceMetadataUrl}"`,
    );
    res.status(401).json({ error: "invalid_token", error_description: "Token is invalid or expired." });
  };

  /** Install discovery and OAuth 2.1 endpoints onto an Express router/app. */
  mount(app: Router): void {
    const corsOptions = (_req: Request, res: Response, next: NextFunction): void => {
      applyOAuthCors(res);
      if (_req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
      next();
    };

    const sendProtectedResource = (req: Request, res: Response): void => {
      const origin = this.originForRequest(req);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:tools"],
        resource_name: APP_NAME,
      });
    };

    const sendAuthServerMetadata = (req: Request, res: Response): void => {
      const origin = this.originForRequest(req);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        revocation_endpoint: `${origin}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        scopes_supported: ["mcp:tools"],
        client_id_metadata_document_supported: true,
      });
    };

    app.use("/.well-known/oauth-protected-resource", corsOptions);
    app.get("/.well-known/oauth-protected-resource", sendProtectedResource);
    app.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResource);

    app.use("/.well-known/oauth-authorization-server", corsOptions);
    app.get("/.well-known/oauth-authorization-server", sendAuthServerMetadata);
    app.use("/.well-known/openid-configuration", corsOptions);
    app.get("/.well-known/openid-configuration", sendAuthServerMetadata);

    app.options("/oauth/register", corsOptions);
    app.post("/oauth/register", corsOptions, express.json({ limit: "64kb" }), (req, res) => {
      this.handleRegister(req, res);
    });

    app.get("/oauth/authorize", (req, res) => {
      void this.handleAuthorizeGet(req, res);
    });
    app.post("/oauth/authorize", express.urlencoded({ extended: false, limit: "32kb" }), (req, res) => {
      void this.handleAuthorizePost(req, res);
    });

    app.options("/oauth/token", corsOptions);
    app.post("/oauth/token", corsOptions, express.urlencoded({ extended: false, limit: "32kb" }), (req, res) => {
      void this.handleToken(req, res);
    });

    app.options("/oauth/revoke", corsOptions);
    app.post("/oauth/revoke", corsOptions, express.urlencoded({ extended: false, limit: "32kb" }), (req, res) => {
      this.handleRevoke(req, res);
    });
  }

  // ---------------------------------------------------------------- handlers

  private handleRegister(req: Request, res: Response): void {
    this.syncWithToken();
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "invalid_client_metadata", error_description: "Expected JSON object." });
      return;
    }

    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || !rawUris.every((u) => typeof u === "string" && isValidHttpUrl(u))) {
      res.status(400).json({
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be a non-empty array of http(s) URLs.",
      });
      return;
    }
    const redirectUris = rawUris.map((u) => String(u).trim()).slice(0, 20);

    const rawMethod = typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "";
    const authMethod: RegisteredClient["token_endpoint_auth_method"] =
      rawMethod === "none" || rawMethod === "client_secret_post" || rawMethod === "client_secret_basic"
        ? rawMethod
        : "none";

    const clientId = `mcp_${randomUUID()}`;
    const issuedAt = Math.floor(Date.now() / 1000);
    const clientSecret = authMethod === "none" ? undefined : randomBytes(32).toString("base64url");
    const clientSecretExpiresAt = clientSecret ? issuedAt + 30 * 24 * 60 * 60 : undefined;

    const client: RegisteredClient = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: clientSecretExpiresAt } : {}),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      ...(typeof body.client_name === "string" && body.client_name.trim()
        ? { client_name: body.client_name.trim().slice(0, 120) }
        : {}),
      ...(typeof body.client_uri === "string" && isValidHttpUrl(body.client_uri)
        ? { client_uri: body.client_uri.trim() }
        : {}),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };

    this.clients.set(client.client_id, client);
    if (this.clients.size > MAX_REGISTERED_CLIENTS) {
      const oldest = this.clients.keys().next().value;
      if (oldest) this.clients.delete(oldest);
    }
    this.persist();
    log.info("oauth", `registered remote MCP client "${client.client_name ?? client.client_id}"`);

    res.setHeader("Cache-Control", "no-store");
    res.status(201).json(client);
  }

  private async handleAuthorizeGet(req: Request, res: Response): Promise<void> {
    this.syncWithToken();
    this.pruneExpired();

    const clientId = typeof req.query.client_id === "string" ? req.query.client_id.trim() : "";
    const rawRedirectUri = typeof req.query.redirect_uri === "string" ? req.query.redirect_uri.trim() : "";
    const responseType = typeof req.query.response_type === "string" ? req.query.response_type.trim() : "";
    const codeChallenge = typeof req.query.code_challenge === "string" ? req.query.code_challenge.trim() : "";
    const codeChallengeMethod =
      typeof req.query.code_challenge_method === "string" ? req.query.code_challenge_method.trim() : "";
    const state = typeof req.query.state === "string" ? req.query.state : undefined;
    const scope = typeof req.query.scope === "string" && req.query.scope.trim() ? req.query.scope.trim() : "mcp:tools";
    const resource = typeof req.query.resource === "string" && req.query.resource.trim() ? req.query.resource.trim() : undefined;

    if (!clientId) {
      res.status(400).type("html").send(renderErrorPage("Invalid authorization request", "Missing client_id."));
      return;
    }

    const client = await this.resolveClient(clientId);
    if (!client) {
      res
        .status(400)
        .type("html")
        .send(renderErrorPage("Unknown client", `Client "${clientId}" is not registered with this gateway.`));
      return;
    }

    let redirectUri = rawRedirectUri;
    if (!redirectUri) {
      if (client.redirect_uris.length === 1) {
        redirectUri = client.redirect_uris[0];
      } else {
        res.status(400).type("html").send(renderErrorPage("Invalid redirect URI", "redirect_uri is required."));
        return;
      }
    } else if (!client.redirect_uris.some((registered) => redirectUriMatches(redirectUri, registered))) {
      res
        .status(400)
        .type("html")
        .send(renderErrorPage("Unregistered redirect URI", "The redirect_uri does not match this client."));
      return;
    }

    if (responseType !== "code") {
      res.redirect(302, buildErrorRedirect(redirectUri, "unsupported_response_type", "response_type must be code", state));
      return;
    }
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      res.redirect(
        302,
        buildErrorRedirect(redirectUri, "invalid_request", "PKCE code_challenge with S256 is required", state),
      );
      return;
    }

    const authRequestId = base64url(randomBytes(24));
    const csrfNonce = base64url(randomBytes(18));
    const clientName = client.client_name || formatClientDisplay(client);
    const pending: PendingAuthRequest = {
      clientId: client.client_id,
      clientName,
      redirectUri,
      codeChallenge,
      state,
      scope,
      resource,
      csrfNonce,
      createdAt: Date.now(),
    };
    this.pendingAuths.set(authRequestId, pending);

    const tokenRequired = Boolean(this.options.getToken());
    const cookieValid = tokenRequired ? this.hasValidSessionCookie(req) : true;
    this.sendAuthorizePage(res, 200, authRequestId, pending, tokenRequired && !cookieValid);
  }

  private async handleAuthorizePost(req: Request, res: Response): Promise<void> {
    this.syncWithToken();
    this.pruneExpired();

    const body = (req.body ?? {}) as Record<string, unknown>;
    const authRequestId = typeof body.request_id === "string" ? body.request_id.trim() : "";
    const action = typeof body.action === "string" ? body.action.trim() : "approve";
    const submittedToken = typeof body.token === "string" ? body.token.trim() : "";
    const submittedNonce = typeof body.csrf === "string" ? body.csrf.trim() : "";

    const pending = this.pendingAuths.get(authRequestId);
    if (!pending) {
      res
        .status(400)
        .type("html")
        .send(renderErrorPage("Authorization expired", "This authorization request expired or was already used. Start again from your AI client."));
      return;
    }

    if (action === "deny") {
      this.pendingAuths.delete(authRequestId);
      res.redirect(302, buildErrorRedirect(pending.redirectUri, "access_denied", "The user denied access.", pending.state));
      return;
    }

    const expectedToken = this.options.getToken();
    const cookieValid = expectedToken ? this.hasValidSessionCookie(req) : true;
    if (expectedToken) {
      const tokenMatches = submittedToken ? secureCompare(submittedToken, expectedToken) : false;
      const sessionMatches = cookieValid && submittedNonce && secureCompare(submittedNonce, pending.csrfNonce);
      if (!tokenMatches && !sessionMatches) {
        this.sendAuthorizePage(
          res,
          401,
          authRequestId,
          pending,
          true,
          "That gateway token did not match. Copy the Gateway Token from the Transmcp Quick setup dialog.",
        );
        return;
      }
      // Remember this browser origin for subsequent reconnects.
      this.issueSessionCookie(req, res);
    }

    this.pendingAuths.delete(authRequestId);
    const code = `ac_${base64url(randomBytes(24))}`;
    this.authCodes.set(code, {
      code,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scope: pending.scope,
      resource: pending.resource,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    const target = new URL(pending.redirectUri);
    target.searchParams.set("code", code);
    if (pending.state !== undefined) target.searchParams.set("state", pending.state);
    log.info("oauth", `authorized remote MCP client "${pending.clientName}"`);
    res.redirect(302, target.toString());
  }

  private async handleToken(req: Request, res: Response): Promise<void> {
    this.syncWithToken();
    this.pruneExpired();
    res.setHeader("Cache-Control", "no-store");

    const body = (req.body ?? {}) as Record<string, unknown>;
    const grantType = typeof body.grant_type === "string" ? body.grant_type.trim() : "";

    const creds = extractClientCredentials(req, body);
    if (!creds.clientId) {
      res.status(400).json({ error: "invalid_request", error_description: "client_id is required." });
      return;
    }

    const client = await this.resolveClient(creds.clientId);
    if (!client) {
      res.status(401).json({ error: "invalid_client", error_description: "Unknown client_id." });
      return;
    }

    if (client.client_secret) {
      if (!creds.clientSecret || !secureCompare(creds.clientSecret, client.client_secret)) {
        res.status(401).json({ error: "invalid_client", error_description: "Invalid client credentials." });
        return;
      }
      if (client.client_secret_expires_at && client.client_secret_expires_at < Math.floor(Date.now() / 1000)) {
        res.status(401).json({ error: "invalid_client", error_description: "Client secret expired." });
        return;
      }
    }

    if (grantType === "authorization_code") {
      const code = typeof body.code === "string" ? body.code.trim() : "";
      const codeVerifier = typeof body.code_verifier === "string" ? body.code_verifier.trim() : "";
      const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri.trim() : undefined;

      const record = this.authCodes.get(code);
      if (!record || record.expiresAt <= Date.now()) {
        if (record) this.authCodes.delete(code);
        res.status(400).json({ error: "invalid_grant", error_description: "Authorization code is invalid or expired." });
        return;
      }
      this.authCodes.delete(code);

      if (record.clientId !== client.client_id) {
        res.status(400).json({ error: "invalid_grant", error_description: "Code was not issued to this client." });
        return;
      }
      if (redirectUri !== undefined && redirectUri !== record.redirectUri) {
        res.status(400).json({ error: "invalid_grant", error_description: "redirect_uri mismatch." });
        return;
      }

      const expectedChallenge = base64url(createHash("sha256").update(codeVerifier).digest());
      if (!codeVerifier || !secureCompare(expectedChallenge, record.codeChallenge)) {
        res.status(400).json({ error: "invalid_grant", error_description: "PKCE verification failed." });
        return;
      }

      const issued = this.issueTokenPair(client.client_id, record.scope, record.resource);
      res.status(200).json(issued);
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
      const record = this.refreshTokens.get(refreshToken);
      if (!record || record.expiresAt <= Date.now() || record.clientId !== client.client_id) {
        if (record && record.expiresAt <= Date.now()) {
          this.refreshTokens.delete(refreshToken);
          this.persist();
        }
        res.status(400).json({ error: "invalid_grant", error_description: "Refresh token is invalid or expired." });
        return;
      }
      this.refreshTokens.delete(refreshToken);
      const issued = this.issueTokenPair(client.client_id, record.scope, record.resource);
      res.status(200).json(issued);
      return;
    }

    res.status(400).json({ error: "unsupported_grant_type", error_description: `Unsupported grant_type "${grantType}".` });
  }

  private handleRevoke(req: Request, res: Response): void {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body.token === "string" ? body.token.trim() : "";
    let changed = false;
    if (token) {
      if (this.accessTokens.delete(token)) changed = true;
      if (this.refreshTokens.delete(token)) changed = true;
    }
    if (changed) this.persist();
    res.status(200).json({});
  }

  // ---------------------------------------------------------------- helpers

  private issueTokenPair(clientId: string, scope: string, resource?: string) {
    const now = Date.now();
    const accessToken = `at_${base64url(randomBytes(32))}`;
    const refreshToken = `rt_${base64url(randomBytes(32))}`;

    this.accessTokens.set(accessToken, {
      token: accessToken,
      clientId,
      scope,
      resource,
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
    });
    this.refreshTokens.set(refreshToken, {
      token: refreshToken,
      clientId,
      scope,
      resource,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });

    trimMap(this.accessTokens, MAX_TOKENS);
    trimMap(this.refreshTokens, MAX_TOKENS);
    this.persist();

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: Math.round(ACCESS_TOKEN_TTL_MS / 1000),
      scope,
    };
  }

  private async resolveClient(clientId: string): Promise<RegisteredClient | undefined> {
    const local = this.clients.get(clientId);
    if (local) return local;

    if (!clientId.startsWith("https://")) return undefined;

    const cached = this.cimdCache.get(clientId);
    if (cached && cached.expiresAt > Date.now()) return cached.client;
    if (cached) this.cimdCache.delete(clientId);

    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      return undefined;
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      url.pathname === "/" ||
      isPrivateOrLocalHostname(url.hostname)
    ) {
      return undefined;
    }

    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;
      const finalUrl = new URL(response.url || clientId);
      if (finalUrl.protocol !== "https:" || isPrivateOrLocalHostname(finalUrl.hostname)) {
        return undefined;
      }
      const text = await response.text();
      if (text.length > 128 * 1024) return undefined;
      const doc = JSON.parse(text) as Record<string, unknown>;
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) return undefined;
      if (doc.client_id !== clientId) return undefined;
      if (
        !Array.isArray(doc.redirect_uris) ||
        doc.redirect_uris.length === 0 ||
        !doc.redirect_uris.every((u) => typeof u === "string" && isValidHttpUrl(u))
      ) {
        return undefined;
      }
      const method = typeof doc.token_endpoint_auth_method === "string" ? doc.token_endpoint_auth_method : "none";
      if (method !== "none") return undefined;

      const client: RegisteredClient = {
        client_id: clientId,
        redirect_uris: doc.redirect_uris.map((u) => String(u).trim()).slice(0, 20),
        token_endpoint_auth_method: "none",
        client_name: typeof doc.client_name === "string" ? doc.client_name.trim().slice(0, 120) : url.hostname,
        client_uri: typeof doc.client_uri === "string" ? doc.client_uri.trim() : url.origin,
      };
      this.cimdCache.set(clientId, { client, expiresAt: Date.now() + CIMD_CACHE_TTL_MS });
      return client;
    } catch (err) {
      log.debug("oauth", `CIMD fetch failed for ${clientId}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  private sendAuthorizePage(
    res: Response,
    status: number,
    requestId: string,
    pending: PendingAuthRequest,
    askForToken: boolean,
    errorText?: string,
  ): void {
    // Allow form submission redirects back to external HTTPS/HTTP OAuth callbacks (e.g. claude.ai).
    res.setHeader(
      "Content-Security-Policy",
      [
        "default-src 'none'",
        "style-src 'unsafe-inline'",
        "form-action 'self' https: http:",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
    );
    res.setHeader("Cache-Control", "no-store");

    let redirectHost = pending.redirectUri;
    try {
      redirectHost = new URL(pending.redirectUri).origin;
    } catch {
      /* keep raw */
    }

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Authorize ${escapeHtml(pending.clientName)} — Transmcp</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
    background: radial-gradient(800px 420px at 50% 20%, rgba(201, 247, 118, 0.08), transparent 65%), #07080a;
    color: #edf1e7; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; font-size: 14px; line-height: 1.5;
  }
  .card {
    width: min(440px, 100%); padding: 26px; border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 18px; background: #0d0f12; box-shadow: 0 36px 90px -24px rgba(0, 0, 0, 0.85);
  }
  .brand { display: flex; align-items: center; gap: 10px; margin-bottom: 18px; }
  .mark {
    display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px;
    background: linear-gradient(145deg, #d9ff9a, #9bd343); color: #10150a; font-weight: 800;
  }
  .brand-title { font-weight: 650; font-size: 15px; letter-spacing: -0.02em; }
  .brand-title em { font-style: normal; color: #c9f776; }
  .eyebrow {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 10px; letter-spacing: 0.14em; text-transform: uppercase; color: #747d70;
  }
  h1 { margin: 6px 0 8px; font-size: 21px; font-weight: 640; letter-spacing: -0.03em; }
  p { margin: 0 0 16px; color: #a8b0a1; font-size: 12.5px; }
  .meta {
    margin-bottom: 16px; border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 11px;
    background: rgba(255, 255, 255, 0.02); overflow: hidden;
  }
  .meta-row {
    display: flex; justify-content: space-between; gap: 12px; padding: 9px 12px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.06); font-size: 12px;
  }
  .meta-row:last-child { border-bottom: 0; }
  .meta-row span { color: #747d70; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; }
  .meta-row code { font-family: ui-monospace, Menlo, Consolas, monospace; color: #d8e5cc; font-size: 11.5px; overflow-wrap: anywhere; text-align: right; }
  label {
    display: block; margin-bottom: 6px; font-size: 11px; font-weight: 600;
    letter-spacing: 0.06em; text-transform: uppercase; color: #a8b0a1;
  }
  input[type="password"] {
    width: 100%; padding: 10px 12px; margin-bottom: 14px; border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 9px; background: #050607; color: #edf1e7;
    font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px;
  }
  input[type="password"]:focus { outline: none; border-color: rgba(201, 247, 118, 0.5); }
  .error {
    margin-bottom: 14px; padding: 9px 11px; border: 1px solid rgba(255, 129, 147, 0.32);
    border-radius: 9px; background: rgba(255, 129, 147, 0.1); color: #ffb9c2; font-size: 12px;
  }
  .session-note {
    margin-bottom: 16px; padding: 9px 11px; border: 1px solid rgba(201, 247, 118, 0.24);
    border-radius: 9px; background: rgba(201, 247, 118, 0.07); color: #dcffa4; font-size: 12px;
  }
  .actions { display: flex; gap: 9px; }
  button {
    flex: 1; height: 38px; border-radius: 10px; font-weight: 600; font-size: 13px; cursor: pointer;
    border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(255, 255, 255, 0.04); color: #edf1e7;
  }
  button.primary {
    flex: 1.6; border-color: rgba(216, 255, 150, 0.55);
    background: linear-gradient(180deg, #d8ff96 0%, #b7e962 100%); color: #10150a;
  }
  button:hover { filter: brightness(1.05); }
</style>
</head>
<body>
  <form class="card" method="POST" action="/oauth/authorize">
    <div class="brand">
      <div class="mark">A</div>
      <div>
        <div class="brand-title">anything<em>mcp</em></div>
      </div>
    </div>
    <div class="eyebrow">MCP authorization</div>
    <h1>Connect ${escapeHtml(pending.clientName)}</h1>
    <p>Grant access to your Transmcp gateway tools and bridged downstream MCP servers.</p>
    <div class="meta">
      <div class="meta-row"><span>Client</span><code>${escapeHtml(pending.clientName)}</code></div>
      <div class="meta-row"><span>Redirect</span><code>${escapeHtml(redirectHost)}</code></div>
      <div class="meta-row"><span>Scope</span><code>${escapeHtml(pending.scope)}</code></div>
    </div>
    ${errorText ? `<div class="error">${escapeHtml(errorText)}</div>` : ""}
    ${
      askForToken
        ? `<label for="token">Gateway token</label>
           <input type="password" id="token" name="token" placeholder="Paste token from Quick setup" autocomplete="current-password" required autofocus>`
        : `<div class="session-note">Dashboard session verified on this host.</div>`
    }
    <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
    <input type="hidden" name="csrf" value="${escapeHtml(pending.csrfNonce)}">
    <div class="actions">
      <button type="submit" name="action" value="deny" formnovalidate>Deny</button>
      <button type="submit" name="action" value="approve" class="primary">Approve &amp; Connect</button>
    </div>
  </form>
</body>
</html>`;

    res.status(status).type("html").send(html);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, item] of this.pendingAuths) {
      if (item.createdAt + PENDING_AUTH_TTL_MS < now) this.pendingAuths.delete(id);
    }
    for (const [code, item] of this.authCodes) {
      if (item.expiresAt <= now) this.authCodes.delete(code);
    }
    let changed = false;
    for (const [tok, item] of this.accessTokens) {
      if (item.expiresAt <= now) {
        this.accessTokens.delete(tok);
        changed = true;
      }
    }
    for (const [tok, item] of this.refreshTokens) {
      if (item.expiresAt <= now) {
        this.refreshTokens.delete(tok);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  private syncWithToken(): void {
    const token = this.options.getToken();
    const digest = token ? sha256Hex(token) : "";
    if (digest === this.loadedTokenDigest) return;
    this.loadedTokenDigest = digest;
    this.clients.clear();
    this.accessTokens.clear();
    this.refreshTokens.clear();
    this.pendingAuths.clear();
    this.authCodes.clear();

    if (!digest) return;
    const file = stateFilePath();
    if (!existsSync(file)) return;

    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedOAuthState>;
      if (parsed?.tokenDigest !== digest) return;
      const now = Date.now();
      for (const client of parsed.clients ?? []) {
        if (client && typeof client.client_id === "string") {
          this.clients.set(client.client_id, client);
        }
      }
      for (const entry of parsed.accessTokens ?? []) {
        if (entry && typeof entry.token === "string" && entry.expiresAt > now) {
          this.accessTokens.set(entry.token, entry);
        }
      }
      for (const entry of parsed.refreshTokens ?? []) {
        if (entry && typeof entry.token === "string" && entry.expiresAt > now) {
          this.refreshTokens.set(entry.token, entry);
        }
      }
    } catch (err) {
      log.warn("oauth", `could not read ${file}: ${errorMessage(err)}`);
    }
  }

  private persist(): void {
    const token = this.options.getToken();
    if (!token) return;
    try {
      mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
      const file = stateFilePath();
      const payload: PersistedOAuthState = {
        version: 1,
        tokenDigest: sha256Hex(token),
        clients: [...this.clients.values()],
        accessTokens: [...this.accessTokens.values()],
        refreshTokens: [...this.refreshTokens.values()],
      };
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
      try {
        chmodSync(file, 0o600);
      } catch {
        /* best effort on non-POSIX filesystems */
      }
    } catch (err) {
      log.warn("oauth", `could not save OAuth state: ${errorMessage(err)}`);
    }
  }
}

function extractClientCredentials(
  req: Request,
  body: Record<string, unknown>,
): { clientId: string; clientSecret?: string } {
  const auth = req.get("authorization");
  if (auth?.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon >= 0) {
        return {
          clientId: decodeURIComponent(decoded.slice(0, colon)),
          clientSecret: decodeURIComponent(decoded.slice(colon + 1)),
        };
      }
    } catch {
      /* fall back to body */
    }
  }
  return {
    clientId: typeof body.client_id === "string" ? body.client_id.trim() : "",
    clientSecret: typeof body.client_secret === "string" ? body.client_secret : undefined,
  };
}

function formatClientDisplay(client: RegisteredClient): string {
  if (client.client_uri) {
    try {
      return new URL(client.client_uri).hostname;
    } catch {
      /* ignore */
    }
  }
  if (client.redirect_uris.length) {
    try {
      return new URL(client.redirect_uris[0]).hostname;
    } catch {
      /* ignore */
    }
  }
  return client.client_id;
}

function buildErrorRedirect(redirectUri: string, error: string, description: string, state?: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  url.searchParams.set("error_description", description);
  if (state !== undefined) url.searchParams.set("state", state);
  return url.toString();
}

function renderErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(title)} — Transmcp</title>
<style>
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
    background: #07080a; color: #edf1e7; font-family: "Segoe UI", system-ui, sans-serif;
  }
  .card {
    width: min(440px, 100%); padding: 24px; border: 1px solid rgba(255, 129, 147, 0.3);
    border-radius: 16px; background: #0d0f12;
  }
  h1 { margin: 0 0 8px; font-size: 19px; color: #ffb9c2; }
  p { margin: 0; font-size: 13px; color: #a8b0a1; line-height: 1.55; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function trimMap<K, V>(map: Map<K, V>, limit: number): void {
  while (map.size > limit) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}
