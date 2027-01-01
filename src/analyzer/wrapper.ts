import path from "node:path";
import ts from "typescript";
import { RUNTIME_BASENAME } from "./project.js";

export type FunctionNode =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration;

export const isFunctionNode = (n: ts.Node): n is FunctionNode =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);

export const isRuntimeSpecifier = (s: string): boolean => path.posix.basename(s).replace(/\.[cm]?[jt]s$/, "") === RUNTIME_BASENAME;

/** `withSpan` wraps a body, `traced` wraps a whole function. */
export const HELPERS = ["withSpan", "traced"] as const;
export type Helper = (typeof HELPERS)[number];

export interface RuntimeImport {
  statement: ts.Statement;
  /** Local names the helpers are bound to. */
  locals: Partial<Record<Helper, string>>;
}

const importCache = new WeakMap<ts.SourceFile, RuntimeImport | null>();

/** Finds `import { traced, withSpan } from "./radiosonde-runtime"` or its `require` form. */
export function findRuntimeImport(sf: ts.SourceFile): RuntimeImport | undefined {
  let found = importCache.get(sf);
  if (found === undefined) importCache.set(sf, (found = searchRuntimeImport(sf) ?? null));
  return found ?? undefined;
}

function searchRuntimeImport(sf: ts.SourceFile): RuntimeImport | undefined {
  for (const statement of sf.statements) {
    let elements: readonly (ts.ImportSpecifier | ts.BindingElement)[] = [];
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && isRuntimeSpecifier(statement.moduleSpecifier.text)) {
      const b = statement.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) elements = b.elements;
    } else if (ts.isVariableStatement(statement)) {
      const d = statement.declarationList.declarations[0];
      const init = d?.initializer;
      if (
        d && init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "require" &&
        init.arguments[0] && ts.isStringLiteral(init.arguments[0]) && isRuntimeSpecifier(init.arguments[0].text) &&
        ts.isObjectBindingPattern(d.name)
      )
        elements = d.name.elements;
    }
    const locals: RuntimeImport["locals"] = {};
    for (const e of elements) {
      const name = (e.propertyName ?? e.name).getText(sf);
      const helper = HELPERS.find((h) => h === name);
      if (helper) locals[helper] = e.name.getText(sf);
    }
    if (Object.keys(locals).length) return { statement, locals };
  }
  return undefined;
}

/** The helper a call refers to, if it is one of Radiosonde's. */
export const helperCalled = (n: ts.Node): Helper | undefined => {
  if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression)) return undefined;
  const { text } = n.expression;
  const locals = findRuntimeImport(n.getSourceFile())?.locals;
  return locals && HELPERS.find((h) => locals[h] === text);
};

export type Wrapper = { spanName: string; call: ts.CallExpression } & (
  | {
      /** `function f() { return withSpan("f", () => { ... }); }` */
      form: "body";
      /** The callback that holds the original body. */
      inner: ts.ArrowFunction;
      /** The `return withSpan(...)` statement; absent for concise arrow bodies. */
      statement?: ts.ReturnStatement;
    }
  /** `{ f: traced("f", () => { ... }) }` */
  | { form: "outer" }
  /** `function fImpl() { ... }` followed by `const f = traced("f", fImpl);` */
  | { form: "sibling"; statement: ts.VariableStatement; renamed: RenamedFunction; name: string }
);

/** The statement that holds a named function, and the identifier that names it. */
export interface RenamedFunction {
  statement: ts.FunctionDeclaration | ts.VariableStatement;
  name: ts.Identifier;
}

/** `function f() {}` or `const f = () => {}`, where the function is the whole statement. */
export function namedStatement(fn: FunctionNode): RenamedFunction | undefined {
  if (ts.isFunctionDeclaration(fn)) return fn.name && { statement: fn, name: fn.name };
  const d = fn.parent;
  if (!d || !ts.isVariableDeclaration(d) || d.initializer !== fn || !ts.isIdentifier(d.name)) return undefined;
  const list = d.parent;
  return ts.isVariableDeclarationList(list) && list.declarations.length === 1 && list.flags & ts.NodeFlags.Const && ts.isVariableStatement(list.parent)
    ? { statement: list.parent, name: d.name }
    : undefined;
}

const IMPL = /^(.+)Impl\d*$/;

function findSibling(fn: FunctionNode): Wrapper | undefined {
  const renamed = namedStatement(fn);
  const name = renamed && IMPL.exec(renamed.name.text)?.[1];
  const parent = renamed?.statement.parent as ts.Node | undefined;
  if (!name || !parent || !(ts.isSourceFile(parent) || ts.isBlock(parent))) return undefined;
  for (const statement of parent.statements) {
    if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) continue;
    const d = statement.declarationList.declarations[0]!;
    if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer || helperCalled(d.initializer) !== "traced") continue;
    const call = d.initializer as ts.CallExpression;
    const [span, impl] = call.arguments;
    if (span && ts.isStringLiteralLike(span) && impl && ts.isIdentifier(impl) && impl.text === renamed.name.text) return { form: "sibling", spanName: span.text, call, statement, renamed, name };
  }
  return undefined;
}

/** Index of the first statement after the directive prologue ("use strict"). */
export const prologueLength = (body: ts.Block): number => {
  const i = body.statements.findIndex((s) => !(ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)));
  return i === -1 ? body.statements.length : i;
};

/** Returns the Radiosonde wrapper in or around a function. */
export function findWrapper(fn: FunctionNode): Wrapper | undefined {
  const p = fn.parent;
  if (p && helperCalled(p) === "traced") {
    const call = p as ts.CallExpression;
    const [name, inner] = call.arguments;
    if (!name || !ts.isStringLiteralLike(name) || inner !== fn) return undefined;
    return { form: "outer", spanName: name.text, call };
  }
  if (!fn.body || !findRuntimeImport(fn.getSourceFile())) return undefined;
  const sibling = findSibling(fn);
  if (sibling) return sibling;
  let expr: ts.Expression | undefined;
  let statement: ts.ReturnStatement | undefined;
  if (ts.isBlock(fn.body)) {
    const i = prologueLength(fn.body);
    const s = fn.body.statements[i];
    if (fn.body.statements.length !== i + 1 || !s || !ts.isReturnStatement(s)) return undefined;
    statement = s;
    expr = s.expression;
  } else expr = fn.body;
  while (expr && ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!expr || helperCalled(expr) !== "withSpan") return undefined;
  const call = expr as ts.CallExpression;
  const [name, inner] = call.arguments;
  if (!name || !ts.isStringLiteralLike(name) || !inner || !ts.isArrowFunction(inner) || inner.parameters.length) return undefined;
  return { form: "body", spanName: name.text, call, inner, ...(statement && { statement }) };
}

/** The body as it was written, without a wrapper inside it. */
export const originalBody = (fn: FunctionNode): ts.ConciseBody => {
  const w = findWrapper(fn);
  return w?.form === "body" ? w.inner.body : fn.body!;
};

const leafTokens = (node: ts.Node, sf: ts.SourceFile, out: string[]): void => {
  if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
  const children = node.getChildren(sf);
  if (!children.length) {
    const t = node.getText(sf);
    if (t) out.push(t);
    return;
  }
  for (const c of children) leafTokens(c, sf, out);
};

/**
 * Tokens with everything Radiosonde added removed: wrappers, and the helper's import.
 * Equal streams mean that instrumentation changed nothing else.
 */
export function originalTokens(root: FunctionNode | ts.SourceFile, sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const runtimeImport = findRuntimeImport(sf)?.statement;
  const added = new Set<ts.Node>();
  const renames = new Map<ts.Node, string>();
  const modifiers = new Map<ts.Node, ts.VariableStatement>();
  if (runtimeImport)
    for (const fn of functionNodes(sf)) {
      const w = findWrapper(fn);
      if (w?.form !== "sibling") continue;
      added.add(w.statement);
      renames.set(w.renamed.name, w.name);
      modifiers.set(w.renamed.statement, w.statement);
    }
  const visit = (node: ts.Node): void => {
    if (node === runtimeImport || added.has(node)) return;
    const name = renames.get(node);
    if (name !== undefined) return void out.push(name);
    for (const m of modifiers.get(node)?.modifiers ?? []) visit(m);
    if (helperCalled(node) === "traced") {
      const fn = (node as ts.CallExpression).arguments[1];
      if (fn && isFunctionNode(fn)) return visit(fn);
    }
    if (isFunctionNode(node) && node.body) {
      const w = findWrapper(node);
      if (w?.form === "body") {
        for (const c of node.getChildren(sf)) {
          if (c !== node.body) visit(c);
          else if (ts.isBlock(node.body!)) {
            out.push("{");
            for (const s of node.body!.statements.slice(0, prologueLength(node.body!))) visit(s);
            if (ts.isBlock(w.inner.body)) for (const s of w.inner.body.statements) visit(s);
            else {
              // A formatter shortened `() => { return x; }` to `() => x`.
              out.push("return");
              visit(w.inner.body);
            }
            out.push("}");
          } else visit(w.inner.body);
        }
        return;
      }
    }
    const children = node.getChildren(sf);
    if (!children.length) leafTokens(node, sf, out);
    else if (!(node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode))
      for (const c of children) visit(c);
  };
  visit(root);
  if (!ts.isSourceFile(root)) while (/^(export|default|declare)$/.test(out[0] ?? "")) out.shift();
  // Formatters add and drop trailing commas and semicolons.
  return out.filter((t, i) => t !== ";" && !(t === "," && /^[)\]}]$/.test(out[i + 1] ?? "")));
}

/** Every function of a file in source order, without the arrows Radiosonde inserted. */
export function functionNodes(sf: ts.SourceFile): FunctionNode[] {
  const out: FunctionNode[] = [];
  const visit = (n: ts.Node): void => {
    if (isFunctionNode(n)) {
      const inserted = helperCalled(n.parent) === "withSpan";
      if (!inserted) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

export const parse = (fileName: string, text: string): ts.SourceFile => ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
