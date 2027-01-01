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
    expect(fs.existsSync(path.join(root, "src/radiosonde-runtime.ts"))).toBe(false);
  });
  for (const e of entries)
    it(`${e.name}: wraps and rolls back byte for byte`, () => {
      expect(wrapped.get(e.file)!.match(/(withSpan|traced)\(/g)).toHaveLength(e.names.length);
      for (const n of e.names) expect(after.functions.find((f) => f.file === e.file && f.name === n)?.instrumentation).toEqual({ by: "radiosonde", spanName: n });
      expect(read(root, e.file)).toBe(e.source);
    });

  it("follows the style of the file", () => {
    const root = ts("import path from 'node:path'\nexport const f = () => {\n  return path.sep\n}\n");
    apply(root, ["f"]);
    expect(read(root, "src/a.ts")).toBe(
      "import path from 'node:path'\nimport { traced } from './radiosonde-runtime.js'\nconst fImpl = () => {\n  return path.sep\n}\nexport const f = traced('f', fImpl)\n",
    );
  });

  it("adds, renames and removes spans when the plan changes", () => {
    const root = ts("export function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n");
    apply(root, ["a"]);
    const set = apply(root, [{ function: "b", name: "renamed" }]);
    expect([set.added.length, set.removed.length]).toEqual([1, 1]);
    const again = apply(root, [{ function: "b", name: "other" }]);
    expect(again.renamed).toHaveLength(1);
    expect(read(root, "src/a.ts")).toContain('traced("other"');
    expect(read(root, "src/a.ts").match(/traced\(/g)).toHaveLength(1);
  });

  it("rolls back single functions and survives a formatter and later edits", () => {
    const root = ts("export const first = a();\nexport function a() {\n  return 1;\n}\nexport function b() {\n  return 2;\n}\n");
    apply(root, ["a", "b"]);
    write(
      root,
      "src/a.ts",
      'import { withSpan } from "./radiosonde-runtime.js";\nexport function a() {\n\treturn withSpan(\n\t\t"a",\n\t\t() => {\n\t\t\tconst added = 1;\n\t\t\treturn added;\n\t\t},\n\t);\n}\nexport function b() {\n  return withSpan("b", () => 2);\n}\n',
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
    const other = ts("const traced = 1;\nexport function f() {\n  return traced;\n}\n");
    apply(other, ["f"]);
    expect(read(other, "src/a.ts")).toContain("traced as radiosondeTraced");
    rollback(other);
    expect(read(other, "src/a.ts")).toBe("const traced = 1;\nexport function f() {\n  return traced;\n}\n");
  });
});

describe("the form of the wrapper", () => {
  const form = (source: string, name = "f", extra = {}): string => {
    const root = ts(source, extra);
    expect(apply(root, [name]).skipped).toEqual([]);
    const after = read(root, "src/a.ts");
    rollback(root);
    expect(read(root, "src/a.ts")).toBe(source);
    return after;
  };
  it("leaves the body alone where that is safe", () => {
    expect(form("/** Doc. */\nexport async function f<T>(a: T) {\n  return a;\n}\n")).toContain('/** Doc. */\nasync function fImpl<T>(a: T) {\n  return a;\n}\nexport const f = traced("f", fImpl);\n');
    expect(form("const fImpl = 1;\nexport const f = (\n  a: number,\n): number => {\n  return a + fImpl;\n}; // end\n")).toContain('const fImpl2 = (\n  a: number,\n): number => {\n  return a + fImpl;\n};\nexport const f = traced("f", fImpl2); // end\n');
    expect(form("export const o = {\n  f: async () => {\n    return 1;\n  },\n};\n", "o.f")).toContain('  f: traced("o.f", async () => {\n    return 1;\n  }),\n');
  });
  it("keeps a declaration that is used before its line, or as a class", () => {
    const body = /^(export )?function f\(\) \{\n  return withSpan\(/m;
    expect(form("export const x = f();\nfunction f() {\n  return 1;\n}\n")).toMatch(body);
    expect(form("const g = () => f();\nexport const x = [1].map(g);\nfunction f() {\n  return 1;\n}\n")).toMatch(body);
    expect(form("export const g = () => f();\nfunction f() {\n  return 1;\n}\n")).toContain("const f = traced(");
    expect(form("export default function f() {\n  return 1;\n}\n")).toContain("withSpan(");
  });
  it("keeps declarations in files that import each other", () => {
    const b = 'import { f } from "./a.js";\nexport const b = () => f();\n';
    expect(form('import { b } from "./b.js";\nexport function f() {\n  return 1;\n}\nexport const g = () => b();\n', "f", { "src/b.ts": b })).toContain("withSpan(");
  });
  it("always wraps the body when the project asks for it", () => {
    const config = { "radiosonde.config.json": '{"apply":{"wrap":"body"}}' };
    expect(form("export const f = (a: number) => {\n  return a;\n};\n", "f", config)).toContain('export const f = (a: number) => {\n  return withSpan("f", () => {\n');
    expect(form("export function f() {\n  return 1;\n}\n", "f", config)).toContain('export function f() {\n  return withSpan("f", () => {\n');
  });
  it("falls back to the body when the smaller edit does not compile", () => {
    // A function that refers to its own type cannot be inferred through a call.
    const after = form("export function f(n: number) {\n  const again: typeof f | undefined = n ? f : undefined;\n  return again ? 1 : 2;\n}\n");
    expect(after).toMatch(/withSpan|traced/);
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
    const root = ts("export class A {\n  defined(x: string | undefined) {\n    return x !== undefined;\n  }\n  use(xs: (string | undefined)[]): string[] {\n    return xs.filter(this.defined);\n  }\n}\nexport const defined = (x: string | undefined) => x !== undefined;\nexport const use = (xs: (string | undefined)[]): string[] => xs.filter(defined);\n");
    const set = apply(root, ["A.defined", "A.use", "defined", "use"]);
    expect(set.skipped).toEqual([{ function: "src/a.ts#A.defined", reason: expect.stringContaining("x is string") }]);
    expect(set.added).toHaveLength(3);
  });
});

describe("the helper", () => {
  it("never overwrites a file it did not write", () => {
    const root = ts("export const f = () => 1;\n", { "src/radiosonde-runtime.ts": "export const mine = 1;\n" });
    expect(() => apply(root, ["f"])).toThrow(/not written by Radiosonde/);
    expect(read(root, "src/a.ts")).toBe("export const f = () => 1;\n");
  });

  it("uses the import style of the project", () => {
    const bundler = project({
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, noEmit: true, types: ["node"] }, include: ["src"] }),
      "src/lib/a.ts": 'import { b } from "../b";\nexport const f = () => b;\n',
      "src/b.ts": "export const b = 1;\n",
    });
    apply(bundler, ["f"]);
    expect(read(bundler, "src/lib/a.ts")).toContain('from "../radiosonde-runtime";');
    const aliased = (first: string, runtime?: object, paths: object = { "~/*": ["./app/*"] }) => {
      const root = project({
        "tsconfig.json": JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler", strict: true, noEmit: true, types: ["node"], paths }, include: ["app"] }),
        "app/x/y/a.ts": `${first}\nexport const f = () => b;\n`,
        "app/x/c.ts": 'import { b } from "../b";\nexport const c = b;\n',
        "app/b.ts": "export const b = 1;\n",
        "radiosonde.config.json": JSON.stringify({ runtime: runtime ?? {} }),
      });
      apply(root, ["f"]);
      return /from "(.*radiosonde-runtime.*)"/.exec(read(root, "app/x/y/a.ts"))![1];
    };
    expect(aliased('import { b } from "~/b";')).toBe("~/radiosonde-runtime");
    expect(aliased('import { b } from "b";', {}, { "*": ["./app/*"] })).toBe("radiosonde-runtime");
    expect(aliased('import { b } from "../../b";\nimport "node:fs";\nimport "typescript";', {}, { "*": ["./app/*"] })).toBe("../../radiosonde-runtime");
    expect(aliased('import { b } from "../../b";')).toBe("../../radiosonde-runtime");
    expect(aliased('import { b } from "../../b";', { importPath: "~/radiosonde-runtime" })).toBe("~/radiosonde-runtime");
    const strip = ts('import { b } from "./b.ts";\nexport const f = () => b;\n', { "src/b.ts": "export const b = 1;\n", "tsconfig.json": TSCONFIG.replace('"strict":true', '"strict":true,"allowImportingTsExtensions":true,"noEmit":true') });
    apply(strip, ["f"]);
    expect(read(strip, "src/a.ts")).toContain('from "./radiosonde-runtime.ts";');
  });
});
