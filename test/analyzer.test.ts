import { describe, expect, it } from "vitest";
import { analyze } from "../src/analyzer/index.js";
import { loadConfig } from "../src/config.js";
import { spanNames } from "../src/plan.js";
import { analysisOf, apply, fn, project, read, SSR_TSCONFIG, TSCONFIG, write } from "./helpers.js";

describe("call graph", () => {
  const root = project({
    "tsconfig.json": TSCONFIG,
    "src/repo.ts": `import { readFile } from "node:fs/promises";
export interface Repo { find(id: string): Promise<string> }
export class FileRepo implements Repo {
  async find(id: string) { return readFile(id, "utf8"); }
}
export const memoryRepo: Repo = { find: async (id) => id };
`,
    "src/service.ts": `import type { Repo } from "./repo.js";
import * as price from "./price.js";
export class Service {
  constructor(private repo: Repo) {}
  async run(ids: string[], hook: (n: number) => void) {
    for (const id of ids) await this.repo.find(id);
    hook(price.total(ids.length));
    setImmediate(this.later);
  }
  later = () => {};
}
`,
    "src/price.ts": "export function total(n: number) { return n > 1 ? double(n) : n; }\nconst double = (n: number) => n * 2;\n",
    "src/routes.ts": `import { Service } from "./service.js";
declare const router: { post(path: string, ...h: ((req: unknown) => unknown)[]): void };
declare const auth: (req: unknown) => unknown;
export const create = async (_: unknown) => new Service(null!).run([], () => {});
router.post("/orders", auth, create);
router.post("/inline", async () => create(1));
`,
  });
  const a = analysisOf(root);

  it("resolves direct, namespace and interface calls with their confidence", () => {
    expect(fn(a, "Service.run").calls).toEqual([
      { to: "src/repo.ts#FileRepo.find", confidence: "inferred", inLoop: true },
      { to: "src/repo.ts#memoryRepo.find", confidence: "inferred", inLoop: true },
      { to: "src/price.ts#total", confidence: "resolved", inLoop: false },
      { to: "src/service.ts#Service.later", confidence: "callback", inLoop: false },
    ]);
    expect(fn(a, "double").calledBy.map((c) => c.from)).toEqual(["src/price.ts#total"]);
  });
  it("reports calls it cannot resolve instead of guessing", () => {
    expect(fn(a, "Service.run").unresolvedCalls).toEqual(["hook"]);
  });
  it("finds external systems and routes", () => {
    expect(fn(a, "FileRepo.find").externals).toEqual(["node:fs/promises"]);
    expect(fn(a, "create").routes).toEqual(["POST /orders"]);
    expect(fn(a, "POST /inline").kind).toBe("route_handler");
  });
  it("records position, parameters and async", () => {
    expect(fn(a, "Service.run")).toMatchObject({ async: true, className: "Service", kind: "method", start: { line: 5 }, params: [{ name: "ids", type: "string[]" }, { name: "hook" }] });
  });
  it("caches until a file changes", () => {
    const config = loadConfig(root);
    analyze(root, config);
    expect(analyze(root, config).cached).toBe(true);
    write(root, "src/price.ts", "export function total(n: number) { return n; }\n");
    expect(analyze(root, config).cached).toBe(false);
  });
});

it("shows a neighboring package in the call graph, but never instruments it", () => {
  const root = project({
    "web/package.json": '{"name":"web","type":"module"}',
    "web/tsconfig.json": TSCONFIG.replace('"rootDir":"src",', ""),
    "web/src/a.ts": 'import { shared } from "../../shared/src/b.js";\nexport const f = () => shared();\n',
    "shared/src/b.ts": "export function shared() { return 1; }\nexport function unused() { return 2; }\n",
  });
  const web = `${root}/web`;
  const a = analysisOf(web);
  expect(a.functions.map((f) => [f.name, f.unsupported])).toEqual([["shared", "outside the analyzed files"], ["f", undefined]]);
  const config = loadConfig(web);
  expect(analyze(web, config).cached).toBe(true);
  write(root, "shared/src/b.ts", "export function shared() { return 3; }\n");
  expect(analyze(web, config).cached).toBe(false);
});

describe("server-rendered applications", () => {
  const files = {
    "tsconfig.json": SSR_TSCONFIG,
    "app/compose.ts": `type Handler<R> = (ctx: { user: string }) => Promise<R>;
export const guard = (_role: string) => <R>(h: Handler<R>) => async (ctx: { user: string }): Promise<R> => h(ctx);
`,
    "app/items/list.tsx": `import { guard } from "~/compose";
import * as repo from "~/items/repo.server";
declare global { namespace JSX { interface IntrinsicElements { ul: object } } }
export const loader = guard("reader")(async ({ user }) => {
  return { items: await repo.find(user) };
});
function useTitle() { return useState("x"); }
declare function useState<T>(x: T): T;
const label = (s: string) => s.toUpperCase();
export default function List() { label(useTitle()); return <ul />; }
export function onClick() { window.scrollTo(0, 0); }
`,
    "app/items/repo.server.ts": "export async function find(user: string) { return fetch(`/x/${user}`).then((r) => r.json() as Promise<string[]>); }\n",
    "app/users/repo.server.ts": "export async function find(id: string) { return fetch(id); }\nexport const safe = () => typeof window === 'undefined';\n",
    "app/boot.client.ts": "export function start() { return 1; }\n",
  };

  it("keeps browser code out and finds handlers behind curried wrappers", () => {
    const a = analysisOf(project(files));
    const why = Object.fromEntries(a.functions.filter((f) => f.unsupported).map((f) => [f.name, f.unsupported]));
    expect(why).toEqual({
      useTitle: "runs in the browser (React hook)",
      List: "React component",
      onClick: "runs in the browser (uses DOM globals)",
      label: "runs in the browser (only called from browser code)",
      start: "runs in the browser (.client file)",
    });
    expect(fn(a, "loader")).toMatchObject({ async: true, staticCategory: "entry_point", calls: [{ to: "app/items/repo.server.ts#find" }] });
  });
  it("gives functions that share a name distinct span names", () => {
    const names = spanNames(analysisOf(project(files)).functions);
    expect(names.get("app/items/repo.server.ts#find")).toBe("items.repo.find");
    expect(names.get("app/users/repo.server.ts#find")).toBe("users.repo.find");
    expect(names.get("app/items/list.tsx#loader")).toBe("items.list.loader");
  });
  it("names a function the same whatever else is instrumented", () => {
    const all = analysisOf(project({ "tsconfig.json": TSCONFIG, "src/create-order.ts": "export const createOrder = () => 1;\n", "src/index.ts": "export const main = () => 1;\n", "src/a/repo.ts": "export const find = () => 1;\nexport class Repo { find() {} }\n", "src/b/repo.ts": "export const find = () => 1;\nexport class Repo { find() {} }\n", "src/x/a/repo.ts": "export const find = () => 1;\n", "src/assets/_components/remove-button.ts": "export const action = () => 1;\n", "src/_login.ts": "export const loader = () => 1;\n" })).functions;
    expect(Object.fromEntries(spanNames(all))).toEqual({
      "src/create-order.ts#createOrder": "createOrder",
      "src/index.ts#main": "main",
      "src/a/repo.ts#find": "src.a.repo.find",
      "src/a/repo.ts#Repo.find": "a.repo.Repo.find",
      "src/b/repo.ts#find": "b.repo.find",
      "src/b/repo.ts#Repo.find": "b.repo.Repo.find",
      "src/_login.ts#loader": "login.loader",
      "src/assets/_components/remove-button.ts#action": "assets.remove-button.action",
      "src/x/a/repo.ts#find": "x.a.repo.find",
    });
    const find = all.filter((f) => f.id === "src/b/repo.ts#find");
    expect([...spanNames(find).values()]).toEqual(["b.repo.find"]);
    expect([...spanNames(find, new Map([[find[0]!.id, "mine"]])).values()]).toEqual(["mine"]);
    expect([...spanNames(find, new Map([["other", "b.repo.find"]])).values()]).toEqual(["src.b.repo.find"]);
  });
  it("wraps the handler, not the composition", () => {
    const root = project(files);
    expect(apply(root, ["loader"]).skipped).toEqual([]);
    expect(read(root, "app/items/list.tsx")).toContain('guard("reader")(traced("loader", async ({ user }) => {\n');
  });
});

it("does not name a callback after a value computed with it", () => {
  const a = analysisOf(project({ "tsconfig.json": TSCONFIG, "src/a.ts": "export const sum = [1, 2].reduce((a, b) => a + b, 0);\n" }));
  expect(a.functions).toEqual([]);
});

it("reads untyped CommonJS", () => {
  const a = analysisOf(
    project({
      "package.json": '{"name":"cjs"}',
      "db.js": "const some = require('some-db');\nmodule.exports = { async save(x) { return some.insert(x); } };\n",
      "app.js": "const db = require('./db');\nexports.handle = async (x) => db.save(x);\nfunction Foo() {}\nFoo.prototype.bar = function () { return 1; };\n",
    }),
  );
  expect(a.functions.map((f) => f.name).sort()).toEqual(["Foo", "Foo.bar", "handle", "save"]);
  expect(fn(a, "save").externals).toEqual(["some-db"]);
  expect(fn(a, "handle").calls.map((c) => c.to)).toEqual(["db.js#save"]);
});
