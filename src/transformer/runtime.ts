import { RUNTIME_MARKER } from "../analyzer/project.js";

export type RuntimeFormat = "ts" | "esm" | "cjs";

/**
 * Source of the helper written into the project. The project owns it, so production code
 * depends only on `@opentelemetry/api`, never on the `radiosonde` dev dependency.
 */
export function runtimeSource(format: RuntimeFormat, opts: { recordExceptionDetails: boolean }): string {
  const t = (annotation: string): string => (format === "ts" ? annotation : "");
  const doc = (comment: string): string => (format === "ts" ? "" : comment);
  const imports =
    format === "ts" ? 'import { type Span, SpanStatusCode, trace } from "@opentelemetry/api";'
    : format === "esm" ? 'import { SpanStatusCode, trace } from "@opentelemetry/api";'
    : 'const { SpanStatusCode, trace } = require("@opentelemetry/api");';
  const record = opts.recordExceptionDetails
    ? `  span.recordException(error instanceof Error ? error : String(error));
  span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });`
    : `  // Messages and stacks can contain argument values, so only the type is recorded.
  // Set runtime.recordExceptionDetails in radiosonde.config.json to record them.
  span.addEvent("exception", { "exception.type": type });
  span.setStatus({ code: SpanStatusCode.ERROR });`;
  return `// ${RUNTIME_MARKER}. \`radiosonde apply\` overwrites this file and \`radiosonde rollback\` removes it.
/* eslint-disable */
${imports}

const tracer = trace.getTracer("radiosonde");

${doc('/** @param {import("@opentelemetry/api").Span} span @param {any} error */\n')}function fail(span${t(": Span")}, error${t(": unknown")})${t(": void")} {
  // React Router and Remix throw a Response to redirect or to answer with 4xx. That is not a failure.
  const ResponseClass = ${format === "ts" ? "(globalThis as { Response?: new () => { status: number } }).Response" : "/** @type {any} */ (globalThis).Response"};
  if (ResponseClass && error instanceof ResponseClass && error.status < 500) return;
  const type = error instanceof Error ? error.name : typeof error;
  span.setAttribute("error.type", type);
${record}
}

/**
 * Runs \`fn\` in an active span. Its result and exceptions pass through unchanged.
${doc(" * @template T\n * @param {string} name\n * @param {() => T} fn\n * @returns {T}\n")} */
${format === "cjs" ? "" : "export "}function withSpan${t("<T>")}(name${t(": string")}, fn${t(": () => T")})${t(": T")} {
  return tracer.startActiveSpan(name, (span) => {
${doc("    /** @type {T} */\n")}    let result${t(": T")};
    try {
      result = fn();
    } catch (error) {
      fail(span, error);
      span.end();
      throw error;
    }
    // Only real promises are awaited. Calling \`then\` on a lazy query builder would run its query.
    if (!(result instanceof Promise)) {
      span.end();
      return result;
    }
    const onError = (${doc("/** @type {unknown} */ ")}error${t(": unknown")}) => {
      fail(span, error);
      span.end();
    };
    if (result.constructor !== Promise) {
      // A subclass can carry extra methods, so hand back the very same object.
      result.then(() => span.end(), onError);
      return result;
    }
    return ${doc("/** @type {any} */ (")}result.then(
      (value) => {
        span.end();
        return value;
      },
      (error) => {
        onError(error);
        throw error;
      },
    )${format === "ts" ? " as T" : ")"};
  });
}

/**
 * Returns \`fn\` with every call in a span. The type, \`this\`, name and arity stay the same.
${doc(" * @template {(...args: any[]) => any} F\n * @param {string} name\n * @param {F} fn\n * @returns {F}\n")} */
${format === "cjs" ? "" : "export "}function traced${t("<F extends (...args: never[]) => unknown>")}(name${t(": string")}, fn${t(": F")})${t(": F")} {
${doc("  /** @this {any} @param {any[]} args */\n")}  const wrapper = function (${t("this: unknown, ")}...args${t(": never[]")}) {
    return withSpan(name, () => fn.apply(this, args));
  };
  // Express tells error handlers from other middleware by their number of parameters.
  Object.defineProperty(wrapper, "length", { value: fn.length, configurable: true });
  // Radiosonde renames \`save\` to \`saveImpl\` when it wraps it.
  Object.defineProperty(wrapper, "name", { value: fn.name.replace(/Impl\\d*$/, "") || name, configurable: true });
  return ${format === "ts" ? "wrapper as unknown as F" : "/** @type {any} */ (wrapper)"};
}
${format === "cjs" ? "\nmodule.exports = { traced, withSpan };\n" : ""}`;
}
