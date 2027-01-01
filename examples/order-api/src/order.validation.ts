import { ValidationError } from "./errors.js";
import type { OrderItem } from "./order.js";

export function parseOrderRequest(body: unknown): { customerId: string; items: OrderItem[] } {
  const { customerId, items } = (body ?? {}) as { customerId?: unknown; items?: unknown };
  if (typeof customerId !== "string" || !customerId) throw new ValidationError("customerId is required");
  if (!Array.isArray(items) || items.length === 0) throw new ValidationError("items must not be empty");
  return { customerId, items: items.map(parseItem) };
}

function parseItem(item: { sku?: unknown; quantity?: unknown; unitPrice?: unknown }): OrderItem {
  const { sku, quantity, unitPrice } = item;
  if (typeof sku !== "string") throw new ValidationError("sku is required");
  if (!Number.isInteger(quantity) || (quantity as number) < 1) throw new ValidationError("quantity must be a positive integer");
  if (typeof unitPrice !== "number" || unitPrice < 0) throw new ValidationError("unitPrice must not be negative");
  return { sku, quantity: quantity as number, unitPrice };
}
