#!/usr/bin/env node
/**
 * Load / stress test for Transmcp.
 *
 * Starts a 150-tool fixture MCP server plus the real dashboard-only gateway,
 * then exercises:
 *   - concurrent /mcp sessions (initialize + tools/list + tools/call)
 *   - concurrent dashboard API traffic
 *   - SSE reconnects on /api/events
 *   - add/remove churn against the dashboard API
 *   - a large bridged tool list
 *
 * Every MCP call and HTTP request must succeed, and the run finishes with a
 * latency summary. Exit code is non-zero on any failed request or assertion.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(root, "dist", "index.js");
const httpFixture = join(root, "scripts", "fixtures", "mcp-http-server.mjs");

const SESSIONS = Number(process.env.STRESS_SESSIONS || "32");
const CALLS = Number(process.env.STRESS_CALLS || "8");
const API_REQUESTS = Number(process.env.STRESS_API || "200");
const EXTRA_TOOLS = Number(process.env.STRESS_TOOLS || "150");
const CHURN = Number(process.env.STRESS_CHURN || "8");
const SSE_RECONNECTS = Number(process.env.STRESS_SSE || "10");

const children = new Set();
const latencies = [];
let failures = 0;
let tempDir = "";

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function childEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...extra };
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    /* already gone */
  }
}

function track(child) {
  children.add(child);
  child.on("exit", () => children.delete(child));
  return child;
}

function startFixture() {
  const child = track(
    spawn(process.execPath, [httpFixture], {
      cwd: root,
      env: childEnv({
        FIXTURE_MODE: "open",
        FIXTURE_TRANSPORTS: "http",
        FIXTURE_NAME: "stress-fixture",
        FIXTURE_TOOL_COUNT: String(EXTRA_TOOLS),
        PORT: "0",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  child.stderr.on("data", () => {});

  return new Promise((done, fail) => {
    let out = "";
    const timer = setTimeout(() => fail(new Error("stress fixture did not print its port")), 15000);
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
      const line = out.split("\n")[0].trim();
      if (!line) return;
      try {
        const info = JSON.parse(line);
        clearTimeout(timer);
        done({ child, origin: info.origin, httpUrl: `${info.origin}/mcp` });
      } catch {
        /* wait for the full line */
      }
    });
  });
}

function startGateway() {
  const child = track(
    spawn(process.execPath, [entry, "--dashboard-only", "--port", "0", "--host", "127.0.0.1"], {
      cwd: root,
      env: childEnv({ TRANSMCP_DATA_DIR: tempDir, TRANSMCP_TOKEN: "" }),
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  let buffer = "";
  child.stderr.on("data", (chunk) => {
    buffer += chunk.toString();
  });

  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`gateway never printed its URL:\n${buffer}`)), 20000);
    const poll = setInterval(() => {
      const match = buffer.match(/listening at (http:\/\/[^\s]+)/);
      if (!match) return;
      clearInterval(poll);
      clearTimeout(timer);
      done({ child, base: match[1].replace(/\/+$/, "") });
    }, 50);
  });
}

function record(started, ok) {
  latencies.push(Date.now() - started);
  if (!ok) failures += 1;
}

async function request(url, options = {}, timeout = 15000) {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout), ...options });
    const text = await response.text();
    record(started, response.ok);
    return { status: response.status, headers: response.headers, text };
  } catch (error) {
    record(started, false);
    throw error;
  }
}

function parseRpc(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) continue;
    try {
      return JSON.parse(line.slice(5).trim());
    } catch {
      /* keep scanning */
    }
  }
  return null;
}

async function rpc(base, sessionId, body) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = "2025-06-18";
  }
  const response = await request(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
  if (response.status !== 200 && response.status !== 202) {
    throw new Error(`mcp ${body.method} returned ${response.status}: ${response.text.slice(0, 200)}`);
  }
  return { response, rpc: parseRpc(response.text) };
}

async function openSession(base, index) {
  const init = await rpc(base, null, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: `stress-${index}`, version: "1.0.0" },
    },
  });
  const sessionId = init.response.headers.get("mcp-session-id");
  if (!sessionId) throw new Error("initialize did not issue an mcp-session-id");
  if (!init.rpc?.result) throw new Error("initialize returned no result");

  await rpc(base, sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
  return sessionId;
}

async function closeSession(base, sessionId) {
  const response = await request(`${base}/mcp`, {
    method: "DELETE",
    headers: { "mcp-session-id": sessionId },
  });
  return response.status;
}

async function runSession(base, index) {
  const sessionId = await openSession(base, index);

  const listed = await rpc(base, sessionId, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = listed.rpc?.result?.tools ?? [];
  if (!tools.some((tool) => tool.name === "big__echo")) {
    throw new Error(`session ${index}: big__echo missing from ${tools.length} tools`);
  }

  for (let callIndex = 0; callIndex < CALLS; callIndex += 1) {
    const result = await rpc(base, sessionId, {
      jsonrpc: "2.0",
      id: 10 + callIndex,
      method: "tools/call",
      params: {
        name: callIndex % 3 === 0 ? "big__add" : "big__echo",
        arguments:
          callIndex % 3 === 0
            ? { a: index, b: callIndex }
            : { message: `s${index}-c${callIndex}` },
      },
    });
    const content = result.rpc?.result?.content ?? [];
    const value = content.find((part) => part.type === "text")?.text ?? "";
    if (!value) throw new Error(`session ${index} call ${callIndex} returned no text`);
    if (callIndex % 3 === 0 && Number(value) !== index + callIndex) {
      throw new Error(`session ${index} add returned ${value}`);
    }
  }

  return { sessionId, toolCount: tools.length };
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  return results;
}

async function main() {
  tempDir = mkdtempSync(join(tmpdir(), "transmcp-stress-"));
  console.log(
    `Transmcp stress test — sessions=${SESSIONS} calls/session=${CALLS} api=${API_REQUESTS} ` +
      `tools=${EXTRA_TOOLS + 3} churn=${CHURN} sse=${SSE_RECONNECTS}`,
  );

  const fixture = await startFixture();
  const gateway = await startGateway();
  const base = gateway.base;
  console.log(`• gateway ${base}`);
  console.log(`• fixture ${fixture.origin} (${EXTRA_TOOLS + 3} tools)`);

  const add = await request(`${base}/api/servers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "big", name: "Stress fixture", transport: "auto", url: fixture.httpUrl }),
  });
  if (add.status !== 201 && add.status !== 200) throw new Error(`add server failed: ${add.status} ${add.text}`);
  const added = JSON.parse(add.text);
  if (added?.server?.status !== "connected") {
    throw new Error(`stress server did not connect: ${add.text.slice(0, 300)}`);
  }

  const startedAt = Date.now();

  // --- concurrent MCP sessions ------------------------------------------
  const sessions = await pool(Array.from({ length: SESSIONS }, (_, index) => index), 16, (index) => runSession(base, index));
  const toolCount = sessions[0]?.toolCount ?? 0;
  if (toolCount < EXTRA_TOOLS + 3) {
    throw new Error(`bridged tool list is short: ${toolCount} < ${EXTRA_TOOLS + 3}`);
  }
  const listMs = Date.now() - startedAt;
  console.log(`• ${SESSIONS} MCP sessions × (init + list ${toolCount} tools + ${CALLS} calls) in ${listMs} ms`);

  // --- concurrent dashboard API traffic ---------------------------------
  const endpoints = ["/healthz", "/api/servers", "/api/clients", "/api/logs?limit=50", "/api/self"];
  const apiStarted = Date.now();
  await pool(Array.from({ length: API_REQUESTS }, (_, index) => index), 24, async (index) => {
    const response = await request(`${base}${endpoints[index % endpoints.length]}`);
    if (response.status !== 200) throw new Error(`${endpoints[index % endpoints.length]} returned ${response.status}`);
  });
  console.log(`• ${API_REQUESTS} dashboard API requests in ${Date.now() - apiStarted} ms`);

  // --- SSE reconnects ----------------------------------------------------
  const sseStarted = Date.now();
  for (let index = 0; index < SSE_RECONNECTS; index += 1) {
    const controller = new AbortController();
    const response = await fetch(`${base}/api/events`, { signal: controller.signal });
    if (!response.ok) throw new Error(`/api/events returned ${response.status}`);
    const reader = response.body?.getReader();
    if (!reader) throw new Error("/api/events has no body");
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value ?? new Uint8Array());
    if (!chunk.includes("hello")) throw new Error(`SSE stream did not start with hello: ${chunk.slice(0, 120)}`);
    controller.abort();
    record(sseStarted, true);
  }
  console.log(`• ${SSE_RECONNECTS} SSE reconnects in ${Date.now() - sseStarted} ms`);

  // --- add/remove churn --------------------------------------------------
  const churnStarted = Date.now();
  await pool(Array.from({ length: CHURN }, (_, index) => index), 6, async (index) => {
    const id = `churn-${index}`;
    const created = await request(`${base}/api/servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, name: `Churn ${index}`, transport: "auto", url: fixture.httpUrl }),
    });
    if (created.status !== 201 && created.status !== 200) {
      throw new Error(`churn add ${id} returned ${created.status}: ${created.text.slice(0, 200)}`);
    }
    const removed = await request(`${base}/api/servers/${id}`, { method: "DELETE" });
    if (removed.status !== 200) throw new Error(`churn remove ${id} returned ${removed.status}`);
  });
  console.log(`• ${CHURN} add/connect/remove cycles in ${Date.now() - churnStarted} ms`);

  // --- client tracking sanity -------------------------------------------
  const clients = await request(`${base}/api/clients`);
  const clientData = JSON.parse(clients.text);
  if (!Array.isArray(clientData.clients) || clientData.clients.length < SESSIONS) {
    throw new Error(`expected ${SESSIONS}+ tracked clients, saw ${clientData.clients?.length}`);
  }
  const connectEvents = (clientData.events ?? []).filter((event) => event.type === "connected").length;
  // /api/clients returns the most recent 30 events by design.
  const expectedEvents = Math.min(SESSIONS, 30);
  if (connectEvents < expectedEvents) {
    throw new Error(`expected ${expectedEvents}+ connect events, saw ${connectEvents}`);
  }

  // --- close every session ----------------------------------------------
  const closeStarted = Date.now();
  await pool(sessions.map((session) => session.sessionId), 16, (sessionId) => closeSession(base, sessionId));
  await sleep(500);
  const afterClose = JSON.parse((await request(`${base}/api/clients`)).text);
  console.log(
    `• ${sessions.length} sessions closed in ${Date.now() - closeStarted} ms; ` +
      `${afterClose.clients?.length ?? "?"} still tracked`,
  );

  // --- summary -----------------------------------------------------------
  const servers = JSON.parse((await request(`${base}/api/servers`)).text);
  if (servers.servers?.length !== 1) {
    throw new Error(`expected only the stress server to remain, saw ${servers.servers?.length}`);
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const pick = (fraction) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
  const total = Date.now() - startedAt;
  console.log("");
  console.log(
    `✓ stress run completed in ${total} ms — requests=${latencies.length} failures=${failures} ` +
      `p50=${pick(0.5)}ms p95=${pick(0.95)}ms p99=${pick(0.99)}ms max=${sorted[sorted.length - 1] ?? 0}ms`,
  );

  if (failures > 0) throw new Error(`${failures} request(s) failed`);
  if (latencies.some((value) => value < 0)) throw new Error("negative latency");
}

main()
  .then(() => {
    for (const child of children) killChild(child);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((error) => {
    console.error(`\n✗ stress test failed: ${error.message}`);
    for (const child of children) killChild(child);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    setTimeout(() => process.exit(1), 200).unref();
  });
