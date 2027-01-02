import { findUnplanned } from "../check.js";
import type { Config } from "../config.js";
import { baselineOf, isEdited, movePlanEntries, parsePlan, planHash, resolvePlan, signPlan, spanNames, type PlanMove } from "../plan.js";
import { RadiosondeError, type Analysis, type FunctionInfo, type Plan } from "../types.js";
import { readJson, sha, statePath, writeState } from "../util.js";
import { isCandidate, plannerInput, type PlannerFunction } from "./input.js";
import { PROMPT_VERSION, SYSTEM, userMessage, type Answer, type Decision } from "./prompt.js";
import { createProvider, type Ask } from "./providers.js";
import { staticDecisions } from "./static.js";

const BATCH_FUNCTIONS = 60;
const BATCH_CHARS = 120_000;
const CONCURRENCY = 4;
const MAX_DECIDED = 200;

export interface Preparation {
  candidates: FunctionInfo[];
  /** One message per request to the LLM. Empty for the static provider. */
  batches: { ids: string[]; message: string }[];
  /** Batches answered before for the same input, model and settings. */
  cached: number;
  characters: number;
  inputHash: string;
  /** Functions outside `candidates` that have a span. Only known to {@link prepareNew}. */
  planned?: ReadonlySet<string>;
}

/** Builds the exact input, without sending anything. */
export function preparePlan(analysis: Analysis, config: Config, previous?: Plan): Preparation {
  const locked = lockedIds(analysis, previous);
  return prepare(analysis, config, analysis.functions.filter((f) => isCandidate(f) && !locked.has(f.id)));
}

export interface NewPreparation extends Preparation {
  planned: ReadonlySet<string>;
  /** Planned functions that were probably renamed or moved. They are not new; `radiosonde accept` follows them. */
  moved: { from: string; to: string }[];
  /** Entries that match several functions, so none of those is judged. */
  ambiguous: string[];
}

/** Like {@link preparePlan}, for the functions the plan says nothing about. */
export function prepareNew(analysis: Analysis, config: Config, plan: Plan): NewPreparation {
  const { resolved, lost, open, planned } = findUnplanned(analysis, plan);
  const key = (e: { file?: string; function: string }): string => (e.file ? `${e.file}#${e.function}` : e.function);
  return {
    ...prepare(analysis, config, open, planned),
    planned,
    moved: lost.flatMap((l) => (l.movedTo ? [{ from: key(l.entry.entry), to: l.movedTo.id }] : [])),
    ambiguous: resolved.lost.filter((l) => l.matches).map((l) => key(l.entry)),
  };
}

/**
 * What the LLM is told about functions it is not asked about: names and calls, no source.
 * Goes from the new functions in both directions, up to the nearest span.
 */
function decidedAround(analysis: Analysis, ids: string[], candidates: ReadonlySet<string>, planned: ReadonlySet<string>): object[] {
  const byId = new Map(analysis.functions.map((f) => [f.id, f]));
  const hasSpan = (f: FunctionInfo): boolean => planned.has(f.id) || f.instrumentation?.by === "manual";
  const found = new Map<string, FunctionInfo>();
  for (const next of [(f: FunctionInfo) => f.calledBy.map((c) => c.from), (f: FunctionInfo) => f.calls.map((c) => c.to)]) {
    const seen = new Set(ids);
    // Grows while it is walked, so the nearest come first.
    const queue = [...ids];
    for (const id of queue) {
      const f = byId.get(id);
      if (!f) continue;
      if (!candidates.has(id)) {
        found.set(id, f);
        if (hasSpan(f)) continue;
      }
      for (const n of next(f)) if (seen.size < seen.add(n).size) queue.push(n);
    }
  }
  const shown = new Map([...found].slice(0, MAX_DECIDED));
  return [...shown.values()].map((f) => {
    const calls = f.calls.map((c) => c.to).filter((c) => shown.has(c) || candidates.has(c));
    return { id: f.id, hasSpan: hasSpan(f), ...(calls.length && { calls }) };
  });
}

function prepare(analysis: Analysis, config: Config, candidates: FunctionInfo[], planned?: ReadonlySet<string>): Preparation {
  if (config.llm.provider === "static") {
    return { candidates, batches: [], cached: 0, characters: 0, inputHash: sha("static", ...candidates.map((f) => f.id + f.hash)) };
  }
  const groups: PlannerFunction[][] = [];
  let size = 0;
  for (const f of plannerInput(analysis, candidates)) {
    const n = JSON.stringify(f).length;
    const last = groups.at(-1);
    if (!last || last.length >= BATCH_FUNCTIONS || size + n > BATCH_CHARS) {
      groups.push([f]);
      size = n;
    } else {
      last.push(f);
      size += n;
    }
  }
  const { files: _, ...project } = analysis.project;
  const all = new Set(candidates.map((f) => f.id));
  const batches = groups.map((functions) => ({
    ids: functions.map((f) => f.id),
    message: userMessage({ project, functions, ...(planned && { decided: decidedAround(analysis, functions.map((f) => f.id), all, planned) }), language: config.llm.language, ...(config.llm.guidance && { guidance: config.llm.guidance }) }),
  }));
  return {
    candidates,
    batches,
    cached: batches.filter((b) => readCache(analysis.root, config, b.message)).length,
    characters: batches.reduce((n, b) => n + b.message.length, 0),
    inputHash: sha(PROMPT_VERSION, SYSTEM, ...batches.map((b) => b.message)),
  };
}

export interface PlanOptions {
  previous?: Plan;
  /** Ignore cached answers. */
  refresh?: boolean;
  /** Decisions made elsewhere. No provider is called. */
  answers?: Answer;
  /** Replaces the configured provider, e.g. in tests. */
  ask?: Ask;
  onProgress?: (done: number, total: number) => void;
}

export async function createPlan(analysis: Analysis, config: Config, prep: Preparation, opts: PlanOptions = {}): Promise<Plan> {
  const { decisions, generator } = await decideAll(analysis, config, prep, opts);
  return assemble(analysis, generator, prep, decisions, opts.previous);
}

export interface Extension {
  /** Entries added to the plan. */
  spans: PlanMove[];
  excluded: PlanMove[];
  /** The new plan file. */
  text: string;
}

/** Adds the functions of {@link prepareNew} to the text of a plan. Entries, comments and edits that are there stay as they are. */
export async function extendPlan(analysis: Analysis, config: Config, prep: NewPreparation, text: string, opts: Omit<PlanOptions, "previous"> = {}): Promise<Extension> {
  if (!prep.candidates.length) return { spans: [], excluded: [], text };
  const plan = parsePlan(text, "The plan");
  const { decisions } = await decideAll(analysis, config, prep, opts);
  // Every name in the plan is taken, also of entries that lost their function: `accept` may bring them back.
  const taken = new Map(plan.spans.map((s, i) => [`entry ${i}`, s.name ?? s.function]));
  const names = spanNames(prep.candidates.filter((f) => decisions.get(f.id)?.instrument), taken);
  const added = prep.candidates.map((f): PlanMove => {
    const d = decisions.get(f.id)!;
    return { to: d.instrument ? "spans" : "excluded", function: f.name, file: f.file, category: d.category, name: names.get(f.id) ?? f.name, reason: d.reason, baseline: baselineOf(f) };
  });
  const next = movePlanEntries(text, added);
  return {
    spans: added.filter((a) => a.to === "spans"),
    excluded: added.filter((a) => a.to === "excluded"),
    // A plan that was edited by hand still counts as edited.
    text: isEdited(plan) ? next : signPlan(next, "The plan"),
  };
}

async function decideAll(analysis: Analysis, config: Config, prep: Preparation, opts: PlanOptions): Promise<{ decisions: Map<string, Decision>; generator: Plan["generator"] }> {
  const decisions = new Map<string, Decision>();
  let generator: Plan["generator"] = {
    provider: config.llm.provider,
    ...(config.llm.provider !== "static" && { model: config.llm.model }),
    input: prep.inputHash,
    output: "",
  };
  if (opts.answers) {
    for (const d of opts.answers.decisions) decisions.set(d.id, d);
    const missing = prep.candidates.filter((f) => !decisions.has(f.id)).map((f) => f.id);
    if (missing.length) throw new RadiosondeError(`The answers leave out ${missing.length} function(s):\n  ${missing.slice(0, 20).join("\n  ")}`);
    generator = { provider: "answers", input: prep.inputHash, output: "" };
  } else if (config.llm.provider === "static" && !opts.ask) {
    for (const d of staticDecisions(analysis, prep.candidates, prep.planned)) decisions.set(d.id, d);
  } else {
    const ask = opts.ask ?? createProvider(config.llm);
    let done = 0;
    const queue = [...prep.batches];
    const worker = async (): Promise<void> => {
      for (let b = queue.shift(); b; b = queue.shift()) {
        for (const d of await decide(b, analysis.root, config, ask, !!opts.refresh)) decisions.set(d.id, d);
        opts.onProgress?.(++done, prep.batches.length);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  }
  return { decisions, generator };
}

const cacheFile = (config: Config, message: string): string =>
  `cache/llm-${sha(PROMPT_VERSION, SYSTEM, config.llm.provider, config.llm.model, config.llm.effort, message)}.json`;
const readCache = (root: string, config: Config, message: string): Decision[] | undefined => readJson(statePath(root, cacheFile(config, message)));

async function decide(batch: Preparation["batches"][number], root: string, config: Config, ask: Ask, refresh: boolean): Promise<Decision[]> {
  const hit = refresh ? undefined : readCache(root, config, batch.message);
  if (hit) return hit;
  const known = new Set(batch.ids);
  const got = new Map<string, Decision>();
  const collect = (ds: Decision[]): void => {
    // Ids the model made up are dropped here; missing ones are asked for again.
    for (const d of ds) if (known.has(d.id) && !got.has(d.id)) got.set(d.id, { ...d, reason: d.reason.replace(/\s+/g, " ").trim() });
  };
  collect((await ask(batch.message)).decisions);
  let missing = batch.ids.filter((id) => !got.has(id));
  if (missing.length) {
    collect((await ask(`${batch.message}\n\nReturn decisions only for these functions:\n${missing.join("\n")}`)).decisions);
    missing = batch.ids.filter((id) => !got.has(id));
  }
  if (missing.length) throw new RadiosondeError(`The model left out ${missing.length} function(s), e.g. ${missing[0]}. Run the command again.`);
  const result = batch.ids.map((id) => got.get(id)!);
  writeState(root, cacheFile(config, batch.message), JSON.stringify(result));
  return result;
}

const lockedIds = (analysis: Analysis, previous: Plan | undefined): Set<string> => {
  if (!previous) return new Set();
  const r = resolvePlan({ ...previous, spans: previous.spans.filter((s) => s.locked), excluded: previous.excluded.filter((s) => s.locked) }, analysis);
  return new Set([...r.spans.map((s) => s.fn.id), ...r.excluded]);
};

function assemble(analysis: Analysis, generator: Plan["generator"], prep: Preparation, decisions: Map<string, Decision>, previous: Plan | undefined): Plan {
  const locked = lockedIds(analysis, previous);
  const byKey = new Map(analysis.functions.map((f) => [`${f.file}#${f.name}`, f]));
  const keep = <T extends { file: string; function: string; locked?: boolean }>(items: T[] = []): T[] =>
    items.filter((i) => i.locked && (!i.file || locked.has(byKey.get(`${i.file}#${i.function}`)?.id ?? "")));
  // A locked entry was not judged again, so it keeps what it was judged by.
  const spans = keep(previous?.spans).map((s) => {
    const f = byKey.get(`${s.file}#${s.function}`);
    return s.baseline || !f ? s : { ...s, baseline: baselineOf(f) };
  });
  const excluded = keep(previous?.excluded);

  const before = new Map(previous ? resolvePlan(previous, analysis).spans.map((s) => [s.fn.id, s.spanName]) : []);
  const names = spanNames(prep.candidates.filter((f) => decisions.get(f.id)?.instrument), before);
  for (const f of prep.candidates) {
    const d = decisions.get(f.id);
    if (!d) continue;
    const entry = { function: f.name, file: f.file, category: d.category, reason: d.reason };
    if (!d.instrument) excluded.push(entry);
    else {
      const name = names.get(f.id)!;
      spans.push({ function: f.name, file: f.file, ...(name !== f.name && { name }), category: d.category, reason: d.reason, baseline: baselineOf(f) });
    }
  }
  const order = (a: { file: string; function: string }, b: { file: string; function: string }): number => a.file.localeCompare(b.file) || a.function.localeCompare(b.function);
  spans.sort(order);
  excluded.sort(order);
  const plan: Plan = { version: 1, generator, spans, excluded };
  plan.generator.output = planHash(plan);
  return plan;
}
