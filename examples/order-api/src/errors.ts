export class ValidationError extends Error {
  override name = "ValidationError";
}
export class OutOfStockError extends Error {
  override name = "OutOfStockError";
}
export class PaymentDeclinedError extends Error {
  override name = "PaymentDeclinedError";
}
