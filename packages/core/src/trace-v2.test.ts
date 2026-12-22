import { describe, expect, it } from "vitest";
import { parseTraceLine, skillUseKey, TraceEventV2Schema, eventIdOf } from "./trace-v2.js";

const base = { telemetry: "trace", v: 2, ts: "2026-10-01T10:00:00.000Z", devboxId: "dbx-1", recipe: "web", harness: "claude", turnId: "turn-1", traceId: "a".repeat(32), spanId: "b".repeat(16) };

describe("trace v2 schema", () => {
  it("keeps ordinary tool and skill names and requires event identity", () => {
    const e = { ...base, event: "skill.load", seq: 3, eventId: eventIdOf("turn-1", 3), agentId: "root", skill: "acme-billing-review", outcome: "loaded", evidence: "skill_tool", counted: true, useKey: "k".repeat(16), versionEvidence: "unavailable" };
    expect(TraceEventV2Schema.safeParse(e).success).toBe(true);
    expect(TraceEventV2Schema.safeParse({ ...e, eventId: undefined }).success).toBe(false);
    expect(TraceEventV2Schema.safeParse({ ...e, outcome: "success" }).success).toBe(false);
  });

  it("is strict: an undeclared payload field is rejected, not written", () => {
    const e = { ...base, event: "tool.call", seq: 1, eventId: "turn-1:1", agentId: "root", tool: "Bash", prompt: "leak" };
    expect(TraceEventV2Schema.safeParse(e).success).toBe(false);
  });

  it("labels llm.call accounting so call and turn views cannot be combined", () => {
    const call = { ...base, event: "llm.call", seq: 2, eventId: "turn-1:2", scope: "call", accounting: "call_breakdown", approximate: true, unavailable: ["outputTokens"], inputTokens: 5 };
    expect(TraceEventV2Schema.safeParse(call).success).toBe(true);
    expect(TraceEventV2Schema.safeParse({ ...call, accounting: undefined }).success).toBe(false);
    expect(TraceEventV2Schema.safeParse({ ...call, scope: "turn", accounting: "call_breakdown" }).success).toBe(false);
  });
});

describe("v2 review additions", () => {
  it("an unavailable skill definition has a reason, and running loss counters are allowed on any event", () => {
    const e = { ...base, event: "skill.load", seq: 3, eventId: "turn-1:3", agentId: "root", skill: "x", outcome: "loaded", evidence: "file_read", counted: true, useKey: "k", versionEvidence: "unavailable", versionUnavailable: "ambiguous", lost: 2 };
    expect(TraceEventV2Schema.safeParse(e).success).toBe(true);
    expect(TraceEventV2Schema.safeParse({ ...e, versionUnavailable: "because" }).success).toBe(false);
    expect(TraceEventV2Schema.safeParse({ ...e, lost: -1 }).success).toBe(false);
  });
});

describe("skillUseKey", () => {
  it("is stable per agent, native session, turn and skill and differs across turns", () => {
    const a = skillUseKey({ agentId: "root", nativeSessionId: "s1", turnId: "t1", skill: "pdf" });
    expect(a).toBe(skillUseKey({ agentId: "root", nativeSessionId: "s1", turnId: "t1", skill: "pdf" }));
    expect(a).not.toBe(skillUseKey({ agentId: "root", nativeSessionId: "s1", turnId: "t2", skill: "pdf" }));
    expect(a).not.toBe(skillUseKey({ agentId: "child:x", nativeSessionId: "s1", turnId: "t1", skill: "pdf" }));
    expect(a).not.toBe(skillUseKey({ agentId: "root", nativeSessionId: undefined, turnId: "t1", skill: "pdf" }));
  });
});

describe("parseTraceLine", () => {
  it("still reads a v1 line and marks it legacy", () => {
    const v1 = JSON.stringify({ telemetry: "trace", v: 1, event: "skill.load", ts: "2026-10-01T10:00:00.000Z", traceId: "a".repeat(32), spanId: "b".repeat(16), harness: "claude", skill: "skill" });
    const r = parseTraceLine(v1);
    expect(r).toMatchObject({ ok: true, version: 1, legacy: true });
  });

  it("reads v2, and rejects foreign or malformed lines with a reason", () => {
    const v2 = JSON.stringify({ ...base, event: "tool.call", seq: 1, eventId: "turn-1:1", agentId: "root", tool: "Bash" });
    expect(parseTraceLine(v2)).toMatchObject({ ok: true, version: 2, legacy: false });
    expect(parseTraceLine('{"telemetry":"turn"}')).toMatchObject({ ok: false, reason: "not_trace" });
    expect(parseTraceLine("plain log text")).toMatchObject({ ok: false, reason: "not_json" });
    expect(parseTraceLine(JSON.stringify({ ...base, v: 3, event: "tool.call" }))).toMatchObject({ ok: false, reason: "unsupported_version" });
    expect(parseTraceLine(JSON.stringify({ ...base, event: "tool.call", seq: -1 }))).toMatchObject({ ok: false, reason: "invalid" });
  });
});

describe("devbox-scoped identities (colliding turn ids across devboxes)", () => {
  it("keeps the turn-only forms when no devbox is given, and separates devboxes when one is", () => {
    expect(eventIdOf("t1", 3)).toBe("t1:3");
    expect(eventIdOf("t1", 3, "dbx-a")).not.toBe(eventIdOf("t1", 3, "dbx-b"));
    expect(eventIdOf("t1", 3, "dbx-a")).toBe(eventIdOf("t1", 3, "dbx-a"));
    const k = { agentId: "root", nativeSessionId: "s1", turnId: "t1", skill: "pdf" };
    expect(skillUseKey({ ...k, devboxId: "dbx-a" })).not.toBe(skillUseKey({ ...k, devboxId: "dbx-b" }));
    expect(skillUseKey({ ...k, devboxId: "dbx-a" })).toBe(skillUseKey({ ...k, devboxId: "dbx-a" }));
  });
});
