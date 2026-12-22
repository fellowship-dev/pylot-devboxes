import { ABORTED_EXIT_CODE, HarnessCredentialError, type HarnessEvent } from "@pylot-devboxes/core";
import { createNodeSpawner } from "@pylot-devboxes/harness-kit";
import { describe, expect, it } from "vitest";
import { chunked, collect, fakeSpawner, fixtureReader, type FakeScript } from "@pylot-devboxes/harness-kit/test-support/fakes";
import { createOpenCodeHarness, openCodeArgs, openCodeEnvironment, openCodeFiles, openCodeModel, turnConfig } from "./index.js";

const fixture = fixtureReader(import.meta.url);
const TOOL_SID = "ses_ecf19c563ffeGvUH9eai8KVHkS";
const PROXY_SID = "ses_ecf1781b5ffeuL2Hrc9piKRgXj";
const SYN_SID = "ses_synthetic0001";
const CONFIG = "/home/devbox/.config/opencode/opencode.json";

const ctx = {
  home: "/home/devbox",
  base: {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    ANTHROPIC_API_KEY: "inherited",
    ANTHROPIC_BASE_URL: "inherited",
    OPENAI_API_KEY: "inherited",
    OPENAI_BASE_URL: "inherited",
    CLAUDE_CODE_OAUTH_TOKEN: "inherited",
    CODEX_API_KEY: "inherited",
    OPENCODE_CONFIG_CONTENT: "inherited",
    OPENCODE_CONFIG: "inherited",
    DEVBOX_LLM_TOKEN: "inherited",
    DEVBOX_ANTHROPIC_API_KEY: "inherited",
  },
};
const proxy = { mode: "proxy", baseUrl: "https://broker.example.com/", token: "fake-session-token" } as const;
const XDG = {
  HOME: "/home/devbox",
  XDG_CONFIG_HOME: "/home/devbox/.config",
  XDG_DATA_HOME: "/home/devbox/.local/share",
  XDG_CACHE_HOME: "/home/devbox/.cache",
  XDG_STATE_HOME: "/home/devbox/.local/state",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DISABLE_SHARE: "1",
};

const config = (access: Parameters<typeof openCodeFiles>[0]) => JSON.parse(openCodeFiles(access, ctx)[CONFIG]!);

function run(script: FakeScript, request: { model?: string; sessionId?: string; signal?: AbortSignal; prompt?: string } = {}, env: Record<string, string> = { PATH: "/usr/bin", DEVBOX_LLM_TOKEN: "t" }) {
  const fake = fakeSpawner(script);
  const harness = createOpenCodeHarness({ spawn: fake.spawner, bin: "/opt/bin/opencode" });
  const events = harness.runTurn({ prompt: "hi", cwd: "/workspace/example", ...request }, env);
  return { ...fake, events };
}

describe("opencode proxy access", () => {
  it("exports only the session token, XDG dirs under the home and quiet flags; strips inherited credentials and config overrides", () => {
    expect(openCodeEnvironment(proxy, ctx)).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8", ...XDG, DEVBOX_LLM_TOKEN: "fake-session-token" });
  });

  it("writes both broker providers as the only enabled ones, permissions allowed", () => {
    expect(Object.keys(openCodeFiles(proxy, ctx))).toEqual([CONFIG]);
    expect(config(proxy)).toEqual({
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      permission: "allow",
      enabled_providers: ["devbox-anthropic", "devbox-openai"],
      provider: {
        "devbox-anthropic": {
          npm: "@ai-sdk/anthropic",
          name: "devbox broker (Anthropic)",
          options: { baseURL: "https://broker.example.com/v1/llm/anthropic/v1", authToken: "{env:DEVBOX_LLM_TOKEN}" },
        },
        "devbox-openai": {
          npm: "@ai-sdk/openai",
          name: "devbox broker (OpenAI)",
          options: { baseURL: "https://broker.example.com/v1/llm/openai", apiKey: "{env:DEVBOX_LLM_TOKEN}" },
        },
      },
    });
  });

  it("never writes a credential into the config", () => {
    expect(openCodeFiles(proxy, ctx)[CONFIG]).not.toContain("fake-session-token");
  });
});

describe("opencode direct access", () => {
  it("enables only the families with a key, each from its own variable", () => {
    const access = { mode: "direct", credentials: { anthropicApiKey: "fake-anthropic", claudeOauthToken: "ignored" } } as const;
    expect(openCodeEnvironment(access, ctx)).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8", ...XDG, DEVBOX_ANTHROPIC_API_KEY: "fake-anthropic" });
    const c = config(access);
    expect(c.enabled_providers).toEqual(["devbox-anthropic"]);
    expect(c.provider["devbox-anthropic"].options).toEqual({ baseURL: "https://api.anthropic.com/v1", apiKey: "{env:DEVBOX_ANTHROPIC_API_KEY}" });
    expect(JSON.stringify(c)).not.toContain("fake-anthropic");
  });

  it("supports both keys at once", () => {
    const access = { mode: "direct", credentials: { anthropicApiKey: "a", openaiApiKey: "o" } } as const;
    expect(openCodeEnvironment(access, ctx)).toMatchObject({ DEVBOX_ANTHROPIC_API_KEY: "a", DEVBOX_OPENAI_API_KEY: "o" });
    expect(config(access).provider["devbox-openai"].options).toEqual({ baseURL: "https://api.openai.com/v1", apiKey: "{env:DEVBOX_OPENAI_API_KEY}" });
  });

  it("throws without an API key, even if one is inherited (OAuth logins and Codex auth are not usable)", () => {
    const access = { mode: "direct", credentials: { claudeOauthToken: "x", codexAuthJson: "{}" } } as const;
    expect(() => openCodeEnvironment(access, ctx)).toThrow(HarnessCredentialError);
    expect(() => openCodeFiles(access, ctx)).toThrow(HarnessCredentialError);
  });

  it("persists the data directory holding the SQLite session store", () => {
    expect(createOpenCodeHarness().sessionDirs("/home/devbox")).toEqual(["/home/devbox/.local/share/opencode"]);
  });
});

describe("opencode models", () => {
  it("maps recipe provider/model onto the harness providers", () => {
    expect(openCodeModel("anthropic/claude-sonnet-4-5")).toEqual({ family: "anthropic", id: "claude-sonnet-4-5", qualified: "devbox-anthropic/claude-sonnet-4-5" });
    expect(openCodeModel("openai/gpt-5")).toEqual({ family: "openai", id: "gpt-5", qualified: "devbox-openai/gpt-5" });
    expect(openCodeModel("devbox-openai/gpt-5").qualified).toBe("devbox-openai/gpt-5");
    expect(openCodeModel(undefined).qualified).toBe("devbox-anthropic/claude-sonnet-4-5");
  });

  it("rejects other providers and bare model names", () => {
    for (const m of ["google/gemini-2.5-pro", "claude-sonnet-4-5", "anthropic/"]) expect(() => openCodeModel(m), m).toThrow(/anthropic\/<model> or openai\/<model>/);
  });

  it("declares the model per turn and keeps the small model in the same family", () => {
    expect(JSON.parse(turnConfig(openCodeModel("openai/gpt-5")))).toEqual({
      model: "devbox-openai/gpt-5",
      small_model: "devbox-openai/gpt-5",
      provider: { "devbox-openai": { models: { "gpt-5": {} } } },
    });
  });
});

describe("opencode arguments", () => {
  const model = openCodeModel("anthropic/claude-sonnet-4-5");
  const head = ["run", "--format", "json", "--auto", "--title", "-m", "devbox-anthropic/claude-sonnet-4-5"];

  it("builds a fresh turn with -- before the prompt", () => {
    expect(openCodeArgs({ prompt: "-hi" }, model)).toEqual([...head, "--", "-hi"]);
  });

  it("resumes a session", () => {
    expect(openCodeArgs({ prompt: "hi", sessionId: TOOL_SID }, model)).toEqual([...head, "-s", TOOL_SID, "--", "hi"]);
  });

  it("spawns the configured binary with the turn config added to the env", async () => {
    const { calls, events } = run({ stdout: [fixture("tool-use.real.jsonl")] }, { model: "openai/gpt-5", sessionId: "ses_1" });
    await collect(events);
    expect(calls).toEqual([
      {
        command: "/opt/bin/opencode",
        args: ["run", "--format", "json", "--auto", "--title", "-m", "devbox-openai/gpt-5", "-s", "ses_1", "--", "hi"],
        options: { cwd: "/workspace/example", env: { PATH: "/usr/bin", DEVBOX_LLM_TOKEN: "t", OPENCODE_CONFIG_CONTENT: turnConfig(openCodeModel("openai/gpt-5")) } },
      },
    ]);
  });

  it("refuses an unroutable model or a missing family credential without spawning", async () => {
    const bad = run({}, { model: "google/gemini" });
    expect(await collect(bad.events)).toEqual([
      { type: "error", message: expect.stringContaining("anthropic/<model> or openai/<model>") },
      { type: "done", exitCode: 1 },
    ]);
    const noKey = run({}, { model: "openai/gpt-5" }, { PATH: "/usr/bin", DEVBOX_ANTHROPIC_API_KEY: "a" });
    expect(await collect(noKey.events)).toEqual([
      { type: "error", message: "opencode has no openai credential for model devbox-openai/gpt-5" },
      { type: "done", exitCode: 1 },
    ]);
    expect([...bad.calls, ...noKey.calls]).toEqual([]);
  });

  it("the default spawner closes stdin (an open non-TTY stdin makes `opencode run` hang)", async () => {
    const proc = createNodeSpawner()(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>console.log('stdin closed'))"], { cwd: process.cwd(), env: {} });
    let out = "";
    for await (const chunk of proc.stdout) out += chunk;
    expect(await proc.exit).toBe(0);
    expect(out.trim()).toBe("stdin closed");
  });
});

describe("opencode stream parsing", () => {
  const toolEvents: HarnessEvent[] = [
    { type: "session", sessionId: TOOL_SID },
    { type: "tool_use", id: "toolu_01", name: "bash", input: { command: "ls", description: "List files" } },
    { type: "tool_result", id: "toolu_01", name: "bash", isError: false, output: "hello.txt\n" },
    { type: "text", text: "The directory contains hello.txt." },
    { type: "usage", inputTokens: 240, outputTokens: 27, cacheReadTokens: 60, cacheWriteTokens: 20 },
    { type: "done", exitCode: 0, sessionId: TOOL_SID, result: "The directory contains hello.txt." },
  ];

  it("maps the recorded tool turn, summing usage over both steps (no cost for unpriced models)", async () => {
    expect(await collect(run({ stdout: [fixture("tool-use.real.jsonl")] }).events)).toEqual(toolEvents);
  });

  it("handles JSONL split across arbitrary chunks", async () => {
    expect(await collect(run({ stdout: chunked(fixture("tool-use.real.jsonl"), 7) }).events)).toEqual(toolEvents);
  });

  it("maps a failed tool, reasoning tokens and cost", async () => {
    expect(await collect(run({ stdout: chunked(fixture("tool-error.synthetic.jsonl"), 64) }).events)).toEqual([
      { type: "session", sessionId: SYN_SID },
      { type: "text", text: "Reading the notes first." },
      { type: "tool_use", id: "call_1", name: "read", input: { filePath: "/workspace/example/missing.md" } },
      { type: "tool_result", id: "call_1", name: "read", isError: true, output: "File not found: /workspace/example/missing.md" },
      { type: "text", text: "missing.md does not exist." },
      { type: "usage", inputTokens: 1060, outputTokens: 90, cacheReadTokens: 1610, cacheWriteTokens: 40, costUsd: 0.005 },
      { type: "done", exitCode: 0, sessionId: SYN_SID, result: "missing.md does not exist." },
    ]);
  });

  it("maps the recorded proxy 401 to a single error", async () => {
    const events = await collect(run({ stdout: [fixture("proxy-401.real.jsonl")], stderr: ["\u001b[91mError: \u001b[0mfake broker\n"], exitCode: 1 }).events);
    expect(events).toEqual([
      { type: "session", sessionId: PROXY_SID },
      { type: "error", message: "APIError: fake broker: invalid session token" },
      { type: "done", exitCode: 1, sessionId: PROXY_SID, result: undefined },
    ]);
  });
});

describe("opencode failure and abort", () => {
  it("reports a nonzero exit with the stderr tail (unknown session: no JSON at all)", async () => {
    const events = await collect(run({ stderr: ["Error: Session not found\n"], exitCode: 1 }, { sessionId: "ses_missing" }).events);
    expect(events).toEqual([
      { type: "error", message: "opencode exited with code 1: Error: Session not found" },
      { type: "done", exitCode: 1, sessionId: undefined, result: undefined },
    ]);
  });

  it("kills the process on abort and ends with ABORTED_EXIT_CODE", async () => {
    const controller = new AbortController();
    const first = fixture("tool-use.real.jsonl").split("\n")[0] + "\n";
    const { events, kills } = run({ stdout: [first], hang: true }, { signal: controller.signal });
    const seen: HarnessEvent[] = [];
    for await (const event of events) {
      seen.push(event);
      if (event.type === "session") controller.abort();
    }
    expect(kills).toEqual(["SIGTERM"]);
    expect(seen).toEqual([
      { type: "session", sessionId: TOOL_SID },
      { type: "error", message: "opencode turn aborted" },
      { type: "done", exitCode: ABORTED_EXIT_CODE, sessionId: TOOL_SID, result: undefined },
    ]);
  });
});
