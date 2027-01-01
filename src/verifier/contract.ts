import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import ts from "typescript";
import { registerProvider } from "./tracing.js";

export interface Check {
  name: string;
  ok: boolean;
  detail?: string;
}

type WithSpan = <T>(name: string, fn: () => T) => T;

/** Loads the helper that is actually in the project, whatever its module format. */
function loadHelper(file: string): WithSpan {
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} as { withSpan?: WithSpan } };
  vm.runInThisContext(`(function (module, exports, require) {${outputText}\n})`, { filename: file })(module, module.exports, createRequire(file));
  if (!module.exports.withSpan) throw new Error("the helper does not export withSpan");
  return module.exports.withSpan;
}

const ERROR = 2;

/** Runs the project's helper against an in-memory exporter and checks what every instrumented function relies on. */
export async function checkContract(root: string, helperFile: string, opts: { recordExceptionDetails: boolean }): Promise<Check[]> {
  const exporter = new InMemorySpanExporter();
  const unregister = registerProvider(root, new SimpleSpanProcessor({ exporter }));
  const checks: Check[] = [];
  const names = (): string[] => exporter.getFinishedSpans().map((s) => s.name);
  const span = (name: string): ReadableSpan => {
    const s = exporter.getFinishedSpans().find((x) => x.name === name);
    if (!s) throw new Error(`span "${name}" was not exported`);
    return s;
  };
  const assert = (ok: boolean, message: string): void => {
    if (!ok) throw new Error(message);
  };
  const childOf = (child: string, parent: string): void =>
    assert(span(child).parentSpanContext?.spanId === span(parent).spanContext().spanId, `"${child}" is not a child of "${parent}"`);
  const check = async (name: string, run: () => void | Promise<void>): Promise<void> => {
    exporter.reset();
    try {
      await run();
      checks.push({ name, ok: true });
    } catch (e) {
      checks.push({ name, ok: false, detail: (e as Error).message });
    }
  };
  const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

  try {
    const withSpan = loadHelper(helperFile);

    await check("sync: span ends on return, value unchanged", () => {
      const value = { a: 1 };
      assert(withSpan("sync", () => value) === value, "the return value changed");
      span("sync");
    });
    await check("async: span ends on completion, value unchanged", async () => {
      const value = { a: 1 };
      const p = withSpan("async", async () => {
        await tick();
        return value;
      });
      assert(!names().length, "the span ended before the promise settled");
      assert((await p) === value, "the resolved value changed");
      span("async");
    });
    await check("sync throw: ERROR recorded, same error propagates", () => {
      const error = new TypeError("boom");
      let caught: unknown;
      try {
        withSpan("throws", () => {
          throw error;
        });
      } catch (e) {
        caught = e;
      }
      assert(caught === error, "the error was swallowed or replaced");
      assert(span("throws").status.code === ERROR, "the status is not ERROR");
    });
    await check("async rejection: ERROR recorded, same error propagates", async () => {
      const error = new TypeError("boom");
      const caught = await withSpan("rejects", async () => {
        await tick();
        throw error;
      }).then(() => undefined, (e: unknown) => e);
      assert(caught === error, "the error was swallowed or replaced");
      assert(span("rejects").status.code === ERROR, "the status is not ERROR");
    });
    await check("nesting: parents are right across await, timers and callbacks", async () => {
      await withSpan("outer", async () => {
        withSpan("before", () => 0);
        await tick();
        await withSpan("after-await", async () => tick());
        await new Promise<void>((r) => setTimeout(() => withSpan("timer", r), 1));
        const bus = new EventEmitter().on("x", () => withSpan("event", () => 0));
        bus.emit("x");
      });
      for (const c of ["before", "after-await", "timer", "event"]) childOf(c, "outer");
    });
    await check("concurrency: parallel calls keep their own children", async () => {
      await Promise.all(["a", "b"].map((id, i) => withSpan(id, async () => {
        await tick(i ? 2 : 8);
        await withSpan(`${id}-child`, async () => tick(4));
      })));
      childOf("a-child", "a");
      childOf("b-child", "b");
      assert(span("a").spanContext().traceId !== span("b").spanContext().traceId, "separate calls share a trace");
    });
    await check("lazy thenables are returned untouched", () => {
      let ran = false;
      const query = { then: () => void (ran = true) };
      assert(withSpan("query", () => query) === query && !ran, "the query was run or replaced");
    });
    if (!opts.recordExceptionDetails)
      await check("exception messages stay out of spans", () => {
        try {
          withSpan("secret", () => {
            throw new Error("card 4242");
          });
        } catch {
          // Expected.
        }
        const s = span("secret");
        assert(!JSON.stringify([s.status, s.attributes, s.events]).includes("4242"), "the message was recorded");
      });
  } catch (e) {
    checks.push({ name: "load the helper", ok: false, detail: (e as Error).message });
  } finally {
    unregister();
  }
  return checks;
}
