import { test } from "node:test";
import assert from "node:assert/strict";
import { createSeededDatabase } from "../src/db.js";
import { getOrderSummaries } from "../src/orders.js";

test("returns one summary per order, in order", async () => {
  const db = createSeededDatabase({ orderCount: 12, customerCount: 5, latencyMs: 0 });
  const summaries = await getOrderSummaries(db);

  assert.equal(summaries.length, 12);
  assert.deepEqual(
    summaries.map((s) => s.orderId),
    Array.from({ length: 12 }, (_, i) => 1000 + i),
  );
});

test("joins customer name and tier, formats totals", async () => {
  const db = createSeededDatabase({ orderCount: 3, customerCount: 3, latencyMs: 0 });
  const [first] = await getOrderSummaries(db);

  assert.deepEqual(first, {
    orderId: 1000,
    customerName: "Customer 1",
    customerTier: "free",
    total: "$5.00",
  });
});
