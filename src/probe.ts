import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { authHeaders } from "./auth.js";
import { log } from "./logger.js";
import type { ServerAuth, ServerConfig } from "./types.js";
import { errorMessage } from "./util.js";
import { APP_NAME, APP_VERSION } from "./version.js";

export interface ProbeTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ProbeAuthInfo {
  type: "bearer" | "basic" | "oauth" | "headers";
  scheme?: string;
  realm?: string;
  scope?: string;
  resourceMetadataUrl?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  issuer?: string;
  resource?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: string;
  /** Human-readable explanation of what was detected. */
  notice?: string;
}

export interface ProbeResult {
  /** True when the probe completed and the server answered. */
  ok: boolean;
  /** True when an MCP session was established and tools were listed. */
  connected: boolean;
  url: string;
  requiresAuth: boolean;
  auth?: ProbeAuthInfo;
  transport?: "http" | "sse";
  serverInfo?: { name?: string; version?: string };
  tools?: ProbeTool[];
  httpStatus?: number;
  error?: string;
  hint?: string;
}

export interface ProbeInput {
  url: string;
  headers?: Record<string, string>;
  auth?: ServerAuth;
  timeoutMs?: number;
}

const PROBE_TIMEOUT = 8000;
const METADATA_TIMEOUT = 5000;
const MAX_JSON_BYTES = 512 * 1024;

export async function probeServer(input: ProbeInput): Promise<ProbeResult> {
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  let url: URL;
  try {
    url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    return {
      ok: false,
      connected: false,
      url: rawUrl,
      requiresAuth: false,
      error: `Invalid URL "${rawUrl}". Use an http:// or https:// MCP endpoint.`,
    };
  }

  const timeoutMs = clampTimeout(input.timeoutMs);
  const config: ServerConfig = {
    id: "probe",
    transport: "auto",
    url: url.toString(),
    headers: input.headers,
    auth: input.auth,
  };

  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    if (key.trim()) headers[key.trim()] = expandProbeValue(value);
  }
  Object.assign(headers, authHeaders(config.auth));

  // 1. A raw initialize tells us whether auth is required and lets us read the
  //    WWW-Authenticate challenge without relying on SDK error internals.
  let raw: RawResponse | undefined;
  try {
    raw = await rawInitialize(url, headers, timeoutMs);
  } catch (err) {
    log.debug("probe", `raw probe of ${url} failed: ${errorMessage(err)}`);
  }

  if (raw && (raw.status === 401 || raw.status === 403)) {
    const challenges = parseChallenges(raw.wwwAuthenticate ?? "");
    const detected = await detectAuth(url, challenges, raw.wwwAuthenticate ?? "", timeoutMs);
    const result: ProbeResult = {
      ok: true,
      connected: false,
      url: url.toString(),
      requiresAuth: true,
      auth: detected,
      httpStatus: raw.status,
    };
    if (input.auth && input.auth.type !== "none" && input.auth.type !== "oauth") {
      result.error = `The server rejected the supplied ${input.auth.type} credentials (HTTP ${raw.status}).`;
      result.hint = "Check the token or username/password and try again.";
    } else {
      result.error =
        raw.status === 403
          ? "The server answered but refused this request (HTTP 403)."
          : "This server requires authentication before it will talk to the gateway.";
      result.hint = authHint(detected);
    }
    return result;
  }

  // 2. Try a real MCP handshake. Streamable HTTP first, then legacy SSE.
  const attempts: Array<{ transport: "http" | "sse"; error?: string }> = [];
  for (const kind of ["http", "sse"] as const) {
    try {
      const session = await connectAndList(url, kind, headers, timeoutMs);
      return {
        ok: true,
        connected: true,
        url: url.toString(),
        requiresAuth: false,
        transport: kind,
        serverInfo: session.serverInfo,
        tools: session.tools,
        httpStatus: raw?.status,
      };
    } catch (err) {
      attempts.push({ transport: kind, error: errorMessage(err) });
    }
  }

  // 3. Some servers only reveal their auth scheme on the real transport probe.
  //    A legacy SSE endpoint commonly answers the initialize POST with 405 and
  //    only challenges on the GET stream, so try that before giving up.
  let challengeHeader = raw?.wwwAuthenticate ?? "";
  if (!challengeHeader && raw && (raw.status === 400 || raw.status === 404 || raw.status === 405)) {
    const sseProbe = await rawSseProbe(url, headers, Math.min(timeoutMs, 4000));
    if (sseProbe && (sseProbe.status === 401 || sseProbe.status === 403)) {
      raw = { ...raw, status: sseProbe.status, wwwAuthenticate: sseProbe.wwwAuthenticate };
      challengeHeader = sseProbe.wwwAuthenticate ?? "";
    }
  }

  if (challengeHeader) {
    const challenges = parseChallenges(challengeHeader);
    if (challenges.length) {
      const detected = await detectAuth(url, challenges, challengeHeader, timeoutMs);
      return {
        ok: true,
        connected: false,
        url: url.toString(),
        requiresAuth: true,
        auth: detected,
        httpStatus: raw?.status,
        error: "This server requires authentication before it will talk to the gateway.",
        hint: authHint(detected),
      };
    }
  }

  const detail = attempts.map((attempt) => `${attempt.transport}: ${attempt.error}`).join("; ");
  return {
    ok: false,
    connected: false,
    url: url.toString(),
    requiresAuth: false,
    httpStatus: raw?.status,
    error: raw
      ? `The endpoint answered HTTP ${raw.status}, but no MCP transport completed a handshake.`
      : `Could not reach the MCP endpoint: ${detail}`,
    hint:
      "Check that the URL is the MCP endpoint itself (often /mcp or /sse), that it is reachable from this machine, and that it speaks Streamable HTTP or SSE.",
  };
}

interface RawResponse {
  status: number;
  wwwAuthenticate?: string;
  link?: string;
}

function clampTimeout(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return PROBE_TIMEOUT;
  return Math.min(Math.max(Math.round(value), 1000), 20000);
}

function expandProbeValue(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "");
}

async function rawInitialize(url: URL, headers: Record<string, string>, timeoutMs: number): Promise<RawResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: APP_NAME, version: APP_VERSION },
        },
      }),
    });
    // Drain a bounded amount so the connection can be reused/closed cleanly.
    await response.text().catch(() => "");
    return {
      status: response.status,
      wwwAuthenticate: response.headers.get("www-authenticate") ?? undefined,
      link: response.headers.get("link") ?? undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function rawSseProbe(
  url: URL,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<RawResponse | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { ...headers, Accept: "text/event-stream" },
    });
    const result: RawResponse = {
      status: response.status,
      wwwAuthenticate: response.headers.get("www-authenticate") ?? undefined,
      link: response.headers.get("link") ?? undefined,
    };
    await response.body?.cancel().catch(() => undefined);
    return result;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function connectAndList(
  url: URL,
  kind: "http" | "sse",
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ serverInfo?: { name?: string; version?: string }; tools: ProbeTool[] }> {
  const client = new Client({ name: APP_NAME, version: APP_VERSION }, { capabilities: {} });
  let transport: Transport | undefined;
  const options = Object.keys(headers).length ? { requestInit: { headers } } : undefined;
  try {
    transport =
      kind === "http"
        ? new StreamableHTTPClientTransport(url, options)
        : new SSEClientTransport(url, options);
    await withDeadline(client.connect(transport), timeoutMs, `Timed out connecting over ${kind}.`);
    const listed = await withDeadline(
      client.listTools(undefined, { timeout: timeoutMs }),
      timeoutMs,
      `Timed out listing tools over ${kind}.`,
    );
    return {
      serverInfo: client.getServerVersion() ?? undefined,
      tools: (listed.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    };
  } finally {
    try {
      await client.close();
    } catch {
      /* ignore */
    }
  }
}

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface Challenge {
  scheme: string;
  params: Record<string, string>;
}

function parseChallenges(header: string): Challenge[] {
  if (!header.trim()) return [];
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < header.length; index++) {
    const char = header[index];
    if (char === '"') quoted = !quoted;
    if (char === "," && !quoted) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());

  const challenges: Challenge[] = [];
  let active: Challenge | undefined;
  for (const part of parts) {
    const schemeMatch = /^([A-Za-z][A-Za-z0-9_-]*)\s*(.*)$/.exec(part);
    if (!schemeMatch) continue;
    const scheme = schemeMatch[1];
    const rest = schemeMatch[2].trim();
    const isParam = /^[A-Za-z][A-Za-z0-9_-]*\s*=/.test(part.trim());
    if (!isParam && rest === "" && scheme.toLowerCase() !== "bearer") {
      active = { scheme, params: {} };
      challenges.push(active);
      continue;
    }
    if (!isParam) {
      active = { scheme, params: {} };
      challenges.push(active);
      if (rest) parseParams(rest, active.params);
      continue;
    }
    if (!active) {
      active = { scheme: "Bearer", params: {} };
      challenges.push(active);
    }
    parseParams(part, active.params);
  }
  return challenges;
}

function parseParams(text: string, into: Record<string, string>): void {
  const pattern = /([A-Za-z][A-Za-z0-9_-]*)\s*=\s*("(?:[^"\\]|\\.)*"|[^,\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    let value = match[2];
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    into[match[1].toLowerCase()] = value;
  }
}

function authScheme(challenges: Challenge[]): Challenge | undefined {
  const preference = ["bearer", "basic", "digest", "negotiate"];
  for (const name of preference) {
    const found = challenges.find((challenge) => challenge.scheme.toLowerCase() === name);
    if (found) return found;
  }
  return challenges[0];
}

async function detectAuth(
  url: URL,
  challenges: Challenge[],
  wwwAuthenticate: string,
  timeoutMs: number,
): Promise<ProbeAuthInfo> {
  const challenge = authScheme(challenges);
  const scheme = challenge?.scheme ?? "Bearer";
  const params = challenge?.params ?? {};
  const scope = params.scope;

  if (scheme.toLowerCase() === "basic") {
    return {
      type: "basic",
      scheme,
      realm: params.realm,
      notice: "The server asks for HTTP Basic credentials.",
    };
  }

  if (scheme.toLowerCase() !== "bearer") {
    return {
      type: "headers",
      scheme,
      realm: params.realm,
      notice: `The server uses the "${scheme}" authentication scheme. Configure the required headers manually.`,
    };
  }

  const resourceMetadataUrl = params.resource_metadata;
  const oauth = await discoverOAuth(url, resourceMetadataUrl, scope, timeoutMs);
  if (oauth) {
    if (oauth.notice) return oauth;
    return {
      ...oauth,
      type: "oauth",
      scheme,
      realm: params.realm,
      scope,
      notice: "The server uses OAuth. Sign in from the dashboard to authorize Transmcp.",
    };
  }

  return {
    type: "bearer",
    scheme,
    realm: params.realm,
    scope,
    resourceMetadataUrl,
    notice:
      "The server uses a bearer token. Paste a token below, or add custom headers if it uses another scheme." +
      (wwwAuthenticate.trim() ? "" : ""),
  };
}

async function discoverOAuth(
  url: URL,
  resourceMetadataUrl: string | undefined,
  challengeScope: string | undefined,
  timeoutMs: number,
): Promise<(ProbeAuthInfo & { notice?: string }) | undefined> {
  const deadline = Date.now() + Math.min(timeoutMs, 6000);

  let resourceMetadata: Record<string, unknown> | undefined;
  if (resourceMetadataUrl) {
    resourceMetadata = await fetchJson(resourceMetadataUrl, deadline);
  }
  if (!resourceMetadata) {
    for (const candidate of protectedResourceCandidates(url)) {
      if (Date.now() > deadline) break;
      resourceMetadata = await fetchJson(candidate, deadline);
      if (resourceMetadata && looksLikeResourceMetadata(resourceMetadata)) break;
      resourceMetadata = undefined;
    }
  }

  let issuer = stringValue(resourceMetadata, "issuer");
  let authorizationServers: string[] = [];
  if (resourceMetadata) {
    const servers = resourceMetadata.authorization_servers;
    if (Array.isArray(servers)) {
      authorizationServers = servers.filter((entry): entry is string => typeof entry === "string");
    }
    const scopes = stringArray(resourceMetadata.scopes_supported);
    const resource = stringValue(resourceMetadata, "resource");
    const auth = await discoverAuthorizationServer(
      authorizationServers[0] ?? issuer ?? url.origin,
      deadline,
    );
    if (!auth) return undefined;
    return {
      type: "oauth",
      authorizationEndpoint: auth.authorizationEndpoint,
      tokenEndpoint: auth.tokenEndpoint,
      registrationEndpoint: auth.registrationEndpoint,
      issuer: auth.issuer,
      scopes: mergeScopes(challengeScope, scopes, auth.scopes),
      resource: resource ?? url.toString(),
      tokenEndpointAuthMethod: auth.tokenEndpointAuthMethod,
      resourceMetadataUrl,
    };
  }

  // No protected-resource metadata. Try the origin as the authorization
  // server; many older OAuth MCP servers expose metadata only there.
  const auth = await discoverAuthorizationServer(url.origin, deadline);
  if (!auth) return undefined;
  return {
    type: "oauth",
    authorizationEndpoint: auth.authorizationEndpoint,
    tokenEndpoint: auth.tokenEndpoint,
    registrationEndpoint: auth.registrationEndpoint,
    issuer: auth.issuer,
    scopes: splitScope(challengeScope) ?? auth.scopes,
    resource: url.toString(),
    resourceMetadataUrl,
    tokenEndpointAuthMethod: auth.tokenEndpointAuthMethod,
    notice: "OAuth endpoints were found at the server origin.",
  };
}

interface AuthorizationServerMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  issuer?: string;
  scopes?: string[];
  tokenEndpointAuthMethod?: string;
}

async function discoverAuthorizationServer(
  issuer: string,
  deadline: number,
): Promise<AuthorizationServerMetadata | undefined> {
  let base: URL;
  try {
    base = new URL(issuer);
  } catch {
    return undefined;
  }
  for (const candidate of authorizationServerCandidates(base)) {
    if (Date.now() > deadline) return undefined;
    const metadata = await fetchJson(candidate, deadline);
    if (!metadata) continue;
    const authorizationEndpoint = stringValue(metadata, "authorization_endpoint");
    const tokenEndpoint = stringValue(metadata, "token_endpoint");
    if (!authorizationEndpoint || !tokenEndpoint) continue;
    return {
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint: stringValue(metadata, "registration_endpoint"),
      issuer: stringValue(metadata, "issuer") ?? issuer,
      scopes: stringArray(metadata.scopes_supported),
      tokenEndpointAuthMethod: firstString(metadata.token_endpoint_auth_methods_supported),
    };
  }
  return undefined;
}

function protectedResourceCandidates(url: URL): string[] {
  const origin = url.origin;
  const path = url.pathname.replace(/\/+$/, "");
  const candidates: string[] = [];
  if (path && path !== "/") {
    candidates.push(`${origin}/.well-known/oauth-protected-resource${path}`);
  }
  candidates.push(`${origin}/.well-known/oauth-protected-resource`);
  return [...new Set(candidates)];
}

function authorizationServerCandidates(base: URL): string[] {
  const origin = base.origin;
  const path = base.pathname.replace(/\/+$/, "");
  const candidates: string[] = [];
  if (path && path !== "/") {
    candidates.push(`${origin}/.well-known/oauth-authorization-server${path}`);
    candidates.push(`${origin}/.well-known/openid-configuration${path}`);
  }
  candidates.push(`${origin}/.well-known/oauth-authorization-server`);
  candidates.push(`${origin}/.well-known/openid-configuration`);
  // If the issuer itself has a path, RFC 8414 also allows appending the
  // well-known segment to the issuer.
  candidates.push(`${base.toString().replace(/\/+$/, "")}/.well-known/oauth-authorization-server`);
  candidates.push(`${base.toString().replace(/\/+$/, "")}/.well-known/openid-configuration`);
  return [...new Set(candidates)];
}

async function fetchJson(rawUrl: string, deadline: number): Promise<Record<string, unknown> | undefined> {
  let target: URL;
  try {
    target = new URL(rawUrl);
    if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  const remaining = deadline - Date.now();
  if (remaining < 250) return undefined;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(remaining, METADATA_TIMEOUT));
  timer.unref?.();
  try {
    const response = await fetch(target, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    if (text.length > MAX_JSON_BYTES) return undefined;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeResourceMetadata(metadata: Record<string, unknown>): boolean {
  return (
    Array.isArray(metadata.authorization_servers) ||
    typeof metadata.resource === "string" ||
    typeof metadata.issuer === "string"
  );
}

function stringValue(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!record) return undefined;
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  return strings.length ? strings : undefined;
}

function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.find((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
}

function splitScope(scope: string | undefined): string[] | undefined {
  if (!scope) return undefined;
  const scopes = scope.split(/\s+/).filter(Boolean);
  return scopes.length ? scopes : undefined;
}

function mergeScopes(
  challengeScope: string | undefined,
  resourceScopes: string[] | undefined,
  metadataScopes: string[] | undefined,
): string[] | undefined {
  const fromChallenge = splitScope(challengeScope);
  if (fromChallenge) return fromChallenge;
  if (resourceScopes?.length) return resourceScopes;
  return metadataScopes;
}

function authHint(auth: ProbeAuthInfo | undefined): string {
  if (!auth) return "Check the server's authentication settings.";
  if (auth.type === "oauth") return "Add the server, then click Sign in to authorize it in your browser.";
  if (auth.type === "basic") return "Enter the username and password the server expects.";
  if (auth.type === "bearer") return "Paste the bearer token, or switch to custom headers if the server uses a different scheme.";
  return "Add the required header(s) under Advanced.";
}
