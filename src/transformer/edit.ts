import ts from "typescript";
import { findRuntimeImport, findWrapper, helperCalled, HELPERS, namedStatement, prologueLength, type FunctionNode, type Helper } from "../analyzer/wrapper.js";

interface Edit {
  start: number;
  end: number;
  text: string;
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

/**
 * How to add a span. "sibling" renames the function and adds a line after it, so its body stays
 * as it is whatever a formatter does. "outer" touches the first and the last line.
 * "body" re-indents the function, and works everywhere.
 */
export type WrapForm = "body" | "outer" | "sibling";

export interface WrapTarget {
  fn: FunctionNode;
  spanName: string;
  form: WrapForm;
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
  const needed = HELPERS.filter((h) => existing?.locals[h] || targets.some((t) => (t.form === "body" ? "withSpan" : "traced") === h));
  const locals = Object.fromEntries(
    needed.map((h) => [h, existing?.locals[h] ?? (new RegExp(`\\b${h}\\b`).test(text) ? `radiosonde${h[0]!.toUpperCase()}${h.slice(1)}` : h)]),
  ) as Record<Helper, string>;

  const freeName = (name: string): string => {
    for (let n = 1; ; n++) {
      const candidate = `${name}Impl${n > 1 ? n : ""}`;
      if (!new RegExp(`(?<![\\w$])${candidate.replaceAll("$", "\\$")}(?![\\w$])`).test(text)) return candidate;
    }
  };
  for (const { fn, spanName, form } of targets) {
    const call = `${locals.traced}(${quote(spanName)}, `;
    if (form === "outer") {
      edits.push({ start: fn.getStart(sf), end: fn.getStart(sf), text: call }, { start: fn.end, end: fn.end, text: ")" });
      continue;
    }
    if (form === "sibling") {
      const { statement, name } = namedStatement(fn)!;
      const impl = freeName(name.text);
      const at = statement.getStart(sf);
      const exported = statement.modifiers?.find((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (exported) edits.push({ start: exported.getStart(sf), end: exported.end + /^\s*/.exec(text.slice(exported.end))![0].length, text: "" });
      edits.push(
        { start: name.getStart(sf), end: name.end, text: impl },
        { start: statement.end, end: statement.end, text: `${style.eol}${indentAt(text, at)}${exported ? "export " : ""}const ${name.text} = ${call}${impl})${style.semi}` },
      );
      continue;
    }
    const body = fn.body!;
    const isAsync = fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    const open = `${locals.withSpan}(${quote(spanName)}, ${isAsync ? "async " : ""}()${returnAnnotation(fn, sf)} =>`;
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

  const line = importLine(locals, existing ? specifierOf(existing.statement) : opts.specifier, existing ? (ts.isImportDeclaration(existing.statement) ? "import" : "require") : opts.module, style);
  if (!existing) {
    const { pos, after } = importPosition(sf, opts.module);
    edits.unshift({ start: pos, end: pos, text: after ? style.eol + line : line + style.eol });
  } else if (needed.some((h) => !existing.locals[h])) edits.unshift({ start: existing.statement.getStart(sf), end: existing.statement.end, text: line });
  return applyEdits(text, edits);
}

const specifierOf = (s: ts.Statement): string =>
  ts.isImportDeclaration(s)
    ? (s.moduleSpecifier as ts.StringLiteral).text
    : (((s as ts.VariableStatement).declarationList.declarations[0]!.initializer as ts.CallExpression).arguments[0] as ts.StringLiteral).text;

function importLine(locals: Partial<Record<Helper, string>>, specifier: string, module: "import" | "require", style: Style): string {
  const names = [...HELPERS]
    .sort()
    .filter((h) => locals[h])
    .map((h) => (locals[h] === h ? h : module === "import" ? `${h} as ${locals[h]}` : `${h}: ${locals[h]}`))
    .join(", ");
  const from = `${style.quote}${specifier}${style.quote}`;
  return module === "import" ? `import { ${names} } from ${from}${style.semi}` : `const { ${names} } = require(${from})${style.semi}`;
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
    const w = findWrapper(fn);
    if (!w) continue;
    if (w.form === "outer") {
      edits.push({ start: w.call.getStart(sf), end: fn.getStart(sf), text: "" }, { start: fn.end, end: w.call.end, text: "" });
      continue;
    }
    if (w.form === "sibling") {
      const { statement, name } = w.renamed;
      const at = statement.getStart(sf);
      if (w.statement.modifiers?.length) edits.push({ start: at, end: at, text: `${w.statement.modifiers.map((m) => m.getText(sf)).join(" ")} ` });
      const start = w.statement.getStart(sf);
      const gap = /\s*$/.exec(text.slice(0, start))![0].length;
      edits.push({ start: name.getStart(sf), end: name.end, text: w.name }, { start: start - gap, end: w.statement.end, text: "" });
      continue;
    }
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

  const left = new Map<Helper, number>();
  const count = (n: ts.Node): void => {
    const h = helperCalled(n);
    if (h) left.set(h, (left.get(h) ?? 0) + 1);
    ts.forEachChild(n, count);
  };
  count(sf);
  for (const t of targets) {
    const w = findWrapper(t);
    const h = w && (w.form === "body" ? "withSpan" : "traced");
    if (h) left.set(h, left.get(h)! - 1);
  }
  const remaining = Object.fromEntries(HELPERS.filter((h) => left.get(h)).map((h) => [h, imported.locals[h]!]));
  const used = Object.keys(remaining).length;
  if (used && used < Object.keys(imported.locals).length) {
    const s = imported.statement;
    edits.push({ start: s.getStart(sf), end: s.end, text: importLine(remaining, specifierOf(s), ts.isImportDeclaration(s) ? "import" : "require", style) });
  } else if (!used) {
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
