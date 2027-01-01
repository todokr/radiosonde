import type { Pool } from "pg";
import type { Order } from "./order.js";

interface Row {
  id: number;
  customer_id: string;
  total: number;
  payment_id: string;
}

export class OrderRepository {
  constructor(private readonly pool: Pool) {}

  async save(order: Omit<Order, "id">): Promise<Order> {
    const { rows } = await this.pool.query<Row>(
      "INSERT INTO orders (customer_id, total, payment_id) VALUES ($1, $2, $3) RETURNING *",
      [order.customerId, order.total, order.paymentId],
    );
    return toOrder(rows[0]!);
  }

  async findById(id: number): Promise<Order | undefined> {
    const { rows } = await this.pool.query<Row>("SELECT * FROM orders WHERE id = $1", [id]);
    return rows[0] && toOrder(rows[0]);
  }
}

function toOrder(row: Row): Order {
  return { id: row.id, customerId: row.customer_id, total: row.total, paymentId: row.payment_id };
}
