import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import { createTwoFilesPatch } from "diff";
import { analyze, isEsmFile, type FunctionOrder } from "../analyzer/index.js";
import { existingHelper, loadProject, RUNTIME_BASENAME, RUNTIME_MARKER, type ProjectFiles } from "../analyzer/project.js";
import { findRuntimeImport, findWrapper, functionNodes, isRuntimeSpecifier, originalTokens, parse, type FunctionNode } from "../analyzer/wrapper.js";
import type { Config } from "../config.js";
import { resolvePlan } from "../plan.js";
import { RadiosondeError, type Analysis, type FunctionInfo, type Plan } from "../types.js";
import { readJson, sha, statePath, toPosix, writeAtomic, writeState } from "../util.js";
import { unwrapFunctions, wrapFunctions, type WrapForm, type WrapTarget } from "./edit.js";
import { importCycles, wrapForm } from "./form.js";
import { runtimeSource, type RuntimeFormat } from "./runtime.js";

export interface FileChange {
  /** Relative to the project root. */
  file: string;
  /** `undefined` when the file is created. */
  before?: string;
  /** `undefined` when the file is deleted. */
  after?: string;
  /** `after` is the saved original, which needs no formatting. */
  restored?: true;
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

/** The analyzed project. The program is built only when something needs types. */
interface Workspace {
  project: ProjectFiles;
  analysis: Analysis;
  order: FunctionOrder;
  byId: Map<string, FunctionInfo>;
  program: () => ts.Program;
  /** Syntax of an analyzed file, by its path relative to the root. */
  source: (file: string) => ts.SourceFile;
}

function openWorkspace(root: string, config: Config): Workspace {
  const project = loadProject(root, config);
  const { analysis, order, program } = analyze(root, config, { project });
  let built = program;
  const sources = new Map<string, ts.SourceFile>();
  return {
    project,
    analysis,
    order,
    byId: new Map(analysis.functions.map((f) => [f.id, f])),
    program() {
      built ??= ts.createProgram({ rootNames: project.rootNames, options: project.options });
      // Sets the parent of every node, which the search for functions relies on.
      built.getTypeChecker();
      return built;
    },
    source(file) {
      const abs = path.resolve(root, file);
      let sf = sources.get(abs) ?? built?.getSourceFile(abs);
      if (!sf) sources.set(abs, (sf = parse(abs, fs.readFileSync(abs, "utf8"))));
      return sf;
    },
  };
}

interface Desired {
  spanName: string;
  /** Wrap the body even where a smaller edit looks possible, because that one did not compile. */
  forceBody?: boolean;
}

/** What `compute` did to a function it wrapped. */
type Forms = Map<string, WrapForm>;

/**
 * Computes the edits that make the source match the plan. Writes nothing.
 * Without `compile`, only the types most likely to change are compared; the caller compiles the result.
 */
export function planChanges(root: string, config: Config, plan: Plan, opts: { compile?: boolean; bodyOnly?: boolean } = {}): ChangeSet {
  const compile = opts.compile ?? true;
  const forceBody = opts.bodyOnly || config.apply.wrap === "body";
  const ws = openWorkspace(root, config);
  const resolved = resolvePlan(plan, ws.analysis);
  const desired = new Map<string, Desired>();
  const skipped: ChangeSet["skipped"] = [];
  for (const { fn, spanName } of resolved.spans) {
    if (fn.unsupported) skipped.push({ function: fn.id, reason: fn.unsupported });
    else if (fn.instrumentation?.by === "manual") skipped.push({ function: fn.id, reason: "already has a hand-written span" });
    else desired.set(fn.id, { spanName, ...(forceBody && { forceBody }) });
  }

  if (desired.size) assertApiInstalled(root);

  for (;;) {
    const { forms, ...set } = compute(ws, desired, config);
    const problems = check(ws, set, forms, compile);
    if (!problems.length) return { ...set, skipped, warnings: resolved.problems };
    for (const { id, reason } of problems) {
      if (forms.get(id) !== "body") desired.get(id)!.forceBody = true;
      else {
        skipped.push({ function: id, reason });
        desired.delete(id);
      }
    }
  }
}

function assertApiInstalled(root: string): void {
  try {
    createRequire(path.join(root, "package.json")).resolve("@opentelemetry/api");
  } catch {
    throw new RadiosondeError("The instrumented code imports @opentelemetry/api, which is not installed. Run: npm install @opentelemetry/api");
  }
}

/** Computes the edits that remove Radiosonde's wrappers, all of them or the named functions only. */
export function rollbackChanges(root: string, config: Config, only?: string[]): ChangeSet {
  const ws = openWorkspace(root, config);
  const desired = new Map<string, Desired>();
  const unknown = new Set(only);
  for (const f of ws.analysis.functions) {
    if (f.instrumentation?.by !== "radiosonde") continue;
    const { spanName } = f.instrumentation;
    const hits = only?.filter((o) => o === f.name || o === f.id || o === spanName) ?? [];
    for (const h of hits) unknown.delete(h);
    if (only?.length && !hits.length) desired.set(f.id, { spanName });
  }
  if (only?.length && unknown.size) throw new RadiosondeError(`Not instrumented by Radiosonde: ${[...unknown].join(", ")}`);
  const { forms: _, ...set } = compute(ws, desired, config);
  return { ...set, skipped: [], warnings: [] };
}

function compute(ws: Workspace, desired: Map<string, Desired>, config: Config): Omit<ChangeSet, "skipped" | "warnings"> & { forms: Forms } {
  const { project } = ws;
  const { root } = project;
  const byFile = new Map<string, FunctionInfo[]>();
  for (const f of ws.analysis.functions)
    if (desired.has(f.id) || f.instrumentation?.by === "radiosonde") byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);

  const added: string[] = [];
  const removed: string[] = [];
  const renamed: string[] = [];
  const unchanged: string[] = [];
  const changes: FileChange[] = [];
  const forms: Forms = new Map();

  const importers = [...new Set([...desired.keys()].map((id) => ws.byId.get(id)!.file))];
  const runtime = importers.length ? runtimeTarget(ws, importers, config) : undefined;
  let imports: ImportStyle | undefined;

  let cyclic: Set<string> | undefined;
  const cycles = (): Set<string> => (cyclic ??= importCycles(ws.program()));

  for (const [file, fns] of byFile) {
    const drop = new Set<string>();
    const wrap = new Map<string, string>();
    for (const info of fns) {
      const want = desired.get(info.id);
      const have = info.instrumentation?.by === "radiosonde" ? info.instrumentation.spanName : undefined;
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

    const sf = ws.source(file);
    const before = sf.text;
    // Positions shift after the first pass, so find the functions again by their order in the file.
    const order = functionNodes(sf);
    const clean = unwrapFunctions(sf, [...drop].map((id) => order[ws.order[id]!]!));
    let after = clean;
    if (wrap.size) {
      const sf2 = parse(sf.fileName, clean);
      // Unwrapping removes one inner arrow per function; `functionNodes` does not list those.
      const nodes = functionNodes(sf2);
      const targets: WrapTarget[] = [...wrap].map(([id, spanName]) => {
        const fn = nodes[ws.order[id]!]!;
        const form = desired.get(id)!.forceBody ? "body" : wrapForm(fn, cycles().has(path.resolve(sf.fileName)));
        forms.set(id, form);
        return { fn, spanName, form };
      });
      after = wrapFunctions(sf2, targets, {
        specifier: specifier(path.resolve(root, file), runtime!.file, (imports ??= importStyle(ws, runtime!.file)), sf2, config),
        module: usesImportSyntax(sf2, project) ? "import" : "require",
      });
    }
    const kept = fns.length - drop.size + wrap.size;
    const original = kept ? undefined : savedOriginal(root, file, before);
    if (original !== undefined) after = original;
    assertOnlyWrapped(file, sf, after);
    if (after !== before) changes.push({ file, before, after, ...(original !== undefined && { restored: true as const }) });
  }

  changes.push(...runtimeChanges(ws, runtime, config));
  changes.sort((a, b) => a.file.localeCompare(b.file));
  return { root, changes, added, removed, renamed, unchanged, forms };
}

/**
 * A formatter may lay out code differently while it is wrapped, and removing the wrapper does not
 * bring the old layout back. So `apply` keeps the original, valid as long as the file is untouched.
 */
type Originals = Record<string, { hash: string; text: string }>;
const ORIGINALS = "originals.json";

const savedOriginal = (root: string, file: string, now: string): string | undefined => {
  const saved = readJson<Originals>(statePath(root, ORIGINALS))?.[file];
  return saved?.hash === sha(now) ? saved.text : undefined;
};

/** Call after the changes were written and formatted. */
export function saveOriginals(set: ChangeSet): void {
  const saved = readJson<Originals>(statePath(set.root, ORIGINALS)) ?? {};
  for (const { file, before, after } of set.changes) {
    const previous = saved[file];
    delete saved[file];
    if (before === undefined || after === undefined) continue;
    const clean = (text: string): boolean => !findRuntimeImport(parse(file, text));
    const original = clean(before) ? before : previous?.hash === sha(before) ? previous.text : undefined;
    const now = fs.readFileSync(path.join(set.root, file), "utf8");
    if (original !== undefined && !clean(now)) saved[file] = { hash: sha(now), text: original };
  }
  writeState(set.root, ORIGINALS, JSON.stringify(saved));
}

/** Last line of defense: whatever the edits did, the original code must still be there, token for token. */
function assertOnlyWrapped(file: string, before: ts.SourceFile, afterText: string): void {
  const after = parse(before.fileName, afterText);
  const syntax = (after as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  const a = functionNodes(before);
  const b = functionNodes(after);
  const same = a.length === b.length && originalTokens(before, before).join("\0") === originalTokens(after, after).join("\0");
  if (syntax.length || !same) throw new Error(`Radiosonde produced a wrong edit for ${file}. Nothing was written. Please report this.`);
}

// ---------------------------------------------------------------------------
// Runtime helper
// ---------------------------------------------------------------------------

function sourceRoot(project: ProjectFiles): string {
  let dir = path.dirname(project.files[0]!);
  for (const f of project.files) while (path.relative(dir, f).startsWith("..")) dir = path.dirname(dir);
  return dir;
}

function runtimeTarget(ws: Workspace, importers: string[], config: Config): { file: string; format: RuntimeFormat } {
  const { project } = ws;
  const isTs = importers.some((f) => /\.[cm]?tsx?$/.test(f));
  const format: RuntimeFormat = isTs ? "ts" : importers.some((f) => usesImportSyntax(ws.source(f), project)) ? "esm" : "cjs";
  const ext = isTs ? ".ts" : ".js";
  if (config.runtime.importPath && !isRuntimeSpecifier(config.runtime.importPath)) throw new RadiosondeError(`runtime.importPath must end in ${RUNTIME_BASENAME}`);
  if (config.runtime.file) {
    const file = path.resolve(project.root, config.runtime.file);
    if (path.basename(file).replace(/\.[jt]s$/, "") !== RUNTIME_BASENAME) throw new RadiosondeError(`runtime.file must be named ${RUNTIME_BASENAME}${ext}`);
    return { file, format };
  }
  return { file: existingHelper(project, config) ?? path.join(sourceRoot(project), RUNTIME_BASENAME + ext), format };
}

function runtimeChanges(ws: Workspace, runtime: { file: string; format: RuntimeFormat } | undefined, config: Config): FileChange[] {
  const { project } = ws;
  const old = existingHelper(project, config);
  const rel = (f: string): string => toPosix(path.relative(project.root, f));
  const out: FileChange[] = [];
  if (old && old !== runtime?.file) out.push({ file: rel(old), before: fs.readFileSync(old, "utf8") });
  if (!runtime) return out;
  const before = fs.existsSync(runtime.file) ? fs.readFileSync(runtime.file, "utf8") : undefined;
  if (before !== undefined && !before.includes(RUNTIME_MARKER))
    throw new RadiosondeError(`${rel(runtime.file)} exists and was not written by Radiosonde. Set runtime.file to another location.`);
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

/** How the project writes its own imports. */
interface ImportStyle {
  extension: ImportExtension;
  /** The helper behind a tsconfig `paths` alias that the project uses, without extension. */
  alias?: string;
  /** The project prefers the alias even to a short relative path. */
  preferAlias: boolean;
}

const specifiers = (sf: ts.SourceFile): string[] =>
  sf.statements.flatMap((s) => (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && !isRuntimeSpecifier(s.moduleSpecifier.text) ? [s.moduleSpecifier.text] : []));

const extensionOf = (own: string[]): ImportExtension | undefined => {
  const count = { "": 0, ".js": 0, ".ts": 0 };
  for (const s of own) {
    const ext = /\.[cm]?([jt]s)x?$/.exec(s)?.[1];
    if (ext) count[`.${ext}` as ".js" | ".ts"]++;
    else if (!/\.(json|css|svg|png|graphql|sql|txt|html|md)$/.test(s)) count[""]++;
  }
  const best = (Object.entries(count) as [ImportExtension, number][]).sort((a, b) => b[1] - a[1])[0]!;
  return best[1] ? best[0] : undefined;
};

/** The helper as the `paths` in tsconfig.json name it, e.g. `~/radiosonde-runtime`, and which imports use that alias. */
function helperAliases(project: ProjectFiles, runtime: string): { alias: string; covers: (specifier: string) => boolean }[] {
  const { options } = project;
  const base = options.baseUrl ?? (options as { pathsBasePath?: string }).pathsBasePath ?? project.root;
  const target = toPosix(runtime).replace(/\.[jt]s$/, "");
  const patterns = { ...(options.baseUrl && { "*": ["*"] }), ...options.paths };
  return Object.entries(patterns).flatMap(([pattern, to]) => {
    const [prefix, suffix] = pattern.split("*");
    if (prefix === undefined || suffix !== "") return [];
    return to.flatMap((t) => {
      const dir = toPosix(path.resolve(base, t.replace(/\*$/, "x"))).slice(0, -1);
      if (!t.endsWith("*") || !target.startsWith(dir)) return [];
      // `"*"` also matches packages, so look whether the first segment is in that directory.
      const entries = prefix ? undefined : new Set((fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((e) => e.replace(/\.[cm]?[jt]sx?$/, "")));
      const covers = (s: string): boolean => !s.startsWith(".") && s.startsWith(prefix) && (!entries || entries.has(s.split("/")[0]!.replace(/\.[cm]?[jt]sx?$/, "")));
      return [{ alias: prefix + target.slice(dir.length), covers }];
    });
  });
}

function importStyle(ws: Workspace, runtime: string): ImportStyle {
  const { project } = ws;
  const all = project.files.flatMap((f) => specifiers(ws.source(f)));
  const best = helperAliases(project, runtime)
    .map((a) => ({ ...a, uses: all.filter(a.covers).length }))
    .sort((a, b) => b.uses - a.uses)[0];
  const alias = best?.uses ? best : undefined;
  const node = project.options.moduleResolution === ts.ModuleResolutionKind.NodeNext || project.options.moduleResolution === ts.ModuleResolutionKind.Node16;
  const relative = all.filter((s) => s.startsWith("."));
  const extension = extensionOf([...relative, ...(alias ? all.filter(alias.covers) : [])]);
  return {
    extension: extension ?? (project.pkg.type === "module" && (node || !project.tsconfigPath) ? ".js" : ""),
    ...(alias && { alias: alias.alias }),
    preferAlias: !!alias && alias.uses > relative.filter((s) => s.startsWith("../")).length,
  };
}

function specifier(from: string, runtime: string, style: ImportStyle, sf: ts.SourceFile, config: Config): string {
  if (config.runtime.importPath) return config.runtime.importPath;
  const own = extensionOf(specifiers(sf).filter((s) => s.startsWith("."))) ?? style.extension;
  const ext = own === ".ts" ? path.extname(runtime) : own;
  const rel = toPosix(path.relative(path.dirname(from), runtime)).replace(/\.[jt]s$/, "");
  // Linters often forbid `../../`, and a project with an alias seldom writes it.
  if (style.alias && rel.startsWith("../") && (style.preferAlias || rel.startsWith("../../"))) return style.alias + ext;
  return (rel.startsWith(".") ? rel : `./${rel}`) + ext;
}

// ---------------------------------------------------------------------------
// Type safety
// ---------------------------------------------------------------------------

/** Program with the changes applied in memory. */
function overlayProgram(ws: Workspace, changes: FileChange[]): ts.Program {
  const { project } = ws;
  const base = ws.program();
  const overlay = new Map(changes.map((c) => [path.resolve(project.root, c.file), c.after]));
  const host = ts.createCompilerHost(project.options, true);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (f) => (overlay.has(path.resolve(f)) ? overlay.get(path.resolve(f)) !== undefined : fileExists(f));
  host.readFile = (f) => (overlay.has(path.resolve(f)) ? overlay.get(path.resolve(f)) : readFile(f));
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (f, lang, onError, fresh) =>
    // Unchanged files are shared with the first program, which makes this pass much cheaper.
    overlay.has(path.resolve(f)) ? getSourceFile(f, lang, onError, fresh) : (base.getSourceFile(f) ?? getSourceFile(f, lang, onError, fresh));
  const names = new Set(project.rootNames.map((f) => path.resolve(f)));
  for (const [f, text] of overlay) text === undefined ? names.delete(f) : names.add(f);
  return ts.createProgram({ rootNames: [...names], options: project.options, host });
}

/** Finds functions whose wrapper changes a type or does not compile. Throws on errors it cannot blame on one. */
function check(ws: Workspace, set: Pick<ChangeSet, "changes" | "added" | "renamed">, forms: Forms, compile: boolean): { id: string; reason: string }[] {
  const { root, options } = ws.project;
  const typed = [...set.added, ...set.renamed].filter((id) => {
    // Types in unchecked JavaScript are only the compiler's guess.
    if (/\.[cm]?jsx?#/.test(id) && !options.checkJs) return false;
    // `traced` returns the type it is given. If that is wrong after all, the caller's compiler tells.
    if (!compile && forms.get(id) !== "body") return false;
    // Nothing is inferred, so nothing can change.
    return !fullyAnnotated(functionNodes(ws.source(ws.byId.get(id)!.file))[ws.order[id]!]!);
  });
  if (!set.changes.length || (!typed.length && !compile)) return [];
  const base = ws.program();
  const next = overlayProgram(ws, set.changes);
  const out: { id: string; reason: string }[] = [];
  const signatures = (program: ts.Program): ((id: string) => string) => {
    const checker = program.getTypeChecker();
    const nodes = new Map<string, FunctionNode[]>();
    return (id) => {
      const { file } = ws.byId.get(id)!;
      if (!nodes.has(file)) nodes.set(file, functionNodes(program.getSourceFile(path.resolve(root, file))!));
      return signature(checker, nodes.get(file)![ws.order[id]!]!);
    };
  };
  const [was, is] = [signatures(base), signatures(next)];
  for (const id of typed) {
    const [before, after] = [was(id), is(id)];
    if (before !== after) out.push({ id, reason: `wrapping would change its type from \`${before}\` to \`${after}\`` });
  }
  if (out.length || !compile) return out;

  const diagnostics = (p: ts.Program): Map<string, { file: string; text: string }> => {
    const found = new Map<string, { file: string; text: string }>();
    const seen = new Map<string, number>();
    for (const c of set.changes) {
      const sf = p.getSourceFile(path.resolve(root, c.file));
      if (!sf) continue;
      for (const d of [...p.getSyntacticDiagnostics(sf), ...p.getSemanticDiagnostics(sf)]) {
        if (d.category !== ts.DiagnosticCategory.Error) continue;
        const message = ts.flattenDiagnosticMessageText(d.messageText, " ");
        const key = `${c.file}|${d.code}|${message}`;
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        const at = sf.getLineAndCharacterOfPosition(d.start ?? 0);
        found.set(`${key}|${n}`, { file: c.file, text: `${c.file}:${at.line + 1} TS${d.code}: ${message}` });
      }
    }
    return found;
  };
  const after = diagnostics(next);
  if (!after.size) return [];
  const before = diagnostics(base);
  const fresh = [...after].filter(([k]) => !before.has(k)).map(([, d]) => d);
  if (!fresh.length) return [];
  const files = new Set(fresh.map((d) => d.file));
  const suspects = [...forms].filter(([id, form]) => form !== "body" && files.has(ws.byId.get(id)!.file));
  if (suspects.length) return suspects.map(([id]) => ({ id, reason: "" }));
  throw new RadiosondeError(`The instrumented code would not compile. Nothing was written.\n  ${fresh.slice(0, 20).map((d) => d.text).join("\n  ")}`);
}

const fullyAnnotated = (fn: FunctionNode): boolean => !!fn.type && fn.parameters.every((p) => p.type);

/** Call signature that the rest of the code sees: that of the variable, or of the function itself. */
function signature(checker: ts.TypeChecker, node: FunctionNode): string {
  const wrapper = findWrapper(node);
  let n: ts.Node = wrapper?.form === "sibling" ? wrapper.call : node;
  while (ts.isCallExpression(n.parent) || ts.isParenthesizedExpression(n.parent)) n = n.parent;
  const variable = ts.isVariableDeclaration(n.parent) ? n.parent.name : undefined;
  const sig = variable ? checker.getTypeAtLocation(variable).getCallSignatures()[0] : checker.getSignatureFromDeclaration(node);
  return sig ? checker.signatureToString(sig, undefined, ts.TypeFormatFlags.NoTruncation) : "?";
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export function writeChanges(set: ChangeSet): void {
  const abs = (c: FileChange): string => path.join(set.root, c.file);
  for (const c of set.changes) {
    const now = fs.existsSync(abs(c)) ? fs.readFileSync(abs(c), "utf8") : undefined;
    if (now !== c.before) throw new RadiosondeError(`${c.file} changed while Radiosonde was running. Nothing was written. Run the command again.`);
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
