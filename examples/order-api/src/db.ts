import pg from "pg";

export function createPool(): pg.Pool {
  return new pg.Pool({
    connectionString: process.env["DATABASE_URL"] ?? "postgres://postgres:postgres@localhost:5432/orders",
  });
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory (sku text PRIMARY KEY, stock integer NOT NULL CHECK (stock >= 0));
    CREATE TABLE IF NOT EXISTS orders (
      id serial PRIMARY KEY,
      customer_id text NOT NULL,
      total integer NOT NULL,
      payment_id text NOT NULL
    );
    INSERT INTO inventory VALUES ('book', 1000), ('pen', 1000), ('rare-vase', 1)
      ON CONFLICT (sku) DO UPDATE SET stock = excluded.stock;
  `);
}
