import { OutOfStockError } from "./errors.js";
import type { InventoryRepository } from "./inventory.repository.js";
import type { Order, OrderItem } from "./order.js";
import type { OrderRepository } from "./order.repository.js";
import type { PaymentGateway } from "./payment.gateway.js";
import { calculatePrice } from "./pricing.js";

export class OrderService {
  constructor(
    private readonly orders: OrderRepository,
    private readonly inventory: InventoryRepository,
    private readonly payments: PaymentGateway,
  ) {}

  async placeOrder(customerId: string, items: OrderItem[]): Promise<Order> {
    const total = calculatePrice(items);
    await this.reserveInventory(items);
    try {
      const paymentId = await this.payments.charge(customerId, total);
      return await this.orders.save({ customerId, total, paymentId });
    } catch (error) {
      await this.releaseInventory(items);
      throw error;
    }
  }

  async findOrder(id: number): Promise<Order | undefined> {
    return this.orders.findById(id);
  }

  private async reserveInventory(items: OrderItem[]): Promise<void> {
    const reserved: OrderItem[] = [];
    for (const item of items) {
      if (!(await this.inventory.decrement(item.sku, item.quantity))) {
        await this.releaseInventory(reserved);
        throw new OutOfStockError(`Not enough stock for ${item.sku}`);
      }
      reserved.push(item);
    }
  }

  private async releaseInventory(items: OrderItem[]): Promise<void> {
    await Promise.all(items.map((item) => this.inventory.increment(item.sku, item.quantity)));
  }
}
