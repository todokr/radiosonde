// The application's own OpenTelemetry setup. Radiosonde does not touch it.
// Set OTEL_EXPORTER_OTLP_ENDPOINT to choose where traces go.
import { ExpressInstrumentation } from "@opentelemetry/instrumentation-express";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { register } from "node:module";

register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

const sdk = new NodeSDK({
  serviceName: "order-api",
  instrumentations: [new HttpInstrumentation(), new ExpressInstrumentation(), new PgInstrumentation()],
});
sdk.start();
process.once("SIGTERM", () => void sdk.shutdown().finally(() => process.exit(0)));
