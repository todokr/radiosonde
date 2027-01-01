import type { Analysis, FunctionInfo } from "../types.js";
import type { Decision } from "./prompt.js";

/** Plans from structure and names alone. Coarser than the LLM, but free, offline and deterministic. */
export function staticDecisions(analysis: Analysis, functions: FunctionInfo[]): Decision[] {
  const byId = new Map(analysis.functions.map((f) => [f.id, f]));
  const chosen = new Map<string, Decision>();
  const delegates = (f: FunctionInfo): FunctionInfo | undefined =>
    f.lines <= 5 && f.complexity === 1 && f.calls.length === 1 && !f.externals.length ? byId.get(f.calls[0]!.to) : undefined;

  for (const f of functions) {
    const loop = f.calledBy.some((c) => c.inLoop);
    const [instrument, reason] = ((): [boolean, string] => {
      switch (f.staticCategory) {
        case "entry_point":
          return f.calls.length || f.externals.length || f.async ? [true, f.routes[0] ? `Handles ${f.routes[0]}` : "Entry point"] : [false, "Trivial handler"];
        case "external_interaction":
          return f.async ? [true, `Boundary to ${f.externals.filter((e) => e !== "builtin").slice(0, 2).join(", ") || "an external system"}`] : [false, "Synchronous setup code"];
        case "business_operation":
          return [true, "Coordinates several steps"];
        case "domain_logic":
          return f.complexity >= 8 && !loop ? [true, "Complex business rule"] : [false, loop ? "Called in a loop" : "Fast synchronous logic"];
        default:
          return [false, "Utility function"];
      }
    })();
    chosen.set(f.id, { id: f.id, category: f.staticCategory, instrument, reason });
  }
  // A one-line delegate next to its instrumented target says nothing new.
  for (const f of functions) {
    const d = chosen.get(f.id)!;
    const target = delegates(f);
    if (d.instrument && d.category !== "entry_point" && target && chosen.get(target.id)?.instrument)
      chosen.set(f.id, { ...d, instrument: false, reason: `Only delegates to ${target.name}` });
  }
  return [...chosen.values()];
}
