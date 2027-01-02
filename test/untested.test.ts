import path from "node:path";
import { describe, expect, it } from "vitest";
import { untested } from "../src/untested.js";
import type { RecordedSpan } from "../src/verifier/records.js";
import { analysisOf, apply, planOf, project, radiosonde, TSCONFIG } from "./helpers.js";

const files = {
  "tsconfig.json": TSCONFIG,
  "src/shop.ts": `export async function order(id: string) { await pay(id); await refund(id); }
export async function pay(id: string) { return id; }
export async function refund(id: string) { await notify(id); }
export async function notify(id: string) { return id; }
export async function search(q: string) { return q; }
`,
};
const analysis = analysisOf(project(files));
const plan = planOf(["order", "pay", "refund", "notify", "search"]);

type Tree = [name: string, ...rest: (Tree | Partial<RecordedSpan>)[]];
let traces = 0;
const trace = (tree: Tree): RecordedSpan[] => {
  const id = `t${traces++}`;
  const spans: RecordedSpan[] = [];
  const add = ([name, ...rest]: Tree, parent?: string): void => {
    const span = String(spans.length);
    spans.push({ trace: id, span, ...(parent && { parent }), name, scope: "radiosonde", ended: true, ...Object.assign({}, ...rest.filter((r) => !Array.isArray(r))) });
    for (const r of rest) if (Array.isArray(r)) add(r, span);
  };
  add(tree);
  return spans;
};
const server = { scope: "http", server: true } as const;
const failed = { error: true } as const;

describe("real use compared with the tests", () => {
  it("lists what only real use runs, most used first, with the way there", () => {
    const usage = [
      ...trace(["POST /orders", server, ["order", ["pay"], ["refund", ["notify"]]]]),
      ...trace(["GET /search", server, ["search"], ["search"]]),
      ...trace(["GET /search", server, ["search"]]),
    ];
    const r = untested(usage, trace(["order", ["pay"]]), analysis, plan);
    expect(r).toMatchObject({ usage: { traces: 3, functions: 5 }, tests: { traces: 1, functions: 2 }, untestedFailures: [], unknown: [], ambiguous: [], notInstrumented: [] });
    expect(r.untested.map(({ function: f, file: _, line: __, ...x }) => x)).toEqual([
      { spanName: "search", traces: 2, calls: 3, failures: 0, via: ["GET /search"], testedCallers: [] },
      { spanName: "notify", traces: 1, calls: 1, failures: 0, via: ["POST /orders"], under: "refund", testedCallers: [] },
      { spanName: "refund", traces: 1, calls: 1, failures: 0, via: ["POST /orders"], testedCallers: ["order"] },
    ]);
  });

  it("reports a failure where it starts, and only when the tests have none there", () => {
    const usage = trace(["order", failed, ["pay", failed]]);
    const failures = (tests: RecordedSpan[]) => untested(usage, tests, analysis, plan).untestedFailures.map((f) => f.spanName);
    expect(failures(trace(["order", ["pay"]]))).toEqual(["pay"]);
    expect(failures(trace(["order", failed, ["pay", failed]]))).toEqual([]);
    // `order` failed in the tests for a reason of its own. `pay` still never did.
    expect(failures(trace(["order", failed, ["pay"]]))).toEqual(["pay"]);
  });

  it("does not lose functions that call each other", () => {
    const usage = trace(["pay", ["refund", ["pay", ["refund"]]]]);
    const r = untested(usage, trace(["search"]), analysis, plan);
    expect(r.untested).toHaveLength(2);
    expect(r.untested.filter((x) => !x.under)).toHaveLength(1);
  });

  it("does not blame the tests for spans they could not show", () => {
    const shared = planOf(["order", { function: "pay", name: "x" }, { function: "refund", name: "x" }]);
    expect(untested([...trace(["x"]), ...trace(["old"])], trace(["order"]), analysis, shared)).toMatchObject({ untested: [], ambiguous: ["x"], unknown: ["old"] });
    const root = project(files);
    apply(root, ["order"]);
    expect(untested(trace(["order", ["pay"]]), trace(["order"]), analysisOf(root), plan)).toMatchObject({ untested: [], notInstrumented: ["src/shop.ts#pay"] });
  });
});

describe("untested command", () => {
  it("compares a recording of real use with the last verify", () => {
    const root = project({
      "package.json": '{"name":"js","type":"module"}',
      "work.js": `export async function order(n) { await pay(n); if (n > 1) await refund(n); }
export async function pay(n) { if (n > 2) throw new Error("declined"); }
export async function refund(n) { return n; }
for (const n of process.argv.slice(2)) await order(Number(n)).catch(() => {});
`,
      "radiosonde.plan.yaml": "version: 1\nspans:\n  - function: order\n  - function: pay\n  - function: refund\n",
      "empty.json": '{"resourceSpans":[]}',
      "usage.json": JSON.stringify({
        resourceSpans: [{ scopeSpans: [{ scope: { name: "radiosonde" }, spans: [["a", "", "order", 2], ["b", "a", "pay", 2], ["c", "", "order", 0], ["d", "c", "refund", 0]].map(([spanId, parentSpanId, name, code]) => ({ traceId: "t", spanId, parentSpanId, name, startTimeUnixNano: "1", endTimeUnixNano: "2", status: { code } })) }] }],
      }),
    });
    const usage = ["--usage", path.join(root, "usage.json")];
    radiosonde(root, "apply", "--yes");
    expect(radiosonde(root, "untested").stderr).toContain("--usage");
    expect(radiosonde(root, "untested", ...usage).stderr).toContain("pass --tests <file>");
    radiosonde(root, "verify", "--command", `${process.execPath} work.js 1`);
    expect(radiosonde(root, "untested", "--usage", path.join(root, "empty.json")).stderr).toContain("The traces of real use have no Radiosonde span");
    const shown = radiosonde(root, "untested", ...usage);
    expect([shown.status, shown.stderr]).toEqual([0, ""]);
    expect(shown.stdout).toMatch(/run 2 of the 3 functions[\s\S]*work\.js 1[\s\S]*not run by the tests \(1\)\n  refund [\s\S]*The tests run order[\s\S]*never in the tests \(1\)\n  pay .*\n    failed 1 of 1 time, from order/);
    radiosonde(root, "verify", "--command", `${process.execPath} work.js 1 2 3`);
    expect(JSON.parse(radiosonde(root, "untested", ...usage, "--json").stdout)).toMatchObject({ untested: [], untestedFailures: [] });
  });
});
