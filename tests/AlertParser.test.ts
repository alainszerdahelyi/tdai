import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { AlertParseError, parseAlertPayload, parseDurationMs } from "../src/telemetry/AlertParser.js";

const STACK = `Error: slow query span
    at Module.getOrderSummaries (/app/src/orders.js:23:33)
    at async handler (/app/src/server.js:10:5)`;

describe("parseDurationMs", () => {
  test("parses numbers and unit strings", () => {
    assert.equal(parseDurationMs(250), 250);
    assert.equal(parseDurationMs("250"), 250);
    assert.equal(parseDurationMs("250ms"), 250);
    assert.equal(parseDurationMs("3.2s"), 3200);
    assert.equal(parseDurationMs("1m"), 60_000);
    assert.equal(parseDurationMs("500us"), 0.5);
  });
  test("rejects garbage", () => {
    assert.equal(parseDurationMs("fast"), undefined);
    assert.equal(parseDurationMs(-1), undefined);
    assert.equal(parseDurationMs(Number.NaN), undefined);
    assert.equal(parseDurationMs(null), undefined);
  });
});

describe("Grafana / Alertmanager payloads", () => {
  const grafana = {
    receiver: "tdai",
    status: "firing",
    orgId: 1,
    commonLabels: { service: "orders-api" },
    alerts: [
      {
        status: "firing",
        labels: { alertname: "OrdersLatency", severity: "critical" },
        annotations: {
          summary: "N+1 query on /orders",
          description: "customers query ran 200x",
          stack_trace: STACK,
          "code.filepath": "/app/src/orders.js",
          "code.lineno": "23",
          "db.statement": "SELECT * FROM customers WHERE id = ?",
          query_count: "200",
          target_ms: "200",
        },
        values: { A: 3120 },
        dashboardURL: "http://grafana/d/1",
        fingerprint: "abc123",
      },
      { status: "resolved", labels: { alertname: "Old" }, annotations: { summary: "old" } },
    ],
  };

  test("normalizes a firing Grafana alert", () => {
    const [alert, ...rest] = parseAlertPayload(grafana);
    assert.equal(rest.length, 0, "resolved alerts are dropped");
    assert.ok(alert);
    assert.equal(alert.source, "grafana");
    assert.equal(alert.kind, "slow_query");
    assert.equal(alert.severity, "critical");
    assert.equal(alert.service, "orders-api");
    assert.equal(alert.title, "N+1 query on /orders");
    assert.equal(alert.filePath, "/app/src/orders.js");
    assert.equal(alert.line, 23);
    assert.equal(alert.queryCount, 200);
    assert.equal(alert.observedMs, 3120, "falls back to Grafana values");
    assert.equal(alert.targetMs, 200);
    assert.equal(alert.fingerprint, "abc123");
    assert.match(alert.stackTrace ?? "", /orders\.js:23/);
  });

  test("detects Prometheus Alertmanager when Grafana markers are absent", () => {
    const [alert] = parseAlertPayload({
      version: "4",
      alerts: [{ status: "firing", labels: { alertname: "HighLatency", job: "api" }, annotations: { description: "p95 high", p95: "1.5s", threshold: "300ms" } }],
    });
    assert.equal(alert?.source, "prometheus");
    assert.equal(alert?.kind, "high_latency");
    assert.equal(alert?.service, "api");
    assert.equal(alert?.observedMs, 1500);
    assert.equal(alert?.targetMs, 300);
    assert.equal(alert?.severity, "warning");
  });
});

test("parses a Datadog webhook with tags", () => {
  const [alert] = parseAlertPayload({
    id: "dd-1",
    title: "[Triggered] Errors on checkout",
    body: "TypeError: Cannot read properties of undefined (reading 'name')",
    alert_type: "error",
    tags: "service:checkout,env:prod",
    stack_trace: STACK,
  });
  assert.equal(alert?.source, "datadog");
  assert.equal(alert?.id, "dd-1");
  assert.equal(alert?.kind, "exception");
  assert.equal(alert?.severity, "critical");
  assert.equal(alert?.service, "checkout");
  assert.equal(alert?.labels.env, "prod");
});

test("parses the generic format and infers kind", () => {
  const [alert] = parseAlertPayload({ message: "slow", query: "SELECT 1", durationMs: "2s" });
  assert.equal(alert?.source, "generic");
  assert.equal(alert?.kind, "slow_query");
  assert.equal(alert?.observedMs, 2000);
});

test("fingerprints are stable for the same problem", () => {
  const a = parseAlertPayload({ message: "boom", stackTrace: STACK, file: "/app/x.js" })[0]!;
  const b = parseAlertPayload({ message: "boom", stackTrace: STACK, file: "/app/x.js" })[0]!;
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.id, b.id);
});

test("rejects non-objects and empty alerts", () => {
  assert.throws(() => parseAlertPayload("nope"), AlertParseError);
  assert.throws(() => parseAlertPayload([1, 2]), AlertParseError);
  assert.throws(() => parseAlertPayload({ foo: "bar" }), AlertParseError);
});
