import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { accept, check, writeAccepted } from "../src/check.js";
import { loadConfig } from "../src/config.js";
import { isEdited, readPlan, writePlan } from "../src/plan.js";
import { createPlan, preparePlan } from "../src/planner/index.js";
import { FINDINGS } from "../src/types.js";
import { analysisOf, project, radiosonde, read, rollback, TSCONFIG, write } from "./helpers.js";

const SERVICE = `import { find, save } from "./order.repository.js";
export async function place(id: string) { await find(id); await save(id); return label(id); }
export async function cancel(id: string) { await find(id); await save("x" + id); return id; }
const label = (s: string) => s.trim();
`;
const REPOSITORY = `export async function find(id: string) { return fetch("/orders/" + id); }
export async function save(id: string) { return fetch("/orders/" + id, { method: "PUT" }); }
`;
const PLAN = "radiosonde.plan.yaml";

async function planned() {
  const root = project({ "tsconfig.json": TSCONFIG, "radiosonde.config.json": '{"llm":{"provider":"static"}}', "src/order.service.ts": SERVICE, "src/order.repository.ts": REPOSITORY });
  const config = loadConfig(root);
  const analysis = analysisOf(root);
  const plan = await createPlan(analysis, config, preparePlan(analysis, config));
  expect(plan.spans.map((s) => s.function)).toEqual(["find", "save", "cancel", "place"]);
  const file = `${root}/${PLAN}`;
  writePlan(file, plan);
  const run = () => check(analysisOf(root), readPlan(file)!);
  const settle = (...only: string[]) => {
    const r = accept(file, analysisOf(root), only);
    if (r.text) writeAccepted(file, r.text);
    return r;
  };
  return { root, file, run, settle };
}
const CLEAN = { ok: true, failed: [], new: [], changed: [], lost: [], withoutBaseline: [], staleExclusions: 0 };
const BIG = `{
  await find(id);
  const sizes = [1, 2, 3].map((n) => n * 2);
  for (const n of sizes) { if (n > 2 && id) { await save(id + n); } else if (n < 1 || !id) { await save("none"); } }
  if (id.startsWith("a")) return id.length > 3 ? label(id) : "short";
  return label(id + sizes.join(","));
}`;

describe("check", () => {
  it("finds nothing right after planning, after apply, and after everyday edits", async () => {
    const { root, run } = await planned();
    expect(run()).toEqual(CLEAN);
    for (const wrap of ["auto", "body"]) {
      write(root, "radiosonde.config.json", JSON.stringify({ apply: { wrap } }));
      expect(radiosonde(root, "apply", "--yes").stderr).toBe("");
      expect(run()).toEqual(CLEAN);
      rollback(root);
    }
    // A comment, other formatting, one more call and a new helper.
    write(root, "src/order.service.ts", SERVICE.replace("{ await find(id); await save(id);", "{\n  // why\n  await find(id);\n  await save(id);\n  log(id);").concat("const log = (s: string) => void s;\n"));
    expect(run()).toEqual(CLEAN);
  });

  it("reports new functions that matter, and not the ones a span already covers", async () => {
    const { root, run } = await planned();
    write(root, "src/order.repository.ts", `${REPOSITORY}export async function remove(id: string) { return fetch("/orders/" + id, { method: "DELETE" }); }\n`);
    write(
      root,
      "src/order.service.ts",
      SERVICE.replace("await find(id); await save(id); return label(id); }", "return placeNow(id); }\nasync function placeNow(id: string) { await find(id); await save(id); return label(id); }").concat(
        "export async function handOver(id: string) { return cancel(id); }\n",
      ),
    );
    // `placeNow` takes the same time as `place`, and `handOver` the same as `cancel`.
    expect(run().new).toEqual([{ function: "src/order.repository.ts#remove", file: "src/order.repository.ts", line: 3, category: "external_interaction", reason: "Boundary to fetch" }]);
  });

  it("reports planned functions that changed a lot, with the reasons", async () => {
    const { root, run, settle } = await planned();
    write(root, "src/order.service.ts", `import fs from "node:fs/promises";\n${SERVICE.replace(/\{ await find\(id\); await save\(id\).*\}/, BIG).replace("return id; }", 'await fs.writeFile("/tmp/x", id); return id; }')}`);
    const { changed } = run();
    expect(changed).toMatchObject([
      { function: "src/order.service.ts#cancel", changes: ["now uses node:fs/promises"] },
      { function: "src/order.service.ts#place", spanName: "order.service.place", changes: [expect.stringMatching(/^grew from \d+ to \d+ tokens$/), expect.stringMatching(/^complexity went from 1 to \d+$/)] },
    ]);
    expect(settle("cancel").kept).toEqual(["src/order.service.ts#cancel"]);
    expect(run().changed).toHaveLength(1);
    expect(isEdited(readPlan(`${root}/${PLAN}`)!)).toBe(false);
  });

  it("does not take code that moved out of the analyzed files for a change of its callers", async () => {
    const steps = ["one", "two", "three", "four"];
    const body = steps.map((s) => `export const ${s} = (n: number) => n;\n`).join("");
    const caller = (from: string, run: string) => `import { ${steps.join(", ")} } from "${from}";\nexport async function total(n: number) { await fetch("/"); return ${run}; }\n`;
    const run = steps.map((s) => `${s}(n)`).join(" + ");
    const root = project({ "tsconfig.json": TSCONFIG, "radiosonde.config.json": '{"include":["src/app/**"],"llm":{"provider":"static"}}', "src/app/steps.ts": body, "src/app/total.ts": caller("./steps.js", run) });
    const analysis = analysisOf(root);
    const plan = await createPlan(analysis, loadConfig(root), preparePlan(analysis, loadConfig(root)));
    fs.mkdirSync(`${root}/node_modules/steps`, { recursive: true });
    write(root, "node_modules/steps/package.json", '{"name":"steps","types":"index.d.ts"}');
    write(root, "node_modules/steps/index.d.ts", steps.map((s) => `export function ${s}(n: number): number;\n`).join(""));
    write(root, "src/app/steps.ts", "export {};\n");
    write(root, "src/app/total.ts", caller("steps", run));
    expect(check(analysisOf(root), plan)).toMatchObject({ changed: [], staleExclusions: 4 });
    write(root, "src/app/total.ts", caller("steps", "n"));
    expect(check(analysisOf(root), plan).changed).toMatchObject([{ changes: ["no longer calls four, one, three, two"] }]);
  });

  it("follows functions that were renamed or moved, and removes deleted ones", async () => {
    const { root, file, run, settle } = await planned();
    expect(radiosonde(root, "apply", "--yes").status).toBe(0);
    // `place` is renamed with its span, `find` moves to another file, `cancel` goes away.
    const service = read(root, "src/order.service.ts");
    write(
      root,
      "src/order.service.ts",
      service.replace(/\bplace(Impl)?\b(?!")/g, "submit$1").replace(/^.*cancel.*\n/gm, "").replace("{ find, save }", "{ save }").concat('import { find } from "./order.query.js";\n'),
    );
    rollback(root, ["order.repository.find", "order.repository.save"]);
    write(root, "src/order.repository.ts", REPOSITORY.split("\n")[1]!);
    write(root, "src/order.query.ts", REPOSITORY.split("\n")[0]!);
    const r = run();
    expect(r.new).toEqual([]);
    expect(r.lost).toEqual([
      { function: "find", file: "src/order.repository.ts", spanName: "order.repository.find", movedTo: { function: "src/order.query.ts#find", file: "src/order.query.ts", line: 1 } },
      { function: "cancel", file: "src/order.service.ts", spanName: "order.service.cancel" },
      { function: "place", file: "src/order.service.ts", spanName: "order.service.place", movedTo: expect.objectContaining({ function: "src/order.service.ts#submit" }) },
    ]);
    expect(settle()).toMatchObject({ removed: ["src/order.service.ts#cancel"], moved: [{ to: "src/order.query.ts#find" }, { to: "src/order.service.ts#submit" }] });
    expect(run()).toEqual(CLEAN);
    expect(readPlan(file)!.spans).toMatchObject([{ function: "find", file: "src/order.query.ts", name: "order.repository.find" }, { function: "save" }, { function: "submit", name: "order.service.place" }]);
  });

  it("asks for the file when an entry matches several functions", async () => {
    const { root, run, settle } = await planned();
    write(root, PLAN, "version: 1\nspans:\n  - function: save\n  - function: place\nexcluded:\n  - function: cancel\n  - function: label\n  - function: find\n  - function: gone\n");
    write(root, "src/other.repository.ts", 'export async function save() { return fetch("/other"); }\n');
    expect(run()).toMatchObject({ new: [], lost: [{ function: "save", ambiguous: true }], withoutBaseline: ["src/order.service.ts#place"], staleExclusions: 1 });
    expect(settle()).toMatchObject({ unresolved: ["save"], kept: ["src/order.service.ts#place"], removed: ["gone"] });
  });

  it("accepts without touching the rest of a plan that was edited by hand", async () => {
    const { root, run, settle } = await planned();
    write(root, PLAN, "# ours\nversion: 1\nspans:\n  # money\n  - function: place\n    name: Place order # do not rename\n  - function: save\n  - function: find\n");
    expect(run().new.map((f) => f.function)).toEqual(["src/order.service.ts#cancel"]);
    settle();
    const text = read(root, PLAN);
    expect(text).toContain("# ours\nversion: 1\nspans:\n  # money\n  - function: place\n    name: Place order # do not rename\n    baseline: { tokens: ");
    expect(text).toContain("excluded:\n  - function: cancel\n    file: src/order.service.ts\n");
    expect(run()).toEqual(CLEAN);
    expect(() => settle("nope")).toThrow(/nothing about nope/);
  });

  it("only fails when asked to, and writes nothing without consent", async () => {
    const { root } = await planned();
    const before = read(root, PLAN);
    const cli = (...args: string[]) => radiosonde(root, ...args);
    expect([cli("check").status, cli("check", "--strict").status]).toEqual([0, 0]);
    write(root, "src/order.repository.ts", `${REPOSITORY}export async function remove(id: string) { return fetch("/orders/" + id, { method: "DELETE" }); }\n`);
    const r = cli("check");
    expect([r.status, r.stdout]).toEqual([0, expect.stringMatching(/remove\s+src\/order\.repository\.ts:3\n\s+Boundary to fetch/)]);
    expect(cli("check", "--strict").status).toBe(1);
    const failOn = (...kinds: string[]) => write(root, "radiosonde.config.json", JSON.stringify({ check: { failOn: kinds } }));
    failOn("lost", "changed");
    expect(cli("check").status).toBe(0);
    failOn(...FINDINGS);
    const json = cli("check", "--json");
    expect([json.status, JSON.parse(json.stdout)]).toMatchObject([1, { ok: false, failed: ["new"] }]);

    expect(cli("accept").status).toBe(1);
    expect(cli("accept", "--dry-run").status).toBe(0);
    expect(read(root, PLAN)).toBe(before);
    expect(JSON.parse(cli("accept", "remove", "--yes", "--json").stdout)).toMatchObject({ applied: true, excluded: ["src/order.repository.ts#remove"] });
    expect(cli("check").stdout).toContain("The plan fits the code.");
  });
});
