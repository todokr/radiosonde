import fs from "node:fs";
import path from "node:path";
import { functionNodes, parse } from "../analyzer/wrapper.js";
import { unwrapFunctions } from "../transformer/edit.js";
import type { Analysis, FunctionInfo } from "../types.js";

/** What the planner is told about one function. */
export interface PlannerFunction {
  id: string;
  signature: string;
  lines: number;
  complexity: number;
  staticCategory: string;
  /** A condition near the top may return before any work is done. */
  returnsEarly?: true;
  routes?: string[];
  decorators?: string[];
  externals?: string[];
  calls?: string[];
  calledBy?: string[];
  /** Calls static analysis could not resolve. */
  unresolvedCalls?: string[];
  calledInLoop?: true;
  /** Calls itself, directly or through others. */
  recursive?: true;
  source?: string;
}

const MAX_SOURCE_CHARS = 4000;

/** Values that look like credentials. Names stay, so that the code still reads the same. */
const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<redacted>"],
  [/\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9_-]{16,}/g, "<redacted>"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<redacted>"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_\w{20,}/g, "<redacted>"],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, "<redacted>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "<redacted>"],
  [/(:\/\/[^\s:/@"'`]+:)[^\s@"'`]+@/g, "$1<redacted>@"],
  [/((?:password|passwd|secret|token|api_?key|credential)\w*["']?\s*[:=]\s*)(["'`])(?:(?!\2)[^\\\n]|\\.){4,}\2/gi, "$1$2<redacted>$2"],
  [/(["'`])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}\1/g, "$1<redacted>$1"],
];

export const redact = (source: string): string => SECRETS.reduce((s, [re, to]) => s.replace(re, to), source);

/** Functions that can be instrumented and have no span yet. Everything else is excluded without asking. */
export const isCandidate = (f: FunctionInfo): boolean => !f.unsupported && f.instrumentation?.by !== "manual";

/** Too small to judge by its body: a few lines, no branches, no calls. Its signature is enough. */
const isTrivial = (f: FunctionInfo): boolean => f.lines <= 5 && f.complexity === 1 && !f.calls.length && !f.externals.length && !f.unresolvedCalls.length && !f.routes.length;

/** Functions that can reach themselves. Callbacks do not count: whether they run is a guess. */
export function recursiveFunctions(analysis: Analysis): Set<string> {
  const calls = new Map(analysis.functions.map((f) => [f.id, f.calls.filter((c) => c.confidence !== "callback").map((c) => c.to)]));
  const reaches = (id: string): boolean => {
    const seen = new Set<string>();
    const queue = [...(calls.get(id) ?? [])];
    for (let n = queue.pop(); n !== undefined; n = queue.pop()) {
      if (n === id) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      queue.push(...(calls.get(n) ?? []));
    }
    return false;
  };
  return new Set([...calls.keys()].filter(reaches));
}

export function plannerInput(analysis: Analysis, functions: FunctionInfo[]): PlannerFunction[] {
  // Sources are read without Radiosonde's own wrappers, so planning again after `apply` sees the same input.
  const sources = new Map<string, Map<number, string>>();
  const source = (f: FunctionInfo): string => {
    let bySpot = sources.get(f.file);
    if (!bySpot) {
      const before = parse(f.file, fs.readFileSync(path.join(analysis.root, f.file), "utf8"));
      const nodes = functionNodes(before);
      const after = parse(f.file, unwrapFunctions(before, nodes));
      const clean = functionNodes(after);
      bySpot = new Map(nodes.map((n, i) => [n.getStart(before), clean[i]!.getText(after)]));
      sources.set(f.file, bySpot);
    }
    const redacted = redact(bySpot.get(f.start.offset) ?? "");
    return redacted.length > MAX_SOURCE_CHARS ? `${redacted.slice(0, MAX_SOURCE_CHARS)}\n/* ${redacted.length - MAX_SOURCE_CHARS} more characters */` : redacted;
  };
  const list = <T>(key: string, items: T[]): object => (items.length ? { [key]: items } : {});
  const edge = (id: string, confidence: string): string => (confidence === "resolved" ? id : `${id} (${confidence})`);
  const recursive = recursiveFunctions(analysis);
  return functions.map((f) => ({
    id: f.id,
    signature: `${f.async ? "async " : ""}${f.name}(${f.params.map((p) => (p.type ? `${p.name}: ${p.type}` : p.name)).join(", ")})`.replace(/\s+/g, " ").slice(0, 400),
    lines: f.lines,
    complexity: f.complexity,
    staticCategory: f.staticCategory,
    ...(f.returnsEarly && { returnsEarly: true as const }),
    ...list("routes", f.routes),
    ...list("decorators", f.decorators),
    ...list("externals", f.externals),
    ...list("calls", f.calls.map((c) => edge(c.to, c.confidence))),
    ...list("calledBy", f.calledBy.map((c) => edge(c.from, c.confidence))),
    ...list("unresolvedCalls", f.unresolvedCalls.slice(0, 10)),
    ...(f.calledBy.some((c) => c.inLoop) && { calledInLoop: true as const }),
    ...(recursive.has(f.id) && { recursive: true as const }),
    ...(!isTrivial(f) && { source: source(f) }),
  }));
}
