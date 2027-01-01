import path from "node:path";
import { z } from "zod";
import { readJson } from "./util.js";
import { FINDINGS, RadiosondeError } from "./types.js";

const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  /** tsconfig to load, relative to the project root. */
  tsconfig: z.string().optional(),
  /** Globs (relative to the root) that limit which files are analyzed. */
  include: z.array(z.string()).optional(),
  exclude: z.array(z.string()).default([]),
  plan: z.string().default("radiosonde.plan.yaml"),
  llm: z
    .strictObject({
      provider: z.enum(["anthropic", "claude-cli", "static"]).default("anthropic"),
      model: z.string().default("claude-opus-5-6"),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
      /** Set to true to allow sending code without an interactive prompt. */
      allowSendingCode: z.boolean().default(false),
      /** Language of the reasons in the plan. */
      language: z.string().default("English"),
      /** Extra guidance for the planner, e.g. domain vocabulary or what matters to the team. */
      guidance: z.string().optional(),
    })
    .prefault({}),
  runtime: z
    .strictObject({
      /** Where the generated helper is written. Default: `radiosonde-runtime` in the source root. */
      file: z.string().optional(),
      /** How files import the helper, e.g. `~/radiosonde-runtime`. Default: the style the project uses. */
      importPath: z.string().optional(),
      /** Record exception messages and stacks on spans. They can contain argument values. */
      recordExceptionDetails: z.boolean().default(false),
    })
    .prefault({}),
  apply: z
    .strictObject({
      /**
       * `auto` picks the form with the smallest diff. `body` always wraps the body, which keeps
       * every declaration as it is, for projects whose linter checks their order.
       */
      wrap: z.enum(["auto", "body"]).default("auto"),
      /** Formatter to run on the changed files, e.g. `npx prettier --write`. The file names are appended. */
      formatCommand: z.string().optional(),
      /** The project's own type check, e.g. `npx tsc --noEmit`. Changes are undone if it breaks. */
      checkCommand: z.string().optional(),
    })
    .prefault({}),
  check: z
    .strictObject({
      /** Findings that make `radiosonde check` exit with 1. None by default: it only reports. */
      failOn: z.array(z.enum(FINDINGS)).default([]),
    })
    .prefault({}),
  verify: z
    .strictObject({
      /** Command that exercises the application, e.g. `npm run test:e2e`. */
      command: z.string().optional(),
      /** Server to start first and stop afterwards, e.g. `npm start`. Needs `readyUrl`. */
      start: z.string().optional(),
      /** The server is ready once this URL answers. */
      readyUrl: z.url().optional(),
      timeoutSeconds: z.number().positive().default(120),
    })
    .prefault({}),
});
export type Config = z.infer<typeof ConfigSchema>;

export const CONFIG_FILE = "radiosonde.config.json";

export function loadConfig(root: string): Config {
  let raw: unknown;
  try {
    raw = readJson(path.join(root, CONFIG_FILE)) ?? {};
  } catch (e) {
    throw new RadiosondeError(`${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) throw new RadiosondeError(`${CONFIG_FILE} is invalid:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
