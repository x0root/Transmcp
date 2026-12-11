import { createHash, randomBytes } from "node:crypto";
import { log } from "./logger.js";
import type { DownstreamManager } from "./manager.js";
import type { OAuthConfig, ServerAuth, ServerConfig } from "./types.js";
import { errorMessage, truncate } from "./util.js";

interface PendingAuthorization {
  serverId: string;
  verifier: string;
  redirectUri: string;
  createdAt: number;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const EXPIRY_SKEW_MS = 30 * 1000;

export class OAuthCoordinator {
  private manager: DownstreamManager;
  private pending = new Map<string, PendingAuthorization>();
  private redirectUri = "";
  private refreshing = new Map<string, Promise<void>>();

  constructor(manager: DownstreamManager) {
    this.manager = manager;
  }

  setRedirectUri(uri: string): void {
    this.redirectUri = uri.replace(/\/+$/, "");
  }

  getRedirectUri(): string {
    return this.redirectUri;
  }

  /** Build the authorization URL and remember PKCE state for the callback. */
  async start(serverId: string): Promise<string> {
    this.cleanup();
    if (!this.redirectUri) throw new Error("The dashboard URL is not ready yet. Try again in a moment.");

    const auth = this.manager.getAuth(serverId);
    if (!auth || auth.type !== "oauth") {
      throw new Error(`Server "${serverId}" is not configured for OAuth.`);
    }
    const config = this.manager.getFullConfig(serverId);
    if (!config) throw new Error(`No server with id "${serverId}".`);

    let oauth: OAuthConfig = { ...(auth.oauth ?? {}) };
    if (!oauth.authorizationEndpoint || !oauth.tokenEndpoint) {
      throw new Error(
        "OAuth endpoints are missing. Re-run Check server to discover them, or paste the authorization and token endpoints in Advanced.",
      );
    }

    if (!oauth.clientId) {
      if (!oauth.registrationEndpoint) {
        throw new Error(
          "This OAuth server does not advertise dynamic client registration. Add a client ID (and secret if required) in Advanced, then try signing in again.",
        );
      }
      const registration = await registerClient(oauth, this.redirectUri);
      oauth = {
        ...oauth,
        clientId: registration.clientId,
        clientSecret: registration.clientSecret,
        tokenEndpointAuthMethod: registration.tokenEndpointAuthMethod ?? oauth.tokenEndpointAuthMethod,
      };
      log.info("oauth", `registered OAuth client for "${serverId}"`);
      await this.manager.setAuth(serverId, { ...auth, oauth });
    }

    oauth.redirectUri = this.redirectUri;
    const verifier = base64url(randomBytes(32));
    const challenge = base64url(createHash("sha256").update(verifier).digest());
    const state = base64url(randomBytes(24));

    this.pending.set(state, {
      serverId,
      verifier,
      redirectUri: this.redirectUri,
      createdAt: Date.now(),
    });

    const authorizationEndpoint = oauth.authorizationEndpoint;
    if (!authorizationEndpoint) throw new Error("OAuth authorization endpoint is missing.");
    const authorizationUrl = new URL(authorizationEndpoint);
    authorizationUrl.searchParams.set("response_type", "code");
    authorizationUrl.searchParams.set("client_id", oauth.clientId as string);
    authorizationUrl.searchParams.set("redirect_uri", this.redirectUri);
    authorizationUrl.searchParams.set("state", state);
    authorizationUrl.searchParams.set("code_challenge", challenge);
    authorizationUrl.searchParams.set("code_challenge_method", "S256");
    if (oauth.scopes?.length) authorizationUrl.searchParams.set("scope", oauth.scopes.join(" "));
    if (oauth.resource) authorizationUrl.searchParams.set("resource", oauth.resource);

    log.info("oauth", `starting sign-in for "${serverId}"`);
    return authorizationUrl.toString();
  }

  /** Complete the authorization-code flow and persist the tokens. */
  async handleCallback(code: string, state: string): Promise<{ serverId: string }> {
    this.cleanup();
    const pending = this.pending.get(state);
    if (!pending) throw new Error("This sign-in link is invalid or has expired. Start sign-in again from the dashboard.");
    this.pending.delete(state);

    const auth = this.manager.getAuth(pending.serverId);
    if (!auth || auth.type !== "oauth") throw new Error(`Server "${pending.serverId}" is no longer configured for OAuth.`);
    const oauth: OAuthConfig = { ...(auth.oauth ?? {}) };
    if (!oauth.tokenEndpoint || !oauth.clientId) throw new Error("OAuth configuration is incomplete. Re-run Check server.");

    const params = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      client_id: oauth.clientId,
      code_verifier: pending.verifier,
    });
    if (oauth.resource) params.set("resource", oauth.resource);

    const tokens = await requestToken(oauth, params);
    const updated: OAuthConfig = {
      ...oauth,
      redirectUri: pending.redirectUri,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? oauth.refreshToken,
      tokenType: tokens.token_type ?? "Bearer",
      scope: tokens.scope ?? oauth.scope,
      expiresAt: expiresAtFor(tokens),
    };
    await this.manager.setAuth(pending.serverId, { ...auth, oauth: updated });
    log.info("oauth", `"${pending.serverId}" authorized`);
    return { serverId: pending.serverId };
  }

  /** Refresh before connecting if the token is expired or about to expire. */
  async ensureFresh(serverId: string): Promise<void> {
    const auth = this.manager.getAuth(serverId);
    if (!auth || auth.type !== "oauth") return;
    const oauth = auth.oauth;
    if (!oauth?.accessToken) return;
    if (!oauth.expiresAt || oauth.expiresAt > Date.now() + EXPIRY_SKEW_MS) return;
    if (!oauth.refreshToken) {
      throw new Error(`OAuth access token for "${serverId}" has expired and no refresh token is stored. Sign in again from the dashboard.`);
    }
    await this.refresh(serverId);
  }

  /** Force a refresh; used once when a connect attempt gets a 401. */
  async forceRefresh(serverId: string): Promise<boolean> {
    const auth = this.manager.getAuth(serverId);
    if (!auth || auth.type !== "oauth" || !auth.oauth?.refreshToken) return false;
    await this.refresh(serverId);
    return true;
  }

  private async refresh(serverId: string): Promise<void> {
    const existing = this.refreshing.get(serverId);
    if (existing) return existing;

    const task = (async () => {
      const auth = this.manager.getAuth(serverId);
      if (!auth || auth.type !== "oauth") throw new Error(`Server "${serverId}" is not configured for OAuth.`);
      const oauth = auth.oauth;
      if (!oauth?.refreshToken || !oauth.tokenEndpoint || !oauth.clientId) {
        throw new Error(`OAuth refresh is not possible for "${serverId}"; sign in again from the dashboard.`);
      }

      const params = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: oauth.refreshToken,
        client_id: oauth.clientId,
      });
      if (oauth.resource) params.set("resource", oauth.resource);
      if (oauth.scopes?.length) params.set("scope", oauth.scopes.join(" "));

      const tokens = await requestToken(oauth, params);
      const updated: OAuthConfig = {
        ...oauth,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? oauth.refreshToken,
        tokenType: tokens.token_type ?? oauth.tokenType ?? "Bearer",
        scope: tokens.scope ?? oauth.scope,
        expiresAt: expiresAtFor(tokens),
      };
      await this.manager.setAuth(serverId, { ...auth, oauth: updated });
      log.info("oauth", `"${serverId}" access token refreshed`);
    })().finally(() => {
      this.refreshing.delete(serverId);
    });

    this.refreshing.set(serverId, task);
    return task;
  }

  private cleanup(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [state, pending] of this.pending) {
      if (pending.createdAt < cutoff) this.pending.delete(state);
    }
  }
}

async function registerClient(
  oauth: OAuthConfig,
  redirectUri: string,
): Promise<{ clientId: string; clientSecret?: string; tokenEndpointAuthMethod?: string }> {
  if (!oauth.registrationEndpoint) throw new Error("No registration endpoint is configured.");
  const method =
    oauth.tokenEndpointAuthMethod === "none" || oauth.tokenEndpointAuthMethod === "client_secret_post"
      ? oauth.tokenEndpointAuthMethod
      : oauth.tokenEndpointAuthMethod === "client_secret_basic"
        ? "client_secret_basic"
        : "none";

  const response = await fetchJson(oauth.registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Transmcp",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    }),
  });

  if (!response.ok) {
    throw new Error(`OAuth client registration failed (${response.status}): ${truncate(response.text, 500)}`);
  }
  const parsed = parseJson(response.text);
  const clientId = typeof parsed?.client_id === "string" ? parsed.client_id : "";
  if (!clientId) throw new Error("OAuth client registration succeeded but returned no client_id.");
  return {
    clientId,
    clientSecret: typeof parsed?.client_secret === "string" ? parsed.client_secret : undefined,
    tokenEndpointAuthMethod:
      typeof parsed?.token_endpoint_auth_method === "string" ? parsed.token_endpoint_auth_method : method,
  };
}

async function requestToken(oauth: OAuthConfig, params: URLSearchParams): Promise<TokenResponse> {
  if (!oauth.tokenEndpoint) throw new Error("OAuth token endpoint is missing.");
  if (!oauth.clientId) throw new Error("OAuth client ID is missing.");
  if (!oauth.accessToken && params.get("grant_type") === "refresh_token") {
    /* refresh token flow has its own token in params */
  }

  const method = oauth.tokenEndpointAuthMethod ?? (oauth.clientSecret ? "client_secret_basic" : "none");
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };

  if (oauth.clientSecret && method === "client_secret_basic") {
    headers.Authorization = `Basic ${Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`, "utf8").toString("base64")}`;
  } else if (oauth.clientSecret && method === "client_secret_post") {
    params.set("client_secret", oauth.clientSecret);
  } else if (method === "client_secret_basic" || method === "client_secret_post") {
    // A server told us to use a secret but none is stored; sending the client
    // id alone lets the server return a clear error for the dashboard.
  }
  if (!params.has("client_id")) params.set("client_id", oauth.clientId);

  const response = await fetch(oauth.tokenEndpoint, { method: "POST", headers, body: params.toString() });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OAuth token request failed (${response.status}): ${truncate(text || response.statusText, 500)}`);
  }
  const parsed = parseJson(text);
  if (!parsed || typeof parsed.access_token !== "string" || !parsed.access_token) {
    throw new Error("OAuth token endpoint returned no access_token.");
  }
  return {
    access_token: parsed.access_token,
    refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined,
    token_type: typeof parsed.token_type === "string" ? parsed.token_type : undefined,
    expires_in: typeof parsed.expires_in === "number" ? parsed.expires_in : undefined,
    scope: typeof parsed.scope === "string" ? parsed.scope : undefined,
  };
}

function expiresAtFor(tokens: TokenResponse): number | undefined {
  if (typeof tokens.expires_in !== "number" || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) {
    return undefined;
  }
  return Date.now() + Math.max(0, tokens.expires_in * 1000 - EXPIRY_SKEW_MS);
}

async function fetchJson(
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  timer.unref?.();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal, redirect: "follow" });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text: text.slice(0, 500 * 1024) };
  } catch (err) {
    throw new Error(`OAuth request to ${url} failed: ${errorMessage(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Exposed for diagnostics / types that don't otherwise need the config. */
export type { ServerAuth, ServerConfig };
