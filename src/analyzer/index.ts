import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import type { Config } from "../config.js";
import type { Analysis, CallEdge, EdgeConfidence, FunctionInfo, FunctionKind } from "../types.js";
import { readJson, sha, statePath, toPosix, writeState } from "../util.js";
import { classify } from "./classify.js";
import { isEsmFile, loadProject, RUNTIME_BASENAME, type ProjectFiles } from "./project.js";
import { findRuntimeImport, findWrapper, isFunctionNode, originalTokens, type FunctionNode } from "./wrapper.js";

/** Bump when the analysis output changes, to invalidate cached results. */
const ANALYZER_VERSION = "2";

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);
const FRAMEWORKS = ["express", "fastify", "koa", "hono", "@nestjs/core", "next", "react-router", "@remix-run/node", "graphql", "pg", "mysql2", "@prisma/client", "drizzle-orm", "knex", "typeorm", "mongoose", "redis", "ioredis"];
/** Node builtins that talk to the outside world. The rest (path, crypto, util...) is not worth reporting. */
const IO_BUILTINS = new Set(["fs", "fs/promises", "http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises", "child_process", "worker_threads"]);
/** Calls like `res.json()` stay in the process, so the web framework is not an external system. */
const WEB_FRAMEWORKS = /^(express|express-serve-static-core|fastify|koa|hono|@nestjs\/.*|react|react-dom|react-router|@remix-run\/.*|next)$/;
const BROWSER_GLOBALS = new Set(["window", "document", "localStorage", "sessionStorage"]);

export interface Collected {
  node: FunctionNode;
  info: FunctionInfo;
}

export interface ProgramAnalysis {
  analysis: Analysis;
  project: ProjectFiles;
  program: ts.Program;
  nodes: Map<string, Collected>;
}

/** Cached analysis. Use {@link analyzeProgram} when AST nodes are needed. */
export function analyze(root: string, config: Config, opts: { cache?: boolean } = {}): { analysis: Analysis; cached: boolean } {
  const project = loadProject(root, config);
  const key = cacheKey(project);
  if (opts.cache !== false) {
    const hit = readJson<{ key: string; imported?: Record<string, string>; analysis: Analysis }>(statePath(root, "cache", "analysis.json"));
    const fresh = (file: string, hash: string): boolean => fs.existsSync(file) && sha(fs.readFileSync(file, "utf8")) === hash;
    if (hit?.key === key && Object.entries(hit.imported ?? {}).every(([f, h]) => fresh(f, h))) return { analysis: { ...hit.analysis, root }, cached: true };
  }
  const { analysis, program } = analyzeProgram(project);
  // Sources reached only through imports, such as a neighboring package, are not in `rootNames`.
  const listed = new Set(project.rootNames.map((f) => path.resolve(f)));
  const imported = program
    .getSourceFiles()
    .filter((f) => !f.fileName.includes("/node_modules/") && !program.isSourceFileDefaultLibrary(f) && !listed.has(path.resolve(f.fileName)))
    .map((f) => [f.fileName, sha(f.text)]);
  writeState(root, "cache/analysis.json", JSON.stringify({ key, imported: Object.fromEntries(imported), analysis }));
  return { analysis, cached: false };
}

function cacheKey(project: ProjectFiles): string {
  const extra = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "node_modules/.package-lock.json"]
    .map((f) => path.join(project.root, f))
    .filter((f) => fs.existsSync(f));
  const contents = [...project.rootNames, ...extra].flatMap((f) => [f, fs.readFileSync(f, "utf8")]);
  return sha(ANALYZER_VERSION, ts.version, JSON.stringify(project.options), project.files.join("\n"), ...contents);
}

export function analyzeProgram(project: ProjectFiles, host?: ts.CompilerHost): ProgramAnalysis {
  const program = ts.createProgram({ rootNames: project.rootNames, options: project.options, ...(host && { host }) });
  const checker = program.getTypeChecker();
  const selected = new Set(project.files);

  const byNode = new Map<ts.Node, Collected>();
  const nodes = new Map<string, Collected>();

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || program.isSourceFileFromExternalLibrary(sf) || sf.fileName.includes("/node_modules/") || isRuntimeFile(sf)) continue;
    const file = path.resolve(sf.fileName);
    const fileIssue = selected.has(file) ? unsupportedFile(sf, file, project) : "outside the analyzed files";
    for (const c of collectFunctions(sf, toPosix(path.relative(project.root, file)), checker, fileIssue)) {
      let id = c.info.id;
      for (let n = 2; nodes.has(id); n++) id = `${c.info.id}~${n}`;
      c.info.id = id;
      if (id.includes("~")) c.info.name += id.slice(id.lastIndexOf("~"));
      nodes.set(id, c);
      byNode.set(c.node, c);
    }
  }

  new CallGraph(checker, byNode).build();

  const all = [...nodes.values()].map((c) => c.info);
  markBrowserOnly(all);
  // Functions outside the analyzed files only matter when something in scope calls them.
  const inScope = new Set(all.filter((f) => f.unsupported !== "outside the analyzed files").map((f) => f.id));
  const functions = all.filter((f) => inScope.has(f.id) || f.calledBy.some((c) => inScope.has(c.from)));
  const kept = new Set(functions.map((f) => f.id));
  for (const f of functions) {
    f.calls = f.calls.filter((e) => kept.has(e.to));
    f.calledBy = f.calledBy.filter((e) => kept.has(e.from));
    f.staticCategory = classify(f);
  }
  functions.sort((a, b) => a.file.localeCompare(b.file) || a.start.offset - b.start.offset);

  const deps = { ...project.pkg.dependencies, ...project.pkg.devDependencies };
  return {
    analysis: {
      version: 1,
      root: project.root,
      project: {
        name: project.pkg.name ?? path.basename(project.root),
        framework: FRAMEWORKS.filter((f) => f in deps),
        files: project.files.length,
        moduleType: project.pkg.type === "module" ? "esm" : "cjs",
      },
      functions,
    },
    project,
    program,
    nodes,
  };
}

const isRuntimeFile = (sf: ts.SourceFile): boolean => path.basename(sf.fileName).replace(/\.[cm]?[jt]s$/, "") === RUNTIME_BASENAME;

function unsupportedFile(sf: ts.SourceFile, file: string, project: ProjectFiles): string | undefined {
  if (/\.client\.[cm]?[jt]sx?$/.test(file)) return "runs in the browser (.client file)";
  const first = sf.statements[0];
  if (first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use client")
    return 'runs in the browser ("use client")';
  if (/\.c[jt]s$/.test(file) && project.pkg.type === "module") return "CommonJS file in an ESM package cannot import the helper";
  return undefined;
}

// ---------------------------------------------------------------------------
// Function collection
// ---------------------------------------------------------------------------

const skipOuter = (n: ts.Expression): ts.Expression => {
  while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n))
    n = n.expression;
  return n;
};

const propName = (n: ts.PropertyName): string | undefined =>
  ts.isComputedPropertyName(n)
    ? ts.isStringLiteralLike(n.expression) ? n.expression.text : undefined
    : n.text;

/** `exports.foo` -> foo, `module.exports` -> undefined, `Foo.prototype.bar` -> Foo.bar */
const assignmentName = (left: ts.Expression): string | undefined => {
  const parts: string[] = [];
  let e = left;
  while (ts.isPropertyAccessExpression(e)) {
    parts.unshift(e.name.text);
    e = e.expression;
  }
  if (ts.isIdentifier(e)) parts.unshift(e.text);
  else return undefined;
  const name = parts.filter((p, i) => p !== "prototype" && !(i === 0 && (p === "module" || p === "exports")) && !(i === 1 && parts[0] === "module" && p === "exports"));
  return name.join(".") || undefined;
};

export const routeOf = (call: ts.CallExpression): string | undefined => {
  if (!ts.isPropertyAccessExpression(call.expression) || call.arguments.length < 2) return undefined;
  const verb = call.expression.name.text;
  const first = call.arguments[0]!;
  return HTTP_VERBS.has(verb) && ts.isStringLiteralLike(first) && /^[/*]/.test(first.text) ? `${verb.toUpperCase()} ${first.text}` : undefined;
};

/** Inline functions passed to a call, looking through nested calls: `a(b(fn))`, `a(x)(fn)`. */
const inlineFunctions = (call: ts.CallExpression): FunctionNode[] =>
  call.arguments.flatMap((a) => {
    const e = skipOuter(a);
    return ts.isArrowFunction(e) || ts.isFunctionExpression(e) ? [e] : ts.isCallExpression(e) ? inlineFunctions(e) : [];
  });

function collectFunctions(sf: ts.SourceFile, file: string, checker: ts.TypeChecker, fileIssue: string | undefined): Collected[] {
  const out: Collected[] = [];
  const seen = new Set<ts.Node>();
  const local = findRuntimeImport(sf)?.local;

  const add = (node: FunctionNode, name: string, scope: string[], extra: { className?: string; kind?: FunctionKind; exported?: boolean; route?: string } = {}): void => {
    if (!node.body || seen.has(node)) return;
    seen.add(node);
    const qualified = [...scope, name].join(".");
    const wrapper = findWrapper(node, local);
    const unsupported = fileIssue ?? unsupportedFunction(node, name, checker);
    const pos = (offset: number) => {
      const { line, character } = sf.getLineAndCharacterOfPosition(offset);
      return { line: line + 1, column: character + 1, offset };
    };
    const start = pos(node.getStart(sf));
    const end = pos(node.end);
    const decorators = ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []).map((d) => d.expression.getText(sf)) : [];
    const body = wrapper?.inner.body ?? node.body;
    const manual = !wrapper && (decorators.some((d) => /^(Span|Traced?|WithSpan|OtelSpan|NewSpan)\b/i.test(d)) || hasManualSpan(node, body));
    out.push({
      node,
      info: {
        id: `${file}#${qualified}`,
        file,
        name: qualified,
        ...(extra.className && { className: extra.className }),
        kind: extra.kind ?? (ts.isMethodDeclaration(node) ? "method" : ts.isArrowFunction(node) ? "arrow" : ts.isFunctionExpression(node) ? "function_expression" : "function"),
        async: !!node.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword),
        exported: extra.exported ?? false,
        start,
        end,
        params: node.parameters.map((p) => ({ name: p.name.getText(sf), ...(p.type && { type: p.type.getText(sf) }) })),
        // The wrapper adds a line above and one below a multi-line body.
        lines: end.line - start.line + 1 - (wrapper?.statement && wrapper.inner.body.getText(sf).includes("\n") ? 2 : 0),
        complexity: complexity(body),
        decorators,
        routes: [
          ...(extra.route ? [extra.route] : []),
          ...decorators.flatMap((d) => {
            const m = /^(Get|Post|Put|Patch|Delete|All)\((?:["'`]([^"'`]*)["'`])?/.exec(d);
            return m ? [`${m[1]!.toUpperCase()} /${(m[2] ?? "").replace(/^\//, "")}`] : [];
          }),
        ],
        calls: [],
        calledBy: [],
        externals: [],
        unresolvedCalls: [],
        staticCategory: "utility",
        hash: sha(originalTokens(node, sf, local).join(" ")),
        ...(unsupported && { unsupported }),
        ...(wrapper ? { instrumentation: { by: "spanwise" as const, spanName: wrapper.spanName } } : manual ? { instrumentation: { by: "manual" as const } } : {}),
      },
    });
  };

  const hasExport = (n: ts.Node): boolean => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  const visitValue = (value: ts.Expression, name: string, scope: string[], exported: boolean, className?: string, declaration?: ts.Node): void => {
    const e = skipOuter(value);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) add(e, name, scope, { exported, ...(className && { className }) });
    else if (ts.isClassExpression(e)) visitClass(e, name, scope, exported);
    else if (ts.isObjectLiteralExpression(e)) visitObject(e, [...scope, name], exported);
    else if (ts.isCallExpression(e) && declaration) {
      // `const handler = withAuth(async () => ...)`: the callback is the body of `handler`,
      // but only when the result is itself callable (unlike `items.reduce(() => ...)`).
      const fns = inlineFunctions(e);
      if (fns.length === 1 && !routeOf(e)) {
        const type = checker.getTypeAtLocation(declaration);
        if (type.getCallSignatures().length || (type.flags & ts.TypeFlags.Any && exported)) add(fns[0]!, name, scope, { exported });
      }
    }
  };

  const visitObject = (obj: ts.ObjectLiteralExpression, scope: string[], exported: boolean): void => {
    for (const p of obj.properties) {
      if (ts.isMethodDeclaration(p)) {
        const n = propName(p.name);
        if (n) add(p, n, scope, { exported });
      } else if (ts.isPropertyAssignment(p)) {
        const n = propName(p.name);
        if (n) visitValue(p.initializer, n, scope, exported);
      }
    }
  };

  const visitClass = (cls: ts.ClassLikeDeclaration, name: string, scope: string[], exported: boolean): void => {
    for (const m of cls.members) {
      if (ts.isMethodDeclaration(m)) {
        const n = propName(m.name);
        if (n) add(m, n, [...scope, name], { className: name, exported });
      } else if (ts.isPropertyDeclaration(m) && m.initializer) {
        const n = propName(m.name);
        if (n) visitValue(m.initializer, n, [...scope, name], exported, name);
      }
    }
  };

  const walk = (node: ts.Node, scope: string[]): void => {
    if (ts.isFunctionDeclaration(node)) add(node, node.name?.text ?? "default", scope, { exported: hasExport(node) });
    else if (ts.isClassDeclaration(node)) visitClass(node, node.name?.text ?? "default", scope, hasExport(node));
    else if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer) visitValue(d.initializer, d.name.text, scope, hasExport(node), undefined, d.name);
    } else if (ts.isExportAssignment(node)) visitValue(node.expression, "default", scope, true, undefined, node.expression);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const name = assignmentName(node.left);
      if (name) visitValue(node.right, name, scope, /^(module\.)?exports\b/.test(node.left.getText(sf)));
      else if (ts.isObjectLiteralExpression(node.right) && node.left.getText(sf) === "module.exports") visitObject(node.right, scope, true);
    } else if (ts.isCallExpression(node)) {
      const route = routeOf(node);
      if (route)
        for (const a of node.arguments.slice(1)) {
          const e = skipOuter(a);
          const fn = ts.isArrowFunction(e) || ts.isFunctionExpression(e) ? e : ts.isCallExpression(e) ? inlineFunctions(e)[0] : undefined;
          // Only the last argument is the handler; the others are middleware.
          if (fn && a === node.arguments.at(-1)) add(fn, route, [], { kind: "route_handler", route });
        }
    }
    const own = seen.has(node) ? out.find((c) => c.node === node) : undefined;
    const inner = own ? [own.info.name] : scope;
    ts.forEachChild(node, (c) => walk(c, inner));
  };
  walk(sf, []);
  return out;
}

/** The function itself, or what it passes its callback to, already creates a span. */
function hasManualSpan(fn: FunctionNode, body: ts.Node): boolean {
  const spanCall = (e: ts.Expression): boolean => {
    const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : undefined;
    return !!name && /^(startActiveSpan|startSpan|startInactiveSpan|(with|in|run|record)\w*(Span|Trace|Tracing)|traced?|instrument)$/.test(name);
  };
  let p: ts.Node = fn.parent;
  while (ts.isCallExpression(p)) {
    if (spanCall(p.expression) || (ts.isCallExpression(p.expression) && spanCall(p.expression.expression))) return true;
    p = p.parent;
  }
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && spanCall(n.expression)) {
      found = true;
      return;
    }
    // Spans in nested named functions belong to those functions.
    if (ts.isFunctionDeclaration(n) || ts.isClassLike(n) || (isFunctionNode(n) && ts.isVariableDeclaration(n.parent))) return;
    ts.forEachChild(n, visit);
  };
  visit(body);
  return found;
}

function unsupportedFunction(fn: FunctionNode, name: string, checker: ts.TypeChecker): string | undefined {
  if (fn.asteriskToken) return "generator functions are not supported yet";
  if (fn.parameters.length && ts.isBlock(fn.body!)) {
    // `function f(x) { var x = x || 1 }` reads the parameter; inside a wrapper it would read a new `x`.
    const params = new Set<string>();
    const bind = (n: ts.BindingName): void => {
      if (ts.isIdentifier(n)) params.add(n.text);
      else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name);
    };
    for (const p of fn.parameters) bind(p.name);
    let clash = false;
    const scan = (n: ts.Node): void => {
      if (ts.isFunctionDeclaration(n) && n.parent === fn.body && n.name && params.has(n.name.text)) clash = true;
      if (isFunctionNode(n) || ts.isClassLike(n)) return;
      if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped))
        for (const d of n.declarations) if (ts.isIdentifier(d.name) && params.has(d.name.text)) clash = true;
      ts.forEachChild(n, scan);
    };
    ts.forEachChild(fn.body!, scan);
    if (clash) return "a `var` or nested function redeclares a parameter";
  }
  if (/^use[A-Z]/.test(name) && /\.[jt]sx?$/.test(fn.getSourceFile().fileName) && callsHook(fn)) return "runs in the browser (React hook)";
  if (/^([A-Z]|default$)/.test(name) && !/\.[cm]?ts$/.test(fn.getSourceFile().fileName) && containsJsx(fn)) return "React component";
  return usesBrowserGlobal(fn, checker) ? "runs in the browser (uses DOM globals)" : undefined;
}

const containsJsx = (n: ts.Node): boolean =>
  ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n) || !!ts.forEachChild(n, (c) => containsJsx(c) || undefined);

const callsHook = (n: ts.Node): boolean =>
  (ts.isCallExpression(n) && /^(React\.)?use([A-Z]\w*)?$/.test(n.expression.getText())) || !!ts.forEachChild(n, (c) => callsHook(c) || undefined);

const usesBrowserGlobal = (n: ts.Node, checker: ts.TypeChecker): boolean => {
  if (ts.isIdentifier(n) && BROWSER_GLOBALS.has(n.text) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isPropertyAssignment(n.parent)) {
    // `typeof window === "undefined"` is how server code guards itself.
    if (ts.isTypeOfExpression(n.parent)) return false;
    const d = checker.getSymbolAtLocation(n)?.declarations;
    return !d?.length || d.every((x) => /\/lib\.dom[^/]*\.d\.ts$/.test(x.getSourceFile().fileName));
  }
  return !!ts.forEachChild(n, (c) => usesBrowserGlobal(c, checker) || undefined);
};

/** Helpers whose every caller runs in the browser run there too. */
function markBrowserOnly(functions: FunctionInfo[]): void {
  const byId = new Map(functions.map((f) => [f.id, f]));
  const browser = (f: FunctionInfo | undefined): boolean => !!f?.unsupported && /browser|React/.test(f.unsupported);
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of functions) {
      if (f.unsupported || f.routes.length || /\.server\./.test(f.file) || !f.calledBy.length) continue;
      if (f.calledBy.every((c) => c.from !== f.id && browser(byId.get(c.from)))) {
        f.unsupported = "runs in the browser (only called from browser code)";
        changed = true;
      }
    }
  }
}

function complexity(body: ts.Node): number {
  let n = 1;
  const visit = (x: ts.Node): void => {
    switch (x.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ConditionalExpression:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
      case ts.SyntaxKind.CaseClause:
      case ts.SyntaxKind.CatchClause:
        n++;
        break;
      case ts.SyntaxKind.BinaryExpression: {
        const op = (x as ts.BinaryExpression).operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) n++;
      }
    }
    ts.forEachChild(x, visit);
  };
  visit(body);
  return n;
}

// ---------------------------------------------------------------------------
// Call graph
// ---------------------------------------------------------------------------

class CallGraph {
  /** Interface or base class symbol -> classes and object literals that implement it. */
  private readonly implementers = new Map<ts.Symbol, Set<ts.Node>>();

  constructor(
    private readonly checker: ts.TypeChecker,
    private readonly byNode: Map<ts.Node, Collected>,
  ) {}

  build(): void {
    const files = new Set([...this.byNode.keys()].map((n) => n.getSourceFile()));
    for (const sf of files) this.collectImplementers(sf);
    for (const sf of files) this.visit(sf, undefined, false);
  }

  private collectImplementers(node: ts.Node): void {
    const register = (t: ts.Node, impl: ts.Node): void => {
      const s = this.deref(this.checker.getSymbolAtLocation(t));
      if (!s) return;
      if (!this.implementers.has(s)) this.implementers.set(s, new Set());
      this.implementers.get(s)!.add(impl);
    };
    if (ts.isClassLike(node)) for (const h of node.heritageClauses ?? []) for (const t of h.types) register(t.expression, node);
    if (ts.isVariableDeclaration(node) && node.type && ts.isTypeReferenceNode(node.type) && node.initializer) {
      const e = skipOuter(node.initializer);
      if (ts.isObjectLiteralExpression(e)) register(node.type.typeName, e);
    }
    ts.forEachChild(node, (c) => this.collectImplementers(c));
  }

  private visit(node: ts.Node, owner: Collected | undefined, inLoop: boolean): void {
    const self = this.byNode.get(node);
    if (self) {
      owner = self;
      inLoop = false;
    }
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && owner) this.call(node, owner.info, inLoop);
    if (ts.isCallExpression(node)) this.callbacks(node, owner?.info);
    const loops =
      ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node) ||
      (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(map|forEach|flatMap|filter|reduce|some|every|find)$/.test(node.expression.name.text));
    ts.forEachChild(node, (c) => this.visit(c, owner, inLoop || loops));
  }

  private call(node: ts.CallExpression | ts.NewExpression, from: FunctionInfo, inLoop: boolean): void {
    const callee = skipOuter(node.expression);
    if (callee.kind === ts.SyntaxKind.SuperKeyword || callee.kind === ts.SyntaxKind.ImportKeyword) return;
    const target = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : callee;
    if (isFunctionNode(target)) return;
    const symbol = this.deref(this.checker.getSymbolAtLocation(target));
    if (symbol?.declarations?.some((d) => isRuntimeFile(d.getSourceFile()))) return;
    const found = this.functionsOf(symbol);
    if (found.length) {
      for (const [c, confidence] of found) this.edge(from, c.info, confidence, inLoop);
      return;
    }
    const pkg = this.packageOf(symbol) ?? this.importedFrom(callee);
    if (pkg) {
      if (pkg !== "builtin" && !WEB_FRAMEWORKS.test(pkg) && !from.externals.includes(pkg)) from.externals.push(pkg);
      return;
    }
    if (ts.isNewExpression(node) || ts.isCallExpression(callee)) return;
    // Calls to parameters, untyped values and the like: say so instead of guessing.
    const text = callee.getText().replace(/\s+/g, " ").slice(0, 60);
    if (!from.unresolvedCalls.includes(text)) from.unresolvedCalls.push(text);
  }

  /** `router.post("/x", ctrl.create)`, `queue.process(handle)`, `emitter.on("e", this.run.bind(this))` */
  private callbacks(node: ts.CallExpression, from: FunctionInfo | undefined): void {
    const route = routeOf(node);
    const visitArg = (a: ts.Expression, last: boolean): void => {
      let e = skipOuter(a);
      if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "bind") e = e.expression.expression;
      else if (route && ts.isCallExpression(e)) return e.arguments.forEach((x) => visitArg(x, last));
      if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e)) return;
      const symbol = this.deref(this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e));
      for (const [c] of this.functionsOf(symbol)) {
        if (route && last) {
          if (!c.info.routes.includes(route)) c.info.routes.push(route);
        } else if (from && from !== c.info) this.edge(from, c.info, "callback", false);
      }
    };
    node.arguments.forEach((a, i) => visitArg(a, i === node.arguments.length - 1));
  }

  private edge(from: FunctionInfo, to: FunctionInfo, confidence: EdgeConfidence, inLoop: boolean): void {
    const existing = from.calls.find((e) => e.to === to.id);
    if (existing) {
      existing.inLoop ||= inLoop;
      if (confidence === "resolved") existing.confidence = confidence;
      const back = to.calledBy.find((e) => e.from === from.id)!;
      back.inLoop = existing.inLoop;
      back.confidence = existing.confidence;
      return;
    }
    const e: CallEdge = { to: to.id, confidence, inLoop };
    from.calls.push(e);
    to.calledBy.push({ from: from.id, confidence, inLoop });
  }

  private deref(s: ts.Symbol | undefined): ts.Symbol | undefined {
    return s && s.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(s) : s;
  }

  private functionsOf(symbol: ts.Symbol | undefined, depth = 0): [Collected, EdgeConfidence][] {
    const out: [Collected, EdgeConfidence][] = [];
    for (const d of symbol?.declarations ?? []) {
      const direct = this.functionAt(d, depth);
      if (direct) {
        out.push([direct, "resolved"]);
        continue;
      }
      const parent = d.parent;
      const abstract = ts.isMethodSignature(d) || ts.isPropertySignature(d) || (ts.isMethodDeclaration(d) && !d.body);
      if (!abstract || !parent || !(ts.isInterfaceDeclaration(parent) || ts.isClassLike(parent) || ts.isTypeLiteralNode(parent))) continue;
      const owner = ts.isTypeLiteralNode(parent) ? parent.parent : parent;
      const ownerName = (owner as ts.DeclarationStatement).name;
      const ownerSymbol = ownerName && this.checker.getSymbolAtLocation(ownerName);
      for (const impl of (ownerSymbol && this.implementers.get(ownerSymbol)) ?? []) {
        const members = ts.isClassLike(impl) ? impl.members : (impl as ts.ObjectLiteralExpression).properties;
        for (const m of members) {
          if (!m.name || ts.isPrivateIdentifier(m.name) || propName(m.name) !== symbol!.name) continue;
          const c = this.functionAt(m, depth);
          if (c) out.push([c, "inferred"]);
        }
      }
    }
    return out;
  }

  /** The collected function that a declaration stands for. */
  private functionAt(d: ts.Node, depth: number): Collected | undefined {
    const own = this.byNode.get(d);
    if (own) return own;
    if (ts.isShorthandPropertyAssignment(d) && depth < 3)
      return this.functionsOf(this.deref(this.checker.getShorthandAssignmentValueSymbol(d)), depth + 1)[0]?.[0];
    if (ts.isBindingElement(d)) return undefined;
    const init =
      ts.isVariableDeclaration(d) || ts.isPropertyAssignment(d) || ts.isPropertyDeclaration(d) ? d.initializer
      : ts.isPropertyAccessExpression(d) && ts.isBinaryExpression(d.parent) ? d.parent.right
      : ts.isBinaryExpression(d) ? d.right
      : undefined;
    if (!init) return undefined;
    const e = skipOuter(init);
    const direct = this.byNode.get(e);
    if (direct) return direct;
    if (ts.isCallExpression(e)) return inlineFunctions(e).map((f) => this.byNode.get(f)).find((x) => x);
    // `export const db = { find }` and `const save = repo.save`
    if (depth < 3 && (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)))
      return this.functionsOf(this.deref(this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e)), depth + 1)[0]?.[0];
    return undefined;
  }

  private packageOf(symbol: ts.Symbol | undefined): string | undefined {
    const d = symbol?.declarations?.[0];
    if (!d) return undefined;
    const file = d.getSourceFile().fileName;
    const pkg = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
    if (/\/lib\.[^/]*\.d\.ts$/.test(file) && (!pkg || pkg === "typescript")) return symbol!.name === "fetch" ? "fetch" : "builtin";
    if (!pkg) return undefined;
    if (pkg === "@types/node") {
      if (symbol!.name === "fetch") return "fetch";
      for (let n: ts.Node | undefined = d; n; n = n.parent)
        if (ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name)) return builtin(n.name.text);
      return "builtin";
    }
    const typed = /^@types\/(.+)$/.exec(pkg)?.[1];
    return !typed ? pkg : typed.includes("__") ? `@${typed.replace("__", "/")}` : typed;
  }

  /** Untyped packages: fall back to the import that the leftmost identifier comes from. */
  private importedFrom(callee: ts.Expression): string | undefined {
    let e = callee;
    for (;;) {
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e)) e = skipOuter(e.expression);
      else break;
    }
    if (!ts.isIdentifier(e)) return undefined;
    if (e.text === "fetch" && e === callee) return "fetch";
    if (e.text === "console" || e.text === "process") return "builtin";
    for (const d of this.checker.getSymbolAtLocation(e)?.declarations ?? []) {
      let n: ts.Node | undefined = d;
      while (n && !ts.isImportDeclaration(n) && !ts.isVariableDeclaration(n) && !ts.isSourceFile(n)) n = n.parent;
      let spec: string | undefined;
      if (n && ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) spec = n.moduleSpecifier.text;
      else if (n && ts.isVariableDeclaration(n) && n.initializer) {
        const m = /^require\(["']([^"']+)["']\)/.exec(n.initializer.getText());
        spec = m?.[1];
      }
      if (!spec || spec.startsWith(".")) continue;
      if (spec.startsWith("node:") || builtinModules.includes(spec)) return builtin(spec);
      return /^(@[^/]+\/)?[^/]+/.exec(spec)![0];
    }
    return undefined;
  }
}

const builtin = (spec: string): string => {
  const name = spec.replace(/^node:/, "");
  return IO_BUILTINS.has(name) ? `node:${name}` : "builtin";
};

export { isEsmFile };
