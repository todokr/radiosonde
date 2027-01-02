import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { RadiosondeError } from "../types.js";
import type { RecordedSpan } from "../verifier/records.js";

const Recorded = z.object({
  trace: z.string(),
  span: z.string(),
  parent: z.string().optional(),
  name: z.string(),
  scope: z.string(),
  client: z.literal(true).optional(),
  server: z.literal(true).optional(),
  start: z.number().optional(),
  ms: z.number().optional(),
  error: z.boolean().optional(),
  ended: z.boolean(),
});

const nanos = z.union([z.string().regex(/^\d+$/), z.number()]).transform((v) => BigInt(v));
/** OTLP/JSON, the format of the Collector's file exporter and of `OTLPTraceExporter` over HTTP. */
const Otlp = z.object({
  resourceSpans: z.array(
    z.object({
      scopeSpans: z
        .array(
          z.object({
            scope: z.object({ name: z.string().default("") }).default({ name: "" }),
            spans: z
              .array(
                z.object({
                  traceId: z.string(),
                  spanId: z.string(),
                  parentSpanId: z.string().optional(),
                  name: z.string().default(""),
                  kind: z.union([z.number(), z.string()]).optional(),
                  startTimeUnixNano: nanos,
                  endTimeUnixNano: nanos,
                  attributes: z.array(z.object({ key: z.string() })).default([]),
                  status: z.object({ code: z.union([z.number(), z.string()]).optional() }).optional(),
                }),
              )
              .default([]),
          }),
        )
        .default([]),
    }),
  ),
});

/** Attribute values are dropped here. Only names, times and the tree are used. */
const fromOtlp = (data: z.infer<typeof Otlp>): RecordedSpan[] =>
  data.resourceSpans.flatMap((r) =>
    r.scopeSpans.flatMap(({ scope, spans }) =>
      spans.map((s): RecordedSpan => {
        const is = (code: number, name: string): boolean => s.kind === code || s.kind === `SPAN_KIND_${name}`;
        const ended = s.endTimeUnixNano >= s.startTimeUnixNano;
        return {
          trace: s.traceId,
          span: s.spanId,
          ...(s.parentSpanId && { parent: s.parentSpanId }),
          name: s.name,
          scope: scope.name,
          ...((is(3, "CLIENT") || s.attributes.some((a) => a.key === "db.system" || a.key === "db.system.name")) && { client: true }),
          ...((is(2, "SERVER") || is(5, "CONSUMER")) && { server: true }),
          start: Number(s.startTimeUnixNano) / 1e6,
          ...(ended && { ms: Number(s.endTimeUnixNano - s.startTimeUnixNano) / 1e6 }),
          error: s.status?.code === 2 || s.status?.code === "STATUS_CODE_ERROR",
          ended,
        };
      }),
    ),
  );

/** Reads what `verify` recorded, or OTLP/JSON: one object, an array, or one object per line. */
export function readTraces(file: string): RecordedSpan[] {
  const name = path.basename(file);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new RadiosondeError(`Cannot read ${file}: ${(e as Error).message}`);
  }
  const values: unknown[] = [];
  try {
    values.push(JSON.parse(text));
  } catch {
    for (const [i, line] of text.split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        values.push(JSON.parse(line));
      } catch {
        throw new RadiosondeError(`${name}:${i + 1} is not JSON. Radiosonde reads OTLP/JSON, e.g. from the Collector's file exporter.`);
      }
    }
  }
  return values.flat().flatMap((v) => {
    const own = Recorded.safeParse(v);
    if (own.success) return [own.data as RecordedSpan];
    const otlp = Otlp.safeParse(v);
    if (otlp.success) return fromOtlp(otlp.data);
    if (v && typeof v === "object" && "resourceSpans" in v) throw new RadiosondeError(`${name} is not valid OTLP/JSON:\n${z.prettifyError(otlp.error)}`);
    throw new RadiosondeError(`${name} has no spans Radiosonde can read. It reads OTLP/JSON, e.g. from the Collector's file exporter.`);
  });
}
