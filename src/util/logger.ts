export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const fmt = (meta?: Record<string, unknown>) =>
  meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";

export function createLogger(scope: string, sink: (line: string) => void = console.log): Logger {
  const write = (level: string, message: string, meta?: Record<string, unknown>) =>
    sink(`${new Date().toISOString()} ${level.padEnd(5)} [${scope}] ${message}${fmt(meta)}`);
  return {
    info: (m, meta) => write("INFO", m, meta),
    warn: (m, meta) => write("WARN", m, meta),
    error: (m, meta) => write("ERROR", m, meta),
  };
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };
