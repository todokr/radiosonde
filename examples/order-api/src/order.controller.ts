import type { Request, Response } from "express";
import { formatCurrency } from "./format.js";
import type { OrderService } from "./order.service.js";
import { parseOrderRequest } from "./order.validation.js";

export class OrderController {
  constructor(private readonly service: OrderService) {}

  createOrder = async (req: Request, res: Response): Promise<void> => {
    const { customerId, items } = parseOrderRequest(req.body);
    const order = await this.service.placeOrder(customerId, items);
    res.status(201).json({ ...order, displayTotal: formatCurrency(order.total) });
  };

  getOrder = async (req: Request, res: Response): Promise<void> => {
    const order = await this.service.findOrder(Number(req.params["id"]));
    if (!order) {
      res.status(404).json({ error: "Order not found" });
      return;
    }
    res.json({ ...order, displayTotal: formatCurrency(order.total) });
  };
}
