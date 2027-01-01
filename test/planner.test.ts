import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyze } from "../src/analyzer/index.js";
import { loadConfig } from "../src/config.js";
import { isEdited, readPlan, resolvePlan, writePlan } from "../src/plan.js";
import { createPlan, preparePlan } from "../src/planner/index.js";
import { redact } from "../src/planner/input.js";
import type { Decision } from "../src/planner/prompt.js";
import type { Plan } from "../src/types.js";
import { analysisOf, apply, project, TSCONFIG, write } from "./helpers.js";

const SOURCE = `export async function checkout(id: string) { const key = "sk_live_0123456789abcdefghij"; await charge(id + key); return fmt(id); }
async function charge(id: string) { return fetch("https://user:hunter2@pay.example/" + id); }
const fmt = (s: string) => s.trim();
export function* gen() { yield 1; }
`;
const setup = (config = "{}") => {
  const root = project({ "tsconfig.json": TSCONFIG, "src/a.ts": SOURCE, "radiosonde.config.json": config });
  return { root, config: loadConfig(root), analysis: analysisOf(root) };
};
const answer = (message: string, pick: (id: string) => boolean): { decisions: Decision[] } => ({
  decisions: [...message.matchAll(/^\{"id":"([^"]+)"/gm)].map((m) => ({ id: m[1]!, category: "utility", instrument: pick(m[1]!), reason: "because" })),
});
const isMain = (id: string): boolean => /checkout|charge/.test(id);

describe("input to the LLM", () => {
  const { config, analysis } = setup();
  const message = preparePlan(analysis, config).batches[0]!.message;
  it("redacts values that look like credentials", () => {
    expect(message).not.toMatch(/sk_live|hunter2/);
    expect(message).toContain("user:<redacted>@pay.example");
    expect(redact('const password = "s3cret-value"; const title = "hello world";')).toBe('const password = "<redacted>"; const title = "hello world";');
  });
  it("leaves out functions that cannot be instrumented and the source of trivial ones", () => {
    expect(message).not.toContain("#gen");
    expect(message.split("\n").find((l) => l.includes('#fmt"'))).toBeDefined();
  });
  it("is the same before and after apply, so a second plan hits the cache", () => {
    const { root, config, analysis } = setup();
    const before = preparePlan(analysis, config).batches;
    apply(root, ["checkout", "charge"]);
    expect(preparePlan(analysisOf(root), config).batches).toEqual(before);
  });
});

describe("plan", () => {
  it("builds a plan from the answers, drops invented ids, asks again for missing ones and caches", async () => {
    const { root, config, analysis } = setup();
    const prep = preparePlan(analysis, config);
    let calls = 0;
    const ask = async (m: string) => {
      const all = answer(m, isMain).decisions;
      return { decisions: ++calls === 1 ? [all[0]!, { ...all[0]!, id: "src/a.ts#invented" }] : all };
    };
    const plan = await createPlan(analysis, config, prep, { ask });
    expect(calls).toBe(2);
    expect(plan.spans.map((s) => s.function)).toEqual(["charge", "checkout"]);
    expect(plan.excluded.map((s) => s.function)).toEqual(["fmt"]);
    await createPlan(analysis, config, preparePlan(analysis, config), { ask });
    expect(calls).toBe(2);

    const file = `${root}/plan.yaml`;
    writePlan(file, plan);
    expect(readPlan(file)).toEqual(plan);
    expect(isEdited(plan)).toBe(false);
  });
  it("fails when the model keeps leaving functions out", async () => {
    const { config, analysis } = setup();
    await expect(createPlan(analysis, config, preparePlan(analysis, config), { ask: async () => ({ decisions: [] }) })).rejects.toThrow(/left out 3/);
  });
  it("keeps locked entries and does not ask about them", async () => {
    const { config, analysis } = setup();
    const previous = {
      version: 1,
      generator: { provider: "x", input: "", output: "" },
      spans: [{ function: "fmt", file: "src/a.ts", name: "custom", category: "utility", reason: "mine", locked: true }],
      excluded: [{ function: "charge", file: "src/a.ts", category: "utility", reason: "stale" }],
    } as Plan;
    const prep = preparePlan(analysis, config, previous);
    expect(prep.candidates.map((f) => f.name)).toEqual(["checkout", "charge"]);
    const plan = await createPlan(analysis, config, prep, { previous, ask: async (m) => answer(m, isMain) });
    expect(plan.spans.map((s) => s.name ?? s.function)).toEqual(["a.charge", "a.checkout", "custom"]);
    expect(isEdited({ ...plan, spans: plan.spans.slice(1) })).toBe(true);
  });
  it("plans without an LLM", async () => {
    const { config, analysis } = setup('{"llm":{"provider":"static"}}');
    const plan = await createPlan(analysis, config, preparePlan(analysis, config));
    // `checkout` only waits for `charge`.
    expect(plan.spans.map((s) => s.function)).toEqual(["charge"]);
  });
  it("drops spans that would repeat another one or stay empty", async () => {
    const root = project({
      "tsconfig.json": TSCONFIG,
      "radiosonde.config.json": '{"llm":{"provider":"static"}}',
      "src/order.service.ts": `import { save, cached } from "./order.repository.js";
export async function place(id: string) { await save(id); await cached(id); return cached(id); }
export async function refresh(id: string, on: boolean) {
  if (!on) return undefined;
  const r = await cached(id);
  return r;
}
`,
      "src/order.repository.ts": "export async function save(id: string) { return fetch(id); }\nexport async function cached(id: string) { return fetch(id); }\n",
      "src/order.handler.ts": `import { place } from "./order.service.js";
export async function handle(req: { id: string }) {
  const id = req.id;
  const r = await place(id);
  return { r };
}
`,
      // The service only maps what the repository returns.
      "src/flag.repository.ts": "export async function listFlags() { return (await fetch('/f')).json() as Promise<string[]>; }\n",
      "src/flag.service.ts": `import { listFlags } from "./flag.repository.js";
const toFlag = (s: string) => ({ s });
export async function flags() { const rows = await listFlags(); return rows.map(toFlag).filter((f) => f.s); }
`,
    });
    const config = loadConfig(root);
    const analysis = analysisOf(root);
    const plan = await createPlan(analysis, config, preparePlan(analysis, config));
    expect(plan.spans.map((s) => s.function)).toEqual(["listFlags", "cached", "save", "place"]);
    expect(plan.excluded.map((s) => s.reason)).toEqual(["Only delegates to listFlags", "Utility function", "Only delegates to place", "Only delegates to cached"]);
    expect(analysis.functions.filter((f) => f.returnsEarly).map((f) => f.name)).toEqual(["refresh"]);
  });
  it("knows recursive functions and functions that run once per item", async () => {
    const root = project({
      "tsconfig.json": TSCONFIG,
      "radiosonde.config.json": '{"llm":{"provider":"static"}}',
      "src/job.service.ts": `export async function visit(n: number): Promise<void> { await save(n); await log(n); if (n) await next(n); }
async function next(n: number): Promise<void> { await save(n); await log(n); await visit(n - 1); }
export async function start(ids: number[]) { await Promise.all(ids.map(save)); await visit(3); }
async function save(n: number) { await fetch("/" + n); }
async function log(n: number) { await fetch("/log" + n); }
`,
    });
    const config = loadConfig(root);
    const analysis = analysisOf(root);
    const plan = await createPlan(analysis, config, preparePlan(analysis, config));
    expect(plan.spans.map((s) => s.function)).toEqual(["log", "save", "start"]);
    expect(analysis.functions.find((f) => f.name === "save")!.calledBy).toContainEqual({ from: "src/job.service.ts#start", confidence: "callback", inLoop: true });
    config.llm.provider = "anthropic";
    expect(preparePlan(analysis, config).batches[0]!.message.match(/"recursive":true/g)).toHaveLength(2);
  });
  it("keeps the names an earlier plan gave out", async () => {
    const { config, analysis } = setup();
    const previous = { version: 1, generator: { provider: "x", input: "", output: "" }, spans: [{ function: "charge", file: "src/a.ts", name: "pay", category: "utility", reason: "" }], excluded: [] } as Plan;
    const plan = await createPlan(analysis, config, preparePlan(analysis, config, previous), { previous, ask: async (m) => answer(m, isMain) });
    expect(plan.spans.map((s) => s.name)).toEqual(["pay", "a.checkout"]);
  });
  it("reports entries that match nothing or too much", () => {
    const root = project({ "tsconfig.json": TSCONFIG, "src/a.ts": "export const f = () => 1;\n", "src/b.ts": "export const f = () => 1;\n" });
    const entry = (fn: string) => ({ function: fn, category: "utility", reason: "" });
    const r = resolvePlan({ version: 1, generator: { provider: "", input: "", output: "" }, spans: [entry("f"), entry("gone")], excluded: [] } as unknown as Plan, analysisOf(root));
    expect(r.problems).toEqual(["f matches 2 functions; add `file` to the plan entry", "gone no longer exists"]);
  });
  it("rejects unknown keys in the config", () => {
    const { root } = setup();
    write(root, "radiosonde.config.json", '{"lmm":{}}');
    expect(() => loadConfig(root)).toThrow(/lmm/);
  });
});

describe("Anthropic provider", () => {
  let requests: { headers: http.IncomingHttpHeaders; body: Record<string, any> }[] = [];
  let stop = "end_turn";
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const body = JSON.parse(raw);
      requests.push({ headers: req.headers, body });
      const text = JSON.stringify(answer(body.messages[0].content, isMain));
      const events = [
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    });
  });
  const env = { ...process.env };
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    process.env["ANTHROPIC_BASE_URL"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env["ANTHROPIC_API_KEY"] = "test";
  });
  afterAll(() => {
    process.env = env;
    server.close();
  });

  it("requests structured output and reads the streamed answer", async () => {
    const { config, analysis } = setup();
    const plan = await createPlan(analysis, config, preparePlan(analysis, config));
    expect(plan.spans).toHaveLength(2);
    expect(plan.generator).toMatchObject({ provider: "anthropic", model: "claude-opus-5-6" });
    expect(requests[0]!.body).toMatchObject({ model: "claude-opus-5-6", stream: true, fallbacks: "default", output_config: { effort: "medium", format: { type: "json_schema", schema: { additionalProperties: false } } } });
    expect(requests[0]!.body["betas"]).toBeUndefined();
    expect(requests[0]!.headers["anthropic-beta"]).toContain("server-side-fallback");
  });
  it("does not use an answer that was refused or cut off", async () => {
    requests = [];
    stop = "refusal";
    const { config, analysis, root } = setup();
    await expect(createPlan(analysis, config, preparePlan(analysis, config))).rejects.toThrow(/refusal/);
    expect(preparePlan(analyze(root, config).analysis, config).cached).toBe(0);
  });
});
