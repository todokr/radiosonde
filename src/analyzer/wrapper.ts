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

const isRuntimeSpecifier = (s: string): boolean =>
  s.startsWith(".") && path.posix.basename(s).replace(/\.[cm]?[jt]s$/, "") === RUNTIME_BASENAME;

export interface RuntimeImport {
  statement: ts.Statement;
  /** Local name `withSpan` is bound to. */
  local: string;
}

/** Finds `import { withSpan } from "./spanwise-runtime"` or its `require` form. */
export function findRuntimeImport(sf: ts.SourceFile): RuntimeImport | undefined {
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && isRuntimeSpecifier(s.moduleSpecifier.text)) {
      const b = s.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) {
        const el = b.elements.find((e) => (e.propertyName ?? e.name).text === "withSpan");
        if (el) return { statement: s, local: el.name.text };
      }
    }
    if (ts.isVariableStatement(s)) {
      const d = s.declarationList.declarations[0];
      const init = d?.initializer;
      if (
        d && init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "require" &&
        init.arguments[0] && ts.isStringLiteral(init.arguments[0]) && isRuntimeSpecifier(init.arguments[0].text) &&
        ts.isObjectBindingPattern(d.name)
      ) {
        const el = d.name.elements[0];
        if (el && ts.isIdentifier(el.name)) return { statement: s, local: el.name.text };
      }
    }
  }
  return undefined;
}

export interface Wrapper {
  spanName: string;
  /** The `withSpan(...)` call. */
  call: ts.CallExpression;
  /** The callback that holds the original body. */
  inner: ts.ArrowFunction;
  /** The `return withSpan(...)` statement; absent for concise arrow bodies. */
  statement?: ts.ReturnStatement;
}

/** Index of the first statement after the directive prologue ("use strict"). */
export const prologueLength = (body: ts.Block): number => {
  const i = body.statements.findIndex((s) => !(ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)));
  return i === -1 ? body.statements.length : i;
};

/** Returns the Spanwise wrapper if the function's whole body is one. */
export function findWrapper(fn: FunctionNode, local: string | undefined): Wrapper | undefined {
  if (!local || !fn.body) return undefined;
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
  if (!expr || !ts.isCallExpression(expr) || !ts.isIdentifier(expr.expression) || expr.expression.text !== local) return undefined;
  const [name, inner] = expr.arguments;
  if (!name || !ts.isStringLiteralLike(name) || !inner || !ts.isArrowFunction(inner) || inner.parameters.length) return undefined;
  return { spanName: name.text, call: expr, inner, ...(statement && { statement }) };
}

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
 * The function's tokens with every Spanwise wrapper removed (nested ones too).
 * Equal streams mean that instrumentation changed nothing but the wrapper.
 */
export function originalTokens(fn: FunctionNode, sf: ts.SourceFile, local: string | undefined): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (isFunctionNode(node) && node.body) {
      const w = findWrapper(node, local);
      if (w) {
        for (const c of node.getChildren(sf)) {
          if (c !== node.body) visit(c);
          else if (ts.isBlock(w.inner.body) && ts.isBlock(node.body!)) {
            out.push("{");
            for (const s of node.body!.statements.slice(0, prologueLength(node.body!))) visit(s);
            for (const s of w.inner.body.statements) visit(s);
            out.push("}");
          } else if (ts.isBlock(node.body!) && !ts.isBlock(w.inner.body)) {
            // A formatter shortened `() => { return x; }` to `() => x`.
            out.push("{");
            for (const s of node.body!.statements.slice(0, prologueLength(node.body!))) visit(s);
            out.push("return");
            visit(w.inner.body);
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
  visit(fn);
  // Formatters add and drop trailing commas and semicolons.
  return out.filter((t, i) => t !== ";" && !(t === "," && /^[)\]}]$/.test(out[i + 1] ?? "")));
}
