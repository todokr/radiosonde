import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import * as ownApi from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { type SpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

type Api = typeof ownApi;

const minor = (version: string): number => Number(version.split(".")[1]);

/** `exports` hides package.json, so walk up from the entry point. */
function packageVersion(entry: string): string {
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (fs.existsSync(file)) {
      const { version } = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: string };
      if (version) return version;
    }
    if (dir === path.dirname(dir)) throw new Error(`No package.json above ${entry}`);
  }
}

/** `@opentelemetry/api` as the project resolves it. */
export function projectApi(root: string): { api: Api; version: string } {
  const req = createRequire(path.join(root, "package.json"));
  return { api: req("@opentelemetry/api") as Api, version: packageVersion(req.resolve("@opentelemetry/api")) };
}

/**
 * Registers a recording tracer provider for both copies of the API: the project's and Radiosonde's.
 * They share one global, and the API only accepts a global registered by the same or a newer
 * version, so the newer copy has to register.
 */
export function registerProvider(root: string, processor: SpanProcessor): () => void {
  const project = projectApi(root);
  const own = packageVersion(createRequire(import.meta.url).resolve("@opentelemetry/api"));
  const api = minor(project.version) >= minor(own) ? project.api : ownApi;
  const provider = new TracerProvider({ spanProcessors: [processor] });
  const contextManager = new AsyncLocalStorageContextManager().enable();
  api.trace.setGlobalTracerProvider(provider);
  api.context.setGlobalContextManager(contextManager);
  api.propagation.setGlobalPropagator(traceContext(api));
  return () => {
    api.trace.disable();
    api.context.disable();
    api.propagation.disable();
  };
}

/** W3C `traceparent`, so that traces stay connected between processes during verification. */
function traceContext(api: Api): ownApi.TextMapPropagator {
  return {
    fields: () => ["traceparent"],
    inject(ctx, carrier, setter) {
      const s = api.trace.getSpanContext(ctx);
      if (s && api.isSpanContextValid(s)) setter.set(carrier, "traceparent", `00-${s.traceId}-${s.spanId}-0${s.traceFlags & 1}`);
    },
    extract(ctx, carrier, getter) {
      const raw = getter.get(carrier, "traceparent");
      const m = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})/.exec((Array.isArray(raw) ? raw[0] : raw) ?? "");
      if (!m) return ctx;
      const s = { traceId: m[1]!, spanId: m[2]!, traceFlags: Number.parseInt(m[3]!, 16), isRemote: true };
      return api.isSpanContextValid(s) ? api.trace.setSpanContext(ctx, s) : ctx;
    },
  };
}
