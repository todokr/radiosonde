import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analysisOf, apply, project, read, rollback, TSCONFIG, write } from "./helpers.js";

const ts = (source: string, extra: Record<string, string> = {}): string => project({ "tsconfig.json": TSCONFIG, "src/a.ts": source, ...extra });

describe("wrapping", () => {
  const cases: Record<string, [names: string[], source: string]> = {
    "function declaration": [["f"], "export function f(a: number): number {\n  return a + 1;\n}\n"],
    "async function with an inferred type": [["f"], "export async function f(a: number) {\n  await null;\n  return { a };\n}\n"],
    "function expression": [["f"], "export const f = function (a: number) {\n  return a;\n};\n"],
    "concise arrow": [["f"], "export const f = (a: number) => a + 1;\n"],
    "concise arrow returning an object": [["f"], "export const f = async (a: number) => ({ a });\n"],
    "nested concise arrows": [["f"], "export const f = (a: number) => (b: number) => a + b;\n"],
    "one-line body": [["f"], "export function f(a: number) { return a; }\n"],
    "empty body": [["f"], "export function f() {}\n"],
    "tabs": [["f"], "export function f(a: number) {\n\tif (a) {\n\t\treturn 1;\n\t}\n\treturn 2;\n}\n"],
    "CRLF": [["f"], "export function f(a: number) {\r\n  return a;\r\n}\r\n"],
    "directive prologue": [["f"], 'export function f() {\n  "use strict";\n  return 1;\n}\n'],
    "comments at the edges": [["f"], "export function f() { // first\n  // second\n  return 1; // third\n  // last\n}\n"],
    "template literal keeps its text": [["f"], "export function f(a: string) {\n  return `\n  x ${a}\n    y\n`;\n}\n"],
    "class members": [
      ["A.m", "A.p", "A.s", "A.#h"],
      "export class A {\n  private n = 1;\n  async m(): Promise<number> {\n    return this.n + this.#h();\n  }\n  p = () => {\n    return this.n;\n  };\n  static s(): string {\n    return 's';\n  }\n  #h() {\n    return 2;\n  }\n}\n",
    ],
    "super and arguments": [["B.m", "g"], "class A {\n  m() {\n    return 1;\n  }\n}\nexport class B extends A {\n  override m() {\n    return super.m();\n  }\n}\nexport function g(..._: number[]) {\n  return arguments.length;\n}\n"],
    "nested functions, both wrapped": [["outer", "outer.inner"], "export function outer(a: number) {\n  function inner(b: number) {\n    return b * 2;\n  }\n  return inner(a);\n}\n"],
    "generics and overloads": [["id", "over"], "export function id<T extends object>(x: T): T {\n  return x;\n}\nexport function over(x: string): string;\nexport function over(x: number): number;\nexport function over(x: string | number) {\n  return x;\n}\n"],
    "explicit type predicate": [["isS"], "export function isS(x: unknown): x is string {\n  return typeof x === 'string';\n}\n"],
    "discriminated union result": [["f"], "export async function f(a: number) {\n  if (a < 0) return { success: false, error: 'neg' } as const;\n  return { success: true, value: a } as const;\n}\nexport const use = async () => {\n  const r = await f(1);\n  return r.success ? r.value : r.error;\n};\n"],
    "literal return types": [["f"], "export function f(a: boolean) {\n  return a ? 'yes' : 'no';\n}\n"],
    "higher-order wrapper": [["h"], "const withAuth = <R>(fn: (user: string) => R) => (user: string): R => fn(user);\nexport const h = withAuth(async (user) => {\n  return user.length;\n});\n"],
    "no semicolons, single quotes": [["f"], "import path from 'node:path'\nimport fs from 'node:fs'\nexport const f = () => {\n  return path.join('a', fs.constants.F_OK.toString())\n}\n"],
    "license comment, no imports": [["f"], "// Copyright\n\n/** Doc. */\nexport function f() {\n  return 1;\n}\n"],
  };
  // One project for all cases: type checking once is much faster than once per case.
  const entries = Object.entries(cases).map(([name, [names, source]], i) => ({ name, names, source, file: `src/case${i}.ts` }));
  const root = project({ "tsconfig.json": TSCONFIG, ...Object.fromEntries(entries.map((e) => [e.file, `${e.source}${e.source.includes("export") ? "" : "export {};\n"}`])) });
  const spans = entries.flatMap((e) => e.names.map((n) => ({ function: n, file: e.file, name: n })));
  const before = analysisOf(root);
  const first = apply(root, spans);
  const wrapped = new Map(entries.map((e) => [e.file, read(root, e.file)]));
  const after = analysisOf(root);
  const second = apply(root, spans);
  rollback(root);

  it("changes nothing when applied twice, and rolls the helper back too", () => {
    expect(first.skipped).toEqual([]);
    expect(second.changes).toEqual([]);
    expect(after.functions.map((f) => [f.id, f.hash])).toEqual(before.functions.map((f) => [f.id, f.hash]));
    expect(fs.existsSync(path.join(root, "src/spanwise-runtime.ts"))).toBe(false);
  });
  for (const e of entries)
    it(`${e.name}: wraps and rolls back byte for byte`, () => {
      expect(wrapped.get(e.file)!.match(/withSpan\(/g)).toHaveLength(e.names.length);
      for (const n of e.names) expect(after.functions.find((f) => f.file === e.file && f.name === n)?.instrumentation).toEqual({ by: "spanwise", spanName: n });
      expect(read(root, e.file)).toBe(e.source);
    });

  it("follows the style of the file", () => {
    const root = ts("import path from 'node:path'\nexport const f = () => {\n  return path.sep\n}\n");
    apply(root, ["f"]);
    expect(read(root, "src/a.ts")).toBe(
      "import path from 'node:path'\nimport { withSpan } from './spanwise-runtime.js'\nexport const f = () => {\n  return withSpan('f', () => {\n    return path.sep\n  })\n}\n",
    );
  });

  it("adds, renames and removes spans when the plan changes", () => {
    const root = ts("export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n");
    apply(root, ["a"]);
    const set = apply(root, [{ function: "b", name: "renamed" }]);
    expect([set.added.length, set.removed.length]).toEqual([1, 1]);
    const again = apply(root, [{ function: "b", name: "other" }]);
    expect(again.renamed).toHaveLength(1);
    expect(read(root, "src/a.ts")).toContain('withSpan("other"');
    expect(read(root, "src/a.ts").match(/withSpan\(/g)).toHaveLength(1);
  });

  it("rolls back single functions and survives a formatter and later edits", () => {
    const root = ts("export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n");
    apply(root, ["a", "b"]);
    write(
      root,
      "src/a.ts",
      'import { withSpan } from "./spanwise-runtime.js";\nexport function a() {\n\treturn withSpan(\n\t\t"a",\n\t\t() => {\n\t\t\tconst added = 1;\n\t\t\treturn added;\n\t\t},\n\t);\n}\nexport function b() {\n  return withSpan("b", () => 2);\n}\n',
    );
    rollback(root, ["a"]);
    expect(read(root, "src/a.ts")).toMatch(/function a\(\) \{\n\t+const added = 1;\n\t+return added;\n\}/);
    expect(read(root, "src/a.ts")).toContain('withSpan("b"');
    rollback(root);
    expect(read(root, "src/a.ts")).toContain("function b() {\n  return 2;\n}");
    expect(read(root, "src/a.ts")).not.toContain("withSpan");
  });

  it("does not clash with another withSpan in the file", () => {
    const source = "const withSpan = (x: number) => x;\nexport function f() {\n  return withSpan(1);\n}\n";
    const root = ts(source);
    // The local `withSpan` looks like a hand-written helper, so `f` counts as instrumented.
    expect(apply(root, ["f"]).skipped[0]?.reason).toMatch(/hand-written/);
    const other = ts("const withSpan = 1;\nexport function f() {\n  return withSpan;\n}\n");
    apply(other, ["f"]);
    expect(read(other, "src/a.ts")).toContain("withSpan as spanwiseWithSpan");
    rollback(other);
    expect(read(other, "src/a.ts")).toBe("const withSpan = 1;\nexport function f() {\n  return withSpan;\n}\n");
  });
});

describe("functions that are left alone", () => {
  it("skips what cannot be wrapped safely, and says why", () => {
    const root = ts(
      `import { trace } from "@opentelemetry/api";
export function* gen() { yield 1; }
export function shadow(x?: number) { var x = x || 1; return x; }
export function manual() { return trace.getTracer("t").startActiveSpan("m", (s) => { s.end(); }); }
export function ok() { return 1; }
`,
    );
    const set = apply(root, ["gen", "shadow", "manual", "ok"]);
    expect(Object.fromEntries(set.skipped.map((s) => [s.function.split("#")[1], s.reason]))).toEqual({
      gen: "generator functions are not supported yet",
      shadow: "a `var` or nested function redeclares a parameter",
      manual: "already has a hand-written span",
    });
    expect(set.added).toHaveLength(1);
  });

  it("skips a function whose inferred type predicate would be lost", () => {
    const root = ts("export const defined = (x: string | undefined) => x !== undefined;\nexport const use = (xs: (string | undefined)[]): string[] => xs.filter(defined);\n");
    const set = apply(root, ["defined", "use"]);
    expect(set.skipped).toEqual([{ function: "src/a.ts#defined", reason: expect.stringContaining("x is string") }]);
    expect(set.added).toEqual(["src/a.ts#use"]);
  });
});

describe("the helper", () => {
  it("never overwrites a file it did not write", () => {
    const root = ts("export const f = () => 1;\n", { "src/spanwise-runtime.ts": "export const mine = 1;\n" });
    expect(() => apply(root, ["f"])).toThrow(/not written by Spanwise/);
    expect(read(root, "src/a.ts")).toBe("export const f = () => 1;\n");
  });

  it("uses the import style of the project", () => {
    const bundler = project({
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, noEmit: true, types: ["node"] }, include: ["src"] }),
      "src/lib/a.ts": 'import { b } from "../b";\nexport const f = () => b;\n',
      "src/b.ts": "export const b = 1;\n",
    });
    apply(bundler, ["f"]);
    expect(read(bundler, "src/lib/a.ts")).toContain('from "../spanwise-runtime";');
    const strip = ts('import { b } from "./b.ts";\nexport const f = () => b;\n', { "src/b.ts": "export const b = 1;\n", "tsconfig.json": TSCONFIG.replace('"strict":true', '"strict":true,"allowImportingTsExtensions":true,"noEmit":true') });
    apply(strip, ["f"]);
    expect(read(strip, "src/a.ts")).toContain('from "./spanwise-runtime.ts";');
  });
});
