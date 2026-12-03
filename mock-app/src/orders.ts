import type { Customer, FakeDatabase, Order } from "./db.js";

export interface OrderSummary {
  orderId: number;
  /** "Unknown customer" when the order's customer was deleted. */
  customerName: string;
  /**
   * Never null: when the order's customer was deleted, the tier falls back to
   * "free" (least privileged), so consumers keep a single, non-nullable type.
   */
  customerTier: Customer["tier"];
  total: string;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Backs GET /api/orders/summary.
 * Returns one summary row per order, in order-table order.
 */
export async function getOrderSummaries(db: FakeDatabase): Promise<OrderSummary[]> {
  const orders = await db.query<Order>("SELECT * FROM orders");

  const customerIds = [...new Set(orders.map((o) => o.customerId))];
  const customersById = new Map<number, Customer>();
  if (customerIds.length > 0) {
    const placeholders = customerIds.map(() => "?").join(", ");
    const customers = await db.query<Customer>(
      `SELECT * FROM customers WHERE id IN (${placeholders})`,
      customerIds,
    );
    for (const c of customers) customersById.set(c.id, c);
  }

  return orders.map((order) => {
    const customer = customersById.get(order.customerId);
    return {
      orderId: order.id,
      customerName: customer?.name ?? "Unknown customer",
      customerTier: customer?.tier ?? "free",
      total: formatCents(order.totalCents),
    };
  });
}
