import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { DownstreamManager } from "./manager.js";
import { log } from "./logger.js";
import { errorMessage, truncate } from "./util.js";
import { APP_NAME, APP_VERSION } from "./version.js";

interface ToolResult {
  content: Array<Record<string, unknown>>;
  isError?: boolean;
  structuredContent?: unknown;
}

/** An AI client (Claude, Claude Code, another MCP client) attached to this gateway. */
export interface ClientSession {
  id: string;
  name: string;
  version?: string;
  transport: "stdio" | "http";
  sessionId?: string;
  userAgent?: string;
  connectedAt: string;
  lastActivityAt?: string;
  toolCalls: number;
}

export interface ClientEvent {
  type: "connected" | "disconnected";
  client: ClientSession;
  at: string;
}

interface AttachMeta {
  transport: "stdio" | "http";
  userAgent?: string;
  getSessionId?: () => string | undefined;
}


interface AdminToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const SERVER_FIELDS = {
  transport: {
    type: "string",
    enum: ["stdio", "http", "sse", "auto"],
    description: 'How to reach the server: "stdio" spawns a local process, "http" uses Streamable HTTP, "sse" uses the legacy SSE transport, and "auto" tries Streamable HTTP then falls back to SSE.',
  },
  command: {
    type: "string",
    description: 'stdio only: the executable to spawn, e.g. "npx", "node", "uvx", or an absolute path.',
  },
  args: {
    type: "array",
    items: { type: "string" },
    description: "stdio only: arguments passed to command.",
  },
  env: {
    type: "object",
    additionalProperties: { type: "string" },
    description: "stdio only: extra environment variables merged over the gateway's environment. Values may reference ${VAR}.",
  },
  cwd: { type: "string", description: "stdio only: working directory for the spawned process." },
  url: { type: "string", description: "http/sse/auto only: the MCP endpoint URL." },
  headers: {
    type: "object",
    additionalProperties: { type: "string" },
    description: "http/sse/auto only: extra request headers (e.g. Authorization). Values may reference ${VAR}.",
  },
  auth: {
    type: "object",
    description:
      'http/sse/auto only: authentication. "bearer" uses token, "basic" uses username/password, "headers" sends custom auth headers, and "oauth" uses OAuth. OAuth sign-in must be completed in the Transmcp dashboard; the gateway cannot open a browser over stdio. Bearer/basic/custom-header auth works headlessly.',
    properties: {
      type: { type: "string", enum: ["none", "bearer", "basic", "headers", "oauth"] },
      token: { type: "string", description: "bearer: token value. May reference ${VAR}." },
      username: { type: "string", description: "basic: username." },
      password: { type: "string", description: "basic: password. May reference ${VAR}." },
      headers: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "headers: extra headers to send with every request.",
      },
      oauth: {
        type: "object",
        description: "oauth: discovered endpoints and client settings. Usually filled in by the dashboard probe.",
        properties: {
          authorizationEndpoint: { type: "string" },
          tokenEndpoint: { type: "string" },
          registrationEndpoint: { type: "string" },
          issuer: { type: "string" },
          scopes: { type: "array", items: { type: "string" } },
          resource: { type: "string" },
          clientId: { type: "string" },
          clientSecret: { type: "string" },
          tokenEndpointAuthMethod: { type: "string" },
          accessToken: { type: "string" },
          refreshToken: { type: "string" },
          expiresAt: { type: "number" },
          redirectUri: { type: "string" },
        },
      },
    },
    required: ["type"],
  },
  autoStart: {
    type: "boolean",
    description: "Connect automatically on gateway start and after changes. Defaults to true.",
  },
  timeoutMs: {
    type: "number",
    description: "Per-request timeout in milliseconds (1000-600000). Defaults to 60000.",
  },
} as const;

const ADMIN_TOOLS: AdminToolDef[] = [
  {
    name: "gateway_list_servers",
    description:
      "List every MCP server configured in the Transmcp gateway, with its connection status, target, and exposed tool names. Start here to see what is connected.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "gateway_add_server",
    description:
      'Connect a new downstream MCP server to the gateway. Give it a short unique id; every tool from that server becomes callable by you as "<id>__<tool>". For local servers provide transport "stdio" plus command/args; for remote servers provide transport "auto" (recommended), "http", or "sse" plus url. Remote servers that need a bearer token, HTTP Basic credentials, or custom headers can be configured headlessly with auth. Servers that use OAuth need a one-time browser sign-in in the Transmcp dashboard. The server connects immediately and its tools appear on the normal tool list.',
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: 'Unique short id, lowercase letters/digits/-/_ (max 24 chars). Used as the tool prefix, e.g. "box" gives "box__echo".',
        },
        name: { type: "string", description: "Optional human friendly display name." },
        ...SERVER_FIELDS,
      },
      required: ["id", "transport"],
    },
  },
  {
    name: "gateway_update_server",
    description:
      "Update the configuration of an existing gateway server (command, args, env, url, headers, auth, name, autoStart, timeoutMs). Omitted secret fields keep their stored values. The server reconnects with the new configuration.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Id of the server to update." },
        name: { type: "string", description: "Optional human friendly display name." },
        ...SERVER_FIELDS,
      },
      required: ["id"],
    },
  },
  {
    name: "gateway_remove_server",
    description: "Remove a server from the gateway and disconnect it. Its tools stop being available immediately.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Id of the server to remove." } },
      required: ["id"],
    },
  },
  {
    name: "gateway_connect",
    description: "Connect (or reconnect) a configured gateway server and refresh its tool list.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Id of the server to connect." } },
      required: ["id"],
    },
  },
  {
    name: "gateway_disconnect",
    description: "Disconnect a gateway server without removing it. Its tools become unavailable until it is connected again.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Id of the server to disconnect." } },
      required: ["id"],
    },
  },
  {
    name: "gateway_list_tools",
    description:
      'List bridged tools and their input schemas. Without an id it lists every connected server\'s tools by name; with an id it returns that server\'s tools with full JSON schemas. Use this before calling an unfamiliar tool.',
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional server id to inspect in detail." },
      },
    },
  },
  {
    name: "gateway_call_tool",
    description:
      "Call a tool on a downstream server using its original (un-prefixed) tool name. Prefer calling the namespaced tools directly — use this as a fallback when a tool is not visible in your tool list.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Id of the server that owns the tool." },
        tool: { type: "string", description: 'Original tool name, e.g. "echo". A namespaced name like "box__echo" is also accepted.' },
        arguments: { type: "object", description: "Arguments object passed to the tool.", additionalProperties: true },
      },
      required: ["serverId", "tool"],
    },
  },
  {
    name: "gateway_refresh_tools",
    description: "Re-read the tool list from every connected server. Use after a downstream server changed its tools at runtime.",
    inputSchema: { type: "object", properties: {} },
  },
];

const INSTRUCTIONS = [
  "Transmcp is an MCP gateway. It connects to other MCP servers and exposes their tools through this single connection.",
  "",
  "How to work with it:",
  "- Use gateway_list_servers to see configured servers and their status.",
  "- Use gateway_add_server to plug in a new MCP server. Tools from a server are exposed to you as <serverId>__<tool>.",
  "- Remote servers may use auth: bearer token, HTTP Basic, custom headers, or OAuth. OAuth requires a one-time browser sign-in in the Transmcp dashboard; ask the user to click Sign in for that server.",
  "- Bridged tools are normal tools: call them directly by their namespaced name.",
  "- Use gateway_list_tools for schemas, gateway_connect / gateway_disconnect to manage connections, and gateway_remove_server to remove a server.",
].join("\n");

export class Gateway {
  readonly server: Server;
  private manager: DownstreamManager;
  private clients = new Set<Server>();
  private clientSessions = new Map<Server, ClientSession>();
  private clientMeta = new Map<Server, AttachMeta>();
  private clientEvents: ClientEvent[] = [];
  private onClientEvent?: (event: ClientEvent) => void;

  constructor(manager: DownstreamManager) {
    this.manager = manager;
    this.server = this.createServer();
  }

  /** Subscribe to AI client connect/disconnect events (used by the dashboard). */
  setClientEventListener(listener: (event: ClientEvent) => void): void {
    this.onClientEvent = listener;
  }

  /** AI clients currently attached to the gateway. */
  listClientSessions(): ClientSession[] {
    return [...this.clientSessions.values()].map((session) => ({ ...session }));
  }

  /** Recent connect/disconnect events, newest first. */
  recentClientEvents(limit = 30): ClientEvent[] {
    return this.clientEvents.slice(-Math.max(1, limit)).reverse().map((event) => ({
      ...event,
      client: { ...event.client },
    }));
  }

  private emitClientEvent(event: ClientEvent): void {
    this.clientEvents.push({ ...event, client: { ...event.client } });
    if (this.clientEvents.length > 100) {
      this.clientEvents.splice(0, this.clientEvents.length - 100);
    }
    try {
      this.onClientEvent?.(event);
    } catch (err) {
      log.warn("client", `client event listener failed: ${errorMessage(err)}`);
    }
  }

  private recordActivity(server: Server): void {
    const session = this.clientSessions.get(server);
    if (!session) return;
    session.toolCalls += 1;
    session.lastActivityAt = new Date().toISOString();
  }

  /**
   * Record the client behind a server instance once the MCP handshake has
   * supplied its name/version. Safe to call repeatedly.
   */
  private registerClient(server: Server): void {
    if (this.clientSessions.has(server)) return;
    const info = server.getClientVersion();
    if (!info) return;
    const meta = this.clientMeta.get(server) ?? { transport: "stdio" as const };
    const name = info.name?.trim() || "MCP client";
    const session: ClientSession = {
      id: randomUUID(),
      name,
      version: info.version || undefined,
      transport: meta.transport,
      sessionId: meta.getSessionId?.(),
      userAgent: meta.userAgent,
      connectedAt: new Date().toISOString(),
      toolCalls: 0,
    };
    this.clientSessions.set(server, session);
    const label = `${session.name}${session.version ? ` ${session.version}` : ""}`;
    log.info(
      "client",
      `AI client connected — ${label} via ${session.transport}${session.sessionId ? ` (${session.sessionId.slice(0, 8)})` : ""}`,
    );
    this.emitClientEvent({ type: "connected", client: { ...session }, at: session.connectedAt });
  }

  /**
   * Called after the HTTP transport handles the initialize request, so clients
   * that never send `notifications/initialized` are still recorded.
   */
  noteClientReady(server: Server): void {
    this.registerClient(server);
  }

  /** Create an isolated MCP Server instance wired to this gateway's tool registry. */
  createServer(): Server {
    const server = new Server(
      { name: APP_NAME, version: APP_VERSION },
      { capabilities: { tools: { listChanged: true } }, instructions: INSTRUCTIONS },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...ADMIN_TOOLS, ...this.manager.toolDefs()] as never,
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const result = (await this.handleCall(request.params.name, args)) as never;
      this.recordActivity(server);
      return result;
    });

    return server;
  }

  /** Attach an already-created server instance to a transport and track it for live updates. */
  async attachServer(
    server: Server,
    transport: Transport,
    onDisconnect?: () => void,
    meta: AttachMeta = { transport: "stdio" },
  ): Promise<void> {
    await server.connect(transport);
    this.clients.add(server);
    this.clientMeta.set(server, meta);

    server.oninitialized = () => {
      this.registerClient(server);
    };

    server.onclose = () => {
      this.clients.delete(server);
      this.clientMeta.delete(server);
      const session = this.clientSessions.get(server);
      if (session) {
        this.clientSessions.delete(server);
        const label = `${session.name}${session.version ? ` ${session.version}` : ""}`;
        log.info("client", `AI client disconnected — ${label} (${session.toolCalls} tool call${session.toolCalls === 1 ? "" : "s"})`);
        this.emitClientEvent({ type: "disconnected", client: { ...session }, at: new Date().toISOString() });
      }
      onDisconnect?.();
    };
  }

  async connect(transport: Transport, onDisconnect?: () => void): Promise<void> {
    await this.attachServer(
      this.server,
      transport,
      () => {
        log.info("gateway", "MCP client disconnected");
        onDisconnect?.();
      },
      { transport: "stdio" },
    );
  }

  /** Close every active MCP client session. */
  async closeAll(): Promise<void> {
    const targets = [...this.clients];
    this.clients.clear();
    await Promise.allSettled(targets.map((client) => client.close()));
  }

  /** Tell every connected MCP client that the aggregated tool list changed. */
  notifyChanged(): void {
    for (const client of this.clients) {
      client.sendToolListChanged().catch((err) => {
        log.warn("gateway", `could not send tool list change notification: ${errorMessage(err)}`);
      });
    }
  }

  // ---------------------------------------------------------------- dispatch

  private async handleCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      if (name.startsWith("gateway_")) {
        return await this.handleAdmin(name, args);
      }

      const route = this.manager.resolveTool(name);
      if (!route) {
        const available = this.manager.toolDefs().map((tool) => tool.name);
        const hint = available.length
          ? `Currently available bridged tools: ${available.slice(0, 25).join(", ")}${available.length > 25 ? ", …" : ""}.`
          : "No bridged tools are connected right now.";
        return errorResult(
          `Unknown tool "${name}". Use gateway_list_tools to inspect what is available, or gateway_add_server to connect a new MCP server. ${hint}`,
        );
      }

      const result = await this.manager.callRaw(route.serverId, route.toolName, args);
      return sanitizeResult(result);
    } catch (err) {
      return errorResult(`Tool "${name}" failed: ${errorMessage(err)}`);
    }
  }

  private async handleAdmin(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const id = typeof args.id === "string" ? args.id.trim() : "";

    switch (name) {
      case "gateway_list_servers": {
        const servers = this.manager.list();
        if (servers.length === 0) {
          return textResult(
            "No MCP servers are configured yet. Use gateway_add_server with a stdio command (e.g. command \"npx\", args [\"-y\", \"some-mcp-server\"]) or a remote url (transport \"auto\" is recommended) to add one.",
          );
        }
        const lines = servers.map((state) => {
          const cfg = state.config;
          const target =
            cfg.transport === "stdio"
              ? [cfg.command, ...(cfg.args ?? [])].join(" ")
              : cfg.url ?? "";
          const transport = state.transportResolved && cfg.transport === "auto" ? `auto → ${state.transportResolved}` : cfg.transport;
          const auth = cfg.auth?.type ?? "none";
          const status =
            state.status === "connected"
              ? `connected — ${state.toolCount} tool${state.toolCount === 1 ? "" : "s"}`
              : state.signInRequired
                ? "disconnected — OAuth sign-in required"
                : `${state.status}${state.error ? ` — ${state.error}` : ""}`;
          const tools = state.tools.map((tool) => tool.fullName);
          return [
            `- ${cfg.id}${cfg.name ? ` ("${cfg.name}")` : ""} [${transport}] — ${status}`,
            `  target: ${truncate(target, 300)}`,
            `  auth: ${auth}${state.signInRequired ? " (sign-in required)" : cfg.auth?.type === "oauth" && state.signedIn ? " (signed in)" : ""}`,
            tools.length ? `  tools: ${tools.join(", ")}` : "",
            state.signInRequired
              ? "  action: ask the user to open the Transmcp dashboard, select this server, and click Sign in."
              : "",
          ]
            .filter(Boolean)
            .join("\n");
        });
        return textResult(lines.join("\n"));
      }

      case "gateway_add_server": {
        const { state, tools } = await this.manager.add(args);
        const lines: string[] = [`Server "${state.config.id}" added — status: ${state.status}.`];
        if (state.error) {
          lines.push(
            `Connection error: ${state.error}`,
            "Fix the configuration with gateway_update_server, then call gateway_connect.",
          );
        } else if (state.signInRequired) {
          lines.push(
            "This server uses OAuth. Ask the user to open the Transmcp dashboard, select this server, and click Sign in. It connects automatically after authorization.",
          );
        } else if (state.status === "connected") {
          lines.push("Its tools are now exposed to you directly — call them by these exact names:");
          for (const tool of tools) {
            lines.push(`- ${tool.fullName}${tool.description ? ` — ${truncate(tool.description, 160)}` : ""}`);
          }
          lines.push("Use gateway_list_tools with this id for full input schemas.");
        }
        return textResult(lines.join("\n"));
      }

      case "gateway_update_server": {
        if (!id) throw new Error("Missing required field: id.");
        const patch: Record<string, unknown> = { ...args };
        delete patch.id;
        const state = await this.manager.update(id, patch);
        const lines = [`Server "${id}" updated — status: ${state.status}.`];
        if (state.error) lines.push(`Connection error: ${state.error}`);
        else if (state.signInRequired)
          lines.push(
            "This server uses OAuth. Ask the user to open the Transmcp dashboard, select this server, and click Sign in.",
          );
        else lines.push(`Tools: ${state.tools.map((tool) => tool.fullName).join(", ") || "(none)"}`);
        return textResult(lines.join("\n"));
      }

      case "gateway_remove_server": {
        if (!id) throw new Error("Missing required field: id.");
        await this.manager.remove(id);
        return textResult(`Server "${id}" removed. Its tools are no longer available.`);
      }

      case "gateway_connect": {
        if (!id) throw new Error("Missing required field: id.");
        await this.manager.connect(id);
        const state = this.manager.get(id);
        return textResult(
          `Server "${id}" connected — ${state?.toolCount ?? 0} tool${state?.toolCount === 1 ? "" : "s"}: ${(state?.tools ?? [])
            .map((tool) => tool.fullName)
            .join(", ") || "(none)"}`,
        );
      }

      case "gateway_disconnect": {
        if (!id) throw new Error("Missing required field: id.");
        await this.manager.disconnect(id);
        return textResult(`Server "${id}" disconnected. Its tools are unavailable until it is connected again.`);
      }

      case "gateway_list_tools": {
        if (id) {
          const state = this.manager.get(id);
          if (!state) throw new Error(`No server with id "${id}".`);
          if (state.tools.length === 0) {
            return textResult(
              `Server "${id}" has no tools visible (status: ${state.status}).${state.error ? ` Error: ${state.error}` : ""}`,
            );
          }
          const lines = state.tools.map((tool) => {
            const schema = JSON.stringify(tool.inputSchema);
            return `- ${tool.fullName}${tool.description ? ` — ${truncate(tool.description, 300)}` : ""}\n  input: ${truncate(schema, 1500)}`;
          });
          return textResult(`Tools on "${id}" (${state.tools.length}):\n${lines.join("\n")}`);
        }

        const defs = this.manager.toolDefs();
        if (defs.length === 0) {
          return textResult("No bridged tools are available. Use gateway_list_servers to check server status.");
        }
        const lines = defs.map(
          (tool) => `- ${tool.name}${tool.description ? ` — ${truncate(tool.description, 160)}` : ""}`,
        );
        return textResult(
          `${defs.length} bridged tool${defs.length === 1 ? "" : "s"}:\n${lines.join("\n")}\n\nCall gateway_list_tools with a server id for full input schemas.`,
        );
      }

      case "gateway_call_tool": {
        const serverId = typeof args.serverId === "string" ? args.serverId.trim() : "";
        let toolName = typeof args.tool === "string" ? args.tool.trim() : "";
        if (!serverId) throw new Error("Missing required field: serverId.");
        if (!toolName) throw new Error("Missing required field: tool.");
        const prefix = `${serverId}__`;
        if (toolName.startsWith(prefix)) toolName = toolName.slice(prefix.length);

        const toolArgs =
          typeof args.arguments === "object" && args.arguments !== null && !Array.isArray(args.arguments)
            ? (args.arguments as Record<string, unknown>)
            : {};
        const result = await this.manager.callRaw(serverId, toolName, toolArgs);
        return sanitizeResult(result);
      }

      case "gateway_refresh_tools": {
        const results = await this.manager.refreshTools();
        const lines = results.map(
          (result) =>
            `- ${result.id}: ${result.error ? `error — ${result.error}` : `${result.count} tool${result.count === 1 ? "" : "s"}`}`,
        );
        return textResult(`Tool lists refreshed:\n${lines.join("\n")}`);
      }

      default:
        return errorResult(`Unknown admin tool "${name}". Use gateway_list_servers to get oriented.`);
    }
  }
}

function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function sanitizeResult(result: unknown): ToolResult {
  if (result && typeof result === "object") {
    const record = result as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      const out: ToolResult = { content: record.content as Array<Record<string, unknown>> };
      if (record.isError) out.isError = true;
      if (record.structuredContent !== undefined) out.structuredContent = record.structuredContent;
      return out;
    }
    if (record.structuredContent !== undefined) {
      return {
        content: [{ type: "text", text: JSON.stringify(record.structuredContent, null, 2) }],
        ...(record.isError ? { isError: true } : {}),
      };
    }
  }
  if (typeof result === "string") return textResult(result);
  return textResult(JSON.stringify(result, null, 2));
}
