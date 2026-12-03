/**
 * End-to-end demo of the self-healing loop.
 *
 *   1. Profile the mock-app for real -> latency, query count, call-site stack trace.
 *   2. Turn that telemetry into a Grafana / Datadog / Prometheus webhook payload.
 *   3. POST it to TDAI (an embedded server, or --url for one you started with `npm start`).
 *   4. Follow the incident until it is applied or fails.
 *   5. Profile again and print before/after.
 *
 * Flags:
 *   --url <http://host:port>   send to a running TDAI instead of starting one
 *   --format grafana|datadog|prometheus   (default grafana)
 *   --llm anthropic|replay     (default: anthropic if credentials are set, else replay)
 *   --reset                    restore the buggy mock-app before running
 *   --target-ms <n>            latency SLO (default 200)
 *   --publish                  push the fix branch and open a GitHub PR (embedded TDAI only)
 *
 * TDAI accepts a patch only if the mock-app's profiler, run against the patched
 * sandbox, meets --target-ms; step 4 below just shows the same numbers live.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { createTdai, detectLlmMode, mockAppBenchmark, PACKAGE_ROOT, type LlmMode } from "../src/app.js";
import type { Incident } from "../src/types.js";
import { createLogger } from "../src/util/logger.js";
import type { MockAppTelemetry } from "./profile-mock-app.js";
import { resetMockApp } from "./reset-mock-app.js";

const run = promisify(execFile);
const c = {
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};

const { values: args } = parseArgs({
  options: {
    url: { type: "string" },
    format: { type: "string", default: "grafana" },
    llm: { type: "string" },
    reset: { type: "boolean", default: false },
    "target-ms": { type: "string", default: "200" },
    publish: { type: "boolean", default: false },
  },
});
const targetMs = Number(args["target-ms"]);
const mockAppDir = path.join(PACKAGE_ROOT, "mock-app");

async function profile(): Promise<MockAppTelemetry> {
  const tsxCli = path.join(PACKAGE_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const { stdout } = await run(process.execPath, [tsxCli, path.join(PACKAGE_ROOT, "scripts", "profile-mock-app.ts"), mockAppDir], {
    cwd: PACKAGE_ROOT,
  });
  return JSON.parse(stdout) as MockAppTelemetry;
}

function buildPayload(t: MockAppTelemetry, format: string): unknown {
  const q = t.hottestQuery;
  const isError = !t.ok && t.error;
  const title = isError
    ? `Unhandled exception in GET /api/orders/summary: ${t.error!.message}`
    : `N+1 query on GET /api/orders/summary: p95 ${t.durationMs}ms (SLO ${targetMs}ms)`;
  const description = isError
    ? t.error!.message
    : `"${q?.sql}" executed ${q?.count}x in a single request (${t.queryCount} queries total).`;
  const stack = isError ? t.error!.stack : q?.stack;

  if (format === "datadog") {
    return {
      id: `dd-${Date.now()}`,
      title,
      body: description,
      alert_type: "error",
      event_type: "query_alert_monitor",
      tags: ["service:orders-api", "env:production", isError ? "kind:exception" : "kind:slow_query"],
      stack_trace: stack,
      file: q?.file,
      line: q?.line,
      query: isError ? undefined : q?.sql,
      query_count: q?.count,
      duration_ms: t.durationMs,
      threshold_ms: targetMs,
    };
  }

  const alert = {
    status: "firing",
    labels: { alertname: "OrdersSummaryLatency", severity: "critical", service: "orders-api", kind: isError ? "exception" : "slow_query" },
    annotations: {
      summary: title,
      description,
      stack_trace: stack ?? "",
      "code.filepath": q?.file ?? "",
      "code.lineno": String(q?.line ?? ""),
      "db.statement": isError ? "" : (q?.sql ?? ""),
      query_count: String(q?.count ?? ""),
      observed_ms: String(t.durationMs),
      target_ms: String(targetMs),
    },
    startsAt: new Date().toISOString(),
    fingerprint: `orders-latency-${Date.now()}`,
    ...(format === "grafana" ? { dashboardURL: "http://grafana.local/d/orders", values: { A: t.durationMs } } : {}),
  };
  return format === "grafana"
    ? { receiver: "tdai", status: "firing", orgId: 1, alerts: [alert] }
    : { version: "4", status: "firing", receiver: "tdai", groupKey: "{}:{alertname=\"OrdersSummaryLatency\"}", alerts: [alert] };
}

async function followIncident(baseUrl: string, id: string): Promise<Incident> {
  let printed = 0;
  for (;;) {
    const res = await fetch(`${baseUrl}/incidents/${id}`);
    if (!res.ok) throw new Error(`GET /incidents/${id} -> ${res.status}`);
    const incident = (await res.json()) as Incident;
    for (const e of incident.events.slice(printed)) console.log(`   ${c.dim(e.at.slice(11, 19))}  ${e.message}`);
    printed = incident.events.length;
    if (["applied", "failed", "skipped"].includes(incident.status)) return incident;
    await new Promise((r) => setTimeout(r, 400));
  }
}

async function main(): Promise<number> {
  console.log(c.bold("\n▶ TelemetryDrivenAI — self-healing demo\n"));

  if (args.reset) {
    await resetMockApp();
    console.log(c.dim("  mock-app restored to its buggy state\n"));
  }

  console.log(c.bold("1. Profiling mock-app (GET /api/orders/summary)…"));
  const before = await profile();
  console.log(`   latency ${c.red(`${before.durationMs} ms`)}, ${c.red(`${before.queryCount} queries`)}, ${before.ok ? "ok" : c.red(`error: ${before.error?.message}`)}`);
  if (before.ok && before.durationMs <= targetMs) {
    console.log(c.green(`\n   Already within the ${targetMs} ms SLO — nothing to heal. Run with --reset to restore the bug.\n`));
    return 0;
  }

  const format = args.format!;
  const payload = buildPayload(before, format);
  console.log(c.bold(`\n2. Firing ${format} alert`));
  console.log(c.dim(`   ${JSON.stringify(payload).slice(0, 160)}…`));

  let baseUrl = args.url;
  let stop = async () => {};
  if (!baseUrl) {
    const llm = (args.llm as LlmMode | undefined) ?? detectLlmMode();
    const tdai = createTdai({
      workspaceRoot: PACKAGE_ROOT,
      pathMappings: [{ from: "/app", to: "mock-app" }],
      llm,
      benchmark: mockAppBenchmark(),
      publish: args.publish,
      logger: createLogger("tdai", () => {}), // events are streamed below instead
    });
    const { url } = await tdai.webhook.listen(0);
    baseUrl = url;
    stop = () => tdai.webhook.close();
    console.log(c.dim(`   embedded TDAI at ${url} using ${tdai.modelClient.name}`));
    if (llm === "replay") {
      console.log(c.dim("   (no Anthropic credentials found: replaying a recorded Claude response; set ANTHROPIC_API_KEY for a live run)"));
    }
  } else if (args.publish) {
    console.log(c.dim("   --publish is ignored with --url: start that server with `npm start -- --publish` instead"));
  }

  try {
    const res = await fetch(`${baseUrl}/webhook/${format}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(process.env.TDAI_TOKEN ? { "x-tdai-token": process.env.TDAI_TOKEN } : {}) },
      body: JSON.stringify(payload),
    });
    const ack = (await res.json()) as { accepted?: Array<{ incidentId: string }>; error?: string };
    if (res.status !== 202 || !ack.accepted?.[0]) throw new Error(`Webhook rejected alert: ${res.status} ${ack.error ?? ""}`);

    console.log(c.bold("\n3. TDAI remediation loop"));
    const incident = await followIncident(baseUrl, ack.accepted[0].incidentId);

    if (incident.status !== "applied") {
      console.log(c.red(`\n✗ Incident ${incident.status}: ${incident.error ?? ""}\n`));
      const last = incident.attempts.at(-1)?.validation?.output;
      if (last) console.log(c.dim(last.slice(-2000)));
      return 1;
    }

    console.log(c.bold("\n4. Re-profiling patched mock-app…"));
    const after = await profile();
    const speedup = before.durationMs / Math.max(after.durationMs, 1);
    console.log(`   latency  ${c.red(`${before.durationMs} ms`)} → ${c.green(`${after.durationMs} ms`)}  (${speedup.toFixed(0)}× faster)`);
    console.log(`   queries  ${c.red(String(before.queryCount))} → ${c.green(String(after.queryCount))}`);
    console.log(`   SLO      ${after.durationMs <= targetMs ? c.green(`met (≤ ${targetMs} ms)`) : c.red(`missed (> ${targetMs} ms)`)}`);

    const pr = incident.pullRequest!;
    const rel = path.relative(PACKAGE_ROOT, pr.directory);
    console.log(c.bold("\n5. Pull request prepared"));
    console.log(`   branch  ${c.cyan(pr.branch)}`);
    console.log(`   title   ${pr.title}`);
    console.log(`   files   ${pr.files.join(", ")}`);
    console.log(`   body    ${rel}/PR.md   diff ${rel}/patch.diff`);
    const pub = pr.publication;
    if (pub) {
      console.log(c.bold(`\n6. Publish`));
      console.log(`   ${pub.published ? c.green(pub.message) : pub.message.split("\n").join("\n   ")}`);
    }
    console.log(c.dim(`\n   Restore the bug and run again with: npm run simulate -- --reset\n`));
    return after.durationMs <= targetMs ? 0 : 1;
  } finally {
    await stop();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(c.red(`\nSimulation failed: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  },
);
