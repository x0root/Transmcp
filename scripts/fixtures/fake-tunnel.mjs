#!/usr/bin/env node
/**
 * Test stand-in for `ssh ... nokey@localhost.run`.
 *
 * Prints a localhost.run-style banner and stays alive until terminated. The
 * e2e suite points TRANSMCP_TUNNEL_COMMAND at this script so it can verify
 * tunnel wiring without depending on the public service.
 */
import { writeFileSync } from "node:fs";

const url = process.env.FAKE_TUNNEL_URL || "https://transmcp-e2e.lhr.life";
const pidFile = process.env.FAKE_TUNNEL_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid), { mode: 0o600 });

process.stdout.write("Welcome to localhost.run!\n");
setTimeout(() => {
  process.stdout.write(`<b>${url}</b> tunneled with tls termination, ${url}\n`);
}, 120);

const keepAlive = setInterval(() => {}, 1000);
const stop = () => {
  clearInterval(keepAlive);
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
