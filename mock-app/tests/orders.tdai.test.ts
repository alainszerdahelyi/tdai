import { test } from "node:test";
import assert from "node:assert/strict";
import { getOrderSummaries } from "../src/orders.js";
import { createSeededDatabase, FakeDatabase } from "../src/db.js";

const tiers = ["free", "pro", "enterprise"] as const;

function expectedSummaries(orderCount: number, customerCount: number, orphanEvery: number) {
  return Array.from({ length: orderCount }, (_, i) => {
    const orphan = orphanEvery > 0 && (i + 1) % orphanEvery === 0;
    const cid = (i % customerCount) + 1;
    return {
      orderId: 1000 + i,
      customerName: orphan ? "Unknown customer" : `Customer ${cid}`,
      customerTier: orphan ? "free" : tiers[(cid - 1) % 3],
      total: `$${((500 + ((i * 7919) % 20_000)) / 100).toFixed(2)}`,
    };
  });
}

test("getOrderSummaries issues a constant number of queries (no N+1)", async () => {
  const db = createSeededDatabase({ orderCount: 200, customerCount: 50, latencyMs: 1 });
  const result = await getOrderSummaries(db);
  assert.ok(db.queryCount <= 2, `expected <= 2 queries, got ${db.queryCount}`);
  const perCustomer = db.queryLog.filter((q) => /WHERE id = \?/i.test(q.sql)).length;
  assert.equal(perCustomer, 0);
  assert.deepEqual(result, expectedSummaries(200, 50, 0));
});

test("getOrderSummaries meets the 200ms target with realistic latency", async () => {
  const db = createSeededDatabase({ orderCount: 200, customerCount: 50, latencyMs: 15 });
  const started = performance.now();
  const result = await getOrderSummaries(db);
  const elapsed = performance.now() - started;
  assert.equal(result.length, 200);
  assert.ok(elapsed < 200, `expected < 200ms, took ${elapsed.toFixed(1)}ms`);
});

test("orders with deleted customers fall back instead of crashing", async () => {
  const db = createSeededDatabase({ orderCount: 60, customerCount: 10, orphanEvery: 7, latencyMs: 1 });
  const result = await getOrderSummaries(db);
  assert.deepEqual(result, expectedSummaries(60, 10, 7));
  assert.ok(db.queryCount <= 2);
});

test("no orders returns empty list", async () => {
  const db = new FakeDatabase([], [], { latencyMs: 1 });
  const result = await getOrderSummaries(db);
  assert.deepEqual(result, []);
  assert.ok(db.queryCount <= 2);
});
