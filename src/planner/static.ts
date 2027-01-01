import { IO_PACKAGES } from "../analyzer/classify.js";
import type { Analysis, FunctionInfo } from "../types.js";
import { recursiveFunctions } from "./input.js";
import type { Decision } from "./prompt.js";

/**
 * Plans from structure and names alone. Coarser than the LLM, but free, offline and deterministic.
 * `planned` holds functions outside `functions` that already have a span.
 */
export function staticDecisions(analysis: Analysis, functions: FunctionInfo[], planned: ReadonlySet<string> = new Set()): Decision[] {
  const byId = new Map(analysis.functions.map((f) => [f.id, f]));
  const chosen = new Map<string, Decision>();
  /** The one function that does all the work of `f`. */
  const delegates = (f: FunctionInfo): FunctionInfo | undefined => {
    const calls = f.calls.filter((c) => c.confidence !== "callback");
    // What is awaited takes the time. Mapping or validating around it does not count.
    const waits = calls.filter((c) => byId.get(c.to)?.async || byId.get(c.to)?.staticCategory === "external_interaction");
    const one = f.async && f.awaits <= 1 && waits.length === 1 && f.complexity <= 4 && !f.externals.some((e) => IO_PACKAGES.test(e));
    const simple = f.calls.length === 1 && calls.length === 1 && f.complexity <= 2 && !f.externals.length && !f.unresolvedCalls.length;
    const only = one ? waits[0]! : simple ? calls[0]! : undefined;
    return only && !only.inLoop ? byId.get(only.to) : undefined;
  };

  const recursive = recursiveFunctions(analysis);
  for (const f of functions) {
    const loop = f.calledBy.some((c) => c.inLoop);
    const [instrument, reason] = ((): [boolean, string] => {
      switch (f.staticCategory) {
        case "entry_point":
          return f.calls.length || f.externals.length || f.async ? [true, f.routes[0] ? `Handles ${f.routes[0]}` : "Entry point"] : [false, "Trivial handler"];
        case "external_interaction":
          return f.async ? [true, `Boundary to ${f.externals.filter((e) => e !== "builtin").slice(0, 2).join(", ") || "an external system"}`] : [false, "Synchronous setup code"];
        case "business_operation":
          return recursive.has(f.id) ? [false, "Recursive, so every level would add a span"] : [true, "Coordinates several steps"];
        case "domain_logic":
          if (recursive.has(f.id)) return [false, "Recursive, so every level would add a span"];
          return f.complexity >= 8 && !loop ? [true, "Complex business rule"] : [false, loop ? "Called in a loop" : "Fast synchronous logic"];
        default:
          return [false, "Utility function"];
      }
    })();
    chosen.set(f.id, { id: f.id, category: f.staticCategory, instrument, reason });
  }
  // Judge by the first round of decisions, so that the order of the functions does not matter.
  const spans = new Set([...planned, ...[...chosen.values()].filter((d) => d.instrument).map((d) => d.id)]);
  for (const f of functions) {
    const d = chosen.get(f.id)!;
    if (!d.instrument) continue;
    const drop = (reason: string): unknown => chosen.set(f.id, { ...d, instrument: false, reason });
    const has = (g: FunctionInfo | undefined): g is FunctionInfo => !!g && g !== f && spans.has(g.id) && !g.calls.some((c) => c.to === f.id);
    // Two spans that cover the same time say one thing twice.
    const target = delegates(f);
    if (has(target)) {
      drop(`Only delegates to ${target.name}`);
      continue;
    }
    const caller = f.calledBy.length === 1 && planned.has(f.calledBy[0]!.from) ? byId.get(f.calledBy[0]!.from) : undefined;
    if (caller && delegates(caller) === f) {
      drop(`Covered by ${caller.name}, which only delegates to it`);
      continue;
    }
    // Most calls would leave an empty span, while the function that does the work has its own.
    const worker = f.returnsEarly && d.category !== "entry_point" && f.calls.length <= 2 && !f.externals.length ? f.calls.map((c) => byId.get(c.to)).find(has) : undefined;
    if (worker) drop(`May return at once; ${worker.name} does the work`);
  }
  return [...chosen.values()];
}
