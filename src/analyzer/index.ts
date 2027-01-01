import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import ts from "typescript";
import type { Config } from "../config.js";
import type { Analysis, CallEdge, EdgeConfidence, FunctionInfo, FunctionKind, Position } from "../types.js";
import { readJson, sha, statePath, toPosix, writeState } from "../util.js";
import { classify } from "./classify.js";
import { isEsmFile, loadProject, RUNTIME_BASENAME, type ProjectFiles } from "./project.js";
import { findWrapper, functionNodes, helperCalled, isFunctionNode, originalBody, originalTokens, parse, type FunctionNode } from "./wrapper.js";

/** Bump when the analysis output changes, to invalidate cached results. */
const ANALYZER_VERSION = "6";

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "all"]);
const FRAMEWORKS = ["express", "fastify", "koa", "hono", "@nestjs/core", "next", "react-router", "@remix-run/node", "graphql", "pg", "mysql2", "@prisma/client", "drizzle-orm", "knex", "typeorm", "mongoose", "redis", "ioredis"];
/** Node builtins that talk to the outside world. The rest (path, crypto, util...) is not worth reporting. */
const IO_BUILTINS = new Set(["fs", "fs/promises", "http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises", "child_process", "worker_threads"]);
/** Calls like `res.json()` stay in the process, so the web framework is not an external system. */
const WEB_FRAMEWORKS = /^(express|express-serve-static-core|fastify|koa|hono|@nestjs\/.*|react|react-dom|react-router|@remix-run\/.*|next)$/;
const BROWSER_GLOBALS = new Set(["window", "document", "localStorage", "sessionStorage"]);

interface Collected {
  node: FunctionNode;
  info: FunctionInfo;
}

export interface ProgramAnalysis {
  analysis: Analysis;
  program: ts.Program;
  order: FunctionOrder;
}

/** Function id -> position in {@link functionNodes} of its file. Instrumenting does not change it. */
export type FunctionOrder = Record<string, number>;

interface CacheEntry {
  /** Settings and dependencies. */
  key: string;
  /** Every source file of the program, by absolute path. */
  files: Record<string, { raw: string; code: string }>;
  order: FunctionOrder;
  analysis: Analysis;
}

export interface AnalyzeResult {
  analysis: Analysis;
  cached: boolean;
  order: FunctionOrder;
  /** Only when it had to be built. */
  program?: ts.Program;
}

/** Cached analysis. Code that changed in format or in Radiosonde's own wrappers alone stays cached. */
export function analyze(root: string, config: Config, opts: { cache?: boolean; project?: ProjectFiles } = {}): AnalyzeResult {
  const project = opts.project ?? loadProject(root, config);
  const key = cacheKey(project);
  const store = (e: CacheEntry): void => writeState(root, "cache/analysis.json", JSON.stringify(e));
  if (opts.cache !== false) {
    const hit = readJson<CacheEntry>(statePath(root, "cache", "analysis.json"));
    const changed = hit?.key === key && hit.files ? refresh(root, hit) : undefined;
    if (hit && changed !== undefined) {
      if (changed) store(hit);
      return { analysis: { ...hit.analysis, root }, cached: true, order: hit.order };
    }
  }
  const { analysis, program, order } = analyzeProgram(project);
  const files: CacheEntry["files"] = {};
  for (const sf of program.getSourceFiles())
    if (!sf.fileName.includes("/node_modules/") && !program.isSourceFileDefaultLibrary(sf) && !isRuntimeFile(sf.fileName)) files[path.resolve(sf.fileName)] = { raw: sha(sf.text), code: codeHash(sf) };
  store({ key, files, order, analysis });
  return { analysis, cached: false, order, program };
}

/** Hash of the code without formatting, comments and wrappers. */
function codeHash(sf: ts.SourceFile): string {
  // In JavaScript, JSDoc carries types.
  const docs = /\.[cm]?jsx?$/.test(sf.fileName) ? (sf.text.match(/\/\*\*[\s\S]*?\*\//g) ?? []).map((d) => d.replace(/[\s*]+/g, " ")) : [];
  return sha(...(/\.json$/.test(sf.fileName) ? [sf.text] : originalTokens(sf, sf)), ...docs);
}

/** Brings positions and wrappers up to date. `undefined` when the code itself changed. */
function refresh(root: string, hit: CacheEntry): boolean | undefined {
  let changed = false;
  const byFile = new Map<string, FunctionInfo[]>();
  for (const f of hit.analysis.functions) byFile.set(path.resolve(root, f.file), [...(byFile.get(path.resolve(root, f.file)) ?? []), f]);
  for (const [file, known] of Object.entries(hit.files)) {
    if (!fs.existsSync(file)) return undefined;
    const text = fs.readFileSync(file, "utf8");
    const raw = sha(text);
    if (raw === known.raw) continue;
    const sf = parse(file, text);
    if (codeHash(sf) !== known.code) return undefined;
    known.raw = raw;
    changed = true;
    const nodes = functionNodes(sf);
    for (const f of byFile.get(file) ?? []) {
      const node = nodes[hit.order[f.id]!]!;
      f.start = positionIn(sf, node.getStart(sf));
      f.end = positionIn(sf, node.end);
      const wrapper = findWrapper(node);
      if (wrapper) f.instrumentation = { by: "radiosonde", spanName: wrapper.spanName };
      else if (f.instrumentation?.by === "radiosonde") delete f.instrumentation;
    }
  }
  return changed;
}

const positionIn = (sf: ts.SourceFile, offset: number): Position => {
  const { line, character } = sf.getLineAndCharacterOfPosition(offset);
  return { line: line + 1, column: character + 1, offset };
};

function cacheKey(project: ProjectFiles): string {
  const extra = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "node_modules/.package-lock.json"]
    .map((f) => path.join(project.root, f))
    .filter((f) => fs.existsSync(f));
  const roots = project.rootNames.filter((f) => !isRuntimeFile(f));
  return sha(ANALYZER_VERSION, ts.version, JSON.stringify(project.options), roots.join("\n"), project.files.join("\n"), ...extra.flatMap((f) => [f, fs.readFileSync(f, "utf8")]));
}

function analyzeProgram(project: ProjectFiles): ProgramAnalysis {
  const program = ts.createProgram({ rootNames: project.rootNames, options: project.options });
  const checker = program.getTypeChecker();
  const selected = new Set(project.files);

  const byNode = new Map<ts.Node, Collected>();
  const order: FunctionOrder = {};
  const nodes = new Map<string, Collected>();

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || program.isSourceFileFromExternalLibrary(sf) || sf.fileName.includes("/node_modules/") || isRuntimeFile(sf.fileName)) continue;
    const file = path.resolve(sf.fileName);
    const fileIssue = selected.has(file) ? unsupportedFile(sf, file, project) : "outside the analyzed files";
    const inFile = new Map(functionNodes(sf).map((n, i) => [n as ts.Node, i]));
    for (const c of collectFunctions(sf, toPosix(path.relative(project.root, file)), checker, fileIssue)) {
      let id = c.info.id;
      for (let n = 2; nodes.has(id); n++) id = `${c.info.id}~${n}`;
      c.info.id = id;
      if (id.includes("~")) c.info.name += id.slice(id.lastIndexOf("~"));
      nodes.set(id, c);
      order[id] = inFile.get(c.node)!;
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
    program,
    order,
  };
}

const isRuntimeFile = (file: string): boolean => path.basename(file).replace(/\.[cm]?[jt]s$/, "") === RUNTIME_BASENAME;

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

/** Looks through parentheses, type assertions and Radiosonde's own `traced(...)`. */
const skipOuter = (n: ts.Expression): ts.Expression => {
  for (;;) {
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)) n = n.expression;
    else if (helperCalled(n) === "traced" && (n as ts.CallExpression).arguments[1]) n = (n as ts.CallExpression).arguments[1]!;
    else return n;
  }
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

  const add = (node: FunctionNode, written: string, scope: string[], extra: { className?: string; kind?: FunctionKind; exported?: boolean; route?: string } = {}): void => {
    if (!node.body || seen.has(node)) return;
    seen.add(node);
    const wrapper = findWrapper(node);
    const name = wrapper?.form === "sibling" ? wrapper.name : written;
    if (wrapper?.form === "sibling") extra = { ...extra, exported: hasExport(wrapper.statement) };
    const qualified = [...scope, name].join(".");
    const unsupported = fileIssue ?? unsupportedFunction(node, name, checker);
    const start = positionIn(sf, node.getStart(sf));
    const end = positionIn(sf, node.end);
    const decorators = ts.canHaveDecorators(node) ? (ts.getDecorators(node) ?? []).map((d) => d.expression.getText(sf)) : [];
    const body = originalBody(node);
    const tokens = originalTokens(node, sf);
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
        lines: end.line - start.line + 1 - (wrapper?.form === "body" && wrapper.statement && wrapper.inner.body.getText(sf).includes("\n") ? 2 : 0),
        tokens: tokens.length,
        complexity: complexity(body),
        returnsEarly: returnsEarly(body),
        awaits: awaits(body),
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
        hash: sha(tokens.join(" ")),
        ...(unsupported && { unsupported }),
        ...(wrapper ? { instrumentation: { by: "radiosonde" as const, spanName: wrapper.spanName } } : manual ? { instrumentation: { by: "manual" as const } } : {}),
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
  if (helperCalled(p)) p = p.parent;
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

/** `if (...) return` among the first statements, before anything is awaited. */
function returnsEarly(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) return false;
  const awaits = (n: ts.Node): boolean => ts.isAwaitExpression(n) || (!isFunctionNode(n) && !!ts.forEachChild(n, (c) => awaits(c) || undefined));
  for (const s of body.statements.slice(0, -1)) {
    if (awaits(s)) return false;
    if (!ts.isIfStatement(s)) continue;
    const last = ts.isBlock(s.thenStatement) ? s.thenStatement.statements.at(-1) : s.thenStatement;
    if (last && ts.isReturnStatement(last)) return true;
  }
  return false;
}

function awaits(body: ts.Node): number {
  let n = 0;
  const visit = (x: ts.Node): void => {
    if (ts.isAwaitExpression(x) || (ts.isForOfStatement(x) && x.awaitModifier)) n++;
    if (!isFunctionNode(x)) ts.forEachChild(x, visit);
  };
  visit(body);
  return n;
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

/** `items.map(...)` calls its argument once per item. */
const iterates = (node: ts.Node): boolean =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(map|forEach|flatMap|filter|reduce|some|every|find)$/.test(node.expression.name.text);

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
      iterates(node);
    ts.forEachChild(node, (c) => this.visit(c, owner, inLoop || loops));
  }

  private call(node: ts.CallExpression | ts.NewExpression, from: FunctionInfo, inLoop: boolean): void {
    const callee = skipOuter(node.expression);
    if (callee.kind === ts.SyntaxKind.SuperKeyword || callee.kind === ts.SyntaxKind.ImportKeyword) return;
    const target = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : callee;
    if (isFunctionNode(target)) return;
    const symbol = this.deref(this.checker.getSymbolAtLocation(target));
    if (symbol?.declarations?.some((d) => isRuntimeFile(d.getSourceFile().fileName))) return;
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
        } else if (from && from !== c.info) this.edge(from, c.info, "callback", iterates(node));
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
