export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  /** Monotonic sequence number, used by the dashboard to de-duplicate entries. */
  seq: number;
  time: string;
  level: LogLevel;
  source: string;
  message: string;
}

type LogListener = (entry: LogEntry) => void;

const MAX_BUFFER = 1000;
const buffer: LogEntry[] = [];
const listeners = new Set<LogListener>();
let sequence = 0;

function emit(level: LogLevel, source: string, message: string): void {
  const entry: LogEntry = {
    seq: ++sequence,
    time: new Date().toISOString(),
    level,
    source,
    message,
  };
  buffer.push(entry);
  if (buffer.length > MAX_BUFFER) buffer.shift();

  for (const listener of listeners) {
    try {
      listener(entry);
    } catch {
      // Dashboard subscribers must never break the gateway.
    }
  }

  // stdout belongs to the MCP stdio transport — logs always go to stderr.
  process.stderr.write(`[${entry.time}] ${level.toUpperCase().padEnd(5)} ${source}: ${message}\n`);
}

export const log = {
  debug(source: string, message: string): void {
    emit("debug", source, message);
  },
  info(source: string, message: string): void {
    emit("info", source, message);
  },
  warn(source: string, message: string): void {
    emit("warn", source, message);
  },
  error(source: string, message: string): void {
    emit("error", source, message);
  },
};

export function recentLogs(limit = 200): LogEntry[] {
  return buffer.slice(-limit);
}

export function onLog(listener: LogListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
