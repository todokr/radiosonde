import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { CATEGORIES, RadiosondeError, type Analysis, type Baseline, type Category, type FunctionInfo, type Plan, type PlanExclusion, type PlanSpan } from "./types.js";
import { sha, writeAtomic } from "./util.js";

const BaselineSchema = z.strictObject({ tokens: z.number(), complexity: z.number(), calls: z.array(z.string()).default([]), externals: z.array(z.string()).default([]) });
const Item = z.strictObject({
  function: z.string(),
  file: z.string().optional(),
  name: z.string().min(1).optional(),
  category: z.enum(CATEGORIES).default("business_operation"),
  reason: z.string().default(""),
  locked: z.boolean().optional(),
  baseline: BaselineSchema.optional(),
});
const PlanSchema = z.strictObject({
  version: z.literal(1),
  generator: z
    .strictObject({ provider: z.string(), model: z.string().optional(), input: z.string().default(""), output: z.string().default("") })
    .prefault({ provider: "manual" }),
  spans: z.array(Item).default([]),
  excluded: z.array(Item).default([]),
});

/** Calls through interfaces are left out: they change when someone adds an implementation elsewhere. */
export const baselineOf = (f: FunctionInfo): Baseline => ({
  tokens: f.tokens,
  complexity: f.complexity,
  calls: [...new Set(f.calls.filter((c) => c.confidence !== "inferred").map((c) => c.to.slice(c.to.indexOf("#") + 1)))].sort(),
  externals: [...f.externals].sort(),
});

/** Baselines are left out, because recording one is not a change of the decision. */
export const planHash = (p: Pick<Plan, "spans" | "excluded">): string =>
  sha(JSON.stringify([p.spans, p.excluded].map((l) => l.map((i) => [i.function, i.file, "name" in i ? i.name : "", i.category, i.reason, !!i.locked]))));

export function readPlan(file: string): Plan | undefined {
  return fs.existsSync(file) ? parsePlan(fs.readFileSync(file, "utf8"), path.basename(file)) : undefined;
}

export function parsePlan(text: string, name: string): Plan {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (e) {
    throw new RadiosondeError(`${name} is not valid YAML: ${(e as Error).message}`);
  }
  const r = PlanSchema.safeParse(raw);
  if (!r.success) throw new RadiosondeError(`${name} is invalid:\n${z.prettifyError(r.error)}`);
  return r.data as Plan;
}

/** Keeps each baseline on one line, out of the way of what people read and edit. */
export function printPlan(doc: YAML.Document): string {
  YAML.visit(doc, {
    Pair(_, p) {
      if (String(p.key) === "baseline" && YAML.isMap(p.value)) p.value.flow = true;
    },
  });
  return doc.toString({ lineWidth: 0 });
}

export function writePlan(file: string, plan: Plan): void {
  const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const doc = new YAML.Document({ version: 1, generator: clean(plan.generator), spans: plan.spans.map(clean), excluded: plan.excluded.map(clean) });
  const body = printPlan(doc);
  writeAtomic(
    file,
    `# Radiosonde instrumentation plan. Review it, edit it, commit it, then run \`radiosonde apply\`.
# Move an entry between \`spans\` and \`excluded\` to change the decision.
# Add \`locked: true\` to keep an entry when the plan is regenerated.
${body}`,
  );
}

/** Marks the text of a plan as written by Radiosonde, not edited by hand. */
export function signPlan(text: string, name: string): string {
  const doc = YAML.parseDocument(text);
  doc.setIn(["generator", "output"], planHash(parsePlan(text, name)));
  return printPlan(doc);
}

/** True when someone changed the plan since Radiosonde wrote it. */
export const isEdited = (plan: Plan): boolean => plan.generator.output !== planHash(plan);

export interface ResolvedPlan {
  spans: { fn: FunctionInfo; spanName: string; reason: string; index: number }[];
  excluded: Set<string>;
  /** Entries that match no function any more, or more than one. */
  lost: LostEntry[];
  /** The same as text, and contradictions in the plan. */
  problems: string[];
}

export interface LostEntry {
  list: "spans" | "excluded";
  /** Position in the list. */
  index: number;
  entry: PlanSpan | PlanExclusion;
  /** How many functions match. Never 1. */
  matches: number;
}

/** Matches plan entries to functions. `file` may be left out when the name is unique. */
export function resolvePlan(plan: Plan, analysis: Analysis): ResolvedPlan {
  const problems: string[] = [];
  const lost: LostEntry[] = [];
  const find = (e: PlanSpan | PlanExclusion, list: LostEntry["list"], index: number): FunctionInfo | undefined => {
    const m = analysis.functions.filter((f) => f.name === e.function && (!e.file || f.file === e.file));
    if (m.length === 1) return m[0];
    lost.push({ list, index, entry: e, matches: m.length });
    problems.push(
      m.length ? `${e.function} matches ${m.length} functions; add \`file\` to the plan entry` : `${e.file ? `${e.file}: ` : ""}${e.function} no longer exists`,
    );
    return undefined;
  };
  const spans = new Map<string, ResolvedPlan["spans"][number]>();
  for (const [index, s] of plan.spans.entries()) {
    const fn = find(s, "spans", index);
    if (!fn) continue;
    if (spans.has(fn.id)) problems.push(`${s.function} is listed twice`);
    spans.set(fn.id, { fn, spanName: s.name ?? s.function, reason: s.reason, index });
  }
  const excluded = new Set<string>();
  for (const [index, e] of plan.excluded.entries()) {
    const fn = find(e, "excluded", index);
    if (!fn) continue;
    if (spans.has(fn.id)) problems.push(`${e.function} is in both \`spans\` and \`excluded\``);
    excluded.add(fn.id);
  }
  return { spans: [...spans.values()], excluded, lost, problems };
}

/** Directories and file names that say what kind of file it is, not what it is about. */
const GENERIC = new Set(["src", "app", "lib", "source", "server", "packages", "routes", "index", "route", "page"]);

const pathSegments = (f: FunctionInfo): string[] => f.file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\.server$/, "").split("/");
/** `_components` and the like only group files. A file keeps its name without the underscore. */
const tellingSegments = (all: string[]): string[] =>
  all.flatMap((s, i) => {
    const name = i === all.length - 1 ? s.replace(/^_+/, "") : s;
    return !name || name.startsWith("_") || GENERIC.has(name) ? [] : [name];
  });
const plain = (s: string): string => s.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/**
 * Default names of one function, shortest first. The first depends on nothing but the function's
 * own file and name, so adding or excluding another function does not rename it.
 */
function nameCandidates(f: FunctionInfo): string[] {
  const all = pathSegments(f);
  const telling = tellingSegments(all);
  const qualified = f.kind === "route_handler" || f.name.includes(".");
  // `create-order.ts#createOrder` needs no `create-order.` in front.
  const near = plain(telling.at(-1) ?? "") === plain(f.name) ? telling.slice(0, -1) : telling;
  const join = (segments: string[]): string => [...segments, f.name].join(".");
  const first = qualified ? f.name : join(near.slice(-2));
  const longer = telling.map((_, i) => join(telling.slice(-i - 1))).filter((n) => n.length > first.length);
  return [...new Set([first, ...longer, join(all), f.id])];
}

/**
 * Default span names: `orders.repo.find` for a function of a module, `OrderService.place` for a method.
 * `fixed` holds the names an earlier plan gave out, by function id. They are kept.
 */
export function spanNames(functions: FunctionInfo[], fixed: ReadonlyMap<string, string> = new Map()): Map<string, string> {
  const taken = new Set(fixed.values());
  const names = new Map<string, string>();
  let open: { f: FunctionInfo; candidates: string[] }[] = [];
  for (const f of functions) {
    const name = fixed.get(f.id);
    if (name === undefined) open.push({ f, candidates: nameCandidates(f) });
    else names.set(f.id, name);
  }
  while (open.length) {
    const uses = new Map<string, number>();
    for (const o of open) uses.set(o.candidates[0]!, (uses.get(o.candidates[0]!) ?? 0) + 1);
    const clash: typeof open = [];
    for (const o of open) {
      const name = o.candidates[0]!;
      if (o.candidates.length > 1 && (taken.has(name) || uses.get(name)! > 1)) clash.push({ f: o.f, candidates: o.candidates.slice(1) });
      else names.set(o.f.id, name);
    }
    for (const n of uses.keys()) taken.add(n);
    open = clash;
  }
  return names;
}

export interface PlanMove {
  to: "spans" | "excluded";
  function: string;
  file: string;
  /** Used when the plan has no entry for the function yet. */
  category: Category;
  name: string;
  reason: string;
  /** Recorded with a span, for `radiosonde check`. */
  baseline: Baseline;
}

/**
 * Moves entries between `spans` and `excluded` in the text of a plan. Comments and everything else stay.
 * The plan then counts as edited by hand, so regenerating it does not silently undo the moves.
 */
export function movePlanEntries(text: string, moves: PlanMove[]): string {
  const doc = YAML.parseDocument(text);
  const list = (key: PlanMove["to"]): YAML.YAMLSeq<YAML.YAMLMap> => {
    const found = doc.get(key);
    if (YAML.isSeq(found)) {
      // `excluded: []` would otherwise stay on one line.
      if (!found.items.length) found.flow = false;
      return found as YAML.YAMLSeq<YAML.YAMLMap>;
    }
    const made = new YAML.YAMLSeq<YAML.YAMLMap>();
    doc.set(key, made);
    return made;
  };
  const is = (m: PlanMove) => (e: YAML.YAMLMap): boolean => e.get("function") === m.function && (!e.has("file") || e.get("file") === m.file);
  const order = (file: unknown, fn: unknown, m: PlanMove): number => String(file ?? "").localeCompare(m.file) || String(fn).localeCompare(m.function);
  for (const m of moves) {
    const from = list(m.to === "spans" ? "excluded" : "spans");
    const to = list(m.to);
    const at = from.items.findIndex(is(m));
    const entry = at < 0 ? (doc.createNode({ function: m.function, file: m.file, category: m.category }) as YAML.YAMLMap) : from.items.splice(at, 1)[0]!;
    if (!from.items.length) from.flow = true;
    entry.delete("name");
    if (m.to === "spans" && m.name !== m.function) {
      const after = entry.items.findIndex((p) => String(p.key) === (entry.has("file") ? "file" : "function")) + 1;
      entry.items.splice(after, 0, doc.createPair("name", m.name) as (typeof entry.items)[number]);
    }
    entry.set("reason", m.reason);
    if (m.to === "spans") entry.set("baseline", doc.createNode(m.baseline));
    else entry.delete("baseline");
    const next = to.items.findIndex((e) => order(e.get("file"), e.get("function"), m) > 0);
    const first = to.items[0];
    if (next === 0 && first && to.commentBefore) {
      // The parser gives a comment above the first entry to the list. It is about that entry, not about the one that goes above it.
      first.commentBefore = to.commentBefore;
      to.commentBefore = null;
    }
    to.items.splice(next < 0 ? to.items.length : next, 0, entry);
  }
  return printPlan(doc);
}
