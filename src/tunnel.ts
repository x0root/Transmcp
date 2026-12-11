import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { errorMessage, appEnv } from "./util.js";

export interface TunnelOptions {
  /** Local dashboard port that the public host should forward to. */
  port: number;
  /** Abort startup or tear down an established tunnel. */
  signal?: AbortSignal;
  /** How long to wait for localhost.run to assign a public URL. */
  startupTimeoutMs?: number;
  /** Skip the public health check. Used by the test suite. */
  verify?: boolean;
}

export interface TunnelHandle {
  url: string;
  provider: "localhost.run";
  /** Resolves when the underlying ssh process exits. */
  closed: Promise<void>;
  stop: () => Promise<void>;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 40_000;
const VERIFY_TIMEOUT_MS = 20_000;
const TUNNEL_URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.(?:lhr\.life|localhost\.run)\b/gi;
const ANNOUNCED_URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.(?:lhr\.life|localhost\.run)\b/i;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const DOCS_URL_RE = /^https:\/\/(?:admin|docs|blog)\./i;

/** Extract the real public localhost.run URL from a banner or log stream. */
export function extractTunnelUrl(output: string): string | undefined {
  const plain = output.replace(ANSI_RE, "");

  // The tunnel line is the authoritative source. This avoids picking up the
  // admin/documentation links that localhost.run prints around it.
  for (const line of plain.split(/\r?\n/)) {
    if (!/tunneled with tls termination/i.test(line)) continue;
    const match = line.match(ANNOUNCED_URL_RE);
    if (match) return match[0];
  }

  const urls = Array.from(plain.matchAll(TUNNEL_URL_RE), (match) => match[0]);
  // The actual tunnel is a *.lhr.life address (sometimes with an extra label,
  // such as *.app.lhr.life), so prefer those before *.localhost.run fallbacks.
  const preferred = urls.find((candidate) => /\.lhr\.life$/i.test(candidate) && !DOCS_URL_RE.test(candidate));
  if (preferred) return preferred;
  return urls.find((candidate) => !DOCS_URL_RE.test(candidate));
}

function outputTail(output: string): string {
  const lines = output
    .replace(ANSI_RE, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6);
  return lines.length ? `\n${lines.join("\n")}` : "";
}

function tunnelCommand(port: number): { command: string; args: string[] } {
  // Test hook: allow the e2e suite to substitute a fake localhost.run process.
  const custom = appEnv("TUNNEL_COMMAND")?.trim();
  if (custom) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(custom);
    } catch {
      throw new Error("TRANSMCP_TUNNEL_COMMAND must be a JSON array of strings.");
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((part) => typeof part === "string")) {
      throw new Error("TRANSMCP_TUNNEL_COMMAND must be a non-empty JSON array of strings.");
    }
    return { command: parsed[0] as string, args: parsed.slice(1) as string[] };
  }

  let knownHosts = "";
  try {
    mkdirSync(dataDir(), { recursive: true, mode: 0o700 });
    knownHosts = join(dataDir(), "known_hosts");
  } catch {
    // ssh will report a useful error if the directory cannot be created.
  }

  return {
    command: "ssh",
    args: [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      ...(knownHosts ? ["-o", `UserKnownHostsFile="${knownHosts}"`] : []),
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=30",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ExitOnForwardFailure=yes",
      "-R",
      `80:127.0.0.1:${port}`,
      "nokey@localhost.run",
    ],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function waitForHealthy(url: string, deadline: number, signal?: AbortSignal): Promise<boolean> {
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    try {
      const response = await fetch(`${url}/healthz`, {
        signal: AbortSignal.timeout(5000),
        headers: { "cache-control": "no-store" },
      });
      if (response.ok) {
        const body = (await response.json()) as { ok?: unknown };
        if (body && body.ok === true) return true;
      }
    } catch {
      // The public route can take a few seconds to propagate.
    }
    await sleep(500);
  }
  return false;
}

/**
 * Open a temporary public HTTPS URL for the local dashboard using
 * localhost.run's keyless SSH remote forward. The returned URL is live until
 * the ssh process exits. The caller should stop() it during shutdown.
 */
export async function startLocalhostTunnel(options: TunnelOptions): Promise<TunnelHandle> {
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
    throw new Error(`Cannot tunnel an invalid local port: ${options.port}.`);
  }

  const { command, args } = tunnelCommand(options.port);
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });

  let output = "";
  let announcedUrl: string | undefined;
  let spawnError: Error | undefined;
  let exited = false;
  let exitInfo = "";
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const finish = (): void => {
    if (exited) return;
    exited = true;
    resolveClosed();
  };

  child.on("error", (err) => {
    spawnError = err;
    finish();
  });
  child.on("exit", (code, signal) => {
    exitInfo = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
    finish();
  });

  const append = (chunk: Buffer): void => {
    output += chunk.toString();
    // Remember the first announced URL before the rolling buffer is trimmed;
    // localhost.run prints a large QR block after it.
    if (!announcedUrl) announcedUrl = extractTunnelUrl(output);
    if (output.length > 32_000) output = output.slice(-32_000);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopPromise = new Promise<void>((resolve) => {
      if (exited) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        if (exited) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the signal.
        }
      }, 1500);
      killTimer.unref?.();

      const giveUp = setTimeout(resolve, 2500);
      giveUp.unref?.();

      child.once("exit", () => {
        clearTimeout(killTimer);
        clearTimeout(giveUp);
        resolve();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        // If the signal fails, the fallback timer above still resolves stop().
      }
    });
    return stopPromise;
  };

  const onAbort = (): void => {
    void stop();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      void stop();
      throw new Error("Tunnel startup was cancelled.");
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  const deadline = Date.now() + (options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
  let url: string | undefined;
  while (!url) {
    if (options.signal?.aborted) {
      await stop();
      throw new Error("Tunnel startup was cancelled.");
    }
    if (spawnError) {
      await stop();
      throw new Error(`Could not run "${command}" for the public tunnel: ${errorMessage(spawnError)}`);
    }
    if (exited) {
      throw new Error(`The tunnel process exited before it was ready (${exitInfo}).${outputTail(output)}`);
    }
    url = announcedUrl ?? extractTunnelUrl(output);
    if (url) break;
    if (Date.now() >= deadline) {
      await stop();
      throw new Error(`Timed out waiting for localhost.run to assign a public URL.${outputTail(output)}`);
    }
    await sleep(100);
  }

  const verify = options.verify !== false && appEnv("TUNNEL_VERIFY") !== "0";
  if (verify) {
    const healthy = await waitForHealthy(url, Date.now() + VERIFY_TIMEOUT_MS, options.signal);
    if (!healthy) {
      await stop();
      if (options.signal?.aborted) throw new Error("Tunnel startup was cancelled.");
      throw new Error(`The tunnel URL ${url} did not respond over the public internet.${outputTail(output)}`);
    }
  }

  if (exited) {
    throw new Error(`The tunnel process exited immediately after announcing ${url} (${exitInfo}).${outputTail(output)}`);
  }

  return {
    url,
    provider: "localhost.run",
    closed,
    stop,
  };
}
