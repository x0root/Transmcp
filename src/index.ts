#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configPath, dataDir, loadConfig } from "./config.js";
import { Gateway } from "./gateway.js";
import { log } from "./logger.js";
import { DownstreamManager } from "./manager.js";
import { OAuthCoordinator } from "./oauth.js";
import { startLocalhostTunnel, type TunnelHandle } from "./tunnel.js";
import { errorMessage, appEnv, shellQuote } from "./util.js";
import { APP_NAME, APP_DISPLAY_NAME, APP_VERSION } from "./version.js";
import { startDashboard, type DashboardHandle } from "./web.js";

interface CliOptions {
  dashboardOnly: boolean;
  host?: string;
  port?: string;
  publicUrl?: string;
  /** undefined means "not specified"; the interactive prompt or env decides. */
  tunnel?: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { dashboardOnly: false, help: false, version: false };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--dashboard-only" || arg === "--no-mcp") {
      options.dashboardOnly = true;
    } else if (arg === "--tunnel" || arg === "--public") {
      options.tunnel = true;
    } else if (arg === "--local") {
      options.tunnel = false;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--version" || arg === "-v") {
      options.version = true;
    } else if (arg.startsWith("--port=")) {
      options.port = arg.slice("--port=".length);
    } else if (arg === "--port") {
      options.port = argv[++index];
    } else if (arg.startsWith("--host=")) {
      options.host = arg.slice("--host=".length);
    } else if (arg === "--host") {
      options.host = argv[++index];
    } else if (arg.startsWith("--public-url=")) {
      options.publicUrl = arg.slice("--public-url=".length);
    } else if (arg === "--public-url") {
      options.publicUrl = argv[++index];
    } else if (arg.startsWith("-")) {
      log.warn("cli", `ignoring unknown option "${arg}"`);
    } else {
      log.warn("cli", `ignoring unexpected argument "${arg}"`);
    }
  }
  return options;
}

function printHelp(): void {
  process.stdout.write(`${APP_DISPLAY_NAME} ${APP_VERSION} — an MCP gateway with a dashboard

Usage:
  transmcp                     Run as an MCP server over stdio and start the dashboard
  transmcp --dashboard-only    Start only the dashboard + HTTP /mcp (no stdio client)
  transmcp --port 4100         Dashboard port (default: 4100)
  transmcp --host 127.0.0.1    Dashboard bind address (default: 127.0.0.1)
  transmcp --local             Keep the dashboard on this machine (default)
  transmcp --tunnel            Also expose it at a temporary https://*.lhr.life URL
  transmcp --public-url URL    Advertise a custom public origin (e.g. https://www.mymcp.com)

With --dashboard-only in a terminal, startup asks whether to use local-only
hosting or a temporary public host. Public mode always requires a dashboard
token; a one-time token is generated when TRANSMCP_TOKEN is not set.

Environment:
  TRANSMCP_PORT        Dashboard port
  TRANSMCP_HOST        Dashboard bind address
  TRANSMCP_TOKEN       Dashboard/API token (required for public hosting)
  TRANSMCP_TUNNEL      Set to 1 to enable the temporary public host
  TRANSMCP_PUBLIC_URL  Custom public base URL (e.g. https://www.mymcp.com)
  TRANSMCP_DATA_DIR    Config directory (default: ~/.transmcp)

  Legacy ANYTHINGMCP_* names are still accepted as fallbacks.

Claude Code:
  claude mcp add ${APP_NAME} -- ${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}

stdout is reserved for the MCP protocol. All logs go to stderr, and the dashboard
shows the same log stream live.
`);
}

function envBoolean(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (["1", "true", "yes", "on", "public", "tunnel"].includes(normalized)) return true;
  if (["0", "false", "no", "off", "local"].includes(normalized)) return false;
  return undefined;
}

async function choosePublicHosting(dashboardOnly: boolean, explicitTunnel: boolean | undefined): Promise<boolean> {
  if (explicitTunnel !== undefined) return explicitTunnel;

  const rawEnv = appEnv("TUNNEL")?.trim();
  const fromEnv = envBoolean(rawEnv);
  if (fromEnv !== undefined) return fromEnv;
  if (rawEnv) log.warn("cli", `ignoring unknown TRANSMCP_TUNNEL="${rawEnv}" (use 1 or 0)`);

  // Never prompt on the MCP stdio path: stdin carries the protocol. The
  // dashboard-only command is interactive by design and can safely ask.
  if (!dashboardOnly || !process.stdin.isTTY || !process.stderr.isTTY) return false;

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write(
      "\nDashboard hosting:\n" +
        "  1) Local only — http://127.0.0.1\n" +
        "  2) Temporary public host — localhost.run (https://*.lhr.life)\n" +
        "Public mode requires a dashboard token; a one-time token is generated if needed.\n",
    );
    for (;;) {
      let answer = "";
      try {
        answer = (await rl.question("Choose [1]: ")).trim().toLowerCase();
      } catch {
        return false;
      }
      if (!answer || answer === "1" || answer === "local") return false;
      if (answer === "2" || answer === "public" || answer === "tunnel") return true;
      process.stderr.write("Please enter 1 for local only or 2 for a temporary public host.\n");
    }
  } finally {
    rl.close();
  }
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}
if (options.version) {
  process.stdout.write(`${APP_DISPLAY_NAME} ${APP_VERSION}\n`);
  process.exit(0);
}

let port = 4100;
const rawPort = options.port ?? appEnv("PORT") ?? "4100";
if (!/^\d+$/.test(rawPort.trim())) {
  log.error("cli", `invalid port "${rawPort}". Use a number between 0 and 65535.`);
  process.exit(1);
}
port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  log.error("cli", `invalid port "${rawPort}". Use a number between 0 and 65535.`);
  process.exit(1);
}

const host = (options.host ?? appEnv("HOST") ?? "127.0.0.1").trim() || "127.0.0.1";
const rawPublicUrl = (options.publicUrl ?? appEnv("PUBLIC_URL") ?? "").trim();
let configuredPublicUrl: string | undefined;
if (rawPublicUrl) {
  try {
    const parsed = new URL(rawPublicUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("must use http:// or https://");
    }
    configuredPublicUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch (err) {
    log.error("cli", `invalid public URL "${rawPublicUrl}": ${errorMessage(err)}`);
    process.exit(1);
  }
}

const configuredToken = appEnv("TOKEN")?.trim() || undefined;
const publicHosting = await choosePublicHosting(options.dashboardOnly, options.tunnel);
let token = configuredToken ?? (publicHosting || configuredPublicUrl ? randomBytes(24).toString("base64url") : undefined);
if ((publicHosting || configuredPublicUrl) && !configuredToken) {
  log.info("dashboard", "public hosting enabled — generated a one-time dashboard token");
}
const startedAt = new Date().toISOString();
const entryPath = fileURLToPath(import.meta.url);

let dashboard: DashboardHandle | undefined;
let selfInfo: unknown = null;
let tunnel: TunnelHandle | undefined;
let tunnelAbort: AbortController | undefined;
let tunnelStarting: Promise<{ publicUrl: string; mcpUrl: string; token?: string }> | undefined;

let gateway: Gateway | undefined;
const manager = new DownstreamManager(loadConfig().servers, () => {
  gateway?.notifyChanged();
  dashboard?.broadcastRefresh();
});
const gatewayInstance = new Gateway(manager);
gateway = gatewayInstance;
gatewayInstance.setClientEventListener((event) => {
  dashboard?.broadcastClient(event);
});

const oauth = new OAuthCoordinator(manager);
manager.setOAuth(oauth);

const claudeConfig = {
  mcpServers: {
    [APP_NAME]: {
      command: process.execPath,
      args: [entryPath],
    },
  },
};
const claudeCommand = `claude mcp add ${APP_NAME} -- ${shellQuote(process.execPath)} ${shellQuote(entryPath)}`;

function effectivePublicOrigin(): string | undefined {
  return tunnel?.url ?? configuredPublicUrl;
}

function buildSelf(dashboardUrl: string) {
  const publicOrigin = effectivePublicOrigin();
  const base = (publicOrigin ?? dashboardUrl).replace(/\/+$/, "");
  const localBase = dashboard?.url?.replace(/\/+$/, "");
  return {
    name: APP_NAME,
    version: APP_VERSION,
    pid: process.pid,
    node: process.version,
    startedAt,
    dashboardUrl: base,
    localUrl: dashboard?.url,
    publicUrl: publicOrigin,
    hosting: publicOrigin ? ("public" as const) : ("local" as const),
    publicSource: tunnel ? ("tunnel" as const) : configuredPublicUrl ? ("configured" as const) : undefined,
    dashboardOnly: options.dashboardOnly,
    authRequired: Boolean(token),
    host,
    configPath: configPath(),
    dataDir: dataDir(),
    mcp: {
      name: APP_NAME,
      transport: options.dashboardOnly ? ("http" as const) : ("stdio+http" as const),
      url: `${base}/mcp`,
      localUrl: localBase ? `${localBase}/mcp` : undefined,
      publicUrl: publicOrigin ? `${publicOrigin.replace(/\/+$/, "")}/mcp` : undefined,
      oauthEnabled: Boolean(token),
      command: process.execPath,
      args: [entryPath],
      entryPath,
    },
    tunnel: {
      active: Boolean(tunnel),
      starting: Boolean(tunnelStarting),
      provider: tunnel?.provider,
      url: tunnel?.url,
    },
    claude: {
      config: claudeConfig,
      addCommand: claudeCommand,
    },
    oauth: {
      redirectUri: `${base}/oauth/callback`,
    },
  };
}

function refreshSelf(): void {
  if (!dashboard) return;
  const targetBase = effectivePublicOrigin() ?? dashboard.url;
  selfInfo = buildSelf(targetBase);
  oauth.setRedirectUri(`${targetBase.replace(/\/+$/, "")}/oauth/callback`);
  dashboard.broadcastRefresh();
}

function urlWithToken(base: string): string {
  if (!token) return base;
  const link = new URL(base);
  link.searchParams.set("token", token);
  return link.toString();
}

async function ensurePublicTunnel(): Promise<{ publicUrl: string; mcpUrl: string; token?: string }> {
  if (!dashboard) throw new Error("Dashboard is not running yet.");
  if (tunnel) {
    return { publicUrl: tunnel.url, mcpUrl: `${tunnel.url}/mcp`, token };
  }
  if (tunnelStarting) return tunnelStarting;

  const localPort = Number(new URL(dashboard.url).port || 80);
  const hadToken = Boolean(token);
  if (!token) {
    token = randomBytes(24).toString("base64url");
    log.info("dashboard", "public tunnel enabled — generated a dashboard token");
  }

  const abort = new AbortController();
  tunnelAbort = abort;
  log.info("tunnel", "opening a temporary public host via localhost.run…");

  const task = startLocalhostTunnel({ port: localPort, signal: abort.signal })
    .then((handle) => {
      if (shuttingDown || tunnelAbort !== abort) {
        void handle.stop();
        throw new Error("Tunnel startup was cancelled.");
      }
      tunnel = handle;
      refreshSelf();
      log.info("tunnel", `public dashboard: ${urlWithToken(handle.url)}`);
      log.info("tunnel", `Public MCP URL: ${handle.url}/mcp (name: ${APP_NAME})`);
      log.info("tunnel", "this URL is temporary and stays public until stopped or the process exits");

      void handle.closed.then(() => {
        if (shuttingDown || tunnel !== handle) return;
        tunnel = undefined;
        refreshSelf();
        log.warn("tunnel", "the public tunnel closed; the gateway is local-only unless restarted");
      });

      return { publicUrl: handle.url, mcpUrl: `${handle.url}/mcp`, token };
    })
    .catch((err) => {
      if (!hadToken && !tunnel) {
        token = undefined;
        refreshSelf();
      }
      throw err;
    })
    .finally(() => {
      if (tunnelStarting === task) {
        tunnelStarting = undefined;
        refreshSelf();
      }
    });

  tunnelStarting = task;
  refreshSelf();
  return task;
}

async function stopPublicTunnel(): Promise<void> {
  tunnelAbort?.abort();
  tunnelAbort = undefined;
  const current = tunnel;
  tunnel = undefined;
  if (current) await current.stop();
  refreshSelf();
  log.info("tunnel", "public tunnel stopped");
}

function startPublicTunnel(): void {
  void ensurePublicTunnel().catch((err) => {
    if (shuttingDown) return;
    log.warn("tunnel", `could not start the temporary public host: ${errorMessage(err)}`);
    log.warn("tunnel", "continuing with the local dashboard only");
  });
}

let shuttingDown = false;

async function shutdown(code: number, reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("gateway", `shutting down — ${reason}`);
  tunnelAbort?.abort();

  const force = setTimeout(() => {
    log.warn("gateway", "shutdown timed out; exiting.");
    process.exit(code);
  }, 4000);
  force.unref?.();

  try {
    await Promise.allSettled([tunnel?.stop(), gatewayInstance.closeAll(), manager.dispose(), dashboard?.close()]);
  } finally {
    clearTimeout(force);
    process.exit(code);
  }
}

process.on("SIGINT", () => void shutdown(0, "received SIGINT"));
process.on("SIGTERM", () => void shutdown(0, "received SIGTERM"));
process.on("uncaughtException", (err) => {
  log.error("gateway", `uncaught exception: ${errorMessage(err)}`);
  void shutdown(1, "uncaught exception");
});
process.on("unhandledRejection", (reason) => {
  log.error("gateway", `unhandled rejection: ${errorMessage(reason)}`);
});

try {
  dashboard = await startDashboard({
    manager,
    gateway: gatewayInstance,
    host,
    port,
    getToken: () => token,
    oauth,
    getPublicOrigin: effectivePublicOrigin,
    startTunnel: ensurePublicTunnel,
    stopTunnel: stopPublicTunnel,
    getSelf: () => selfInfo,
  });
  refreshSelf();
  log.info("dashboard", `listening at ${dashboard.url}${token ? " (token required)" : ""}`);
  log.info("mcp-http", `Streamable HTTP MCP endpoint at ${dashboard.url}/mcp`);
  if (configuredPublicUrl) {
    log.info("gateway", `Public MCP URL: ${configuredPublicUrl}/mcp (name: ${APP_NAME})`);
  }
  if (token) log.info("dashboard", `open locally: ${urlWithToken(dashboard.url)}`);

  if (publicHosting) {
    startPublicTunnel();
  }
} catch (err) {
  log.error("dashboard", `could not start dashboard on ${host}:${port}: ${errorMessage(err)}`);
  process.exit(1);
}

if (options.dashboardOnly) {
  log.info("gateway", "dashboard-only mode — HTTP /mcp ready, no stdio client attached");
} else {
  const transport = new StdioServerTransport();
  try {
    await gatewayInstance.connect(transport, () => {
      void shutdown(0, "MCP client disconnected");
    });
    log.info("gateway", "MCP stdio transport ready");
  } catch (err) {
    log.error("gateway", `could not start MCP stdio transport: ${errorMessage(err)}`);
    await shutdown(1, "MCP transport failed");
  }
}

void manager.startAll().catch((err) => {
  log.warn("mcp", `auto-start failed: ${errorMessage(err)}`);
});
