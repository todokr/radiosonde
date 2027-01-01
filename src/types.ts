export const CATEGORIES = [
  "entry_point",
  "business_operation",
  "external_interaction",
  "domain_logic",
  "utility",
] as const;
export type Category = (typeof CATEGORIES)[number];

export type FunctionKind = "function" | "function_expression" | "arrow" | "method" | "route_handler";

/**
 * How sure we are that an edge exists.
 * - resolved: the type checker resolved the callee to this exact declaration.
 * - inferred: the callee is an interface/abstract member; this is one of its implementations.
 * - callback: the function is passed as a value. The receiver probably calls it.
 */
export type EdgeConfidence = "resolved" | "inferred" | "callback";

export interface CallEdge {
  to: string;
  confidence: EdgeConfidence;
  inLoop: boolean;
}

export interface Position {
  line: number;
  column: number;
  offset: number;
}

export interface FunctionInfo {
  /** `<file>#<qualified name>`, unique in the project. */
  id: string;
  file: string;
  /** Qualified name, e.g. `OrderService.chargePayment`. */
  name: string;
  className?: string;
  kind: FunctionKind;
  async: boolean;
  exported: boolean;
  start: Position;
  end: Position;
  params: { name: string; type?: string }[];
  lines: number;
  /** Number of tokens, ignoring formatting and any Radiosonde wrapper. */
  tokens: number;
  /** Cyclomatic complexity. */
  complexity: number;
  /** A condition near the top returns before any work is awaited, so many calls may do nothing. */
  returnsEarly: boolean;
  /** Number of `await`s, without nested functions. */
  awaits: number;
  decorators: string[];
  /** Routes the function is registered for, e.g. `POST /orders`. */
  routes: string[];
  calls: CallEdge[];
  calledBy: { from: string; confidence: EdgeConfidence; inLoop: boolean }[];
  /** External packages or IO builtins called directly, e.g. `pg`, `node:fs`, `fetch`. */
  externals: string[];
  /** Callee expressions that static analysis could not resolve. */
  unresolvedCalls: string[];
  /** Category suggested by naming and structure alone. */
  staticCategory: Category;
  /** Hash of the tokens, ignoring formatting and any Radiosonde wrapper. */
  hash: string;
  /** Set when Radiosonde cannot wrap this function safely. */
  unsupported?: string;
  instrumentation?: { by: "radiosonde"; spanName: string } | { by: "manual" };
}

export interface Analysis {
  version: 1;
  root: string;
  project: { name: string; framework: string[]; files: number; moduleType: "esm" | "cjs" };
  functions: FunctionInfo[];
}

/** What a function looked like when its plan entry was decided. `radiosonde check` compares it with the code. */
export interface Baseline {
  tokens: number;
  complexity: number;
  /** Names of the project's functions it calls. */
  calls: string[];
  externals: string[];
}

export interface PlanSpan {
  function: string;
  file: string;
  /** Span name. Defaults to `function`. */
  name?: string;
  category: Category;
  reason: string;
  /** Kept as is when the plan is regenerated. */
  locked?: boolean;
  baseline?: Baseline;
}

export interface PlanExclusion {
  function: string;
  file: string;
  category: Category;
  reason: string;
  locked?: boolean;
  /** Left over when an entry was moved here from `spans`. Not used. */
  baseline?: Baseline;
}

export interface Plan {
  version: 1;
  generator: {
    provider: string;
    model?: string;
    /** Hash of the input given to the planner. Same hash and model: the cached answer is reused. */
    input: string;
    /** Hash of spans + excluded as generated, used to detect manual edits. */
    output: string;
  };
  spans: PlanSpan[];
  excluded: PlanExclusion[];
}

/**
 * What `radiosonde check` looks for.
 * - new: a function that probably deserves a span, and that the plan does not know.
 * - changed: a planned function that is no longer what it was when it was chosen.
 * - lost: a planned span whose function was renamed, moved or deleted.
 */
export const FINDINGS = ["new", "changed", "lost"] as const;
export type FindingKind = (typeof FINDINGS)[number];

/** An error whose message is meant for the user; the CLI prints it without a stack trace. */
export class RadiosondeError extends Error {
  override name = "RadiosondeError";
}
