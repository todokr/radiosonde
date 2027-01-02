import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { check } from "../src/check.js";
import { loadConfig } from "../src/config.js";
import { isEdited, parsePlan, readPlan, writePlan } from "../src/plan.js";
import { createPlan, extendPlan, prepareNew, preparePlan } from "../src/planner/index.js";
import type { Decision } from "../src/planner/prompt.js";
import { analysisOf, project, radiosonde, read, TSCONFIG, write } from "./helpers.js";

const SERVICE = `import { save } from "./order.repository.js";
export async function handle(id: string) { return place(id); }
export async function place(id: string) { await save(id); await save("x" + id); return label(id); }
const label = (s: string) => s.trim();
`;
const REPOSITORY = `export async function save(id: string) { return fetch("/orders/" + id); }
`;
/** `place` now calls `notify`, which is new and uses the new `send` and `subject`. */
const NOTIFY = `import { save } from "./order.repository.js";
export async function notify(id: string) { await send(subject(id)); await save(id); }
async function send(s: string) { return fetch("/mail/" + s); }
const subject = (id: string) => "Order " + id;
`;
const PLAN = "radiosonde.plan.yaml";

async function planned(provider = "static") {
  const root = project({ "tsconfig.json": TSCONFIG, "radiosonde.config.json": '{"llm":{"provider":"static"}}', "src/order.service.ts": SERVICE, "src/order.repository.ts": REPOSITORY });
  const config = loadConfig(root);
  const analysis = analysisOf(root);
  writePlan(`${root}/${PLAN}`, await createPlan(analysis, config, preparePlan(analysis, config)));
  config.llm.provider = provider as typeof config.llm.provider;
  const addNotify = () => {
    write(root, "src/notify.ts", NOTIFY);
    write(root, "src/order.service.ts", `import { notify } from "./notify.js";\n${SERVICE.replace('await save("x" + id);', "await notify(id);")}`);
  };
  const extend = async (ask?: (m: string) => Promise<{ decisions: Decision[] }>) => {
    const now = analysisOf(root);
    const prep = prepareNew(now, config, readPlan(`${root}/${PLAN}`)!);
    return { prep, ...(await extendPlan(now, config, prep, read(root, PLAN), ask && { ask })) };
  };
  return { root, config, addNotify, extend };
}
const pick = (...names: string[]) => async (m: string) => ({
  decisions: [...m.matchAll(/^\{"id":"([^"]+)","signature"/gm)].map((x): Decision => ({ id: x[1]!, category: "utility", instrument: names.some((n) => x[1]!.endsWith(`#${n}`)), reason: "because" })),
});

describe("plan --new", () => {
  it("asks only about new functions, and tells the LLM what is decided around them", async () => {
    const { addNotify, extend } = await planned("anthropic");
    addNotify();
    const r = await extend(pick("notify"));
    expect(r.prep.candidates.map((f) => f.name)).toEqual(["notify", "send", "subject"]);
    const { message } = r.prep.batches[0]!;
    // Code of the functions that are already in the plan is not sent again.
    expect(message).not.toContain("/orders/");
    const decided = /<already_decided>\n([\s\S]*)\n<\/already_decided>/.exec(message)![1]!.split("\n").map((l) => JSON.parse(l) as object);
    // `handle` is beyond the nearest span.
    expect(decided).toEqual([{ id: "src/order.service.ts#place", hasSpan: true, calls: ["src/order.repository.ts#save", "src/notify.ts#notify"] }, { id: "src/order.repository.ts#save", hasSpan: true }]);
    expect([r.spans, r.excluded].map((l) => l.map((e) => e.function))).toEqual([["notify"], ["send", "subject"]]);
  });

  it("adds the new entries, and the next run has nothing to do", async () => {
    const { root, addNotify, extend } = await planned("anthropic");
    const before = readPlan(`${root}/${PLAN}`)!;
    addNotify();
    write(root, PLAN, (await extend(pick("notify"))).text);
    const after = readPlan(`${root}/${PLAN}`)!;
    expect(after.spans).toEqual(expect.arrayContaining(before.spans));
    expect(after.excluded).toEqual(expect.arrayContaining(before.excluded));
    expect(after.spans).toHaveLength(before.spans.length + 1);
    expect(after.spans.find((s) => s.function === "notify")).toMatchObject({ file: "src/notify.ts", baseline: { calls: ["save", "send", "subject"] } });
    expect(isEdited(after)).toBe(false);
    expect(check(analysisOf(root), after)).toMatchObject({ new: [], changed: [], lost: [] });
    const again = await extend(async () => Promise.reject(new Error("asked")));
    expect(again).toMatchObject({ spans: [], excluded: [], text: read(root, PLAN) });
  });

  it("keeps edits and comments of a plan that was edited by hand", async () => {
    const { root, addNotify, extend } = await planned();
    const mine = `# ours
version: 1
spans:
  # money
  - function: place
    name: notify.send # do not rename
excluded:
  - function: save
  - function: handle
  - function: label
`;
    write(root, PLAN, mine);
    addNotify();
    const { text } = await extend();
    const plan = parsePlan(text, "plan");
    // The rules would give `save` a span, but the plan says no. The name `notify.send` is taken.
    expect(plan.spans.map((s) => [s.function, s.name])).toEqual(expect.arrayContaining([["place", "notify.send"], ["send", "src.notify.send"]]));
    expect(plan.spans.map((s) => s.function)).not.toContain("save");
    expect(text).toContain("  # money\n  - function: place\n    name: notify.send # do not rename\n");
    expect(text.startsWith("# ours\n")).toBe(true);
    expect(isEdited(plan)).toBe(true);
  });

  it("does not take renamed functions or unclear entries for new ones", async () => {
    const { root, extend } = await planned();
    write(root, "src/order.service.ts", SERVICE.replace(/^.*function handle.*\n/m, ""));
    fs.renameSync(`${root}/src/order.repository.ts`, `${root}/src/order.store.ts`);
    write(root, "src/order.service.ts", read(root, "src/order.service.ts").replace("order.repository", "order.store"));
    expect((await extend()).prep).toMatchObject({ candidates: [], moved: [{ from: "src/order.repository.ts#save", to: "src/order.store.ts#save" }] });
    write(root, PLAN, "version: 1\nspans:\n  - function: save\n  - function: place\nexcluded:\n  - function: label\n");
    write(root, "src/other.ts", REPOSITORY);
    expect((await extend()).prep).toMatchObject({ candidates: [], moved: [], ambiguous: ["save"] });
  });

  it("works from the command line", async () => {
    const { root, addNotify } = await planned();
    const plan = (...args: string[]) => radiosonde(root, "plan", "--new", ...args);
    const before = read(root, PLAN);
    expect(plan().stdout).toContain("no new function");
    addNotify();
    write(root, PLAN, before.replace("reason: ", "reason: Edited. "));
    expect(radiosonde(root, "plan").stderr).toContain("plan --new");
    expect(plan("--force").status).toBe(1);
    // Nothing is sent or written without consent.
    const refused = plan("--provider", "anthropic");
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining("up to 3 functions")]);
    const r = plan("--json");
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toMatchObject({ written: true, spans: expect.arrayContaining([expect.objectContaining({ function: "send" })]) });
    expect(read(root, PLAN)).toContain("reason: Edited. ");
    expect(radiosonde(root, "check", "--strict").status).toBe(0);
    fs.rmSync(`${root}/${PLAN}`);
    expect(plan().stderr).toContain("Run `radiosonde plan` first");
  });
});
