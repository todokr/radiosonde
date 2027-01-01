import { resolvePlan } from "./plan.js";
import { CATEGORIES, type Analysis, type Category, type Plan } from "./types.js";
import { readLastVerify } from "./verifier/index.js";

export interface InstrumentationReport {
  project: string;
  functions: number;
  instrumented: { function: string; spanName: string; category?: Category; reason?: string }[];
  byCategory: Record<Category, { functions: number; instrumented: number }>;
  manual: string[];
  unsupported: { function: string; reason: string }[];
  /** What changed since the plan was made. */
  drift: {
    /** Functions the plan has no decision for. */
    unplanned: string[];
    /** Planned but not in the source. */
    missing: string[];
    /** In the source but not planned. */
    extra: string[];
    stale: string[];
  };
  lastVerify?: { ok: boolean; at: string; observed: number; notObserved: string[] };
}

export function buildReport(root: string, analysis: Analysis, plan: Plan | undefined): InstrumentationReport {
  const resolved = plan ? resolvePlan(plan, analysis) : { spans: [], excluded: new Set<string>(), lost: [], problems: [] };
  const planned = new Map(resolved.spans.map((s) => [s.fn.id, s]));
  const details = new Map(plan?.spans.map((s) => [`${s.file}#${s.function}`, s]));
  const category = (id: string): Category | undefined => details.get(id)?.category;
  const excludedCategory = new Map(plan?.excluded.map((s) => [`${s.file}#${s.function}`, s.category]));
  const own = analysis.functions.filter((f) => f.unsupported !== "outside the analyzed files");

  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, { functions: 0, instrumented: 0 }])) as InstrumentationReport["byCategory"];
  for (const f of own) {
    const c = byCategory[category(f.id) ?? excludedCategory.get(f.id) ?? f.staticCategory];
    c.functions++;
    if (f.instrumentation) c.instrumented++;
  }
  const last = readLastVerify(root);
  return {
    project: analysis.project.name,
    functions: own.length,
    instrumented: own.flatMap((f) =>
      f.instrumentation?.by === "radiosonde"
        ? [{ function: f.id, spanName: f.instrumentation.spanName, ...(details.has(f.id) && { category: details.get(f.id)!.category, reason: details.get(f.id)!.reason }) }]
        : [],
    ),
    byCategory,
    manual: own.filter((f) => f.instrumentation?.by === "manual").map((f) => f.id),
    unsupported: own.flatMap((f) => (f.unsupported ? [{ function: f.id, reason: f.unsupported }] : [])),
    drift: {
      unplanned: plan ? own.filter((f) => !f.unsupported && f.instrumentation?.by !== "manual" && !planned.has(f.id) && !resolved.excluded.has(f.id)).map((f) => f.id) : [],
      missing: resolved.spans.filter((s) => !s.fn.instrumentation).map((s) => s.fn.id),
      extra: own.filter((f) => f.instrumentation?.by === "radiosonde" && !planned.has(f.id)).map((f) => f.id),
      stale: resolved.problems,
    },
    ...(last && { lastVerify: { ok: last.ok, at: last.at, observed: last.run?.observed.length ?? 0, notObserved: last.run?.notObserved ?? [] } }),
  };
}
