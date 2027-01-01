import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { createTwoFilesPatch } from "diff";
import { analyzeProgram, isEsmFile, type Collected, type ProgramAnalysis } from "../analyzer/index.js";
import { existingHelper, loadProject, RUNTIME_BASENAME, RUNTIME_MARKER, type ProjectFiles } from "../analyzer/project.js";
import { findRuntimeImport, originalTokens } from "../analyzer/wrapper.js";
import type { Config } from "../config.js";
import { resolvePlan } from "../plan.js";
import { SpanwiseError, type Plan } from "../types.js";
import { toPosix, writeAtomic } from "../util.js";
import { functionNodes, parse, unwrapFunctions, wrapFunctions, type WrapTarget } from "./edit.js";
import { runtimeSource, type RuntimeFormat } from "./runtime.js";

export interface FileChange {
  /** Relative to the project root. */
  file: string;
  /** `undefined` when the file is created. */
  before?: string;
  /** `undefined` when the file is deleted. */
  after?: string;
}

export interface ChangeSet {
  root: string;
  changes: FileChange[];
  added: string[];
  removed: string[];
  renamed: string[];
  unchanged: string[];
  /** Planned functions that were left alone, with the reason. */
  skipped: { function: string; reason: string }[];
  warnings: string[];
}

interface Desired {
  spanName: string;
}

/** Computes the edits that make the source match the plan. Writes nothing. */
export function planChanges(root: string, config: Config, plan: Plan): ChangeSet {
  const project = loadProject(root, config);
  const pa = analyzeProgram(project);
  const resolved = resolvePlan(plan, pa.analysis);
  const desired = new Map<string, Desired>();
  const skipped: ChangeSet["skipped"] = [];
  for (const { fn, spanName } of resolved.spans) {
    if (fn.unsupported) skipped.push({ function: fn.id, reason: fn.unsupported });
    else if (fn.instrumentation?.by === "manual") skipped.push({ function: fn.id, reason: "already has a hand-written span" });
    else desired.set(fn.id, { spanName });
  }

  if (desired.size) assertApiInstalled(root);

  for (;;) {
    const set = compute(pa, desired, config);
    const changedTypes = typeChanges(pa, set);
    if (!changedTypes.length) return { ...set, skipped, warnings: resolved.problems };
    for (const c of changedTypes) {
      skipped.push({ function: c.id, reason: `wrapping would change its type from \`${c.before}\` to \`${c.after}\`` });
      desired.delete(c.id);
    }
  }
}

function assertApiInstalled(root: string): void {
  try {
    createRequire(path.join(root, "package.json")).resolve("@opentelemetry/api");
  } catch {
    throw new SpanwiseError("The instrumented code imports @opentelemetry/api, which is not installed. Run: npm install @opentelemetry/api");
  }
}

/** Computes the edits that remove Spanwise's wrappers, all of them or the named functions only. */
export function rollbackChanges(root: string, config: Config, only?: string[]): ChangeSet {
  const pa = analyzeProgram(loadProject(root, config));
  const desired = new Map<string, Desired>();
  const unknown = new Set(only);
  for (const f of pa.analysis.functions) {
    if (f.instrumentation?.by !== "spanwise") continue;
    const { spanName } = f.instrumentation;
    const hits = only?.filter((o) => o === f.name || o === f.id || o === spanName) ?? [];
    for (const h of hits) unknown.delete(h);
    if (only?.length && !hits.length) desired.set(f.id, { spanName });
  }
  if (only?.length && unknown.size) throw new SpanwiseError(`Not instrumented by Spanwise: ${[...unknown].join(", ")}`);
  return { ...compute(pa, desired, config), skipped: [], warnings: [] };
}

function compute(pa: ProgramAnalysis, desired: Map<string, Desired>, config: Config): Omit<ChangeSet, "skipped" | "warnings"> {
  const { project } = pa;
  const { root } = project;
  const byFile = new Map<string, Collected[]>();
  for (const c of pa.nodes.values())
    if (c.info.unsupported !== "outside the analyzed files") byFile.set(c.info.file, [...(byFile.get(c.info.file) ?? []), c]);

  const added: string[] = [];
  const removed: string[] = [];
  const renamed: string[] = [];
  const unchanged: string[] = [];
  const changes: FileChange[] = [];

  const importers = [...pa.nodes.values()].filter((c) => desired.has(c.info.id));
  const runtime = importers.length ? runtimeTarget(pa, importers, config) : undefined;
  const style = importStyle(project);

  for (const [file, fns] of byFile) {
    const sf = fns[0]!.node.getSourceFile();
    const drop = new Set<string>();
    const wrap = new Map<string, string>();
    for (const { info } of fns) {
      const want = desired.get(info.id);
      const have = info.instrumentation?.by === "spanwise" ? info.instrumentation.spanName : undefined;
      if (want && have === want.spanName) unchanged.push(info.id);
      else if (want) {
        wrap.set(info.id, want.spanName);
        if (have !== undefined) {
          drop.add(info.id);
          renamed.push(info.id);
        } else added.push(info.id);
      } else if (have !== undefined) {
        drop.add(info.id);
        removed.push(info.id);
      }
    }
    if (!drop.size && !wrap.size) continue;

    const before = sf.text;
    // Positions shift after the first pass, so find the functions again by their order in the file.
    const order = functionNodes(sf);
    const indexOf = (id: string): number => order.indexOf(pa.nodes.get(id)!.node);
    const clean = unwrapFunctions(sf, [...drop].map((id) => pa.nodes.get(id)!.node));
    let after = clean;
    if (wrap.size) {
      const sf2 = parse(sf.fileName, clean);
      // Unwrapping removes one inner arrow per function; `functionNodes` does not list those.
      const nodes = functionNodes(sf2);
      const targets: WrapTarget[] = [...wrap].map(([id, spanName]) => ({ fn: nodes[indexOf(id)]!, spanName }));
      after = wrapFunctions(sf2, targets, {
        specifier: specifier(path.resolve(root, file), runtime!.file, style, sf2),
        module: usesImportSyntax(sf2, project) ? "import" : "require",
      });
    }
    assertOnlyWrapped(file, sf, after);
    if (after !== before) changes.push({ file, before, after });
  }

  changes.push(...runtimeChanges(pa, runtime, config));
  changes.sort((a, b) => a.file.localeCompare(b.file));
  return { root, changes, added, removed, renamed, unchanged };
}

/** Last line of defense: whatever the edits did, the original code must still be there, token for token. */
function assertOnlyWrapped(file: string, before: ts.SourceFile, afterText: string): void {
  const after = parse(before.fileName, afterText);
  const syntax = (after as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  const a = functionNodes(before);
  const b = functionNodes(after);
  const la = findRuntimeImport(before)?.local;
  const lb = findRuntimeImport(after)?.local;
  const same =
    a.length === b.length && a.every((f, i) => originalTokens(f, before, la).join("\0") === originalTokens(b[i]!, after, lb).join("\0"));
  if (syntax.length || !same) throw new Error(`Spanwise produced a wrong edit for ${file}. Nothing was written. Please report this.`);
}

// ---------------------------------------------------------------------------
// Runtime helper
// ---------------------------------------------------------------------------

function sourceRoot(project: ProjectFiles): string {
  let dir = path.dirname(project.files[0]!);
  for (const f of project.files) while (path.relative(dir, f).startsWith("..")) dir = path.dirname(dir);
  return dir;
}

function runtimeTarget(pa: ProgramAnalysis, importers: Collected[], config: Config): { file: string; format: RuntimeFormat } {
  const { project } = pa;
  const isTs = importers.some((c) => /\.[cm]?tsx?$/.test(c.info.file));
  const format: RuntimeFormat = isTs ? "ts" : importers.some((c) => usesImportSyntax(c.node.getSourceFile(), project)) ? "esm" : "cjs";
  const ext = isTs ? ".ts" : ".js";
  if (config.runtime.file) {
    const file = path.resolve(project.root, config.runtime.file);
    if (path.basename(file).replace(/\.[jt]s$/, "") !== RUNTIME_BASENAME) throw new SpanwiseError(`runtime.file must be named ${RUNTIME_BASENAME}${ext}`);
    return { file, format };
  }
  return { file: existingHelper(project, config) ?? path.join(sourceRoot(project), RUNTIME_BASENAME + ext), format };
}

function runtimeChanges(pa: ProgramAnalysis, runtime: { file: string; format: RuntimeFormat } | undefined, config: Config): FileChange[] {
  const { project } = pa;
  const old = existingHelper(project, config);
  const rel = (f: string): string => toPosix(path.relative(project.root, f));
  const out: FileChange[] = [];
  if (old && old !== runtime?.file) out.push({ file: rel(old), before: fs.readFileSync(old, "utf8") });
  if (!runtime) return out;
  const before = fs.existsSync(runtime.file) ? fs.readFileSync(runtime.file, "utf8") : undefined;
  if (before !== undefined && !before.includes(RUNTIME_MARKER))
    throw new SpanwiseError(`${rel(runtime.file)} exists and was not written by Spanwise. Set runtime.file to another location.`);
  const after = runtimeSource(runtime.format, config.runtime);
  // A formatter may have touched the helper; rewrite it only when the code differs.
  const norm = (s: string): string => s.replace(/[\s;,()'"`]+/g, "");
  if (before === undefined || norm(before) !== norm(after)) out.push({ file: rel(runtime.file), ...(before !== undefined && { before }), after });
  return out;
}

const usesImportSyntax = (sf: ts.SourceFile, project: ProjectFiles): boolean => {
  if (/\.[cm]?tsx?$/.test(sf.fileName) || isEsmFile(sf.fileName, project.pkg)) return true;
  return sf.statements.some((s) => ts.isImportDeclaration(s) || ts.isExportDeclaration(s) || ts.isExportAssignment(s) || (ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)));
};

type ImportExtension = "" | ".js" | ".ts";

const extensionOf = (sf: ts.SourceFile): ImportExtension | undefined => {
  const count = { "": 0, ".js": 0, ".ts": 0 };
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !s.moduleSpecifier.text.startsWith(".")) continue;
    const ext = /\.[cm]?([jt]s)x?$/.exec(s.moduleSpecifier.text)?.[1];
    if (ext) count[`.${ext}` as ".js" | ".ts"]++;
    else if (!/\.\w+$/.test(s.moduleSpecifier.text)) count[""]++;
  }
  const best = (Object.entries(count) as [ImportExtension, number][]).sort((a, b) => b[1] - a[1])[0]!;
  return best[1] ? best[0] : undefined;
};

/** How the project writes relative imports: with `.js`, `.ts` or no extension. */
function importStyle(project: ProjectFiles): ImportExtension {
  const count = new Map<ImportExtension, number>();
  for (const f of project.files) {
    const ext = extensionOf(ts.createSourceFile(f, fs.readFileSync(f, "utf8"), ts.ScriptTarget.Latest));
    if (ext !== undefined) count.set(ext, (count.get(ext) ?? 0) + 1);
  }
  const best = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (best !== undefined) return best;
  const node = project.options.moduleResolution === ts.ModuleResolutionKind.NodeNext || project.options.moduleResolution === ts.ModuleResolutionKind.Node16;
  return project.pkg.type === "module" && (node || !project.tsconfigPath) ? ".js" : "";
}

function specifier(from: string, runtime: string, style: ImportExtension, sf: ts.SourceFile): string {
  const ext = extensionOf(sf) ?? style;
  const rel = toPosix(path.relative(path.dirname(from), runtime)).replace(/\.[jt]s$/, "");
  const actual = path.extname(runtime);
  return (rel.startsWith(".") ? rel : `./${rel}`) + (ext === ".ts" ? actual : ext);
}

// ---------------------------------------------------------------------------
// Type safety
// ---------------------------------------------------------------------------

/** Program with the changes applied in memory. */
function overlayProgram(pa: ProgramAnalysis, changes: FileChange[]): ProgramAnalysis {
  const { project } = pa;
  const overlay = new Map(changes.map((c) => [path.resolve(project.root, c.file), c.after]));
  const host = ts.createCompilerHost(project.options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (f) => (overlay.has(path.resolve(f)) ? overlay.get(path.resolve(f)) !== undefined : fileExists(f));
  host.readFile = (f) => (overlay.has(path.resolve(f)) ? overlay.get(path.resolve(f)) : readFile(f));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (f, lang, onError, fresh) => {
    const p = path.resolve(f);
    // Unchanged files are shared with the first program, which makes this pass much cheaper.
    return overlay.has(p) ? getSourceFile(f, lang, onError, fresh) : (pa.program.getSourceFile(f) ?? getSourceFile(f, lang, onError, fresh));
  };
  const names = new Set(project.rootNames.map((f) => path.resolve(f)));
  for (const [f, text] of overlay) text === undefined ? names.delete(f) : names.add(f);
  return analyzeProgram({ ...project, rootNames: [...names] }, host);
}

interface TypeChange {
  id: string;
  before: string;
  after: string;
}

/** Throws on new compile errors; returns functions whose signature the wrapper would alter. */
function typeChanges(pa: ProgramAnalysis, set: Pick<ChangeSet, "changes" | "added" | "renamed">): TypeChange[] {
  if (!set.changes.length) return [];
  const next = overlayProgram(pa, set.changes);
  const signature = (p: ProgramAnalysis, id: string): string => {
    const checker = p.program.getTypeChecker();
    const node = p.nodes.get(id)?.node;
    const sig = node && checker.getSignatureFromDeclaration(node);
    return sig ? checker.signatureToString(sig, undefined, ts.TypeFormatFlags.NoTruncation) : "?";
  };
  const out: TypeChange[] = [];
  for (const id of [...set.added, ...set.renamed]) {
    // Types in unchecked JavaScript are only the compiler's guess.
    if (/\.[cm]?jsx?#/.test(id) && !pa.project.options.checkJs) continue;
    const before = signature(pa, id);
    const after = signature(next, id);
    if (before !== after) out.push({ id, before, after });
  }
  if (out.length) return out;

  const diagnostics = (p: ProgramAnalysis): Map<string, string> => {
    const found = new Map<string, string>();
    const seen = new Map<string, number>();
    for (const c of set.changes) {
      const sf = p.program.getSourceFile(path.resolve(p.project.root, c.file));
      if (!sf) continue;
      for (const d of [...p.program.getSyntacticDiagnostics(sf), ...p.program.getSemanticDiagnostics(sf)]) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
        const key = `${c.file}|${d.code}|${message}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        const at = sf.getLineAndCharacterOfPosition(d.start ?? 0);
        found.set(`${key}|${n}`, `${c.file}:${at.line + 1} TS${d.code}: ${message}`);
      }
    }
    return found;
  };
  const old = diagnostics(pa);
  const fresh = [...diagnostics(next)].filter(([k]) => !old.has(k)).map(([, m]) => m);
  if (fresh.length)
    throw new SpanwiseError(`The instrumented code would not compile. Nothing was written.\n  ${fresh.slice(0, 20).join("\n  ")}`);
  return [];
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export function writeChanges(set: ChangeSet): void {
  const abs = (c: FileChange): string => path.join(set.root, c.file);
  for (const c of set.changes) {
    const now = fs.existsSync(abs(c)) ? fs.readFileSync(abs(c), "utf8") : undefined;
    if (now !== c.before) throw new SpanwiseError(`${c.file} changed while Spanwise was running. Nothing was written. Run the command again.`);
  }
  const done: FileChange[] = [];
  try {
    for (const c of set.changes) {
      done.push(c);
      if (c.after === undefined) fs.rmSync(abs(c));
      else writeAtomic(abs(c), c.after);
    }
  } catch (e) {
    revertChanges({ ...set, changes: done });
    throw e;
  }
}

export function revertChanges(set: Pick<ChangeSet, "root" | "changes">): void {
  for (const c of set.changes) {
    const file = path.join(set.root, c.file);
    if (c.before === undefined) fs.rmSync(file, { force: true });
    else writeAtomic(file, c.before);
  }
}

/** Unified diff. Lines that only change indentation are hidden unless `whitespace` is set. */
export function formatDiff(changes: FileChange[], opts: { whitespace?: boolean } = {}): string {
  return changes
    .map((c) =>
      createTwoFilesPatch(
        c.before === undefined ? "/dev/null" : `a/${c.file}`,
        c.after === undefined ? "/dev/null" : `b/${c.file}`,
        c.before ?? "",
        c.after ?? "",
        undefined,
        undefined,
        { context: 3, ...(!opts.whitespace && { ignoreWhitespace: true }) },
      ).replace(/^=+\n/, ""),
    )
    .join("\n");
}
