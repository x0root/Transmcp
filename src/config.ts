import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { log } from "./logger.js";
import { appEnv, errorMessage } from "./util.js";
import { validateServerConfig, type ServerConfig } from "./types.js";

export function dataDir(): string {
  const configured = appEnv("DATA_DIR")?.trim();
  if (configured) return configured;
  // Keep using an existing pre-rename data directory so upgrades do not
  // silently lose configured servers or OAuth tokens.
  const current = join(homedir(), ".transmcp");
  const legacy = join(homedir(), ".anythingmcp");
  if (!existsSync(current) && existsSync(legacy)) return legacy;
  return current;
}

export function configPath(): string {
  return join(dataDir(), "config.json");
}

export interface GatewayConfigFile {
  version: 1;
  servers: ServerConfig[];
}

export function loadConfig(): GatewayConfigFile {
  const file = configPath();
  if (!existsSync(file)) return { version: 1, servers: [] };

  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { servers?: unknown };
    const rawServers = Array.isArray(parsed?.servers) ? parsed.servers : [];
    const servers: ServerConfig[] = [];
    for (const raw of rawServers) {
      const { config, error } = validateServerConfig(raw);
      if (config) servers.push(config);
      else log.warn("config", `ignoring invalid server entry: ${error}`);
    }
    return { version: 1, servers };
  } catch (err) {
    log.warn("config", `could not read ${file}: ${errorMessage(err)}`);
    return { version: 1, servers: [] };
  }
}

export function saveConfig(servers: ServerConfig[]): void {
  // OAuth tokens and API keys live in this file; keep it private to the user.
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
  const file = configPath();
  const payload = JSON.stringify({ version: 1, servers } satisfies GatewayConfigFile, null, 2);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
}

/** Expands ${VAR} references from the gateway's environment. */
export function expandEnv(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? "");
}
