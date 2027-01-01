import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { CATEGORIES, SpanwiseError, type Analysis, type FunctionInfo, type Plan } from "./types.js";
import { sha, writeAtomic } from "./util.js";

const Item = z.strictObject({
  function: z.string(),
  file: z.string().optional(),
  name: z.string().min(1).optional(),
  category: z.enum(CATEGORIES).default("business_operation"),
  reason: z.string().default(""),
  locked: z.boolean().optional(),
});
const PlanSchema = z.strictObject({
  version: z.literal(1),
  generator: z
    .strictObject({ provider: z.string(), model: z.string().optional(), input: z.string().default(""), output: z.string().default("") })
    .prefault({ provider: "manual" }),
  spans: z.array(Item).default([]),
  excluded: z.array(Item).default([]),
});

export const planHash = (p: Pick<Plan, "spans" | "excluded">): string =>
  sha(JSON.stringify([p.spans, p.excluded].map((l) => l.map((i) => [i.function, i.file, "name" in i ? i.name : "", i.category, i.reason, !!i.locked]))));

export function readPlan(file: string): Plan | undefined {
  if (!fs.existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = YAML.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new SpanwiseError(`${path.basename(file)} is not valid YAML: ${(e as Error).message}`);
  }
  const r = PlanSchema.safeParse(raw);
  if (!r.success) throw new SpanwiseError(`${path.basename(file)} is invalid:\n${z.prettifyError(r.error)}`);
  return r.data as Plan;
}

export function writePlan(file: string, plan: Plan): void {
  const clean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
  const body = YAML.stringify(
    { version: 1, generator: clean(plan.generator), spans: plan.spans.map(clean), excluded: plan.excluded.map(clean) },
    { lineWidth: 0 },
  );
  writeAtomic(
    file,
    `# Spanwise instrumentation plan. Review it, edit it, commit it, then run \`spanwise apply\`.
# Move an entry between \`spans\` and \`excluded\` to change the decision.
# Add \`locked: true\` to keep an entry when the plan is regenerated.
${body}`,
  );
}

/** True when someone changed the plan since Spanwise wrote it. */
export const isEdited = (plan: Plan): boolean => plan.generator.output !== planHash(plan);

export interface ResolvedPlan {
  spans: { fn: FunctionInfo; spanName: string; reason: string }[];
  excluded: Set<string>;
  /** Entries that match no function any more, or more than one. */
  problems: string[];
}

/** Matches plan entries to functions. `file` may be left out when the name is unique. */
export function resolvePlan(plan: Plan, analysis: Analysis): ResolvedPlan {
  const problems: string[] = [];
  const find = (e: { function: string; file?: string }): FunctionInfo | undefined => {
    const m = analysis.functions.filter((f) => f.name === e.function && (!e.file || f.file === e.file));
    if (m.length === 1) return m[0];
    problems.push(
      m.length ? `${e.function} matches ${m.length} functions; add \`file\` to the plan entry` : `${e.file ? `${e.file}: ` : ""}${e.function} no longer exists`,
    );
    return undefined;
  };
  const spans = new Map<string, ResolvedPlan["spans"][number]>();
  for (const s of plan.spans) {
    const fn = find(s);
    if (!fn) continue;
    if (spans.has(fn.id)) problems.push(`${s.function} is listed twice`);
    spans.set(fn.id, { fn, spanName: s.name ?? s.function, reason: s.reason });
  }
  const excluded = new Set<string>();
  for (const e of plan.excluded) {
    const fn = find(e);
    if (!fn) continue;
    if (spans.has(fn.id)) problems.push(`${e.function} is in both \`spans\` and \`excluded\``);
    excluded.add(fn.id);
  }
  return { spans: [...spans.values()], excluded, problems };
}

/**
 * Default span names. A name shared by several functions (`list`, `find`) gets path segments
 * in front until it is unique: `repo.find`, `orders.repo.find`.
 */
export function spanNames(functions: FunctionInfo[]): Map<string, string> {
  const segments = (f: FunctionInfo): string[] => {
    const parts = f.file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\.server$/, "").split("/");
    return parts.at(-1) === "index" ? parts.slice(0, -1) : parts;
  };
  const names = new Map(functions.map((f) => [f.id, f.name]));
  for (let depth = 1; ; depth++) {
    const groups = groupBy(functions, (f) => names.get(f.id)!);
    const clashes = [...groups.values()].filter((g) => g.length > 1);
    if (!clashes.length || depth > 12) return names;
    for (const f of clashes.flat()) names.set(f.id, [...segments(f).slice(-depth), f.name].join("."));
  }
}

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const i of items) out.set(key(i), [...(out.get(key(i)) ?? []), i]);
  return out;
}
