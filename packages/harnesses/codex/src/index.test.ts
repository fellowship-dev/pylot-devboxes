import { ABORTED_EXIT_CODE, HarnessCredentialError, type HarnessEvent } from "@pylot-devboxes/core";
import { describe, expect, it } from "vitest";
import { chunked, collect, fakeSpawner, fixtureReader, type FakeScript } from "@pylot-devboxes/harness-kit/test-support/fakes";
import { codexArgs, codexEnvironment, codexFiles, createCodexHarness } from "./index.js";

const fixture = fixtureReader(import.meta.url);
const FAILED_TID = "00000000-0000-4000-8000-000000000002";
const TOOL_TID = "00000000-0000-4000-8000-000000000004";
const TEXT_TID = "00000000-0000-4000-8000-000000000005";
const PROXY_TID = "00000000-0000-4000-8000-000000000006";

function run(script: FakeScript, request: { model?: string; sessionId?: string; signal?: AbortSignal } = {}) {
  const fake = fakeSpawner(script);
  const harness = createCodexHarness({ spawn: fake.spawner, bin: "/opt/bin/codex" });
  const events = harness.runTurn({ prompt: "hi", cwd: "/workspace/example", ...request }, { PATH: "/usr/bin" });
  return { ...fake, events };
}

const ctx = {
  home: "/home/devbox",
  base: { PATH: "/usr/bin", OPENAI_API_KEY: "inherited", CODEX_API_KEY: "inherited", CODEX_ACCESS_TOKEN: "inherited", OPENAI_BASE_URL: "inherited" },
};
const proxy = { mode: "proxy", baseUrl: "https://broker.example.com/", token: "fake-session-token" } as const;
const CONFIG = "/home/devbox/.codex/config.toml";
const AUTH = "/home/devbox/.codex/auth.json";

describe("native access", () => {
 it("rejects proxy access",()=>{expect(()=>codexEnvironment(proxy,ctx)).toThrow(/native direct/);expect(()=>codexFiles(proxy,ctx)).toThrow(/native direct/);});
 it("retains session directories separately from auth",()=>expect(createCodexHarness().sessionDirs(ctx.home)).toEqual(["/home/devbox/.codex/sessions"]));
});

describe("codex arguments", () => {
  const flags = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];

  it("builds a fresh turn", () => {
    expect(codexArgs({ prompt: "-hi" })).toEqual(["exec", ...flags, "--", "-hi"]);
  });

  it("adds the model", () => {
    expect(codexArgs({ prompt: "hi", model: "gpt-5" })).toEqual(["exec", ...flags, "-m", "gpt-5", "--", "hi"]);
  });

  it("resumes a session", () => {
    expect(codexArgs({ prompt: "hi", model: "gpt-5", sessionId: TOOL_TID })).toEqual(["exec", "resume", ...flags, "-m", "gpt-5", "--", TOOL_TID, "hi"]);
  });

  it("spawns the configured binary with the given cwd and env", async () => {
    const { calls, events } = run({ stdout: [fixture("text-only.synthetic.jsonl")] });
    await collect(events);
    expect(calls).toEqual([{ command: "/opt/bin/codex", args: codexArgs({ prompt: "hi" }), options: { cwd: "/workspace/example", env: { PATH: "/usr/bin" } } }]);
  });
});

describe("codex stream parsing", () => {
  const textEvents: HarnessEvent[] = [
    { type: "session", sessionId: TEXT_TID },
    { type: "text", text: "OK" },
    { type: "usage", sessionTotal: { inputTokens: 1200, outputTokens: 5, cacheReadTokens: 0 } },
    { type: "done", exitCode: 0, sessionId: TEXT_TID, result: "OK" },
  ];

  it("maps a text-only turn", async () => {
    expect(await collect(run({ stdout: [fixture("text-only.synthetic.jsonl")] }).events)).toEqual(textEvents);
  });

  it("maps command, file-change and MCP items with ids, and splits cached input", async () => {
    const result = "Two entries: README.md and src.";
    expect(await collect(run({ stdout: [fixture("tool-use.synthetic.jsonl")] }).events)).toEqual([
      { type: "session", sessionId: TOOL_TID },
      { type: "tool_use", id: "item_1", name: "shell", input: { command: "/bin/zsh -lc ls" } },
      { type: "tool_result", id: "item_1", name: "shell", isError: false, output: "README.md\nsrc\n" },
      { type: "tool_use", id: "item_2", name: "shell", input: { command: "/bin/zsh -lc 'cat missing.txt'" } },
      { type: "tool_result", id: "item_2", name: "shell", isError: true, output: "cat: missing.txt: No such file or directory\n" },
      { type: "tool_use", id: "item_3", name: "file_change", input: { changes: [{ path: "/workspace/example/notes.md", kind: "add" }] } },
      { type: "tool_result", id: "item_3", name: "file_change", isError: false, output: "add /workspace/example/notes.md" },
      { type: "tool_use", id: "item_4", name: "docs.search", input: { q: "readme" } },
      { type: "tool_result", id: "item_4", name: "docs.search", isError: false, output: "1 hit" },
      { type: "text", text: result },
      { type: "usage", sessionTotal: { inputTokens: 400, outputTokens: 60, cacheReadTokens: 2000 } },
      { type: "done", exitCode: 0, sessionId: TOOL_TID, result },
    ]);
  });

  it("reports turn.completed usage as the thread's running total, not the turn's (#33)", async () => {
    // Live codex-cli 0.147.0: after `codex exec resume`, usage continues from the resumed thread.
    const turn = (input: number, cached: number, output: number) =>
      `{"type":"thread.started","thread_id":"${TEXT_TID}"}\n{"type":"turn.completed","usage":{"input_tokens":${input},"cached_input_tokens":${cached},"output_tokens":${output},"reasoning_output_tokens":0}}\n`;
    const usage = async (stdout: string) => (await collect(run({ stdout: [stdout] }).events)).find((e) => e.type === "usage");
    expect(await usage(turn(4238 + 6000, 6000, 86))).toEqual({ type: "usage", sessionTotal: { inputTokens: 4238, outputTokens: 86, cacheReadTokens: 6000 } });
    expect(await usage(turn(100, 120, 86))).toEqual({ type: "usage", sessionTotal: { outputTokens: 86 } });
    expect(await usage(turn(100.5, 20.5, 86))).toEqual({ type: "usage", sessionTotal: { outputTokens: 86 } });
    // A field Codex leaves out is not reported (rather than reported as 0).
    expect(await usage(`{"type":"turn.completed","usage":{"input_tokens":10}}\n`)).toEqual({ type: "usage", sessionTotal: {} });
    expect(await usage(`{"type":"turn.completed"}\n`)).toEqual({ type: "usage", sessionTotal: {} });
  });

  it("maps the recorded auth failure to a single error", async () => {
    const stderr = ["ERROR codex_login::auth::manager: Failed to refresh token\n"];
    const events = await collect(run({ stdout: [fixture("auth-failure.real.jsonl")], stderr, exitCode: 1 }).events);
    expect(events).toEqual([
      { type: "session", sessionId: FAILED_TID },
      { type: "error", message: expect.stringContaining("refresh token was already used") },
      { type: "done", exitCode: 1, sessionId: FAILED_TID, result: undefined },
    ]);
  });

  it("maps the recorded proxy turn: error item as a warning, HTTP failure as one error", async () => {
    const events = await collect(run({ stdout: [fixture("proxy-401.real.jsonl")], exitCode: 1 }).events);
    expect(events).toEqual([
      { type: "session", sessionId: PROXY_TID },
      { type: "warning", message: expect.stringContaining("Model metadata for `gpt-5` not found") },
      { type: "error", message: expect.stringContaining("401 Unauthorized") },
      { type: "done", exitCode: 1, sessionId: PROXY_TID, result: undefined },
    ]);
  });

  it("handles JSONL split across arbitrary chunks", async () => {
    expect(await collect(run({ stdout: chunked(fixture("text-only.synthetic.jsonl"), 5) }).events)).toEqual(textEvents);
  });

  it("flags a clean exit without turn.completed", async () => {
    const events = await collect(run({ stdout: ['{"type":"thread.started","thread_id":"t1"}\n'] }).events);
    expect(events.at(-2)).toEqual({ type: "error", message: "codex ended without turn.completed" });
  });
});

describe("codex failure and abort", () => {
  it("reports a nonzero exit with the stderr tail", async () => {
    const stderr = ["Error: thread/resume failed: no rollout found\n"];
    const events = await collect(run({ stderr, exitCode: 1 }, { sessionId: "missing" }).events);
    expect(events).toEqual([
      { type: "error", message: "codex exited with code 1: Error: thread/resume failed: no rollout found" },
      { type: "done", exitCode: 1, sessionId: undefined, result: undefined },
    ]);
  });

  it("kills the process on abort and ends with ABORTED_EXIT_CODE", async () => {
    const controller = new AbortController();
    const { events, kills } = run({ stdout: ['{"type":"thread.started","thread_id":"t1"}\n'], hang: true }, { signal: controller.signal });
    const seen: HarnessEvent[] = [];
    for await (const event of events) {
      seen.push(event);
      if (event.type === "session") controller.abort();
    }
    expect(kills).toEqual(["SIGTERM"]);
    expect(seen).toEqual([
      { type: "session", sessionId: "t1" },
      { type: "error", message: "codex turn aborted" },
      { type: "done", exitCode: ABORTED_EXIT_CODE, sessionId: "t1", result: undefined },
    ]);
  });
});
