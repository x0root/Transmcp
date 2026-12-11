import { expandEnv } from "./config.js";
import { signInRequired, type ServerAuth, type ServerConfig } from "./types.js";

/**
 * Builds auth headers for a server. Config headers are composed by
 * `remoteHeaders` first; these headers win, so a stored token cannot be
 * shadowed by a stale manual Authorization header.
 */
export function authHeaders(auth?: ServerAuth): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!auth || auth.type === "none") return headers;

  if (auth.type === "bearer") {
    if (auth.token) headers.Authorization = `Bearer ${expandEnv(auth.token)}`;
    return headers;
  }

  if (auth.type === "basic") {
    if (auth.username !== undefined || auth.password !== undefined) {
      const username = expandEnv(auth.username ?? "");
      const password = expandEnv(auth.password ?? "");
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
    }
    return headers;
  }

  if (auth.type === "headers") {
    for (const [key, value] of Object.entries(auth.headers ?? {})) {
      if (key.trim()) headers[key.trim()] = expandEnv(value);
    }
    return headers;
  }

  if (auth.type === "oauth" && auth.oauth?.accessToken) {
    headers.Authorization = `Bearer ${auth.oauth.accessToken}`;
  }
  return headers;
}

/** Headers from config plus auth, with auth taking precedence. */
export function remoteHeaders(config: ServerConfig): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(config.headers ?? {})) {
    if (key.trim()) headers[key.trim()] = expandEnv(value);
  }
  Object.assign(headers, authHeaders(config.auth));
  return Object.keys(headers).length > 0 ? headers : undefined;
}

export function needsSignIn(config: ServerConfig): boolean {
  return signInRequired(config);
}

export function hasOAuth(config: ServerConfig): boolean {
  return config.auth?.type === "oauth";
}

export function describeAuth(config: ServerConfig): string {
  const auth = config.auth;
  if (!auth || auth.type === "none") return "none";
  if (auth.type === "bearer") return auth.token ? "bearer token" : "bearer (token missing)";
  if (auth.type === "basic") return auth.username ? `basic (${auth.username})` : "basic (credentials missing)";
  if (auth.type === "headers") {
    const keys = Object.keys(auth.headers ?? {});
    return keys.length ? `custom headers (${keys.join(", ")})` : "custom headers (none configured)";
  }
  return signInRequired(config) ? "oauth (sign-in required)" : "oauth (signed in)";
}
