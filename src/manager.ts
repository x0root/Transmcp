import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { remoteHeaders } from "./auth.js";
import { saveConfig, expandEnv } from "./config.js";
import { log } from "./logger.js";
import type { OAuthCoordinator } from "./oauth.js";
import { APP_NAME, APP_VERSION } from "./version.js";
import { errorMessage, withTimeout } from "./util.js";
import {
  publicServerConfig,
  secretSetFor,
  signedIn,
  signInRequired,
  validateServerConfig,
  type AuthType,
  type OAuthConfig,
  type ResolvedTransport,
  type ServerAuth,
  type ServerConfig,
  type ServerState,
  type ServerStatus,
  type ToolSummary,
} from "./types.js";

export interface ToolRoute {
  serverId: string;
  toolName: string;
}

interface RawTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface Runtime {
  config: ServerConfig;
  status: ServerStatus;
  error?: string;
  client?: Client;
  transport?: Transport;
  tools: RawTool[];
  connecting?: Promise<void>;
  lastConnectedAt?: string;
  serverInfo?: { name?: string; version?: string };
  transportResolved?: ResolvedTransport;
}

/**
 * Owns every downstream MCP connection. Each configured server gets its own
 * MCP client; their tools are surfaced through the gateway as <id>__<tool>.
 */
export class DownstreamManager {
  private runtimes = new Map<string, Runtime>();
  private onChange: () => void;
  private oauth?: OAuthCoordinator;

  constructor(initial: ServerConfig[], onChange: () => void) {
    this.onChange = onChange;
    for (const config of initial) {
      this.runtimes.set(config.id, { config, status: "disconnected", tools: [] });
    }
  }

  setOAuth(oauth: OAuthCoordinator): void {
    this.oauth = oauth;
  }

  // ---------------------------------------------------------------- reading

  list(): ServerState[] {
    return [...this.runtimes.values()].map((rt) => this.stateOf(rt));
  }

  get(id: string): ServerState | undefined {
    const rt = this.runtimes.get(id);
    return rt ? this.stateOf(rt) : undefined;
  }

  /** Full config including secrets. Internal use (OAuth, gateway auth). */
  getFullConfig(id: string): ServerConfig | undefined {
    return this.runtimes.get(id)?.config;
  }

  /** Full auth config including secrets. Internal use only. */
  getAuth(id: string): ServerAuth | undefined {
    const auth = this.runtimes.get(id)?.config.auth;
    return auth ? cloneAuth(auth) : undefined;
  }

  private stateOf(rt: Runtime): ServerState {
    return {
      config: publicServerConfig(rt.config),
      status: rt.status,
      error: rt.error,
      toolCount: rt.tools.length,
      tools: this.toolsOf(rt),
      lastConnectedAt: rt.lastConnectedAt,
      serverInfo: rt.serverInfo,
      transportResolved: rt.transportResolved,
      signInRequired: signInRequired(rt.config),
      signedIn: rt.config.auth?.type === "oauth" ? signedIn(rt.config) : true,
      secretSet: secretSetFor(rt.config),
    };
  }

  private toolsOf(rt: Runtime): ToolSummary[] {
    return rt.tools.map((tool) => ({
      name: tool.name,
      fullName: fullToolName(rt.config.id, tool.name),
      description: tool.description,
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  /** Every bridged tool, formatted as MCP tool definitions with namespaced names. */
  toolDefs(): Array<{ name: string; description: string; inputSchema: unknown }> {
    return [...this.buildRoutes().entries()].map(([fullName, route]) => ({
      name: fullName,
      description: `[${route.serverId}] ${route.tool.description ?? route.toolName}`,
      inputSchema: route.tool.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  resolveTool(fullName: string): ToolRoute | undefined {
    const route = this.buildRoutes().get(fullName);
    return route ? { serverId: route.serverId, toolName: route.toolName } : undefined;
  }

  private buildRoutes(): Map<string, ToolRoute & { tool: RawTool }> {
    const routes = new Map<string, ToolRoute & { tool: RawTool }>();
    const used = new Set<string>();

    for (const [serverId, rt] of this.runtimes) {
      if (rt.status !== "connected") continue;
      for (const tool of rt.tools) {
        let full = fullToolName(serverId, tool.name);
        if (used.has(full)) {
          const base = full.slice(0, 58);
          let counter = 2;
          full = `${base}_${counter}`;
          while (used.has(full)) full = `${base}_${++counter}`;
        }
        used.add(full);
        routes.set(full, { serverId, toolName: tool.name, tool });
      }
    }
    return routes;
  }

  // ---------------------------------------------------------------- mutation

  async add(raw: unknown): Promise<{ state: ServerState; tools: ToolSummary[] }> {
    const { config, error } = validateServerConfig(raw);
    if (!config) throw new Error(error ?? "Invalid server config.");
    if (this.runtimes.has(config.id)) {
      throw new Error(`A server with id "${config.id}" already exists. Remove it first or pick another id.`);
    }

    const rt: Runtime = { config, status: "disconnected", tools: [] };
    this.runtimes.set(config.id, rt);
    this.persist();
    this.changed();

    if (signInRequired(config)) {
      log.info("mcp", `"${config.id}" added — waiting for OAuth sign-in`);
    } else if (config.autoStart !== false) {
      try {
        await this.connect(config.id);
      } catch {
        // status/error already reflect the connection failure
      }
    }
    return { state: this.stateOf(rt), tools: this.toolsOf(rt) };
  }

  async update(id: string, patch: unknown): Promise<ServerState> {
    const rt = this.require(id);
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      throw new Error("Update must be a JSON object.");
    }
    const patchObj = patch as Record<string, unknown>;
    const merged = { ...rt.config, ...patchObj, id } as Record<string, unknown>;

    if (patchObj.auth !== undefined) {
      if (patchObj.auth === null) {
        delete merged.auth;
      } else if (typeof patchObj.auth === "object") {
        const incoming = patchObj.auth as Record<string, unknown>;
        const incomingType = typeof incoming.type === "string" ? incoming.type : "";
        if (rt.config.auth && incomingType === rt.config.auth.type) {
          merged.auth = mergeAuth(rt.config.auth, incoming);
        } else {
          merged.auth = incoming;
        }
      }
    }

    // Removing auth when the server becomes local keeps validation coherent.
    const transport = merged.transport;
    if (transport === "stdio") {
      delete merged.auth;
      delete merged.url;
      delete merged.headers;
    } else {
      delete merged.command;
      delete merged.args;
      delete merged.env;
      delete merged.cwd;
    }

    const { config, error } = validateServerConfig(merged);
    if (!config) throw new Error(error ?? "Invalid server config.");
    if (config.id !== id) {
      throw new Error("Changing a server id is not supported. Remove the server and add it with the new id.");
    }

    const wasActive = rt.status === "connected" || rt.status === "connecting" || rt.status === "error";
    if (wasActive) await this.disconnect(id);

    rt.config = config;
    rt.transportResolved = undefined;
    this.persist();
    this.changed();

    if (signInRequired(config)) {
      log.info("mcp", `"${id}" updated — waiting for OAuth sign-in`);
    } else if (config.autoStart !== false) {
      try {
        await this.connect(id);
      } catch {
        // surface via state
      }
    }
    return this.stateOf(rt);
  }

  /** Persist OAuth tokens/registration without disturbing the connection. */
  async setAuth(id: string, auth: ServerAuth): Promise<void> {
    const rt = this.require(id);
    if (auth.type === "none") delete rt.config.auth;
    else rt.config.auth = cloneAuth(auth);
    this.persist();
    this.changed();
  }

  async remove(id: string): Promise<void> {
    const rt = this.require(id);
    await this.disconnect(id);
    this.runtimes.delete(id);
    this.persist();
    this.changed();
    log.info("mcp", `removed server "${id}"`);
  }

  // -------------------------------------------------------------- connection

  async connect(id: string): Promise<void> {
    const rt = this.require(id);
    if (rt.status === "connected" && rt.client) return;
    if (rt.connecting) return rt.connecting;

    if (signInRequired(rt.config)) {
      throw new Error(
        `Server "${id}" requires OAuth sign-in. Open the Transmcp dashboard, select the server, and click Sign in.`,
      );
    }

    rt.connecting = (async () => {
      if (rt.config.auth?.type === "oauth" && this.oauth) {
        try {
          await this.oauth.ensureFresh(id);
        } catch (err) {
          this.markFailed(rt, err);
          throw err;
        }
      }
      await this.doConnect(rt, true);
    })();

    try {
      await rt.connecting;
    } finally {
      rt.connecting = undefined;
    }
  }

  private async doConnect(rt: Runtime, allowRefresh: boolean): Promise<void> {
    const { id } = rt.config;
    await this.teardown(rt);

    rt.status = "connecting";
    rt.error = undefined;
    this.changed();
    log.info("mcp", `connecting to "${id}" (${rt.config.transport})`);

    try {
      const headers = remoteHeaders(rt.config);
      if (rt.config.transport === "auto") {
        const errors: string[] = [];
        for (const kind of ["http", "sse"] as const) {
          try {
            await this.open(rt, kind, headers);
            break;
          } catch (err) {
            errors.push(`${kind}: ${errorMessage(err)}`);
          }
        }
        if (!rt.client) {
          throw new Error(`Auto-detect failed. ${errors.join("; ")}`);
        }
      } else {
        const kind = rt.config.transport === "stdio" ? undefined : rt.config.transport;
        await this.open(rt, kind, headers);
      }
      this.changed();
    } catch (err) {
      const canRefresh =
        allowRefresh && rt.config.auth?.type === "oauth" && Boolean(rt.config.auth.oauth?.refreshToken) && Boolean(this.oauth);
      if (canRefresh && this.oauth) {
        try {
          const refreshed = await this.oauth.forceRefresh(id);
          if (refreshed) {
            log.info("mcp", `"${id}" connect failed; retrying with a refreshed OAuth token`);
            return await this.doConnect(rt, false);
          }
        } catch (refreshErr) {
          log.warn("oauth", `"${id}" token refresh failed: ${errorMessage(refreshErr)}`);
        }
      }
      this.markFailed(rt, err);
      throw new Error(rt.error ?? errorMessage(err));
    }
  }

  /** Open one concrete transport. On failure the partial client is closed. */
  private async open(rt: Runtime, kind: ResolvedTransport | undefined, headers: Record<string, string> | undefined): Promise<void> {
    const { id } = rt.config;
    const timeoutMs = Math.min(Math.max(rt.config.timeoutMs ?? 30000, 1000), 120000);
    const { client, transport } = this.buildClient(rt, kind, headers);
    rt.client = client;
    rt.transport = transport;
    rt.tools = [];
    rt.serverInfo = undefined;

    try {
      await withTimeout(client.connect(transport), timeoutMs, `Timed out connecting to "${id}" after ${timeoutMs} ms.`);
      rt.serverInfo = client.getServerVersion() ?? undefined;
      const listed = await withTimeout(
        client.listTools(undefined, { timeout: timeoutMs }),
        timeoutMs,
        `Timed out listing tools for "${id}" after ${timeoutMs} ms.`,
      );
      rt.tools = (listed.tools ?? []) as RawTool[];
      rt.status = "connected";
      rt.error = undefined;
      if (kind) rt.transportResolved = kind;
      rt.lastConnectedAt = new Date().toISOString();
      log.info(
        "mcp",
        `"${id}" connected via ${kind ?? "stdio"} — ${rt.tools.length} tool${rt.tools.length === 1 ? "" : "s"}`,
      );
    } catch (err) {
      rt.client = undefined;
      rt.transport = undefined;
      rt.tools = [];
      rt.serverInfo = undefined;
      try {
        await client.close();
      } catch {
        /* ignore */
      }
      try {
        await transport.close();
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private markFailed(rt: Runtime, err: unknown): void {
    rt.status = "error";
    rt.error = errorMessage(err);
    rt.lastConnectedAt = undefined;
    log.error("mcp", `"${rt.config.id}" connection failed: ${rt.error}`);
    this.changed();
  }

  private buildClient(
    rt: Runtime,
    kind: ResolvedTransport | undefined,
    headers: Record<string, string> | undefined,
  ): { client: Client; transport: Transport } {
    const cfg = rt.config;
    const client = new Client(
      { name: APP_NAME, version: APP_VERSION },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: true,
            debounceMs: 250,
            onChanged: (error, tools) => {
              if (error) {
                log.warn("mcp", `"${cfg.id}" tool refresh failed: ${error.message}`);
                return;
              }
              if (!tools) return;
              rt.tools = tools as RawTool[];
              log.info("mcp", `"${cfg.id}" tool list changed — ${rt.tools.length} tool${rt.tools.length === 1 ? "" : "s"}`);
              this.changed();
            },
          },
        },
      },
    );

    client.onerror = (err) => {
      log.warn("mcp", `"${cfg.id}" client error: ${err.message}`);
    };
    client.onclose = () => {
      if (rt.client !== client) return;
      rt.client = undefined;
      rt.transport = undefined;
      rt.tools = [];
      rt.serverInfo = undefined;
      if (rt.status === "connected") {
        rt.status = "disconnected";
        log.warn("mcp", `"${cfg.id}" connection closed`);
        this.changed();
      }
    };

    if (cfg.transport === "stdio") {
      if (!cfg.command) throw new Error("command is required for stdio servers.");

      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") env[key] = value;
      }
      for (const [key, value] of Object.entries(cfg.env ?? {})) env[key] = expandEnv(value);

      const transport = new StdioClientTransport({
        command: expandEnv(cfg.command),
        args: (cfg.args ?? []).map((arg) => expandEnv(arg)),
        env,
        cwd: cfg.cwd ? expandEnv(cfg.cwd) : undefined,
        stderr: "pipe",
      });

      const stderr = transport.stderr;
      if (stderr) {
        let buffer = "";
        stderr.on("data", (chunk: Buffer | string) => {
          buffer += chunk.toString();
          let newline: number;
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline).trimEnd();
            buffer = buffer.slice(newline + 1);
            if (line) log.debug(cfg.id, line.slice(0, 2000));
          }
        });
      }

      return { client, transport };
    }

    if (!cfg.url) throw new Error("url is required for remote servers.");
    const url = new URL(expandEnv(cfg.url));
    const options =
      headers && Object.keys(headers).length > 0 ? { requestInit: { headers } } : undefined;

    if (kind === "http") {
      return { client, transport: new StreamableHTTPClientTransport(url, options) };
    }
    if (kind === "sse") {
      return { client, transport: new SSEClientTransport(url, options) };
    }
    throw new Error(`Unknown remote transport "${kind ?? cfg.transport}".`);
  }

  async disconnect(id: string): Promise<void> {
    const rt = this.require(id);
    await this.teardown(rt);
    rt.status = "disconnected";
    rt.error = undefined;
    rt.lastConnectedAt = undefined;
    this.changed();
  }

  private async teardown(rt: Runtime): Promise<void> {
    const { client, transport } = rt;
    rt.client = undefined;
    rt.transport = undefined;
    rt.tools = [];
    rt.serverInfo = undefined;
    rt.error = undefined;
    if (client) {
      try {
        await client.close();
      } catch {
        /* ignore */
      }
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------------- calls

  async callRaw(serverId: string, toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const rt = this.require(serverId);

    if (signInRequired(rt.config)) {
      throw new Error(
        `Server "${serverId}" requires OAuth sign-in. Open the Transmcp dashboard and click Sign in for this server.`,
      );
    }

    if (!rt.client || rt.status !== "connected") {
      if (rt.connecting) {
        await rt.connecting.catch(() => undefined);
      }
      if (!rt.client || rt.status !== "connected") {
        try {
          await this.connect(serverId);
        } catch (err) {
          throw new Error(`Server "${serverId}" is not available: ${errorMessage(err)}`);
        }
      }
    }
    if (!rt.client) throw new Error(`Server "${serverId}" is not connected.`);

    const timeout = rt.config.timeoutMs ?? 60000;
    return rt.client.callTool({ name: toolName, arguments: args }, undefined, { timeout });
  }

  async refreshTools(): Promise<Array<{ id: string; count: number; error?: string }>> {
    const results: Array<{ id: string; count: number; error?: string }> = [];
    for (const rt of this.runtimes.values()) {
      if (!rt.client || rt.status !== "connected") {
        results.push({ id: rt.config.id, count: rt.tools.length, error: "not connected" });
        continue;
      }
      try {
        const listed = await rt.client.listTools(undefined, { timeout: 15000 });
        rt.tools = (listed.tools ?? []) as RawTool[];
        results.push({ id: rt.config.id, count: rt.tools.length });
      } catch (err) {
        results.push({ id: rt.config.id, count: rt.tools.length, error: errorMessage(err) });
      }
    }
    this.changed();
    return results;
  }

  async refreshServer(id: string): Promise<ServerState> {
    const rt = this.require(id);
    if (!rt.client || rt.status !== "connected") {
      throw new Error(`Server "${id}" is not connected. Connect it before refreshing its tools.`);
    }
    try {
      const listed = await rt.client.listTools(undefined, { timeout: 15000 });
      rt.tools = (listed.tools ?? []) as RawTool[];
      if (rt.error) rt.error = undefined;
      this.changed();
      log.info("mcp", `"${id}" tool list refreshed — ${rt.tools.length} tool${rt.tools.length === 1 ? "" : "s"}`);
      return this.stateOf(rt);
    } catch (err) {
      rt.error = errorMessage(err);
      this.changed();
      throw err;
    }
  }

  // --------------------------------------------------------------- lifecycle

  async startAll(): Promise<void> {
    const eligible: string[] = [];
    for (const rt of this.runtimes.values()) {
      if (rt.config.autoStart === false) continue;
      if (signInRequired(rt.config)) {
        log.info("mcp", `"${rt.config.id}" waiting for OAuth sign-in — skipping auto-start`);
        continue;
      }
      eligible.push(rt.config.id);
    }
    if (eligible.length === 0) return;

    const results = await Promise.allSettled(eligible.map((id) => this.connect(id)));
    let ready = 0;
    results.forEach((result, index) => {
      if (result.status === "fulfilled") ready++;
      else log.warn("mcp", `auto-start failed for "${eligible[index]}": ${errorMessage(result.reason)}`);
    });
    log.info("mcp", `auto-start complete: ${ready}/${eligible.length} server(s) connected`);
  }

  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.runtimes.values()].map(async (rt) => {
        await this.teardown(rt);
        rt.status = "disconnected";
      }),
    );
  }

  // ----------------------------------------------------------------- helpers

  private require(id: string): Runtime {
    const rt = this.runtimes.get(id);
    if (!rt) throw new Error(`No server with id "${id}". Use gateway_list_servers to see configured servers.`);
    return rt;
  }

  private persist(): void {
    try {
      saveConfig([...this.runtimes.values()].map((rt) => rt.config));
    } catch (err) {
      log.warn("config", `could not save config: ${errorMessage(err)}`);
    }
  }

  private changed(): void {
    try {
      this.onChange();
    } catch (err) {
      log.warn("manager", `state change handler failed: ${errorMessage(err)}`);
    }
  }
}

function cloneAuth(auth: ServerAuth): ServerAuth {
  const copy: ServerAuth = { ...auth };
  if (auth.headers) copy.headers = { ...auth.headers };
  if (auth.oauth) copy.oauth = { ...auth.oauth, ...(auth.oauth.scopes ? { scopes: [...auth.oauth.scopes] } : {}) };
  return copy;
}

function mergeAuth(existing: ServerAuth, incoming: Record<string, unknown>): ServerAuth {
  const next: ServerAuth = {
    ...existing,
    ...(incoming as Partial<ServerAuth>),
    type: (incoming.type as AuthType) ?? existing.type,
  };

  if (next.type === "bearer" && !next.token) next.token = existing.token;
  if (next.type === "basic") {
    if (next.username === undefined) next.username = existing.username;
    if (next.password === undefined) next.password = existing.password;
  }
  if (next.type === "headers" && incoming.headers === undefined) next.headers = existing.headers;

  if (next.type === "oauth") {
    const incomingOauth =
      incoming.oauth && typeof incoming.oauth === "object" ? (incoming.oauth as Record<string, unknown>) : undefined;
    const base = existing.oauth ?? ({} as OAuthConfig);
    next.oauth = { ...base, ...(incomingOauth ?? {}) } as OAuthConfig;
  } else {
    delete next.oauth;
  }

  if (next.type === "bearer") {
    delete next.username;
    delete next.password;
    delete next.headers;
    delete next.oauth;
  } else if (next.type === "basic") {
    delete next.token;
    delete next.headers;
    delete next.oauth;
  } else if (next.type === "headers") {
    delete next.token;
    delete next.username;
    delete next.password;
    delete next.oauth;
  }

  return next;
}

export function fullToolName(serverId: string, toolName: string): string {
  const safeId = sanitizePart(serverId).slice(0, 24);
  const room = Math.max(64 - safeId.length - 2, 1);
  const safeTool = sanitizePart(toolName).slice(0, room);
  return `${safeId}__${safeTool}`;
}

function sanitizePart(value: string): string {
  const cleaned = (value || "tool").replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}
