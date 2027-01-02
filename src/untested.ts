import { resolvePlan } from "./plan.js";
import type { Analysis, FunctionInfo, Plan } from "./types.js";
import { tally } from "./util.js";
import type { RecordedSpan } from "./verifier/records.js";

interface Finding {
  /** Function id. */
  function: string;
  file: string;
  line: number;
  spanName: string;
  /** Traces of real use that ran the function. */
  traces: number;
  calls: number;
  /** Calls that failed by themselves, not because of a function below them that has a span. */
  failures: number;
  /** Requests or outermost spans that led here, most frequent first. */
  via: string[];
}

export interface UntestedReport {
  usage: { traces: number; functions: number };
  tests: { traces: number; functions: number };
  /** Ran in real use, never in the tests. Most used first. */
  untested: (Finding & {
    /** The usual caller, when the tests do not run that either. A test of the caller probably reaches both. */
    under?: string;
    /** Callers in real use that the tests do run. They lack the case that leads here. */
    testedCallers: string[];
  })[];
  /** Ran in the tests, but failed by itself only in real use. Most failures first. */
  untestedFailures: Finding[];
  /** Used and not seen in the tests, but the source has no span there, so the tests could not show it. */
  notInstrumented: string[];
  /** Span names of several functions. They are left out. */
  ambiguous: string[];
  /** Radiosonde span names in the traces of real use that the plan does not have. They are left out. */
  unknown: string[];
}

interface Seen {
  calls: number;
  failures: number;
  traces: Set<string>;
  /** Names of the nearest Radiosonde span above each call. */
  callers: string[];
  via: string[];
}

/** What ran, by span name. */
function observe(spans: RecordedSpan[]): Map<string, Seen> {
  const key = (s: RecordedSpan, id: string): string => `${s.trace}/${id}`;
  const all = new Map(spans.map((s) => [key(s, s.span), s]));
  const above = (s: RecordedSpan): RecordedSpan[] => {
    const path = new Set<RecordedSpan>([s]);
    for (let p = s.parent && all.get(key(s, s.parent)); p && !path.has(p); p = p.parent && all.get(key(p, p.parent))) path.add(p);
    return [...path].slice(1);
  };
  const ours = spans.filter((s) => s.scope === "radiosonde").map((s) => {
    const path = above(s);
    return { s, path, caller: path.find((p) => p.scope === "radiosonde") };
  });
  const passedOn = new Set(ours.flatMap(({ s, caller }) => (s.error && caller ? [caller] : [])));
  const seen = new Map<string, Seen>();
  for (const { s, path, caller } of ours) {
    let e = seen.get(s.name);
    if (!e) seen.set(s.name, (e = { calls: 0, failures: 0, traces: new Set(), callers: [], via: [] }));
    e.calls++;
    e.traces.add(s.trace);
    if (s.error && !passedOn.has(s)) e.failures++;
    if (caller && caller.name !== s.name) e.callers.push(caller.name);
    const start = path.find((p) => p.server) ?? path.findLast((p) => p.scope === "radiosonde");
    if (start && start.name !== s.name) e.via.push(start.name);
  }
  return seen;
}

const byCount = (names: string[]): string[] => [...tally(names)].sort((a, b) => b[1] - a[1]).map(([n]) => n);

/** Finds the planned functions that real use reaches and the tests do not. */
export function untested(usage: RecordedSpan[], tests: RecordedSpan[], analysis: Analysis, plan: Plan): UntestedReport {
  const owners = new Map<string, FunctionInfo[]>();
  for (const { fn, spanName } of resolvePlan(plan, analysis).spans) owners.set(spanName, [...(owners.get(spanName) ?? []), fn]);
  const used = observe(usage);
  const tested = observe(tests);
  const names = [...used.keys()].sort();
  const known = names.filter((n) => owners.get(n)?.length === 1);
  // Without any span in the source, the traces come from a build that was instrumented elsewhere.
  const applied = [...owners.values()].flat().some((f) => f.instrumentation?.by === "radiosonde");
  const hidden = (name: string): boolean => applied && !tested.has(name) && !owners.get(name)![0]!.instrumentation;

  const finding = (name: string): Finding => {
    const fn = owners.get(name)![0]!;
    const u = used.get(name)!;
    return { function: fn.id, file: fn.file, line: fn.start.line, spanName: name, traces: u.traces.size, calls: u.calls, failures: u.failures, via: byCount(u.via) };
  };
  const missing = known.filter((n) => !tested.has(n) && !hidden(n));
  const isMissing = new Set(missing);
  const under = new Map<string, string>();
  for (const name of missing) {
    const [usual] = byCount(used.get(name)!.callers);
    if (!usual || !isMissing.has(usual)) continue;
    let top: string | undefined = usual;
    while (top && top !== name) top = under.get(top);
    if (!top) under.set(name, usual);
  }
  return {
    usage: { traces: new Set(usage.map((s) => s.trace)).size, functions: known.length },
    tests: { traces: new Set(tests.map((s) => s.trace)).size, functions: known.filter((n) => tested.has(n)).length },
    untested: missing
      .map((name) => ({ ...finding(name), ...(under.has(name) && { under: under.get(name)! }), testedCallers: byCount(used.get(name)!.callers).filter((c) => tested.has(c)) }))
      .sort((a, b) => b.traces - a.traces || b.calls - a.calls),
    untestedFailures: known
      .filter((n) => tested.has(n) && used.get(n)!.failures && !tested.get(n)!.failures)
      .map(finding)
      .sort((a, b) => b.failures - a.failures),
    notInstrumented: known.filter(hidden).map((n) => owners.get(n)![0]!.id),
    ambiguous: names.filter((n) => (owners.get(n)?.length ?? 0) > 1),
    unknown: names.filter((n) => !owners.has(n)),
  };
}
