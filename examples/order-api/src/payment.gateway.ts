import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PaymentDeclinedError } from "./errors.js";

export interface PaymentGateway {
  charge(customerId: string, amount: number): Promise<string>;
}

/** Stands in for a payment provider. Declines everything above 1,000,000. */
export class FakePaymentGateway implements PaymentGateway {
  async charge(customerId: string, amount: number): Promise<string> {
    await sleep(20);
    if (amount > 1_000_000) throw new PaymentDeclinedError(`Payment declined for ${customerId}`);
    return randomUUID();
  }
}
