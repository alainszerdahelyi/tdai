import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTdai, PACKAGE_ROOT } from "../src/app.js";
import { AgentBridgeError, type PatchModelClient, type PatchRequest } from "../src/patcher/AgentBridge.js";
import { parseAlertPayload } from "../src/telemetry/AlertParser.js";
import type { PatchProposal } from "../src/types.js";
import { silentLogger } from "../src/util/logger.js";

const recording = JSON.parse(
  await fs.readFile(path.join(PACKAGE_ROOT, "examples", "replays", "mock-app__src__orders.ts.json"), "utf8"),
) as PatchProposal;

/** A fresh workspace containing the buggy mock-app. */
async function makeWorkspace(): Promise<string> {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-ws-"));
  await fs.cp(path.join(PACKAGE_ROOT, "mock-app"), path.join(ws, "mock-app"), { recursive: true });
  await fs.copyFile(path.join(PACKAGE_ROOT, "examples", "fixtures", "orders.buggy.ts"), path.join(ws, "mock-app", "src", "orders.ts"));
  await fs.rm(path.join(ws, "mock-app", "tests", "orders.tdai.test.ts"), { force: true });
  return ws;
}

const n1Alert = () =>
  parseAlertPayload({
    receiver: "tdai",
    orgId: 1,
    alerts: [
      {
        status: "firing",
        labels: { alertname: "OrdersLatency", severity: "critical", service: "orders-api" },
        annotations: {
          summary: "N+1 query on /api/orders/summary",
          stack_trace: "Error: slow query span\n    at Module.getOrderSummaries (/app/src/orders.js:23:33)",
          "db.statement": "SELECT * FROM customers WHERE id = ?",
          query_count: "200",
          observed_ms: "3200",
          target_ms: "200",
        },
      },
    ],
  })[0]!;

class ScriptedClient implements PatchModelClient {
  readonly name = "scripted";
  readonly requests: PatchRequest[] = [];
  constructor(private readonly responses: Array<PatchProposal | Error>) {}
  async generate(_p: unknown, req: PatchRequest): Promise<PatchProposal> {
    this.requests.push(req);
    const next = this.responses.shift();
    if (!next) throw new Error("script exhausted");
    if (next instanceof Error) throw next;
    return next;
  }
}

describe("RemediationPipeline (end to end, real sandbox test runs)", () => {
  let ws: string;
  beforeEach(async () => {
    ws = await makeWorkspace();
  });
  afterEach(() => fs.rm(ws, { recursive: true, force: true }));

  const make = (extra: Partial<Parameters<typeof createTdai>[0]> = {}) =>
    createTdai({ workspaceRoot: ws, pathMappings: [{ from: "/app", to: "mock-app" }], llm: "replay", logger: silentLogger, ...extra });

  test("heals the N+1 bug: locates, validates, applies, prepares a PR", async () => {
    const { pipeline } = make();
    const incident = await pipeline.handle(n1Alert());

    assert.equal(incident.status, "applied", incident.error);
    assert.equal(incident.location?.relativePath, "mock-app/src/orders.ts");
    assert.equal(incident.attempts.length, 1);
    assert.equal(incident.attempts[0]?.validation?.passed, true);

    const patched = await fs.readFile(path.join(ws, "mock-app/src/orders.ts"), "utf8");
    assert.match(patched, /WHERE id IN/);
    await fs.access(path.join(ws, "mock-app/tests/orders.tdai.test.ts"));
    await fs.access(path.join(ws, ".tdai/backups", incident.id, "orders.ts"));

    const pr = incident.pullRequest!;
    assert.match(pr.branch, /^tdai\/slow-query-orders-ts-/);
    assert.equal(pr.title, "fix(orders-api): Batch the customer lookup");
    assert.match(pr.diff, /^-\s+for \(const order of orders\)/m);
    assert.match(await fs.readFile(path.join(pr.directory, "PR.md"), "utf8"), /### Root cause/);
    const meta = JSON.parse(await fs.readFile(path.join(pr.directory, "pr.json"), "utf8"));
    assert.deepEqual(meta.files, ["mock-app/src/orders.ts", "mock-app/tests/orders.tdai.test.ts"]);
  });

  test("feeds a failing validation back to the model and retries", async () => {
    // First attempt "fixes" performance but changes the output -> existing tests fail.
    const broken: PatchProposal = {
      ...recording,
      patchedSource: recording.patchedSource.replace('total: formatCents(order.totalCents)', 'total: "$0.00"'),
    };
    const client = new ScriptedClient([broken, recording]);
    const { pipeline } = make({ modelClient: client });
    const incident = await pipeline.handle(n1Alert());

    assert.equal(incident.status, "applied", incident.error);
    assert.equal(incident.attempts.length, 2);
    assert.equal(incident.attempts[0]?.validation?.passed, false);
    assert.equal(client.requests[0]?.previousAttempt, undefined);
    assert.match(client.requests[1]?.previousAttempt?.failureLog ?? "", /not ok|fail/i);
  });

  test("fails safely and leaves the source untouched when no patch validates", async () => {
    const original = await fs.readFile(path.join(ws, "mock-app/src/orders.ts"), "utf8");
    const useless: PatchProposal = { ...recording, patchedSource: original.replace("Backs GET", "Serves GET") };
    const client = new ScriptedClient([useless, new Error("model unavailable")]);
    const { pipeline } = make({ modelClient: client, maxAttempts: 2 });
    const incident = await pipeline.handle(n1Alert());

    assert.equal(incident.status, "failed");
    assert.match(incident.error ?? "", /No valid patch after 2/);
    assert.equal(incident.attempts[1]?.error, "model unavailable");
    assert.equal(await fs.readFile(path.join(ws, "mock-app/src/orders.ts"), "utf8"), original);
    await assert.rejects(fs.access(path.join(ws, "mock-app/tests/orders.tdai.test.ts")));
  });

  test("does not retry non-retryable model errors such as bad credentials", async () => {
    const client = new ScriptedClient([new AgentBridgeError("Anthropic authentication failed", { retryable: false }), recording]);
    const { pipeline } = make({ modelClient: client });
    const incident = await pipeline.handle(n1Alert());
    assert.equal(incident.status, "failed");
    assert.equal(incident.attempts.length, 1);
    assert.match(incident.error ?? "", /not retried/);
  });

  test("dry run validates and prepares the PR without writing to the workspace", async () => {
    const original = await fs.readFile(path.join(ws, "mock-app/src/orders.ts"), "utf8");
    const { pipeline } = make({ dryRun: true });
    const incident = await pipeline.handle(n1Alert());
    assert.equal(incident.status, "applied");
    assert.ok(incident.pullRequest);
    assert.equal(await fs.readFile(path.join(ws, "mock-app/src/orders.ts"), "utf8"), original);
  });

  test("fails when the alert cannot be mapped to a file", async () => {
    const { pipeline } = make();
    const alert = parseAlertPayload({ message: "boom", stackTrace: "at f (/somewhere/else/unknown_thing.go:3)" })[0]!;
    const incident = await pipeline.handle(alert);
    assert.equal(incident.status, "failed");
    assert.match(incident.error ?? "", /Could not map/);
  });

  test("skips low-severity alerts and deduplicates repeated firings", async () => {
    const { pipeline } = make();
    const info = parseAlertPayload({ message: "fyi", severity: "info", file: "mock-app/src/orders.ts" })[0]!;
    assert.equal((await pipeline.handle(info)).status, "skipped");

    const alert = n1Alert();
    const first = pipeline.submit(alert);
    const second = pipeline.submit({ ...alert, id: "again" });
    assert.equal(second.deduplicated, true);
    assert.equal(second.incidentId, first.incidentId);
    await pipeline.idle();
  });

  test("webhook -> pipeline over HTTP", async () => {
    const { webhook, pipeline } = make();
    const { url } = await webhook.listen(0);
    try {
      const res = await fetch(`${url}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "slow_query",
          severity: "critical",
          message: "N+1",
          stackTrace: "at getOrderSummaries (/app/src/orders.js:23:33)",
          query: "SELECT * FROM customers WHERE id = ?",
        }),
      });
      assert.equal(res.status, 202);
      const { accepted } = (await res.json()) as { accepted: Array<{ incidentId: string }> };
      const done = await pipeline.waitFor(accepted[0]!.incidentId);
      assert.equal(done.status, "applied", done.error);
      const status = await (await fetch(`${url}/incidents/${done.id}`)).json();
      assert.equal((status as { status: string }).status, "applied");
    } finally {
      await webhook.close();
    }
  });
});
