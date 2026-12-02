import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createAlertWebhook, type AlertWebhookServer } from "../src/telemetry/AlertParser.js";
import type { NormalizedAlert } from "../src/types.js";

describe("alert webhook", () => {
  const received: NormalizedAlert[] = [];
  let server: AlertWebhookServer;
  let url: string;

  before(async () => {
    server = createAlertWebhook({
      onAlert: (a) => {
        received.push(a);
        return { alertId: a.id, incidentId: "inc-1" };
      },
      getIncident: (id) => (id === "inc-1" ? { id, status: "applied" } : undefined),
      authToken: "s3cret",
      maxBodyBytes: 2048,
    });
    ({ url } = await server.listen(0));
  });
  after(() => server.close());

  const post = (body: string, headers: Record<string, string> = { "x-tdai-token": "s3cret" }, path = "/webhook") =>
    fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  test("health check needs no token", async () => {
    const res = await fetch(`${url}/healthz`);
    assert.equal(res.status, 200);
  });

  test("accepts a valid alert with 202 and hands it to onAlert", async () => {
    const res = await post(JSON.stringify({ message: "boom", stackTrace: "at f (/app/a.js:1:1)" }));
    assert.equal(res.status, 202);
    const body = (await res.json()) as { accepted: Array<{ incidentId: string }> };
    assert.equal(body.accepted[0]?.incidentId, "inc-1");
    assert.equal(received.at(-1)?.message, "boom");
  });

  test("vendor-specific paths are accepted", async () => {
    const res = await post(JSON.stringify({ message: "x" }), undefined, "/webhook/grafana");
    assert.equal(res.status, 202);
  });

  test("rejects missing or wrong token", async () => {
    assert.equal((await post("{}", {})).status, 401);
    assert.equal((await post("{}", { authorization: "Bearer nope!" })).status, 401);
    assert.equal((await post(JSON.stringify({ message: "x" }), { authorization: "Bearer s3cret" })).status, 202);
  });

  test("400 on invalid JSON, 422 on unusable alert, 413 on oversized body", async () => {
    assert.equal((await post("{not json")).status, 400);
    assert.equal((await post(JSON.stringify({ nothing: true }))).status, 422);
    const big = await post(JSON.stringify({ message: "x".repeat(5000) })).catch(() => undefined);
    assert.ok(!big || big.status === 413);
  });

  test("405 / 404 for wrong method or route", async () => {
    const opts = { headers: { "x-tdai-token": "s3cret" } };
    assert.equal((await fetch(`${url}/webhook`, opts)).status, 405);
    assert.equal((await fetch(`${url}/nope`, opts)).status, 404);
  });

  test("serves incident status", async () => {
    const opts = { headers: { "x-tdai-token": "s3cret" } };
    const ok = await fetch(`${url}/incidents/inc-1`, opts);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { id: "inc-1", status: "applied" });
    assert.equal((await fetch(`${url}/incidents/other`, opts)).status, 404);
  });
});
