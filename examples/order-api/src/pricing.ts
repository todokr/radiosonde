import type { OrderItem } from "./order.js";

const TAX_RATE = 0.1;
const BULK_THRESHOLD = 10;
const BULK_DISCOUNT = 0.05;

export function calculatePrice(items: OrderItem[]): number {
  let subtotal = 0;
  for (const item of items) {
    const line = item.unitPrice * item.quantity;
    subtotal += item.quantity >= BULK_THRESHOLD ? line * (1 - BULK_DISCOUNT) : line;
  }
  return Math.round(subtotal + calculateTax(subtotal));
}

export const calculateTax = (amount: number): number => amount * TAX_RATE;
