import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "../config.js";
import { RadiosondeError } from "../types.js";
import { answerJsonSchema, AnswerSchema, SYSTEM, type Answer } from "./prompt.js";

export type LlmConfig = Config["llm"];
export type Ask = (user: string) => Promise<Answer>;

/** Decisions made elsewhere, e.g. by the coding agent that runs Radiosonde. */
export function readAnswers(file: string): Answer {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new RadiosondeError(`Cannot read ${file}: ${(e as Error).message}`);
  }
  return parseAnswer(text, `${file} is not valid JSON.`);
}

export function createProvider(llm: LlmConfig): Ask {
  return llm.provider === "claude-cli" ? claudeCli(llm) : anthropic(llm);
}

function anthropic(llm: LlmConfig): Ask {
  const client = new Anthropic();
  return async (user) => {
    let message: Anthropic.Beta.BetaMessage;
    try {
      message = await client.beta.messages
        .stream({
          model: llm.model,
          max_tokens: 64000,
          thinking: { type: "adaptive" },
          output_config: { effort: llm.effort, format: { type: "json_schema", schema: answerJsonSchema() } },
          // Source code can trip a safety classifier by accident; let the API retry on its recommended model.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: SYSTEM,
          messages: [{ role: "user", content: user }],
        })
        .finalMessage();
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || /resolve authentication|apiKey|credential/i.test((e as Error).message))
        throw new RadiosondeError(
          'No valid Anthropic credentials. Set ANTHROPIC_API_KEY, use "claude-cli" as llm.provider to go through Claude Code, or "static" to plan without an LLM.',
        );
      if (e instanceof Anthropic.APIError) throw new RadiosondeError(`The Anthropic API returned an error: ${e.message}`);
      throw e;
    }
    if (message.stop_reason !== "end_turn") throw new RadiosondeError(`The model gave no usable answer (stop_reason: ${message.stop_reason}).`);
    return parseAnswer(message.content.map((b) => (b.type === "text" ? b.text : "")).join(""));
  };
}

/** Uses the Claude Code the user is already signed in to. Tools, settings and CLAUDE.md are off. */
function claudeCli(llm: LlmConfig): Ask {
  return async (user) => {
    const args = [
      "--print",
      "--output-format", "json",
      "--model", llm.model,
      "--effort", llm.effort,
      "--system-prompt", SYSTEM,
      "--json-schema", JSON.stringify(answerJsonSchema()),
      "--tools", "",
      "--setting-sources", "",
      "--strict-mcp-config",
      "--no-session-persistence",
    ];
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn("claude", args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", (e: NodeJS.ErrnoException) =>
        reject(e.code === "ENOENT" ? new RadiosondeError("The `claude` command was not found. Install Claude Code or use another llm.provider.") : e),
      );
      child.on("close", (code) => resolve({ code, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(user);
    });
    let out: { is_error?: boolean; result?: string; structured_output?: unknown };
    try {
      out = JSON.parse(stdout) as typeof out;
    } catch {
      throw new RadiosondeError(`claude exited with code ${code}: ${(stderr || stdout).trim().slice(0, 500)}`);
    }
    if (out.is_error || code !== 0) throw new RadiosondeError(`claude reported an error: ${(out.result ?? stderr).slice(0, 500)}`);
    return out.structured_output ? checkAnswer(out.structured_output) : parseAnswer(out.result ?? "");
  };
}

function parseAnswer(text: string, invalid = "The model's answer was not valid JSON. Run the command again."): Answer {
  try {
    return checkAnswer(JSON.parse(text));
  } catch (e) {
    if (e instanceof RadiosondeError) throw e;
    throw new RadiosondeError(invalid);
  }
}

function checkAnswer(value: unknown): Answer {
  const r = AnswerSchema.safeParse(value);
  if (!r.success) throw new RadiosondeError(`The answer did not match the schema:\n${z.prettifyError(r.error)}`);
  return r.data;
}
