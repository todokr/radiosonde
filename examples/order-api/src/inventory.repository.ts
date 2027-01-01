import type { Pool } from "pg";

export class InventoryRepository {
  constructor(private readonly pool: Pool) {}

  /** Returns false when there is not enough stock. */
  async decrement(sku: string, quantity: number): Promise<boolean> {
    const result = await this.pool.query("UPDATE inventory SET stock = stock - $2 WHERE sku = $1 AND stock >= $2", [sku, quantity]);
    return result.rowCount === 1;
  }

  async increment(sku: string, quantity: number): Promise<void> {
    await this.pool.query("UPDATE inventory SET stock = stock + $2 WHERE sku = $1", [sku, quantity]);
  }
}
