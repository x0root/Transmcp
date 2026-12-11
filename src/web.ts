import { timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import type { Gateway } from "./gateway.js";
import { recentLogs, onLog, log, type LogEntry } from "./logger.js";
import type { DownstreamManager } from "./manager.js";
import { createMcpHttp } from "./mcp-http.js";
import { McpOAuthServer } from "./mcp-oauth.js";
import type { OAuthCoordinator } from "./oauth.js";
import { dashboardHtml } from "./page.js";
import { probeServer } from "./probe.js";
import { validateServerAuth, type ServerAuth } from "./types.js";
import { APP_NAME, APP_VERSION } from "./version.js";
import { errorMessage } from "./util.js";

export interface DashboardOptions {
  manager: DownstreamManager;
  gateway: Gateway;
  host: string;
  port: number;
  token?: string;
  getToken?: () => string | undefined;
  oauth?: OAuthCoordinator;
  getPublicOrigin?: () => string | undefined;
  startTunnel?: () => Promise<{ publicUrl: string; mcpUrl: string; token?: string }>;
  stopTunnel?: () => Promise<void>;
  /** Evaluated per request so the URL/pid are available after the listener starts. */
  getSelf: () => unknown;
}

export interface DashboardHandle {
  app: express.Express;
  server: HttpServer;
  url: string;
  broadcastRefresh: () => void;
  broadcastClient: (event: unknown) => void;
  close: () => Promise<void>;
}

type SseClient = Response;

type AsyncHandler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

function wrap(handler: AsyncHandler) {
  return (req: Request, res: Response, next: NextFunction): void => {
    handler(req, res, next).catch(next);
  };
}

function secureCompare(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function requestToken(req: Request): string {
  const header = req.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice("Bearer ".length).trim();
  const query = req.query.token;
  return typeof query === "string" ? query : "";
}

function statusForError(err: unknown): number {
  const message = errorMessage(err);
  if (message.startsWith("No server with id")) return 404;
  if (message.includes("already exists")) return 409;
  if (message.includes("not connected")) return 409;
  if (message.includes("requires OAuth sign-in")) return 409;
  if (message.includes("OAuth token request failed")) return 502;
  if (message.includes("OAuth client registration failed")) return 502;
  if (
    message.includes("Could not run") ||
    message.includes("Timed out waiting") ||
    message.includes("tunnel process exited") ||
    message.includes("did not respond over the public internet")
  ) {
    return 502;
  }
  if (message.includes("Invalid")) return 400;
  return 400;
}

function formatUrlHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "") return "127.0.0.1";
  return host.includes(":") ? `[${host}]` : host;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((entry) => typeof entry === "string");
}

export async function startDashboard(options: DashboardOptions): Promise<DashboardHandle> {
  const { manager, gateway, host, port, token, getToken, oauth, getPublicOrigin, startTunnel, stopTunnel, getSelf } =
    options;
  const resolveToken = (): string | undefined => (getToken ? getToken() : token);
  const app = express();
  const server = createServer(app);
  const sseClients = new Set<SseClient>();
  let closed = false;
  let url = "";

  app.disable("x-powered-by");

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!req.path.startsWith("/mcp") && !req.path.startsWith("/.well-known/") && !req.path.startsWith("/oauth/")) {
      res.setHeader(
        "Content-Security-Policy",
        [
          "default-src 'self'",
          "base-uri 'none'",
          "frame-ancestors 'none'",
          "form-action 'self'",
          "img-src 'self' data:",
          "font-src 'self' data:",
          "style-src 'unsafe-inline'",
          "script-src 'unsafe-inline'",
          "connect-src 'self'",
        ].join("; "),
      );
    }
    next();
  });

  const mcpOAuth = new McpOAuthServer({
    getToken: resolveToken,
    getLocalOrigin: () => url,
    getPublicOrigin,
  });
  mcpOAuth.mount(app);

  const mcpHttp = createMcpHttp(gateway, mcpOAuth);
  mcpHttp.mount(app);

  app.use("/api", (req, res, next) => {
    const activeToken = resolveToken();
    if (!activeToken || secureCompare(requestToken(req), activeToken)) {
      next();
      return;
    }
    res.status(401).json({
      error: "Dashboard token required. Add ?token=… to the dashboard URL or configure the token in the dashboard.",
    });
  });
  app.use("/api", express.json({ limit: "2mb" }));

  const dashboardBase = (): string => {
    const self = getSelf() as { dashboardUrl?: unknown } | null;
    const base = typeof self?.dashboardUrl === "string" && self.dashboardUrl ? self.dashboardUrl : url;
    return base.replace(/\/+$/, "");
  };

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, name: APP_NAME, version: APP_VERSION, servers: manager.list().length });
  });

  app.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(dashboardHtml());
  });

  // OAuth redirect target. Must stay outside /api: the browser arrives here
  // without the dashboard token, and the OAuth state parameter authenticates
  // the callback instead.
  app.get("/oauth/callback", async (req, res) => {
    const base = dashboardBase() || url;
    const redirectWith = (query: Record<string, string>, stateVerified = false): void => {
      const params = new URLSearchParams(query);
      // Only a state-verified success may carry the dashboard token. Error
      // and unauthenticated callbacks are public endpoints, so echoing the
      // token there would hand it to anyone who requests /oauth/callback.
      const activeToken = resolveToken();
      if (activeToken && stateVerified) params.set("token", activeToken);
      res.redirect(302, `${base}/?${params.toString()}`);
    };

    const error = typeof req.query.error === "string" ? req.query.error : "";
    if (error) {
      const description = typeof req.query.error_description === "string" ? req.query.error_description : error;
      redirectWith({ oauth: "error", message: description });
      return;
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    const state = typeof req.query.state === "string" ? req.query.state : "";
    if (!code || !state) {
      redirectWith({ oauth: "error", message: "The sign-in response was missing its code or state." });
      return;
    }

    try {
      if (!oauth) throw new Error("OAuth is not available in this build.");
      const result = await oauth.handleCallback(code, state);
      let message = "";
      try {
        await manager.connect(result.serverId);
      } catch (connectErr) {
        // Tokens are stored; surface the connection problem but keep the
        // dashboard in a signed-in state so the user can retry.
        message = errorMessage(connectErr);
        log.warn("oauth", `signed in to "${result.serverId}" but connect failed: ${message}`);
      }
      redirectWith(
        {
          oauth: "success",
          server: result.serverId,
          ...(message ? { message } : {}),
        },
        true,
      );
    } catch (err) {
      log.warn("oauth", `callback failed: ${errorMessage(err)}`);
      redirectWith({ oauth: "error", message: errorMessage(err) });
    }
  });

  app.get("/api/self", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(getSelf());
  });

  app.get("/api/clients", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      clients: gateway.listClientSessions(),
      events: gateway.recentClientEvents(30),
    });
  });

  app.post("/api/auth/session", (req, res) => {
    mcpOAuth.issueSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post(
    "/api/tunnel/start",
    wrap(async (_req, res) => {
      if (!startTunnel) throw new Error("Public tunnel is not available in this configuration.");
      const result = await startTunnel();
      res.json({ ...result, self: getSelf() });
    }),
  );

  app.post(
    "/api/tunnel/stop",
    wrap(async (_req, res) => {
      if (stopTunnel) await stopTunnel();
      res.json({ ok: true, self: getSelf() });
    }),
  );

  app.get("/api/servers", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ servers: manager.list() });
  });

  app.get("/api/servers/:id", (req, res) => {
    const state = manager.get(req.params.id);
    if (!state) {
      res.status(404).json({ error: `No server with id "${req.params.id}".` });
      return;
    }
    res.json({ server: state });
  });

  app.post(
    "/api/probe",
    wrap(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body !== "object" || Array.isArray(body)) throw new Error("Probe body must be a JSON object.");

      const existingId = typeof body.id === "string" ? body.id.trim() : "";
      const existing = existingId ? manager.getFullConfig(existingId) : undefined;
      if (existingId && !existing) throw new Error(`No server with id "${existingId}".`);

      const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
      const urlToProbe = rawUrl || existing?.url || "";
      if (!urlToProbe) throw new Error("Missing required field: url.");

      let headers: Record<string, string> | undefined;
      if (body.headers !== undefined) {
        if (!isStringRecord(body.headers)) throw new Error("headers must be an object of string values.");
        headers = body.headers;
      } else if (existing?.headers) {
        headers = existing.headers;
      }

      let auth: ServerAuth | undefined;
      if (body.auth !== undefined) {
        const validated = validateServerAuth(body.auth);
        if (validated.error) throw new Error(validated.error);
        auth = validated.auth;
        if (auth && existing?.auth && auth.type === existing.auth.type) {
          // The dashboard leaves secret inputs blank when they are unchanged.
          if (auth.type === "bearer" && !auth.token) auth.token = existing.auth.token;
          if (auth.type === "basic" && auth.password === undefined) auth.password = existing.auth.password;
          if (auth.type === "oauth" && existing.auth.oauth) {
            auth.oauth = {
              ...existing.auth.oauth,
              ...(auth.oauth ?? {}),
              ...(auth.oauth?.clientSecret ? { clientSecret: auth.oauth.clientSecret } : {}),
            };
          }
        }
      } else {
        auth = existing?.auth;
      }

      const result = await probeServer({
        url: urlToProbe,
        headers,
        auth,
        timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
      });
      res.json(result);
    }),
  );

  app.post(
    "/api/servers",
    wrap(async (req, res) => {
      const result = await manager.add(req.body);
      res.status(201).json({ server: result.state, tools: result.tools });
    }),
  );

  app.patch(
    "/api/servers/:id",
    wrap(async (req, res) => {
      const state = await manager.update(req.params.id, req.body);
      res.json({ server: state });
    }),
  );

  app.delete(
    "/api/servers/:id",
    wrap(async (req, res) => {
      await manager.remove(req.params.id);
      res.json({ ok: true, id: req.params.id });
    }),
  );

  app.post(
    "/api/servers/:id/connect",
    wrap(async (req, res) => {
      const id = req.params.id;
      try {
        await manager.connect(id);
        res.json({ server: manager.get(id) });
      } catch (err) {
        res.status(502).json({ error: errorMessage(err), server: manager.get(id) });
      }
    }),
  );

  app.post(
    "/api/servers/:id/disconnect",
    wrap(async (req, res) => {
      await manager.disconnect(req.params.id);
      res.json({ server: manager.get(req.params.id) });
    }),
  );

  app.post(
    "/api/servers/:id/refresh",
    wrap(async (req, res) => {
      const state = await manager.refreshServer(req.params.id);
      res.json({ server: state });
    }),
  );

  app.post(
    "/api/servers/:id/oauth/start",
    wrap(async (req, res) => {
      if (!oauth) throw new Error("OAuth is not available in this build.");
      const id = req.params.id;
      if (!manager.get(id)) throw new Error(`No server with id "${id}".`);
      oauth.setRedirectUri(`${dashboardBase() || url}/oauth/callback`);
      const authorizeUrl = await oauth.start(id);
      res.json({ url: authorizeUrl, redirectUri: oauth.getRedirectUri() });
    }),
  );

  app.get("/api/servers/:id/tools", (req, res) => {
    const state = manager.get(req.params.id);
    if (!state) {
      res.status(404).json({ error: `No server with id "${req.params.id}".` });
      return;
    }
    res.json({ id: req.params.id, status: state.status, error: state.error, tools: state.tools });
  });

  app.post(
    "/api/servers/:id/call",
    wrap(async (req, res) => {
      const id = req.params.id;
      if (!manager.get(id)) throw new Error(`No server with id "${id}".`);

      const body = (req.body ?? {}) as { tool?: unknown; arguments?: unknown };
      const tool = typeof body.tool === "string" ? body.tool.trim() : "";
      if (!tool) throw new Error("Missing required field: tool.");

      let args: Record<string, unknown> = {};
      if (body.arguments !== undefined) {
        if (typeof body.arguments !== "object" || body.arguments === null || Array.isArray(body.arguments)) {
          throw new Error("arguments must be a JSON object.");
        }
        args = body.arguments as Record<string, unknown>;
      }

      const started = Date.now();
      const result = await manager.callRaw(id, tool, args);
      res.json({ result, elapsedMs: Date.now() - started });
    }),
  );

  app.get("/api/logs", (req, res) => {
    const raw = Number(req.query.limit ?? 300);
    const limit = Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), 1), 1000) : 300;
    res.json({ logs: recentLogs(limit) });
  });

  app.get("/api/events", (req, res) => {
    if (closed) {
      res.status(503).end();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 1500\n\n");

    const send = (event: string, data: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sseClients.add(res);
    send("hello", { name: APP_NAME, version: APP_VERSION, time: new Date().toISOString() });
    for (const entry of recentLogs(200)) send("log", entry);

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(": ping\n\n");
    }, 20000);
    heartbeat.unref?.();

    const cleanup = (): void => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  });

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Unknown API route." });
  });

  const broadcast = (event: string, data: unknown): void => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      if (client.writableEnded || client.destroyed) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const broadcastRefresh = (): void => broadcast("refresh", { time: new Date().toISOString() });
  const broadcastClient = (event: unknown): void => broadcast("client", event);
  const unsubscribeLog = onLog((entry: LogEntry) => broadcast("log", entry));

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  server.on("error", (err) => log.error("dashboard", `server error: ${errorMessage(err)}`));

  const address = server.address() as AddressInfo | null;
  const actualPort = address && typeof address === "object" ? address.port : port;
  url = `http://${formatUrlHost(host)}:${actualPort}`;

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribeLog();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
    await mcpHttp.close();

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 750);
      timer.unref?.();
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  // Express error handler must stay last.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = statusForError(err);
    if (status >= 500) log.error("dashboard", `request failed: ${errorMessage(err)}`);
    res.status(status).json({ error: errorMessage(err) });
  });

  return { app, server, url, broadcastRefresh, broadcastClient, close };
}
