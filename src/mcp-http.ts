import { randomUUID } from "node:crypto";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Gateway } from "./gateway.js";
import { log } from "./logger.js";
import type { McpOAuthServer } from "./mcp-oauth.js";
import { errorMessage } from "./util.js";

interface HttpMcpSession {
  id: string;
  server: Server;
  transport: StreamableHTTPServerTransport;
  lastSeenAt: number;
}

const MAX_SESSIONS = 100;
const SESSION_IDLE_MS = 4 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  if (res.headersSent) return;
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function hasInitializeMessage(body: unknown): boolean {
  if (Array.isArray(body)) return body.some((item) => isInitializeRequest(item));
  return isInitializeRequest(body);
}

export interface McpHttpHandle {
  mount: (app: Router) => void;
  close: () => Promise<void>;
  sessionCount: () => number;
}

/**
 * Exposes the Transmcp Gateway over Streamable HTTP at `/mcp` so remote
 * MCP clients such as claude.ai, ChatGPT connectors, and HTTP-capable CLIs can connect alongside stdio.
 */
export function createMcpHttp(gateway: Gateway, oauth: McpOAuthServer): McpHttpHandle {
  const sessions = new Map<string, HttpMcpSession>();
  let closed = false;

  const closeSession = async (id: string): Promise<void> => {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    try {
      await entry.server.close();
    } catch {
      /* ignore */
    }
    try {
      await entry.transport.close();
    } catch {
      /* ignore */
    }
  };

  const evictOldestIfNeeded = (): void => {
    while (sessions.size >= MAX_SESSIONS) {
      let oldest: HttpMcpSession | undefined;
      for (const entry of sessions.values()) {
        if (!oldest || entry.lastSeenAt < oldest.lastSeenAt) oldest = entry;
      }
      if (!oldest) break;
      log.info("mcp-http", `evicting idle session ${oldest.id.slice(0, 8)}`);
      void closeSession(oldest.id);
    }
  };

  const sweepTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const entry of sessions.values()) {
      if (entry.lastSeenAt < cutoff) {
        log.info("mcp-http", `closing expired session ${entry.id.slice(0, 8)}`);
        void closeSession(entry.id);
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();

  const mount = (app: Router): void => {
    const router = express.Router();

    router.use(oauth.authenticateMcp);
    router.use(express.json({ limit: "4mb" }));
    router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (err instanceof SyntaxError) {
        jsonRpcError(res, 400, -32700, "Parse error: Invalid JSON");
        return;
      }
      next(err);
    });

    router.post("/", async (req: Request, res: Response) => {
      if (closed) {
        jsonRpcError(res, 503, -32000, "Server is shutting down");
        return;
      }

      const sessionId = req.get("mcp-session-id")?.trim();
      if (sessionId) {
        const existing = sessions.get(sessionId);
        if (!existing) {
          jsonRpcError(res, 404, -32001, "Session not found");
          return;
        }
        existing.lastSeenAt = Date.now();
        try {
          await existing.transport.handleRequest(req, res, req.body);
        } catch (err) {
          log.warn("mcp-http", `session ${sessionId.slice(0, 8)} POST error: ${errorMessage(err)}`);
          jsonRpcError(res, 500, -32603, errorMessage(err));
        }
        return;
      }

      const ct = req.get("content-type") ?? "";
      if (!ct.toLowerCase().includes("application/json")) {
        jsonRpcError(res, 415, -32000, "Unsupported Media Type: Content-Type must be application/json");
        return;
      }

      if (!hasInitializeMessage(req.body)) {
        jsonRpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
        return;
      }

      evictOldestIfNeeded();

      const server = gateway.createServer();
      let registeredId: string | undefined;

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newId) => {
          registeredId = newId;
          sessions.set(newId, { id: newId, server, transport, lastSeenAt: Date.now() });
          log.info("mcp-http", `session ${newId.slice(0, 8)} connected`);
        },
        onsessionclosed: (closedId) => {
          if (sessions.delete(closedId)) {
            log.info("mcp-http", `session ${closedId.slice(0, 8)} closed`);
          }
        },
      });

      try {
        await gateway.attachServer(
          server,
          transport,
          () => {
            if (registeredId && sessions.delete(registeredId)) {
              log.info("mcp-http", `session ${registeredId.slice(0, 8)} disconnected`);
            }
          },
          {
            transport: "http",
            userAgent: req.get("user-agent"),
            getSessionId: () => transport.sessionId,
          },
        );
        await transport.handleRequest(req, res, req.body);
        gateway.noteClientReady(server);
      } catch (err) {
        log.warn("mcp-http", `initialize error: ${errorMessage(err)}`);
        jsonRpcError(res, 500, -32603, errorMessage(err));
      } finally {
        // If initialization failed before a session was established, clean up immediately.
        if (!registeredId) {
          try {
            await server.close();
          } catch {
            /* ignore */
          }
          try {
            await transport.close();
          } catch {
            /* ignore */
          }
        }
      }
    });

    router.get("/", async (req: Request, res: Response) => {
      const sessionId = req.get("mcp-session-id")?.trim();
      if (!sessionId) {
        jsonRpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        jsonRpcError(res, 404, -32001, "Session not found");
        return;
      }
      existing.lastSeenAt = Date.now();
      try {
        await existing.transport.handleRequest(req, res);
      } catch (err) {
        log.warn("mcp-http", `session ${sessionId.slice(0, 8)} GET error: ${errorMessage(err)}`);
        jsonRpcError(res, 500, -32603, errorMessage(err));
      }
    });

    router.delete("/", async (req: Request, res: Response) => {
      const sessionId = req.get("mcp-session-id")?.trim();
      if (!sessionId) {
        jsonRpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        jsonRpcError(res, 404, -32001, "Session not found");
        return;
      }
      try {
        await existing.transport.handleRequest(req, res);
      } catch (err) {
        log.warn("mcp-http", `session ${sessionId.slice(0, 8)} DELETE error: ${errorMessage(err)}`);
        jsonRpcError(res, 500, -32603, errorMessage(err));
      }
    });

    router.all("/", (_req: Request, res: Response) => {
      res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
      jsonRpcError(res, 405, -32000, "Method not allowed.");
    });

    app.use("/mcp", router);
  };

  const close = async (): Promise<void> => {
    closed = true;
    clearInterval(sweepTimer);
    const ids = [...sessions.keys()];
    await Promise.allSettled(ids.map((id) => closeSession(id)));
  };

  return {
    mount,
    close,
    sessionCount: () => sessions.size,
  };
}
