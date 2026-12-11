export type TransportKind = "stdio" | "http" | "sse" | "auto";

export type ResolvedTransport = "http" | "sse";

export type ServerStatus = "disconnected" | "connecting" | "connected" | "error";

export type AuthType = "none" | "bearer" | "basic" | "headers" | "oauth";

export interface OAuthConfig {
  /** Authorization endpoint discovered by the probe or supplied by the user. */
  authorizationEndpoint?: string;
  /** Token endpoint discovered by the probe or supplied by the user. */
  tokenEndpoint?: string;
  /** Dynamic client registration endpoint (RFC 7591), when the server supports it. */
  registrationEndpoint?: string;
  /** Authorization server issuer / identifier. */
  issuer?: string;
  /** Scopes requested during sign-in. */
  scopes?: string[];
  /** Resource identifier (RFC 8707) to send with authorization and token requests. */
  resource?: string;
  /** Registered OAuth client. */
  clientId?: string;
  clientSecret?: string;
  /** Token endpoint authentication method, e.g. "none", "client_secret_basic". */
  tokenEndpointAuthMethod?: string;
  /** Current tokens. Never expose these through the dashboard API. */
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  /** Scope granted by the authorization server. */
  scope?: string;
  /** Epoch milliseconds when the access token expires. */
  expiresAt?: number;
  /** Redirect URI used for the authorizing request. */
  redirectUri?: string;
}

export interface ServerAuth {
  type: AuthType;
  /** bearer: token sent as `Authorization: Bearer …`. */
  token?: string;
  /** basic: username/password sent as HTTP Basic auth. */
  username?: string;
  password?: string;
  /** headers: custom headers sent with every remote request. */
  headers?: Record<string, string>;
  /** oauth: endpoints, client registration, and tokens. */
  oauth?: OAuthConfig;
}

export interface ServerConfig {
  /** Unique short id. Also used as the tool prefix: id__tool. */
  id: string;
  /** Optional human friendly name. */
  name?: string;
  transport: TransportKind;
  /** stdio: executable to spawn. */
  command?: string;
  /** stdio: arguments passed to command. */
  args?: string[];
  /** stdio: extra environment variables (on top of the inherited environment). */
  env?: Record<string, string>;
  /** stdio: working directory. */
  cwd?: string;
  /** http/sse/auto: MCP endpoint url. */
  url?: string;
  /** http/sse/auto: extra request headers. */
  headers?: Record<string, string>;
  /** http/sse/auto: authentication configuration. */
  auth?: ServerAuth;
  /** Connect automatically on gateway start. Defaults to true. */
  autoStart?: boolean;
  /** Per-request timeout in milliseconds. Defaults to 60000. */
  timeoutMs?: number;
}

export interface ToolSummary {
  /** Tool name as the downstream server declares it. */
  name: string;
  /** Namespaced name exposed by the gateway: <serverId>__<name>. */
  fullName: string;
  description?: string;
  inputSchema: unknown;
}

export interface SecretSet {
  token: boolean;
  password: boolean;
  clientSecret: boolean;
}

export interface ServerState {
  config: ServerConfig;
  status: ServerStatus;
  error?: string;
  toolCount: number;
  tools: ToolSummary[];
  lastConnectedAt?: string;
  serverInfo?: { name?: string; version?: string };
  /** Concrete transport picked when config.transport is "auto". */
  transportResolved?: ResolvedTransport;
  /** True when the server requires an OAuth sign-in before it can connect. */
  signInRequired: boolean;
  /** Whether an OAuth access token is currently stored. */
  signedIn: boolean;
  /** Which secret fields exist, so the dashboard can show "keep existing". */
  secretSet: SecretSet;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;

const AUTH_TYPES: AuthType[] = ["none", "bearer", "basic", "headers", "oauth"];

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, max = 4000): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, max) : undefined;
}

function validateOAuth(raw: unknown): { oauth?: OAuthConfig; error?: string } {
  if (raw === undefined) return {};
  if (!isObject(raw)) return { error: "auth.oauth must be a JSON object." };
  const oauth: OAuthConfig = {};

  const stringFields = [
    "authorizationEndpoint",
    "tokenEndpoint",
    "registrationEndpoint",
    "issuer",
    "resource",
    "clientId",
    "clientSecret",
    "tokenEndpointAuthMethod",
    "accessToken",
    "refreshToken",
    "tokenType",
    "scope",
    "redirectUri",
  ] as const;
  for (const field of stringFields) {
    const value = cleanString(raw[field], field === "clientSecret" || field === "accessToken" || field === "refreshToken" ? 12000 : 2000);
    if (value) oauth[field] = value;
  }

  if (raw.scopes !== undefined) {
    if (!Array.isArray(raw.scopes) || raw.scopes.some((scope) => typeof scope !== "string")) {
      return { error: "auth.oauth.scopes must be an array of strings." };
    }
    const scopes = raw.scopes.map((scope) => (scope as string).trim()).filter(Boolean).slice(0, 50);
    if (scopes.length) oauth.scopes = scopes;
  }

  if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
    if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt) || raw.expiresAt < 0) {
      return { error: "auth.oauth.expiresAt must be a positive number of epoch milliseconds." };
    }
    oauth.expiresAt = Math.round(raw.expiresAt);
  }

  return { oauth };
}

export function validateServerAuth(raw: unknown): { auth?: ServerAuth; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (!isObject(raw)) return { error: "auth must be a JSON object." };

  const type = raw.type;
  if (typeof type !== "string" || !AUTH_TYPES.includes(type as AuthType)) {
    return { error: 'auth.type must be one of "none", "bearer", "basic", "headers", or "oauth".' };
  }

  const auth: ServerAuth = { type: type as AuthType };
  if (auth.type === "none") return { auth };

  if (auth.type === "bearer") {
    const token = typeof raw.token === "string" ? raw.token : "";
    if (token.trim()) auth.token = token.trim().slice(0, 12000);
    return { auth };
  }

  if (auth.type === "basic") {
    if (typeof raw.username === "string" && raw.username.trim()) auth.username = raw.username.trim().slice(0, 500);
    if (typeof raw.password === "string" && raw.password) auth.password = raw.password.slice(0, 4000);
    return { auth };
  }

  if (auth.type === "headers") {
    if (raw.headers !== undefined) {
      if (!isStringRecord(raw.headers)) return { error: "auth.headers must be an object of string values." };
      auth.headers = raw.headers;
    }
    return { auth };
  }

  const { oauth, error } = validateOAuth(raw.oauth);
  if (error) return { error };
  auth.oauth = oauth;
  return { auth };
}

export function validateServerConfig(input: unknown): { config?: ServerConfig; error?: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { error: "Server config must be a JSON object." };
  }
  const raw = input as Record<string, unknown>;

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return { error: "Missing required field: id." };
  if (!ID_PATTERN.test(id)) {
    return {
      error: `Invalid id "${id}". Use 1-24 characters: lowercase letters, digits, "-" or "_", starting with a letter or digit.`,
    };
  }

  const transport = raw.transport;
  if (transport !== "stdio" && transport !== "http" && transport !== "sse" && transport !== "auto") {
    return { error: 'Invalid transport. Use "stdio", "http", "sse" or "auto".' };
  }

  const config: ServerConfig = {
    id,
    transport,
    autoStart: raw.autoStart !== false,
  };

  if (typeof raw.name === "string" && raw.name.trim()) config.name = raw.name.trim().slice(0, 80);

  if (transport === "stdio") {
    if (raw.auth !== undefined && raw.auth !== null) {
      return { error: "auth is only supported for remote servers (http, sse or auto)." };
    }
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!command) return { error: 'command is required for stdio servers (e.g. "npx" or "/usr/bin/node").' };
    config.command = command;

    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string")) {
        return { error: "args must be an array of strings." };
      }
      config.args = raw.args as string[];
    }

    if (raw.env !== undefined) {
      if (!isStringRecord(raw.env)) return { error: "env must be an object of string values." };
      config.env = raw.env;
    }

    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== "string") return { error: "cwd must be a string." };
      // An explicit empty string clears a previously configured working directory.
      if (raw.cwd.trim()) config.cwd = raw.cwd.trim();
    }
  } else {
    const url = typeof raw.url === "string" ? raw.url.trim() : "";
    if (!url) return { error: `url is required for ${transport} servers (e.g. "https://example.com/mcp").` };
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { error: "url must use http:// or https://." };
      }
    } catch {
      return { error: `Invalid url "${url}".` };
    }
    config.url = url;

    if (raw.headers !== undefined) {
      if (!isStringRecord(raw.headers)) return { error: "headers must be an object of string values." };
      config.headers = raw.headers;
    }

    if (raw.auth !== undefined && raw.auth !== null) {
      const { auth, error } = validateServerAuth(raw.auth);
      if (error) return { error };
      if (auth && auth.type !== "none") config.auth = auth;
    }
  }

  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 600000) {
      return { error: "timeoutMs must be a number between 1000 and 600000." };
    }
    config.timeoutMs = Math.round(raw.timeoutMs);
  }

  return { config };
}

/** A copy of the config that is safe to hand to the dashboard: secrets removed. */
export function publicServerConfig(config: ServerConfig): ServerConfig {
  const copy: ServerConfig = { ...config };
  if (config.args) copy.args = [...config.args];
  if (config.env) copy.env = { ...config.env };
  if (config.headers) copy.headers = { ...config.headers };
  if (config.auth) {
    copy.auth = { ...config.auth };
    delete copy.auth.token;
    delete copy.auth.password;
    if (config.auth.headers) copy.auth.headers = { ...config.auth.headers };
    if (config.auth.oauth) {
      copy.auth.oauth = { ...config.auth.oauth };
      delete copy.auth.oauth.clientSecret;
      delete copy.auth.oauth.accessToken;
      delete copy.auth.oauth.refreshToken;
    }
  }
  return copy;
}

export function secretSetFor(config: ServerConfig): SecretSet {
  return {
    token: Boolean(config.auth?.token),
    password: Boolean(config.auth?.password),
    clientSecret: Boolean(config.auth?.oauth?.clientSecret),
  };
}

export function signInRequired(config: ServerConfig): boolean {
  return config.auth?.type === "oauth" && !config.auth.oauth?.accessToken;
}

export function signedIn(config: ServerConfig): boolean {
  return config.auth?.type === "oauth" && Boolean(config.auth.oauth?.accessToken);
}
