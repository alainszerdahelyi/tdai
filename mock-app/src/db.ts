/**
 * A tiny in-memory "SQL" database with realistic per-query network latency.
 *
 * Supported statements (anything else throws):
 *   SELECT * FROM orders
 *   SELECT * FROM customers
 *   SELECT * FROM customers WHERE id = ?
 *   SELECT * FROM customers WHERE id IN (?, ?, ...)
 */

export interface Customer {
  id: number;
  name: string;
  tier: "free" | "pro" | "enterprise";
}

export interface Order {
  id: number;
  customerId: number;
  totalCents: number;
}

export interface QueryLogEntry {
  sql: string;
  params: readonly unknown[];
  durationMs: number;
  /** Stack captured at the call site, like an APM agent would. */
  stack: string;
}

export interface DatabaseOptions {
  /** Simulated round-trip time per query. */
  latencyMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class FakeDatabase {
  readonly queryLog: QueryLogEntry[] = [];
  private readonly latencyMs: number;

  constructor(
    private readonly customers: Customer[],
    private readonly orders: Order[],
    options: DatabaseOptions = {},
  ) {
    this.latencyMs = options.latencyMs ?? 15;
  }

  get queryCount(): number {
    return this.queryLog.length;
  }

  async query<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const stack = new Error("query").stack ?? "";
    const started = performance.now();
    await sleep(this.latencyMs);
    const rows = this.execute(sql.trim().replace(/\s+/g, " "), params);
    this.queryLog.push({ sql, params, durationMs: performance.now() - started, stack });
    return rows as T[];
  }

  private execute(sql: string, params: readonly unknown[]): unknown[] {
    if (/^SELECT \* FROM orders$/i.test(sql)) return this.orders.map((o) => ({ ...o }));
    if (/^SELECT \* FROM customers$/i.test(sql)) return this.customers.map((c) => ({ ...c }));
    if (/^SELECT \* FROM customers WHERE id = \?$/i.test(sql)) {
      return this.customers.filter((c) => c.id === params[0]).map((c) => ({ ...c }));
    }
    const inMatch = /^SELECT \* FROM customers WHERE id IN \(([?,\s]*)\)$/i.exec(sql);
    if (inMatch) {
      const placeholders = (inMatch[1] ?? "").split(",").filter((p) => p.trim() === "?").length;
      if (placeholders !== params.length) {
        throw new Error(`Expected ${placeholders} params, got ${params.length}`);
      }
      const ids = new Set(params);
      return this.customers.filter((c) => ids.has(c.id)).map((c) => ({ ...c }));
    }
    throw new Error(`FakeDatabase: unsupported SQL: ${sql}`);
  }
}

/** Deterministic seed data. Some orders reference customers that were deleted. */
export function createSeededDatabase(
  opts: { orderCount?: number; customerCount?: number; orphanEvery?: number } & DatabaseOptions = {},
): FakeDatabase {
  const customerCount = opts.customerCount ?? 50;
  const orderCount = opts.orderCount ?? 200;
  const orphanEvery = opts.orphanEvery ?? 0;
  const tiers: Customer["tier"][] = ["free", "pro", "enterprise"];

  const customers: Customer[] = Array.from({ length: customerCount }, (_, i) => ({
    id: i + 1,
    name: `Customer ${i + 1}`,
    tier: tiers[i % tiers.length]!,
  }));

  const orders: Order[] = Array.from({ length: orderCount }, (_, i) => ({
    id: 1000 + i,
    customerId:
      orphanEvery > 0 && (i + 1) % orphanEvery === 0
        ? 99_999 // customer no longer exists
        : (i % customerCount) + 1,
    totalCents: 500 + ((i * 7919) % 20_000),
  }));

  return new FakeDatabase(customers, orders, { latencyMs: opts.latencyMs });
}
