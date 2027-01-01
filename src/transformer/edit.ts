import ts from "typescript";
import { findRuntimeImport, findWrapper, isFunctionNode, prologueLength, type FunctionNode } from "../analyzer/wrapper.js";

interface Edit {
  start: number;
  end: number;
  text: string;
}

export const parse = (fileName: string, text: string): ts.SourceFile =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);

/** Every function of a file in source order, without the arrows Spanwise inserted. */
export function functionNodes(sf: ts.SourceFile): FunctionNode[] {
  const local = findRuntimeImport(sf)?.local;
  const out: FunctionNode[] = [];
  const visit = (n: ts.Node): void => {
    if (isFunctionNode(n)) {
      const p = n.parent;
      const inserted = local && ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === local;
      if (!inserted) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const applyEdits = (text: string, edits: Edit[]): string => {
  const sorted = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.start - b.start || a.i - b.i);
  let out = "";
  let at = 0;
  for (const e of sorted) {
    if (e.start < at) throw new Error(`Overlapping edits at ${e.start}`);
    out += text.slice(at, e.start) + e.text;
    at = e.end;
  }
  return out + text.slice(at);
};

interface Style {
  eol: string;
  unit: string;
  quote: string;
  semi: string;
}

function detectStyle(sf: ts.SourceFile): Style {
  const text = sf.text;
  const indents = [...text.matchAll(/^([ \t]+)\S/gm)].map((m) => m[1]!).filter((i) => !/^ \*?$/.test(i));
  const unit = indents.some((i) => i.startsWith("\t")) ? "\t" : " ".repeat(Math.max(2, Math.min(...indents.map((i) => i.length).filter((n) => n > 1), 8) % 8 || 2));
  const strings = { '"': 0, "'": 0 };
  let semis = 0;
  let statements = 0;
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s)) strings[s.moduleSpecifier.getText(sf)[0] as '"' | "'"]++;
    if (ts.isImportDeclaration(s) || ts.isVariableStatement(s) || ts.isExpressionStatement(s)) {
      statements++;
      if (s.getText(sf).endsWith(";")) semis++;
    }
  }
  return {
    eol: text.includes("\r\n") ? "\r\n" : "\n",
    unit,
    quote: strings["'"] > strings['"'] ? "'" : '"',
    semi: statements && semis * 2 < statements ? "" : ";",
  };
}

const lineStart = (text: string, pos: number): number => text.lastIndexOf("\n", pos - 1) + 1;
const indentAt = (text: string, pos: number): string => /^[ \t]*/.exec(text.slice(lineStart(text, pos)))![0];
const startsLine = (text: string, pos: number): boolean => /^[ \t]*$/.test(text.slice(lineStart(text, pos), pos));

/** Lines that begin inside a template literal or string: their leading whitespace is data. */
function literalLines(sf: ts.SourceFile): Set<number> {
  const out = new Set<number>();
  const visit = (n: ts.Node): void => {
    if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) {
      const s = n.getStart(sf);
      for (let i = sf.text.indexOf("\n", s); i !== -1 && i < n.end; i = sf.text.indexOf("\n", i + 1)) out.add(i + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Return type to repeat on the inner arrow, so that the body is checked exactly as before. */
function returnAnnotation(fn: FunctionNode, sf: ts.SourceFile): string {
  if (!fn.type) return "";
  let usesThis = false;
  const visit = (n: ts.Node): void => {
    if (ts.isTypePredicateNode(n) || n.kind === ts.SyntaxKind.ThisType) usesThis = true;
    ts.forEachChild(n, visit);
  };
  visit(fn.type);
  return usesThis ? "" : `: ${fn.type.getText(sf)}`;
}

export interface WrapTarget {
  fn: FunctionNode;
  spanName: string;
}

export interface WrapOptions {
  /** Specifier of the helper, relative to this file. */
  specifier: string;
  module: "import" | "require";
}

export function wrapFunctions(sf: ts.SourceFile, targets: WrapTarget[], opts: WrapOptions): string {
  if (!targets.length) return sf.text;
  const { text } = sf;
  const style = detectStyle(sf);
  const literal = literalLines(sf);
  const edits: Edit[] = [];
  const depth = new Map<number, string>();
  const quote = (s: string): string =>
    style.quote === "'" ? `'${JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'` : JSON.stringify(s);

  const existing = findRuntimeImport(sf);
  const taken = !existing && new RegExp(`\\bwithSpan\\b`).test(text);
  const local = existing?.local ?? (taken ? "spanwiseWithSpan" : "withSpan");

  for (const { fn, spanName } of targets) {
    const body = fn.body!;
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    const open = `${local}(${quote(spanName)}, ${isAsync ? "async " : ""}()${returnAnnotation(fn, sf)} =>`;
    if (!ts.isBlock(body)) {
      edits.push({ start: body.getStart(sf), end: body.getStart(sf), text: `${open} ` }, { start: body.end, end: body.end, text: ")" });
      continue;
    }
    const skip = prologueLength(body);
    const from = skip ? body.statements[skip - 1]!.end : body.getStart(sf) + 1;
    const close = body.end - 1;
    const first = body.statements[skip];
    if (first && startsLine(text, close) && text.slice(from, close).includes("\n")) {
      const outer = indentAt(text, close);
      const firstIndent = startsLine(text, first.getStart(sf)) ? indentAt(text, first.getStart(sf)) : outer + style.unit;
      const unit = firstIndent.startsWith(outer) && firstIndent.length > outer.length ? firstIndent.slice(outer.length) : style.unit;
      const indent = outer + unit;
      edits.push({ start: from, end: from, text: `${style.eol}${indent}return ${open} {` });
      const closeLine = lineStart(text, close);
      for (let i = text.indexOf("\n", from) + 1; i && i < closeLine; i = text.indexOf("\n", i) + 1)
        if (!literal.has(i) && !/^\r?\n/.test(text.slice(i, i + 2))) depth.set(i, (depth.get(i) ?? "") + unit);
      edits.push({ start: closeLine, end: closeLine, text: `${indent}})${style.semi}${style.eol}` });
    } else {
      edits.push({ start: from, end: from, text: ` return ${open} {` }, { start: close, end: close, text: `})${style.semi} ` });
    }
  }
  // Indentation goes last at a given offset, after any closing line inserted there.
  for (const [pos, unit] of depth) edits.push({ start: pos, end: pos, text: unit });

  if (!existing) {
    const q = style.quote;
    const binding = taken ? (opts.module === "import" ? "withSpan as spanwiseWithSpan" : "withSpan: spanwiseWithSpan") : "withSpan";
    const line =
      opts.module === "import"
        ? `import { ${binding} } from ${q}${opts.specifier}${q}${style.semi}`
        : `const { ${binding} } = require(${q}${opts.specifier}${q})${style.semi}`;
    const { pos, after } = importPosition(sf, opts.module);
    edits.unshift({ start: pos, end: pos, text: after ? style.eol + line : line + style.eol });
  }
  return applyEdits(text, edits);
}

function importPosition(sf: ts.SourceFile, module: "import" | "require"): { pos: number; after: boolean } {
  const isRequire = (s: ts.Statement): boolean =>
    ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => d.initializer && /^require\(/.test(d.initializer.getText(sf)));
  const isDirective = (s: ts.Statement): boolean => ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression);
  let last: ts.Statement | undefined;
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s) || ts.isImportEqualsDeclaration(s) || isDirective(s) || (module === "require" && isRequire(s))) last = s;
    // `require` runs in order, so stay within the leading block. Imports are hoisted.
    else if (module === "require") break;
  }
  if (last) {
    // Keep a trailing comment on the same line attached to its import.
    const eol = sf.text.indexOf("\n", last.end);
    const rest = sf.text.slice(last.end, eol === -1 ? undefined : eol).replace(/\r$/, "");
    return { pos: /^\s*\/\//.test(rest) ? last.end + rest.length : last.end, after: true };
  }
  return { pos: sf.statements[0]?.getStart(sf, true) ?? 0, after: false };
}

export function unwrapFunctions(sf: ts.SourceFile, targets: FunctionNode[]): string {
  const imported = findRuntimeImport(sf);
  if (!imported || !targets.length) return sf.text;
  const { text } = sf;
  const style = detectStyle(sf);
  const literal = literalLines(sf);
  const edits: Edit[] = [];
  const dedent = new Map<number, number>();
  const lineAfter = (pos: number): number => {
    const m = /^[ \t]*\r?\n/.exec(text.slice(pos));
    return m ? pos + m[0].length : pos;
  };

  for (const fn of targets) {
    const w = findWrapper(fn, imported.local);
    if (!w) continue;
    const inner = w.inner.body;
    if (!w.statement || !ts.isBlock(inner)) {
      // Concise arrow, or a formatter or person turned the inner block into an expression.
      edits.push({ start: w.call.getStart(sf), end: inner.getStart(sf), text: "" }, { start: inner.end, end: w.call.end, text: "" });
      continue;
    }
    const body = fn.body as ts.Block;
    const skip = prologueLength(body);
    const from = skip ? body.statements[skip - 1]!.end : body.getStart(sf) + 1;
    const innerOpen = inner.getStart(sf) + 1;
    const innerClose = inner.end - 1;
    const comments = text.slice(from, w.statement.getStart(sf)).trim();
    edits.push({ start: comments ? w.statement.getStart(sf) : from, end: comments ? lineAfter(innerOpen) : innerOpen, text: "" });
    if (startsLine(text, innerClose) && lineStart(text, innerClose) > innerOpen) {
      const closeLine = lineStart(text, innerClose);
      edits.push({ start: closeLine, end: lineAfter(w.statement.end), text: "" });
      const unit = indentAt(text, w.statement.getStart(sf)).length - indentAt(text, body.end - 1).length || style.unit.length;
      for (let i = text.indexOf("\n", innerOpen) + 1; i && i < closeLine; i = text.indexOf("\n", i) + 1)
        if (!literal.has(i)) dedent.set(i, (dedent.get(i) ?? 0) + unit);
    } else edits.push({ start: innerClose, end: body.end - 1, text: "" });
  }

  const remaining = countWrappers(sf, imported.local) - targets.filter((t) => findWrapper(t, imported.local)).length;
  if (remaining <= 0) {
    const s = imported.statement;
    const start = s.getStart(sf);
    const before = text.slice(0, start);
    const nl = /\r?\n$/.exec(before)?.[0].length ?? 0;
    // Mirror how the import was inserted: after another statement, or at the top of the file.
    const follows = sf.statements.indexOf(s) > 0;
    edits.push(follows ? { start: start - nl, end: s.end, text: "" } : { start, end: lineAfter(s.end), text: "" });
  }

  const deleted = [...edits];
  for (const [pos, n] of dedent) {
    if (deleted.some((e) => e.start <= pos && pos < e.end)) continue;
    const ws = Math.min(n, /^[ \t]*/.exec(text.slice(pos, pos + n))![0].length);
    if (ws) edits.push({ start: pos, end: pos + ws, text: "" });
  }
  return applyEdits(text, edits);
}

function countWrappers(sf: ts.SourceFile, local: string): number {
  let n = 0;
  const visit = (x: ts.Node): void => {
    if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === local) n++;
    ts.forEachChild(x, visit);
  };
  visit(sf);
  return n;
}
