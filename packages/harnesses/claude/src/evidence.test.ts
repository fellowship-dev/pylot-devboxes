import { describe, expect, it } from "vitest";
import { collect, fakeSpawner, fixtureReader } from "@pylot-devboxes/harness-kit/test-support/fakes";
import { createClaudeHarness } from "./index.js";

function events(lines: object[]) {
  const fake = fakeSpawner({ stdout: lines.map((l) => JSON.stringify(l) + "\n"), exitCode: 0 });
  return collect(createClaudeHarness({ spawn: fake.spawner, bin: "/opt/bin/claude" }).runTurn({ prompt: "hi", cwd: "/w" }, { PATH: "/usr/bin" }));
}

describe("claude child-agent evidence (trace-only)", () => {
  it("emits a subagent's tool calls as attributed child events, and still ignores its text", async () => {
    const out = await events([
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_p", name: "Task", input: { prompt: "x" } }] } },
      { type: "assistant", parent_tool_use_id: "toolu_p", message: { id: "msg_child", usage: { input_tokens: 99 }, content: [{ type: "text", text: "inner" }, { type: "tool_use", id: "toolu_c", name: "Skill", input: { skill: "pdf" } }] } },
      { type: "user", parent_tool_use_id: "toolu_p", message: { content: [{ type: "tool_result", tool_use_id: "toolu_c", content: "ok", is_error: false }] } },
      { type: "result", subtype: "success", session_id: "s1", result: "done", usage: {} },
    ]);
    expect(out.filter((e) => e.type.startsWith("child_") && e.type !== "child_text")).toEqual([
      { type: "child_tool_use", agentId: "toolu_p", id: "toolu_c", name: "Skill", input: { skill: "pdf" } },
      { type: "child_tool_result", agentId: "toolu_p", id: "toolu_c", name: "Skill", isError: false, output: "ok" },
    ]);
    expect(out.some((e) => e.type === "text")).toBe(false);
    // The child's words are trace-only too, attributed to the parent tool use, and never usage or a model call.
    expect(out.filter((e) => e.type === "child_text")).toEqual([{ type: "child_text", agentId: "toolu_p", text: "inner" }]);
    expect(out.filter((e) => e.type === "model_call" || e.type === "usage")).toHaveLength(1);
    // The parent's own events are unchanged.
    expect(out.filter((e) => e.type === "tool_use")).toHaveLength(1);
  });
});

describe("claude Skill tool stream (SYNTHETIC fixture: a real recording is a live-acceptance item)", () => {
  it("emits the Skill invocation and its result separately, so a load is decided by the result, success and not-found alike", async () => {
    const text = fixtureReader(import.meta.url)("skill-tool.synthetic.jsonl");
    const fake = fakeSpawner({ stdout: [text], exitCode: 0 });
    const out = await collect(createClaudeHarness({ spawn: fake.spawner, bin: "/opt/bin/claude" }).runTurn({ prompt: "hi", cwd: "/w" }, { PATH: "/usr/bin" }));
    const tools = out.filter((e) => e.type === "tool_use" || e.type === "tool_result");
    expect(tools).toEqual([
      { type: "tool_use", id: "toolu_S1", name: "Skill", input: { skill: "fixture-greeter" } },
      { type: "tool_result", id: "toolu_S1", name: "Skill", isError: false, output: "Launching skill: fixture-greeter" },
      { type: "tool_use", id: "toolu_S2", name: "Skill", input: { skill: "no-such-skill" } },
      { type: "tool_result", id: "toolu_S2", name: "Skill", isError: true, output: "Unknown skill: no-such-skill" },
    ]);
  });
});
