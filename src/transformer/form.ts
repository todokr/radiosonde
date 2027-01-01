import path from "node:path";
import ts from "typescript";
import { isFunctionNode, type FunctionNode } from "../analyzer/wrapper.js";
import type { WrapForm } from "./edit.js";

/** Picks the form with the smallest diff that cannot change behavior. */
export function wrapForm(fn: FunctionNode, inCycle: boolean): WrapForm {
  if (ts.isMethodDeclaration(fn)) return "body";
  if (!ts.isFunctionDeclaration(fn)) {
    // `const f = function f() {}` would look like a converted declaration when it is rolled back.
    return ts.isFunctionExpression(fn) && fn.name ? "body" : "outer";
  }
  return !inCycle && canBecomeConst(fn) ? "declaration" : "body";
}

/**
 * A function declaration is usable before its line runs; a `const` is not.
 * Converting one is safe only when nothing can reach it while the module is still loading.
 */
function canBecomeConst(fn: ts.FunctionDeclaration): boolean {
  const sf = fn.parent;
  if (!fn.name || !ts.isSourceFile(sf) || fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return false;
  const name = fn.name.text;
  if (fn.type && ts.isTypePredicateNode(fn.type) && fn.type.assertsModifier) return false;

  const reach = new Map<string, Set<string>>();
  const eagerBefore = new Set<string>();
  for (const s of sf.statements) {
    const names = declaredNames(s);
    // Overloads, or a namespace or interface merged with the function.
    if (s !== fn && names.includes(name)) return false;
    const all = new Set<string>();
    identifiers(s, all, false);
    for (const n of names) reach.set(n, all);
    if (s.pos < fn.pos) identifiers(s, eagerBefore, true);
  }
  const seen = new Set(eagerBefore);
  const queue = [...eagerBefore];
  for (let n = queue.pop(); n !== undefined; n = queue.pop())
    for (const m of reach.get(n) ?? [])
      if (!seen.has(m)) {
        seen.add(m);
        queue.push(m);
      }
  return !seen.has(name) && !usedAsClass(sf, name);
}

const declaredNames = (s: ts.Statement): string[] => {
  if (ts.isVariableStatement(s)) {
    const out: string[] = [];
    const bind = (n: ts.BindingName): void => {
      if (ts.isIdentifier(n)) out.push(n.text);
      else for (const e of n.elements) if (ts.isBindingElement(e)) bind(e.name);
    };
    for (const d of s.declarationList.declarations) bind(d.name);
    return out;
  }
  const n = (s as ts.DeclarationStatement).name;
  return n && ts.isIdentifier(n) ? [n.text] : [];
};

/**
 * Collects identifiers used as values. With `eager`, leaves out code that cannot run while the
 * module loads: bodies of declared functions and methods, and functions that are only stored.
 * A function passed to a call stays in, because the call may run it right away.
 */
function identifiers(node: ts.Node, out: Set<string>, eager: boolean): void {
  if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isImportDeclaration(node)) return;
  if (ts.isIdentifier(node)) {
    // The name in `const g = ...` is not a use of `g`.
    if ((node.parent as ts.NamedDeclaration).name !== node || ts.isPropertyAccessExpression(node.parent) || ts.isShorthandPropertyAssignment(node.parent)) out.add(node.text);
    return;
  }
  if (eager && isFunctionNode(node)) {
    const stored = ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isPropertyDeclaration(node.parent);
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || stored) return;
  }
  ts.forEachChild(node, (c) => identifiers(c, out, eager));
}

const usedAsClass = (sf: ts.SourceFile, name: string): boolean => {
  const isName = (n: ts.Expression): boolean => ts.isIdentifier(n) && n.text === name;
  const visit = (n: ts.Node): boolean =>
    (ts.isNewExpression(n) && isName(n.expression)) ||
    (ts.isPropertyAccessExpression(n) && n.name.text === "prototype" && isName(n.expression)) ||
    !!ts.forEachChild(n, (c) => visit(c) || undefined);
  return visit(sf);
};

/** Files that import each other, directly or through others. Type-only imports do not count. */
export function importCycles(program: ts.Program): Set<string> {
  const sources = program.getSourceFiles().filter((f) => !f.isDeclarationFile && !f.fileName.includes("/node_modules/"));
  const checker = program.getTypeChecker();
  const edges = new Map<string, string[]>();
  for (const sf of sources) {
    const out: string[] = [];
    const link = (specifier: ts.Node): void => {
      const target = checker.getSymbolAtLocation(specifier)?.declarations?.find(ts.isSourceFile);
      if (target) out.push(path.resolve(target.fileName));
    };
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s) && !s.importClause?.isTypeOnly) link(s.moduleSpecifier);
      if (ts.isExportDeclaration(s) && !s.isTypeOnly && s.moduleSpecifier) link(s.moduleSpecifier);
    }
    edges.set(path.resolve(sf.fileName), out);
  }
  // Tarjan's strongly connected components, without recursion.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const cyclic = new Set<string>();
  for (const root of edges.keys()) {
    if (index.has(root)) continue;
    const work: { node: string; next: number }[] = [{ node: root, next: 0 }];
    while (work.length) {
      const frame = work.at(-1)!;
      const { node } = frame;
      if (!frame.next) {
        index.set(node, index.size);
        low.set(node, index.get(node)!);
        stack.push(node);
        onStack.add(node);
      }
      const to = edges.get(node)?.[frame.next++];
      if (to !== undefined) {
        if (to === node) cyclic.add(node);
        else if (!index.has(to)) work.push({ node: to, next: 0 });
        else if (onStack.has(to)) low.set(node, Math.min(low.get(node)!, index.get(to)!));
        continue;
      }
      work.pop();
      const parent = work.at(-1)?.node;
      if (parent !== undefined) low.set(parent, Math.min(low.get(parent)!, low.get(node)!));
      if (low.get(node) === index.get(node)) {
        const group = stack.splice(stack.lastIndexOf(node));
        for (const g of group) onStack.delete(g);
        if (group.length > 1) for (const g of group) cyclic.add(g);
      }
    }
  }
  return cyclic;
}
