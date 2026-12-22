import { ABORTED_EXIT_CODE, HarnessCredentialError, type HarnessEvent } from "@pylot-devboxes/core";
import { describe, expect, it } from "vitest";
import { jsonLines } from "@pylot-devboxes/harness-kit";
import { chunked, collect, fakeSpawner, fixtureReader, type FakeScript } from "@pylot-devboxes/harness-kit/test-support/fakes";
import { claudeArgs, claudeEnvironment, createClaudeHarness } from "./index.js";

const fixture = fixtureReader(import.meta.url);
const SID = "00000000-0000-4000-8000-000000000001";
const TOOL_SID = "00000000-0000-4000-8000-000000000003";

function run(script: FakeScript, request: { model?: string; sessionId?: string; signal?: AbortSignal } = {}) {
  const fake = fakeSpawner(script);
  const harness = createClaudeHarness({ spawn: fake.spawner, bin: "/opt/bin/claude" });
  const events = harness.runTurn({ prompt: "hi", cwd: "/workspace/example", ...request }, { PATH: "/usr/bin" });
  return { ...fake, events };
}

describe("claude environment", () => {
  const ctx = {
    home: "/home/devbox",
    base: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "inherited", CLAUDE_CODE_OAUTH_TOKEN: "inherited", ANTHROPIC_AUTH_TOKEN: "inherited", ANTHROPIC_BASE_URL: "inherited" },
  };

  it("rejects proxy access",()=>expect(()=>claudeEnvironment({mode:"proxy",baseUrl:"https://broker",token:"synthetic"},ctx)).toThrow(/native direct/));

  it("routes opted-in Claude to the scoped inference endpoint with no inherited login", () => {
    const baseUrl = "https://gateway.example/__broker/" + SID;
    const env = claudeEnvironment({ mode: "proxy", baseUrl, token: "llm-only" }, {
      ...ctx, base: { ...ctx.base, PYLOT_INFERENCE_MODEL: "claude-example" },
    });
    expect(env).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: "llm-only", ANTHROPIC_BASE_URL: baseUrl + "/v1/llm/anthropic",
      ANTHROPIC_MODEL: "claude-example",
    });
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("direct: prefers OAuth and strips every inherited credential and endpoint", () => {
    const env = claudeEnvironment({ mode: "direct", credentials: { claudeOauthToken: "fake-oauth", anthropicApiKey: "fake-key" } }, ctx);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("fake-oauth");
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) expect(env).not.toHaveProperty(name);
  });

  it("rejects API-only credentials",()=>expect(()=>claudeEnvironment({mode:"direct",credentials:{anthropicApiKey:"synthetic"}},ctx)).toThrow(/subscription/));

  it("passes plain recipe env through, but a recipe cannot override HOME or the model route", () => {
    const base = { APP_DEVELOPMENT_HOSTS: ".lambda-microvm.us-east-1.on.aws", HOME: "/root", ANTHROPIC_BASE_URL: "https://elsewhere.example.com" };
    const env = claudeEnvironment({ mode: "direct", credentials:{claudeOauthToken:"synthetic"} }, { base, home: "/home/devbox" });
    expect(env).toMatchObject({ APP_DEVELOPMENT_HOSTS: ".lambda-microvm.us-east-1.on.aws", HOME: "/home/devbox", CLAUDE_CODE_OAUTH_TOKEN:"synthetic" });
  });

  it("disables telemetry and non-essential traffic", () => {
    const env = claudeEnvironment({ mode: "direct", credentials:{claudeOauthToken:"synthetic"} }, { base: {}, home: "/h" });
    expect(env).toMatchObject({ DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
  });

  it("direct: throws without a credential, even if one is inherited", () => {
    expect(() => claudeEnvironment({ mode: "direct", credentials: { openaiApiKey: "x" } }, ctx)).toThrow(HarnessCredentialError);
  });

  it("writes no files and persists the projects directory", () => {
    const harness = createClaudeHarness();
    expect(harness.files({ mode: "direct", credentials:{claudeOauthToken:"synthetic"} }, ctx)).toEqual({});
    expect(harness.sessionDirs("/home/devbox")).toEqual(["/home/devbox/.claude/projects"]);
  });
});

describe("claude arguments", () => {
  const fixed = ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"];

  it("builds a fresh turn", () => {
    expect(claudeArgs({ prompt: "-hi" })).toEqual([...fixed, "--", "-hi"]);
  });

  it("adds model and resume", () => {
    expect(claudeArgs({ prompt: "hi", model: "opus", sessionId: SID })).toEqual([...fixed, "--model", "opus", "--resume", SID, "--", "hi"]);
  });

  it("spawns the configured binary with the given cwd and env", async () => {
    const { calls, events } = run({ stdout: [fixture("text-only.real.jsonl")] }, { model: "haiku" });
    await collect(events);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "/opt/bin/claude", options: { cwd: "/workspace/example", env: { PATH: "/usr/bin" } } });
    expect(calls[0]!.args).toContain("haiku");
  });
});

describe("claude stream parsing", () => {
  const realEvents: HarnessEvent[] = [
    // The init message carries the CLI version and the model it will use.
    { type: "harness_info", version: "2.1.285", model: "claude-haiku-4-5-20251001" },
    { type: "session", sessionId: SID },
    // Two assistant messages (thinking, text) share one message id and usage: one model_call.
    { type: "model_call", callId: "msg_REDACTED", inputTokens: 10, cacheReadTokens: 13803, cacheWriteTokens: 6212 },
    { type: "text", text: "OK" },
    { type: "usage", inputTokens: 10, outputTokens: 45, cacheReadTokens: 13803, cacheWriteTokens: 6212, sessionTotal: { costUsd: 0.0140393 } },
    { type: "done", exitCode: 0, sessionId: SID, result: "OK" },
  ];

  it("maps the recorded text-only transcript", async () => {
    expect(await collect(run({ stdout: [fixture("text-only.real.jsonl")] }).events)).toEqual(realEvents);
  });

  it("maps tool use and tool results with ids, including errors", async () => {
    const result = "Two entries: README.md and src.";
    expect(await collect(run({ stdout: [fixture("tool-use.synthetic.jsonl")] }).events)).toEqual([
      { type: "harness_info", model: "claude-haiku-4-5-20251001" },
      { type: "session", sessionId: TOOL_SID },
      { type: "model_call", callId: "msg_SYNTH_1", inputTokens: 12 },
      { type: "text", text: "Listing files." },
      { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "ls", description: "List files" } },
      { type: "tool_result", id: "toolu_01", name: "Bash", isError: false, output: "README.md\nsrc" },
      { type: "model_call", callId: "msg_SYNTH_2", inputTokens: 30 },
      { type: "tool_use", id: "toolu_02", name: "Read", input: { file_path: "/workspace/example/missing.txt" } },
      { type: "tool_result", id: "toolu_02", name: "Read", isError: true, output: "File does not exist." },
      { type: "model_call", callId: "msg_SYNTH_3", inputTokens: 40 },
      { type: "text", text: result },
      { type: "usage", inputTokens: 82, outputTokens: 45, cacheReadTokens: 1000, cacheWriteTokens: 100, sessionTotal: { costUsd: 0.0021 } },
      { type: "done", exitCode: 0, sessionId: TOOL_SID, result },
    ]);
  });

  it("passes total_cost_usd on as the session's running total, never as the turn's cost (#4)", async () => {
    // Live, Claude Code 2.1.302: a resumed turn that failed on a bad --model made no API call (zero tokens)
    // and reported the previous turn's total unchanged.
    const message = "There's an issue with the selected model (claude-nonexistent-model-x). It may not exist or you may not have access to it.";
    const failed = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      session_id: SID,
      result: message,
      total_cost_usd: 0.0272264,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }) + "\n";
    const events = await collect(run({ stdout: [failed] }).events);
    const usage = events.find((e) => e.type === "usage");
    expect(usage).toEqual({ type: "usage", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, sessionTotal: { costUsd: 0.0272264 } });
    expect(usage).not.toHaveProperty("costUsd");
    expect(events).toContainEqual({ type: "error", message: `claude reported an error: ${message}` });
  });

  it("emits one model_call per API message id from a recorded multi-call transcript (Claude Code 2.1.302)", async () => {
    const events = await collect(run({ stdout: [fixture("tool-calls.real.jsonl")] }).events);
    const calls = events.filter((e) => e.type === "model_call");
    // Five assistant messages, two API calls: the first call's thinking and both tool_use blocks share its id,
    // even across a tool result. Output tokens are left out: the stream's stop_reason is null and its count stale.
    expect(calls).toEqual([
      { type: "model_call", callId: "msg_REDACTED_A", inputTokens: 10, cacheReadTokens: 14478, cacheWriteTokens: 6694 },
      { type: "model_call", callId: "msg_REDACTED_B", inputTokens: 8, cacheReadTokens: 21172, cacheWriteTokens: 510 },
    ]);
    // The per-call input and cache tokens add up to the turn's usage report.
    const usage = events.find((e) => e.type === "usage")!;
    expect(usage).toMatchObject({ inputTokens: 18, cacheReadTokens: 35650, cacheWriteTokens: 7204, outputTokens: 457 });
    expect(events.map((e) => e.type)).toEqual(["harness_info", "session", "model_call", "tool_use", "tool_result", "tool_use", "tool_result", "model_call", "text", "usage", "done"]);
  });

  it("keeps a call's output tokens once the message has a stop_reason, and re-sends a call only when its usage changes", async () => {
    const msg = (usage: object, stop: string | null) => JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { id: "msg_1", stop_reason: stop, usage, content: [] } }) + "\n";
    const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: SID, result: "x" }) + "\n";
    const events = await collect(run({ stdout: [msg({ input_tokens: 5, output_tokens: 1 }, null), msg({ input_tokens: 5, output_tokens: 1 }, null), msg({ input_tokens: 5, output_tokens: 90 }, "end_turn"), result] }).events);
    expect(events.filter((e) => e.type === "model_call")).toEqual([
      { type: "model_call", callId: "msg_1", inputTokens: 5 },
      { type: "model_call", callId: "msg_1", inputTokens: 5, outputTokens: 90 },
    ]);
  });

  it("handles JSONL split across arbitrary chunks", async () => {
    expect(await collect(run({ stdout: chunked(fixture("text-only.real.jsonl"), 7) }).events)).toEqual(realEvents);
  });

  it("ignores non-JSON lines and an unterminated final line", async () => {
    const lines = ["warning: something\n", "", "[1,2]\n", '{"type":"system","subtype":"init","session_id":"s1"}'];
    const parsed = [];
    for await (const obj of jsonLines((async function* () { yield* lines; })())) parsed.push(obj);
    expect(parsed).toEqual([{ type: "system", subtype: "init", session_id: "s1" }]);
  });

  it("skips subagent messages", async () => {
    const line = JSON.stringify({ type: "assistant", parent_tool_use_id: "toolu_9", message: { content: [{ type: "text", text: "inner" }] } });
    const events = await collect(run({ stdout: [line + "\n"], exitCode: 0 }).events);
    expect(events.some((e) => e.type === "text")).toBe(false);
  });

  it("reports an error result", async () => {
    const line = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, session_id: SID });
    const events = await collect(run({ stdout: [line + "\n"], exitCode: 1 }).events);
    expect(events).toEqual([
      { type: "session", sessionId: SID },
      { type: "error", message: "claude reported an error: error_max_turns" },
      { type: "done", exitCode: 1, sessionId: SID, result: undefined },
    ]);
  });
});

describe("claude failure and abort", () => {
  it("reports a nonzero exit without a result, with the stderr tail", async () => {
    const events = await collect(run({ stderr: ["noise\n", "Invalid API key\n"], exitCode: 1 }).events);
    expect(events).toEqual([
      { type: "error", message: "claude exited with code 1: noise\nInvalid API key" },
      { type: "done", exitCode: 1, sessionId: undefined, result: undefined },
    ]);
  });

  it("flags a clean exit that never produced a result", async () => {
    const events = await collect(run({ stdout: ['{"type":"system","subtype":"init","session_id":"s1"}\n'] }).events);
    expect(events.at(-2)).toEqual({ type: "error", message: "claude ended without a result message" });
  });

  it("kills the process on abort and ends with ABORTED_EXIT_CODE", async () => {
    const controller = new AbortController();
    const init = '{"type":"system","subtype":"init","session_id":"s1"}\n';
    const { events, kills } = run({ stdout: [init], hang: true }, { signal: controller.signal });
    const seen: HarnessEvent[] = [];
    for await (const event of events) {
      seen.push(event);
      if (event.type === "session") controller.abort();
    }
    expect(kills).toEqual(["SIGTERM"]);
    expect(seen).toEqual([
      { type: "session", sessionId: "s1" },
      { type: "error", message: "claude turn aborted" },
      { type: "done", exitCode: ABORTED_EXIT_CODE, sessionId: "s1", result: undefined },
    ]);
  });

  it("honours a signal that is already aborted", async () => {
    const { events, kills } = run({ hang: true }, { signal: AbortSignal.abort() });
    const seen = await collect(events);
    expect(kills).toEqual(["SIGTERM"]);
    expect(seen.at(-1)).toMatchObject({ type: "done", exitCode: ABORTED_EXIT_CODE });
  });

  it("kills the process when the consumer stops early", async () => {
    const init = '{"type":"system","subtype":"init","session_id":"s1"}\n';
    const { events, kills } = run({ stdout: [init], hang: true });
    for await (const event of events) if (event.type === "session") break;
    expect(kills).toEqual(["SIGTERM"]);
  });
});
