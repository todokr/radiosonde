import express, { type NextFunction, type Request, type Response } from "express";
import type { Pool } from "pg";
import { InventoryRepository } from "./inventory.repository.js";
import { OrderController } from "./order.controller.js";
import { OrderRepository } from "./order.repository.js";
import { OrderService } from "./order.service.js";
import { FakePaymentGateway } from "./payment.gateway.js";
import { OutOfStockError, PaymentDeclinedError, ValidationError } from "./errors.js";

export function createApp(pool: Pool) {
  const controller = new OrderController(
    new OrderService(new OrderRepository(pool), new InventoryRepository(pool), new FakePaymentGateway()),
  );

  const app = express();
  app.use(express.json());
  app.post("/orders", controller.createOrder);
  app.get("/orders/:id", controller.getOrder);
  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(handleError);
  return app;
}

function handleError(error: unknown, _req: Request, res: Response, _next: NextFunction) {
  const status =
    error instanceof ValidationError ? 400 : error instanceof OutOfStockError ? 409 : error instanceof PaymentDeclinedError ? 402 : 500;
  res.status(status).json({ error: error instanceof Error ? error.message : "Unknown error" });
}
