/**
 * Runs the mock-app's order-summary endpoint once and emits APM-style telemetry
 * as JSON on stdout: latency, query count, the hottest repeated query and the
 * stack trace of its call site.
 *
 * Stack paths are rewritten to how they would appear inside a production
 * container (/app/src/orders.js), so TDAI has to map them back to the workspace.
 *
 * Usage: tsx scripts/profile-mock-app.ts [mockAppDir] [latencyMs]
 *
 * TDAI also uses it as the mock-app's benchmark: it runs inside the sandbox
 * against the patched code, and the patch must meet the alert's target.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface MockAppTelemetry {
  ok: boolean;
  durationMs: number;
  queryCount: number;
  rows: number;
  hottestQuery?: { sql: string; count: number; stack: string; file?: string; line?: number };
  error?: { message: string; stack: string };
}

const appDir = path.resolve(process.argv[2] ?? "mock-app");
const CONTAINER_ROOT = "/app";

function toContainerPaths(stack: string): string {
  return stack
    .split(appDir)
    .join(CONTAINER_ROOT)
    .replace(/(\/app\/[\w/.-]+)\.ts:/g, "$1.js:"); // production runs compiled JS
}

/** Like an APM span: attribute the query to the first frame outside the DB driver. */
function callSiteStack(stack: string): string {
  return stack
    .split("\n")
    .slice(1)
    .filter((l) => !l.includes(`${path.sep}db.ts`))
    .join("\n");
}

const db = await import(pathToFileURL(path.join(appDir, "src", "db.ts")).href);
const orders = await import(pathToFileURL(path.join(appDir, "src", "orders.ts")).href);

const latencyMs = process.argv[3] !== undefined ? Number(process.argv[3]) : 15;
const database = db.createSeededDatabase({ orderCount: 200, customerCount: 50, latencyMs });
const started = performance.now();
const result: MockAppTelemetry = { ok: true, durationMs: 0, queryCount: 0, rows: 0 };

try {
  const rows = await orders.getOrderSummaries(database);
  result.rows = rows.length;
} catch (err) {
  const e = err as Error;
  result.ok = false;
  result.error = { message: e.message, stack: toContainerPaths(e.stack ?? "") };
}
result.durationMs = Math.round(performance.now() - started);
result.queryCount = database.queryCount;

const bySql = new Map<string, { count: number; stack: string }>();
for (const q of database.queryLog as Array<{ sql: string; stack: string }>) {
  const entry = bySql.get(q.sql) ?? { count: 0, stack: q.stack };
  entry.count++;
  bySql.set(q.sql, entry);
}
const hottest = [...bySql.entries()].sort((a, b) => b[1].count - a[1].count)[0];
if (hottest) {
  const stack = toContainerPaths(callSiteStack(hottest[1].stack))
    .split("\n")
    .filter((l) => l.includes(`${CONTAINER_ROOT}/`)) // drop the profiler harness's own frames
    .join("\n");
  const top = /\((\/app\/[^:]+):(\d+):\d+\)/.exec(stack);
  result.hottestQuery = {
    sql: hottest[0],
    count: hottest[1].count,
    stack: `Error: slow query span\n${stack}`,
    file: top?.[1],
    line: top ? Number(top[2]) : undefined,
  };
}

process.stdout.write(JSON.stringify(result));
