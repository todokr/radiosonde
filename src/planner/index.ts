import type { Config } from "../config.js";
import { baselineOf, planHash, resolvePlan, spanNames } from "../plan.js";
import { RadiosondeError, type Analysis, type FunctionInfo, type Plan } from "../types.js";
import { readJson, sha, statePath, writeState } from "../util.js";
import { isCandidate, plannerInput, type PlannerFunction } from "./input.js";
import { PROMPT_VERSION, SYSTEM, userMessage, type Answer, type Decision } from "./prompt.js";
import { createProvider, type Ask } from "./providers.js";
import { staticDecisions } from "./static.js";

const BATCH_FUNCTIONS = 60;
const BATCH_CHARS = 120_000;
const CONCURRENCY = 4;

export interface Preparation {
  candidates: FunctionInfo[];
  /** One message per request to the LLM. Empty for the static provider. */
  batches: { ids: string[]; message: string }[];
  /** Batches answered before for the same input, model and settings. */
  cached: number;
  characters: number;
  inputHash: string;
}

/** Builds the exact input, without sending anything. */
export function preparePlan(analysis: Analysis, config: Config, previous?: Plan): Preparation {
  const locked = lockedIds(analysis, previous);
  const candidates = analysis.functions.filter((f) => isCandidate(f) && !locked.has(f.id));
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
  const batches = groups.map((functions) => ({
    ids: functions.map((f) => f.id),
    message: userMessage({ project, functions, language: config.llm.language, ...(config.llm.guidance && { guidance: config.llm.guidance }) }),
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
    for (const d of staticDecisions(analysis, prep.candidates)) decisions.set(d.id, d);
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
  return assemble(analysis, generator, prep, decisions, opts.previous);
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
