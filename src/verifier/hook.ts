// Loaded with `node --import` into every process that `radiosonde verify` starts.
// Writes each span to a file as it happens, so nothing is lost when a process is killed.
import fs from "node:fs";
import path from "node:path";
import { threadId } from "node:worker_threads";
import { SpanKind } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import type { SpanRecord } from "./records.js";

const out = process.env["RADIOSONDE_VERIFY_OUT"];
const root = process.env["RADIOSONDE_VERIFY_ROOT"];

if (out && root) {
  const file = path.join(out, `${process.pid}-${threadId}.ndjson`);
  const write = (r: SpanRecord): void => fs.appendFileSync(file, `${JSON.stringify(r)}\n`);
  const common = (s: ReadableSpan) => ({
    trace: s.spanContext().traceId,
    span: s.spanContext().spanId,
    ...(s.parentSpanContext && { parent: s.parentSpanContext.spanId }),
    name: s.name,
    scope: s.instrumentationScope.name,
    ...((s.kind === SpanKind.CLIENT || "db.system" in s.attributes || "db.system.name" in s.attributes) && { client: true as const }),
    ...((s.kind === SpanKind.SERVER || s.kind === SpanKind.CONSUMER) && { server: true as const }),
  });
  const processor: SpanProcessor = {
    onStart: (s: Span) => write({ event: "start", ...common(s as unknown as ReadableSpan) }),
    onEnd: (s) =>
      write({
        event: "end",
        ...common(s),
        start: s.startTime[0] * 1000 + s.startTime[1] / 1e6,
        ms: s.duration[0] * 1000 + s.duration[1] / 1e6,
        error: s.status.code === 2,
      }),
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  try {
    const { registerProvider } = await import("./tracing.js");
    registerProvider(root, processor);
  } catch (e) {
    process.stderr.write(`radiosonde verify: cannot record spans in this process: ${(e as Error).message}\n`);
  }
}
