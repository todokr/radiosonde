// Drives a running order-api through its main paths, including two failures.
const base = process.env.BASE_URL ?? "http://localhost:3000";

const post = (body) =>
  fetch(`${base}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const expect = async (label, response, status) => {
  if (response.status !== status) throw new Error(`${label}: expected ${status}, got ${response.status} ${await response.text()}`);
  console.log(`ok ${label} (${status})`);
  return response.json();
};

const order = await expect(
  "place an order",
  await post({ customerId: "c1", items: [{ sku: "book", quantity: 12, unitPrice: 1000 }, { sku: "pen", quantity: 1, unitPrice: 200 }] }),
  201,
);
if (order.total !== 12760) throw new Error(`total: expected 12760, got ${order.total}`);
const found = await expect("read it back", await fetch(`${base}/orders/${order.id}`), 200);
if (found.customerId !== "c1") throw new Error("read back a different order");
await expect("unknown order", await fetch(`${base}/orders/999999999`), 404);
await expect("invalid request", await post({ customerId: "c1", items: [] }), 400);
await expect("out of stock", await post({ customerId: "c2", items: [{ sku: "rare-vase", quantity: 5, unitPrice: 100 }] }), 409);
await expect("payment declined", await post({ customerId: "c3", items: [{ sku: "book", quantity: 1, unitPrice: 2_000_000 }] }), 402);
