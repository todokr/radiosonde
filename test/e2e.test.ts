import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluate } from "../src/verifier/index.js";
import { analysisOf, node, project, read, radiosonde, TSCONFIG, write } from "./helpers.js";

const APP = {
  "tsconfig.json": TSCONFIG,
  "src/service.ts": `export async function checkout(id: string) { await new Promise((r) => setTimeout(r, 2)); return charge(id); }
async function charge(id: string) { if (id === "bad") throw new RangeError("declined " + id); return id.length; }
export const fmt = (n: number) => \`#\${n}\`;
`,
  "src/main.ts": `import { checkout } from "./service.js";
if ((await checkout("abc")) !== 3) throw new Error("wrong result");
const e = await checkout("bad").catch((e: unknown) => e);
if (!(e instanceof RangeError) || e.message !== "declined bad") throw new Error("wrong error");
`,
  "radiosonde.config.json": '{"llm":{"provider":"static"}}',
};
const RUN = `${process.execPath} ${path.resolve("node_modules/typescript/bin/tsc")} && ${process.execPath} dist/main.js`;

describe("command line", () => {
  it("goes from analysis to verified spans and back", () => {
    const root = project(APP);
    const original = read(root, "src/service.ts");
    expect(radiosonde(root, "analyze").stdout).toContain("checkout");
    expect(radiosonde(root, "plan").status).toBe(0);
    expect(read(root, "radiosonde.plan.yaml")).toContain("function: checkout");

    const refused = radiosonde(root, "apply");
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining("--yes")]);
    expect(read(root, "src/service.ts")).toBe(original);

    write(root, "radiosonde.plan.yaml", "version: 1\nspans:\n  - function: checkout\n  - function: charge\n");
    expect(JSON.parse(radiosonde(root, "apply", "--yes", "--json").stdout)).toMatchObject({ applied: true, files: ["src/radiosonde-runtime.ts", "src/service.ts"] });
    expect(radiosonde(root, "diff").stdout).toContain('export const checkout = traced("checkout", checkoutImpl);');

    const v = radiosonde(root, "verify", "--command", RUN, "--json");
    const report = JSON.parse(v.stdout);
    expect(report.run.failures).toEqual([]);
    expect(v.status).toBe(0);
    expect(report.contract.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(report.run.observed).toMatchObject([{ spanName: "checkout", count: 2, errors: 1 }, { spanName: "charge", count: 2, errors: 1 }]);
    expect(report.run.examples).toContainEqual(expect.objectContaining({ name: "checkout", children: [expect.objectContaining({ name: "charge" })] }));

    const r = JSON.parse(radiosonde(root, "report", "--json").stdout);
    expect(r.instrumented).toHaveLength(2);
    expect(r.drift.unplanned).toEqual(["src/service.ts#fmt"]);
    expect(r.lastVerify.ok).toBe(true);

    expect(radiosonde(root, "plan").stderr).toMatch(/edited by hand/);
    expect(radiosonde(root, "rollback", "--yes").status).toBe(0);
    expect(read(root, "src/service.ts")).toBe(original);
    expect(radiosonde(root, "verify", "--no-run").status).toBe(1);
  });

  it("fails verification when the command fails or reaches nothing", () => {
    const root = project(APP);
    write(root, "radiosonde.plan.yaml", "version: 1\nspans:\n  - function: checkout\n");
    radiosonde(root, "apply", "--yes");
    const bad = radiosonde(root, "verify", "--command", "exit 3");
    expect([bad.status, bad.stdout]).toEqual([1, expect.stringContaining("exited with code 3")]);
    expect(bad.stdout).toContain("no Radiosonde span was recorded");
  });

  it("undoes changes that break the project's own check", () => {
    const root = project(APP);
    write(root, "radiosonde.config.json", JSON.stringify({ apply: { checkCommand: `${process.execPath} -e "process.exit(require('fs').existsSync('src/radiosonde-runtime.ts') ? 1 : 0)"` } }));
    write(root, "radiosonde.plan.yaml", "version: 1\nspans:\n  - function: checkout\n");
    const r = radiosonde(root, "apply", "--yes");
    expect([r.status, r.stderr]).toEqual([1, expect.stringContaining("undone")]);
    expect(read(root, "src/service.ts")).toBe(APP["src/service.ts"]);
    expect(fs.existsSync(path.join(root, "src/radiosonde-runtime.ts"))).toBe(false);
  });

  it("tries the other form of the wrapper when the project's check rejects the first", () => {
    const root = project(APP);
    write(root, "check.cjs", "process.exit(/checkoutImpl/.test(require('fs').readFileSync('src/service.ts', 'utf8')) ? 1 : 0)");
    write(root, "radiosonde.config.json", JSON.stringify({ apply: { checkCommand: `${process.execPath} check.cjs` } }));
    write(root, "radiosonde.plan.yaml", "version: 1\nspans:\n  - function: checkout\n");
    const r = radiosonde(root, "apply", "--yes");
    expect([r.status, r.stderr]).toEqual([0, ""]);
    expect(read(root, "src/service.ts")).toContain('return withSpan("checkout"');
  });

  it("formats only the files it changed, and undoes everything when the formatter fails", () => {
    const root = project({ ...APP, "src/it's.ts": "export const quoted = () => 1;\n" });
    const config = (code: string) => write(root, "radiosonde.config.json", JSON.stringify({ apply: { formatCommand: `${process.execPath} fmt.cjs`, checkCommand: "true" } })) ?? write(root, "fmt.cjs", code);
    write(root, "radiosonde.plan.yaml", "version: 1\nspans:\n  - function: checkout\n  - function: quoted\n");
    config("process.exit(1)");
    expect(radiosonde(root, "apply", "--yes").stderr).toContain("undone");
    expect(read(root, "src/service.ts")).toBe(APP["src/service.ts"]);
    config("const fs = require('fs'); for (const f of process.argv.slice(2)) fs.appendFileSync(f, '// formatted\\n');");
    expect(radiosonde(root, "apply", "--yes").status).toBe(0);
    expect(["src/service.ts", "src/it's.ts", "src/radiosonde-runtime.ts", "src/main.ts"].map((f) => read(root, f).endsWith("// formatted\n"))).toEqual([true, true, true, false]);
    // The formatter's own changes go away with the spans.
    expect(radiosonde(root, "rollback", "--yes").status).toBe(0);
    expect(read(root, "src/service.ts")).toBe(APP["src/service.ts"]);
  });

  it("instruments plain JavaScript, CommonJS and ESM", () => {
    for (const esm of [false, true]) {
      const root = project({
        "package.json": JSON.stringify({ name: "js", type: esm ? "module" : "commonjs" }),
        "lib/work.js": `${esm ? "export " : ""}async function work(a) {\n  return a * 2;\n}\n${esm ? "" : "module.exports = { work };\n"}`,
        "main.js": `${esm ? 'import { work } from "./lib/work.js";' : 'const { work } = require("./lib/work");'}\nwork(2).then((v) => console.log(v));\n`,
        "radiosonde.plan.yaml": "version: 1\nspans:\n  - function: work\n",
      });
      expect(radiosonde(root, "apply", "--yes").stderr).toBe("");
      expect(node(root, "main.js")).toBe("4\n");
      const v = radiosonde(root, "verify", "--command", `${process.execPath} main.js`);
      expect(v.stdout).toContain("Verified.");
    }
  });

  it("works with the application's own provider and keeps the incoming trace context", async () => {
    const root = project({
      "package.json": '{"name":"js","type":"commonjs"}',
      "work.js": "async function work(a) {\n  return a * 2;\n}\nmodule.exports = { work };\n",
      // The helper is loaded before the SDK starts, which is the order most likely to go wrong.
      "main.js": `const { work } = require("./work");
const api = require("@opentelemetry/api");
const { TracerProvider, SimpleSpanProcessor, InMemorySpanExporter } = require("@opentelemetry/sdk-trace");
const { AsyncLocalStorageContextManager } = require("@opentelemetry/context-async-hooks");
const exporter = new InMemorySpanExporter();
api.trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }));
api.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const remote = api.trace.setSpanContext(api.context.active(), { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", traceFlags: 1, isRemote: true });
api.context.with(remote, () => work(1)).then(() => {
  const [s] = exporter.getFinishedSpans();
  console.log(s.name, s.spanContext().traceId, s.parentSpanContext.spanId);
});
`,
      "radiosonde.plan.yaml": "version: 1\nspans:\n  - function: work\n",
    });
    expect(radiosonde(root, "apply", "--yes").status).toBe(0);
    expect(node(root, "main.js")).toBe("work 0af7651916cd43dd8448eb211c80319c b7ad6b7169203331\n");
  });

  it("starts a server, waits for it and stops it", async () => {
    const probe = http.createServer().listen(0);
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    const root = project({
      "package.json": '{"name":"js","type":"commonjs"}',
      "server.js": `const handle = async (res) => {\n  res.end("ok");\n};\nrequire("http").createServer((q, s) => q.url === "/work" ? handle(s) : s.end()).listen(${port});\n`,
      "radiosonde.plan.yaml": "version: 1\nspans:\n  - function: handle\n",
    });
    radiosonde(root, "apply", "--yes");
    const v = radiosonde(root, "verify", "--start", `${process.execPath} server.js`, "--ready", `http://127.0.0.1:${port}`, "--command", `${process.execPath} -e "fetch('http://127.0.0.1:${port}/work')"`, "--json");
    expect(JSON.parse(v.stdout).run).toMatchObject({ failures: [], observed: [{ spanName: "handle", count: 1 }] });
    await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
  });
});

describe("evaluation of recorded spans", () => {
  const root = project({ "tsconfig.json": TSCONFIG, "src/a.ts": "export function a() { return b(); }\nfunction b() { return 1; }\nexport function c() { return 2; }\n" });
  const analysis = analysisOf(root);
  const live = ["a", "b", "c"].map((n) => ({ fn: analysis.functions.find((f) => f.name === n)!, spanName: n, reason: "" }));
  const span = (id: string, name: string, parent?: string, over = {}) => ({ trace: "t", span: id, name, scope: "radiosonde", ended: true, ms: 1, start: 1, ...(parent && { parent }), ...over });
  it("flags spans that never end, unknown names, surprising parents and noise", () => {
    const r = evaluate(
      "x",
      [span("1", "a"), span("lib", "pg.query", "1", { scope: "pg", client: true }), span("out", "GET", undefined, { scope: "http", client: true }), span("2", "b", "lib"), span("3", "c", "1", { ended: false }), span("4", "zzz"), ...Array.from({ length: 21 }, (_, i) => span(`n${i}`, "b", "1"))],
      live,
      analysis,
    );
    expect(r.clientSpans).toEqual({ total: 2, outside: 1, top: [{ name: "GET", count: 1 }] });
    expect(r.failures).toEqual(['unexpected span name "zzz"', '"c" never ended (1×)']);
    expect(r.warnings).toEqual(['"c" ran under "a", which static analysis did not predict (1×)', '"b" appears up to 22× in one trace; consider excluding it']);
  });
});
