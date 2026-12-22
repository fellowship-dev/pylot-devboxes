import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eventIdOf, parseTraceLine, TRACE_MAX_EVENTS_PER_TURN, TRACE_V2_SKILL_RESERVE, TraceEventV2Schema, type BootPayload, type CaptureSettings, type ContextBundle, type DebugBundle, type HarnessEvent, type TraceEventV2, type TurnRequest } from "@pylot-devboxes/core";
import { validateBootPayload } from "./hooks.js";
import { DevboxRuntime } from "./runtime.js";
import { silentLogger } from "./system.js";
import { readSkillEvidence, SkillRoots, type SkillFs } from "./skills.js";
import { shrinkBundle, TurnTracer, type TracerOptions } from "./trace.js";
import { TurnQueue } from "./turns.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, gate, healthyGit, payload } from "./test-support/fakes.js";

/** Content that must never reach a metadata trace line. */
const SENTINELS = {
  prompt: "SENTINEL-PROMPT-1b9e please refactor",
  path: "/home/devbox/workspace/acme-private/src/secret.ts",
  repo: "acme-corp/confidential-repo",
  branch: "feature/acme-q4-launch",
  url: "https://internal.acme.example/api?token=xyz",
  secret: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
  output: "SENTINEL-TOOL-OUTPUT",
  text: "SENTINEL-ASSISTANT-TEXT",
};
const SESSION = "native-session-4c1d";
const METADATA: CaptureSettings = { v: 1, metadata: true, context: false };
const WITH_CONTEXT: CaptureSettings = { v: 1, metadata: true, context: true };

/** A Claude-like turn with tools, skills, an MCP tool, usage and content everywhere it can hide. */
function richTurn(): (req: TurnRequest) => AsyncIterable<HarnessEvent> {
  return async function* () {
    yield { type: "session", sessionId: SESSION };
    yield { type: "text", text: `${SENTINELS.text} ${SENTINELS.url}` };
    yield { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: `cat ${SENTINELS.path} && git push origin ${SENTINELS.branch}` } };
    yield { type: "tool_result", id: "toolu_1", name: "Bash", isError: false, output: `${SENTINELS.output} ${SENTINELS.secret}` };
    yield { type: "tool_use", id: "toolu_2", name: "Skill", input: { skill: "acme-billing-review" } };
    yield { type: "tool_result", id: "toolu_2", isError: false, output: SENTINELS.output };
    yield { type: "tool_use", id: "toolu_3", name: "mcp__crm__lookup_contact", input: { q: SENTINELS.prompt } };
    yield { type: "tool_result", id: "toolu_3", isError: true, output: SENTINELS.url };
    yield { type: "tool_use", id: "toolu_4", name: SENTINELS.secret, input: {} };
    yield { type: "usage", inputTokens: 120, outputTokens: 30, cacheReadTokens: 1000, costUsd: 0.02 };
    yield { type: "done", exitCode: 0, sessionId: SESSION, result: SENTINELS.text };
  } as never;
}

function runtimeWith(harness: FakeHarness, lines: string[], opts: { write?: (l: string) => void; submit?: (b: ContextBundle) => Promise<{ stored: boolean; reason?: string }>; submitSkills?: (events: TraceEventV2[]) => Promise<void> } = {}) {
  return new DevboxRuntime({
    exec: new FakeExec(healthyGit).exec,
    fs: new FakeFs(),
    logger: silentLogger,
    harnessFactory: () => harness,
    brokerFactory: () => fakeBroker(),
    proxyFactory: () => new FakeProxy(),
    storeFactory: () => new MemoryStore(),
    config: { home: "/home/dev" },
    idlePersistMs: 0,
    diskProbe: () => undefined,
    version: "9.9.9-test",
    turnTelemetry: () => ({ write: (l) => void lines.push(l) }),
    traceWriter: opts.write ?? ((l) => void lines.push(l)),
    ...(opts.submit ? { contextSubmitter: () => opts.submit! } : {}),
    ...(opts.submitSkills ? { skillSubmitter: () => opts.submitSkills! } : {}),
  });
}

async function runOne(over: Partial<BootPayload>, script = richTurn(), opts: Parameters<typeof runtimeWith>[2] = {}, prompt = `${SENTINELS.prompt} ${SENTINELS.path} ${SENTINELS.secret}`) {
  const harness = new FakeHarness();
  harness.scripts.push(script);
  const lines: string[] = [];
  const runtime = runtimeWith(harness, lines, opts);
  runtime.start(payload({ ...over, repos: [{ repo: SENTINELS.repo, ref: SENTINELS.branch }] }));
  await runtime.whenBooted();
  const { turnId } = runtime.prompt({ prompt });
  await vi.waitFor(() => expect(["done", "failed", "aborted"]).toContain(runtime.turn(turnId)?.status));
  // capture.status is written after the context submission settles.
  await new Promise((r) => setTimeout(r, 5));
  return { runtime, turnId, lines, traces: lines.map((l) => JSON.parse(l)).filter((e) => e.telemetry === "trace") };
}

/** A tracer on a manual clock, observing turns by hand. */
function manual(over: Partial<TracerOptions> = {}) {
  const lines: string[] = [];
  const bundles: ContextBundle[] = [];
  const debugBundles: DebugBundle[] = [];
  let ms = Date.parse("2026-10-20T12:00:00.000Z");
  const tracer = new TurnTracer({
    harness: "claude",
    devboxId: "dbx-1",
    recipe: "web-app",
    region: "us-east-1",
    pylotVersion: "9.9.9-test",
    capture: METADATA,
    write: (l) => void lines.push(l),
    submitContext: async (b) => {
      bundles.push(b);
      return { stored: true };
    },
    submitDebug: async (b) => {
      debugBundles.push(b);
      return { stored: true };
    },
    skillRoots: new SkillRoots({ repoDirs: ["/work/repo"], home: "/home/dev" }),
    now: () => new Date(ms),
    ...over,
  });
  let turnNo = 0;
  const begin = (prompt = "p", id = `turn-${++turnNo}`, model?: string, cwd?: string) => {
    const turn = { id, prompt, status: "running", createdAt: new Date(ms).toISOString(), events: [] } as never;
    let index = 0;
    tracer.observe(turn, { kind: "start", ...(model ? { model } : {}), ...(cwd ? { cwd } : {}) });
    return {
      id,
      ev: (event: HarnessEvent) => (event.type === "model_call" || event.type === "harness_info" ? tracer.observeTraceOnly(turn, event as never) : event.type === "child_tool_use" || event.type === "child_tool_result" || event.type === "child_text" ? tracer.observeTraceOnly(turn, event as never) : tracer.observe(turn, { kind: "event", index: index++, event })),
      end: (status: "done" | "failed" | "aborted" = "done", error?: string) => tracer.observe({ ...(turn as object), status, ...(error ? { error } : {}) } as never, { kind: "end", turn: turn as never }),
    };
  };
  return { tracer, lines, bundles, debugBundles, begin, at: (t: number) => void (ms = Date.parse("2026-10-20T12:00:00.000Z") + t), events: () => lines.map((l) => JSON.parse(l)) };
}

function expectNoContent(text: string) {
  for (const s of [SENTINELS.prompt, SENTINELS.path, SENTINELS.repo, SENTINELS.branch, SENTINELS.url, SENTINELS.secret, SENTINELS.output, SENTINELS.text, SESSION.replace("native", "XX")]) expect(text).not.toContain(s);
}

describe("effective model, harness version, namespace, lineage, accounting caveats, per-skill loss", () => {
  it("records the model the turn runs with (a per-prompt override beats the devbox default), including a turn aborted while queued", () => {
    const m = manual({ model: "default-model" });
    m.begin("a", "t-default").end();
    m.begin("b", "t-override", "override-model-9").end();
    const starts = m.events().filter((e) => e.event === "trace.start");
    expect(starts.map((e) => e.model)).toEqual(["default-model", "override-model-9"]);
    // trace.end repeats it, so a turn summary stands alone in an export.
    expect(m.events().filter((e) => e.event === "trace.end").map((e) => [e.model, e.continuity])).toEqual([["default-model", "new"], ["override-model-9", "new"]]);
    // No start was observed: the end carries the model.
    const queued = manual({ model: "default-model" });
    const turn = { id: "q1", prompt: "p", status: "aborted", createdAt: new Date().toISOString(), events: [] } as never;
    queued.tracer.observe(turn, { kind: "end", turn, model: "override-model-9" });
    expect(queued.events()[0]).toMatchObject({ event: "trace.start", model: "override-model-9" });
  });

  it("writes the harness version when the stream reported one, and says so when it did not", () => {
    const m = manual();
    const a = m.begin("a", "t-a");
    a.ev({ type: "harness_info", version: "2.1.285", model: "x" } as never);
    a.end();
    m.begin("b", "t-b").end();
    const codex = manual({ harness: "codex" });
    codex.begin("c", "t-c").end();
    const ends = [...m.events(), ...codex.events()].filter((e) => e.event === "trace.end");
    expect(ends[0]).toMatchObject({ harnessVersion: "2.1.285" });
    expect(ends[0]).not.toHaveProperty("harnessVersionUnavailable");
    expect(ends[1]).toMatchObject({ harnessVersionUnavailable: "not_reported" });
    expect(ends[1]).not.toHaveProperty("harnessVersion");
    expect(ends[2]).toMatchObject({ harnessVersionUnavailable: "not_reported" });
    // A malformed version is not recorded.
    const bad = manual();
    const b = bad.begin("a", "t-bad");
    b.ev({ type: "harness_info", version: "1.0 \n evil" } as never);
    b.end();
    expect(bad.events().at(-1)).toMatchObject({ harnessVersionUnavailable: "not_reported" });
  });

  it("writes the namespace on every event and the predecessor on trace.start of a restored devbox", () => {
    const m = manual({ namespace: "stack-a", restoredFrom: "dbx-old", sessionId: () => "sess-1", resumed: () => true, restoredSessionId: "sess-1" });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "x", name: "Read" });
    t.end();
    const events = m.events();
    expect(events.length).toBeGreaterThan(2);
    for (const e of events) expect(e.namespace).toBe("stack-a");
    expect(events[0]).toMatchObject({ event: "trace.start", continuity: "restored", restoredFrom: "dbx-old" });
    expect(events.at(-1)).toMatchObject({ event: "trace.end", continuity: "restored", restoredFrom: "dbx-old" });
    const plain = manual();
    plain.begin().end();
    expect(plain.events()[0]).not.toHaveProperty("restoredFrom");
    expect(plain.events()[0]).not.toHaveProperty("namespace");
  });

  it("marks a resumed turn's total as uncertain where this base cannot vouch for it, and a fresh turn as not", () => {
    const resumed = { resumed: () => true, sessionId: () => "sess-1" };
    const codex = manual({ harness: "codex", ...resumed });
    const c = codex.begin();
    c.ev({ type: "usage", inputTokens: 5, outputTokens: 1 });
    c.end();
    expect(codex.events().find((e) => e.event === "llm.call")).toMatchObject({ approximate: true, uncertain: ["resumed_total_unverified"] });
    const claude = manual({ ...resumed });
    const k = claude.begin();
    k.ev({ type: "usage", inputTokens: 5, outputTokens: 1, costUsd: 0.01 });
    k.end();
    expect(claude.events().find((e) => e.event === "llm.call")).toMatchObject({ approximate: true, uncertain: ["cost_may_include_session_total"] });
    const fresh = manual({ harness: "codex" });
    const f = fresh.begin();
    f.ev({ type: "usage", inputTokens: 5, outputTokens: 1 });
    f.end();
    const call = fresh.events().find((e) => e.event === "llm.call")!;
    expect(call.approximate).toBe(false);
    expect(call).not.toHaveProperty("uncertain");
  });

  it("keeps skill evidence when tool events fill the cap, and reports what was lost per skill", () => {
    const m = manual();
    const t = m.begin();
    for (let i = 0; i < TRACE_MAX_EVENTS_PER_TURN; i++) t.ev({ type: "tool_use", name: "Read" });
    t.ev({ type: "tool_use", id: "s-first", name: "Skill", input: { skill: "first-skill" } });
    t.ev({ type: "tool_result", id: "s-first", isError: false, output: "ok" });
    for (let i = 0; i < 150; i++) {
      t.ev({ type: "tool_use", id: `s${i}`, name: "Skill", input: { skill: `skill-${i}` } });
      t.ev({ type: "tool_result", id: `s${i}`, isError: false, output: "ok" });
    }
    t.end();
    const events = m.events();
    const skills = events.filter((e) => e.event === "skill.load");
    expect(skills.some((e) => e.skill === "first-skill" && e.outcome === "loaded")).toBe(true);
    expect(skills).toHaveLength(TRACE_V2_SKILL_RESERVE);
    const end = events.at(-1);
    expect(end.capped).toBe(true);
    // 151 skills x (attempted + loaded) events; the reserve held 200 of them.
    const lost = end.skillEventsLost;
    expect(lost.total).toBe(151 * 2 - TRACE_V2_SKILL_RESERVE);
    expect(lost.skills.reduce((n: number, s: { count: number }) => n + s.count, 0)).toBe(lost.total);
    expect(lost.skills.map((s: { skill: string }) => s.skill)).not.toContain("first-skill");
  });
});

describe("relative skill reads resolve against the turn's own working directory", () => {
  const body = (version: string) => `---\nname: alpha\ndescription: Alpha for ${version}\nversion: ${version}\n---\n`;
  const files: Record<string, string> = { "/work/repo1/.claude/skills/alpha/SKILL.md": body("1.0"), "/work/repo2/.claude/skills/alpha/SKILL.md": body("2.0") };
  const fs: SkillFs = { readFile: (p) => files[p], realpath: (p) => (files[p] === undefined ? undefined : p), isSymlink: () => false, size: (p) => files[p]?.length };
  const roots = new SkillRoots({ repoDirs: ["/work/repo1", "/work/repo2"], home: "/home/dev" });
  const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
  const tracer = () => manual({ harness: "claude", skillRoots: roots, skills: (skill, path) => readSkillEvidence(skill, { roots, fs, ...(path ? { exactPath: path } : {}) }), capture: WITH_CONTEXT });

  it.each([
    ["claude", "Read", { file_path: ".claude/skills/alpha/SKILL.md" }],
    ["claude", "Bash", { command: "cat .claude/skills/alpha/SKILL.md" }],
    ["codex", "shell", { command: "bash -lc 'cat .claude/skills/alpha/SKILL.md'" }],
  ] as const)("%s %s in the second repository records that repository's file", (harness, tool, input) => {
    const m = manual({ harness, skillRoots: roots, skills: (skill, path) => readSkillEvidence(skill, { roots, fs, ...(path ? { exactPath: path } : {}) }) });
    const t = m.begin("p", "t2", undefined, "/work/repo2");
    t.ev({ type: "tool_use", id: "r1", name: tool, input });
    t.ev({ type: "tool_result", id: "r1", isError: false, output: "ok" });
    t.end();
    const load = m.events().find((e) => e.event === "skill.load" && e.outcome === "loaded");
    expect(load).toMatchObject({ skill: "alpha", skillVersion: "2.0", skillHash: hashOf(files["/work/repo2/.claude/skills/alpha/SKILL.md"]!) });
    expect(m.lines.join("\n")).not.toMatch(/\/work\/repo/);
  });

  it("the first repository still resolves for a turn there, and with no cwd the old per-repository search applies", () => {
    const m = tracer();
    const t = m.begin("p", "t1", undefined, "/work/repo1");
    t.ev({ type: "tool_use", id: "r1", name: "Read", input: { file_path: ".claude/skills/alpha/SKILL.md" } });
    t.ev({ type: "tool_result", id: "r1", isError: false, output: "ok" });
    t.end();
    expect(m.events().find((e) => e.event === "skill.load" && e.outcome === "loaded")).toMatchObject({ skillVersion: "1.0" });
    expect(roots.fromPath(".claude/skills/alpha/SKILL.md")?.path).toBe("/work/repo1/.claude/skills/alpha/SKILL.md");
    // A turn's cwd below the repository root resolves relative paths from there.
    expect(roots.fromPath("../.claude/skills/alpha/SKILL.md", "/work/repo2/sub")?.path).toBe("/work/repo2/.claude/skills/alpha/SKILL.md");
    // Named loads keep their ambiguity: two differing copies are not guessed between.
    expect(readSkillEvidence("alpha", { roots, fs })).toEqual({ unavailable: "ambiguous" });
  });
});

describe("skill version and hash evidence is filtered like every other skill string", () => {
  const PATH = "/work/repo/.claude/skills/alpha/SKILL.md";
  const roots = new SkillRoots({ repoDirs: ["/work/repo"], home: "/home/dev" });
  const trace = (version: string, over: Partial<TracerOptions> = {}, capture: CaptureSettings = METADATA) => {
    const files: Record<string, string> = { [PATH]: `---\nname: alpha\ndescription: Alpha\nversion: ${version}\n---\n` };
    const fs: SkillFs = { readFile: (p) => files[p], realpath: (p) => (files[p] === undefined ? undefined : p), isSymlink: () => false, size: (p) => files[p]?.length };
    const m = manual({ capture, skillRoots: roots, skills: (skill, path) => readSkillEvidence(skill, { roots, fs, ...(path ? { exactPath: path } : {}) }), ...over });
    const t = m.begin("p", "t1", undefined, "/work/repo");
    t.ev({ type: "tool_use", id: "r1", name: "Read", input: { file_path: PATH } });
    t.ev({ type: "tool_result", id: "r1", isError: false, output: "ok" });
    t.end();
    return m;
  };

  it.each(["password=hunter2hunter2", "PASSWORD=hunter2", "pw: hunter2", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "glpat-AbCdEfGhIjKlMnOpQrSt1234", "sk_live_AbCdEfGhIjKlMnOp1234"])("a front-matter version of %s never reaches the default metadata trace or the context bundle", (version) => {
    const m = trace(version, {}, WITH_CONTEXT);
    const load = m.events().find((e) => e.event === "skill.load" && e.outcome === "loaded");
    expect(load).toMatchObject({ skill: "alpha", versionEvidence: "file_hash" });
    expect(load).not.toHaveProperty("skillVersion");
    expect(m.lines.join("\n")).not.toMatch(/hunter2|abcdefghijklmnopqrstuvwxyz0123456789|glpat-|sk_live_/);
    expect(JSON.stringify(m.bundles)).not.toMatch(/hunter2|abcdefghijklmnopqrstuvwxyz0123456789|glpat-|sk_live_/);
    expect(m.bundles[0]!.skills[0]).not.toHaveProperty("version");
    expect(m.bundles[0]!.skills[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a version that carries one of the runtime's own exact secret values is dropped; an ordinary version is kept", () => {
    const redact = (t: string) => t.split("canary-9f3a-secret").join("[redacted]");
    expect(trace("1.2.canary-9f3a-secret", { redact }).events().find((e) => e.event === "skill.load" && e.outcome === "loaded")).not.toHaveProperty("skillVersion");
    expect(trace("1.2.3-beta+build.7", { redact }).events().find((e) => e.event === "skill.load" && e.outcome === "loaded")).toMatchObject({ skillVersion: "1.2.3-beta+build.7" });
    expect(trace("not a version at all", { redact }).events().find((e) => e.event === "skill.load" && e.outcome === "loaded")).not.toHaveProperty("skillVersion");
  });
});

describe("capture gating: default off for old payloads, explicit for new", () => {
  it("waits for skill delivery before publishing the terminal turn and sends no task content", async () => {
    const harness = new FakeHarness();
    harness.scripts.push(async function* (request) {
      for await (const event of richTurn()(request)) {
        if (event.type === "done") {
          yield { type: "tool_use", id: "duplicate", name: "Skill", input: { skill: "acme-billing-review" } };
          yield { type: "tool_result", id: "duplicate", name: "Skill", isError: false };
          yield { type: "tool_use", id: "failed", name: "Skill", input: { skill: "acme-missing-skill" } };
          yield { type: "tool_result", id: "failed", name: "Skill", isError: true };
        }
        yield event;
      }
    });
    const lines: string[] = [];
    let acknowledge!: () => void;
    const acknowledgement = new Promise<void>((resolve) => { acknowledge = resolve; });
    const context = vi.fn(async () => ({ stored: true }));
    const submitSkills = vi.fn((_events: TraceEventV2[]) => acknowledgement);
    const runtime = runtimeWith(harness, lines, { submit: context, submitSkills });
    runtime.start(validateBootPayload(payload({ capture: METADATA, skillTelemetry: true })));
    await runtime.whenBooted();
    const { turnId } = runtime.prompt({ prompt: SENTINELS.prompt });
    try {
      await vi.waitFor(() => expect(submitSkills).toHaveBeenCalledTimes(1));
      expect(runtime.turn(turnId)?.status).toBe("running");
      const [events] = submitSkills.mock.calls[0]!;
      expect(events.every(({ event }) => event === "skill.load" || event === "trace.end")).toBe(true);
      expect(events.filter((event) => event.event === "skill.load" && event.counted)).toMatchObject([
        { skill: "acme-billing-review", outcome: "loaded", nativeSessionId: SESSION },
      ]);
      expect(events).toContainEqual(expect.objectContaining({ skill: "acme-missing-skill", outcome: "failed", counted: false }));
      expect(events.at(-1)).toMatchObject({ event: "trace.end", turnId, capture: { metadata: true, context: false, debug: false } });
      for (const sentinel of Object.values(SENTINELS)) expect(JSON.stringify(events)).not.toContain(sentinel);
      expect(context).not.toHaveBeenCalled();
      expect(lines.every((line) => JSON.parse(line).telemetry !== "trace")).toBe(true);
    } finally {
      acknowledge();
    }
    await vi.waitFor(() => expect(runtime.turn(turnId)?.status).toBe("done"));
    expect(submitSkills).toHaveBeenCalledTimes(1);
  });

  it("refuses skill delivery when boot settings enable context or debug capture", () => {
    expect(() => validateBootPayload(payload({ capture: WITH_CONTEXT, skillTelemetry: true }))).toThrow("metadata-only");
    const debug = { tools: ["Read"], until: "2026-12-31T00:00:00.000Z" };
    expect(() => validateBootPayload(payload({ capture: { ...METADATA, debug }, skillTelemetry: true }))).toThrow("metadata-only");
  });

  it("emits nothing without a capture setting, with telemetry false, or with metadata disabled", async () => {
    for (const over of [{}, { telemetry: false }, { capture: { v: 1, metadata: false, context: false } }] as Partial<BootPayload>[]) {
      const { lines, traces, runtime, turnId } = await runOne(over);
      expect(runtime.turn(turnId)?.status).toBe("done");
      expect(traces).toEqual([]);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!).telemetry).toBe("turn");
    }
  });

  it("legacy telemetry:true means metadata only: no context is ever submitted", async () => {
    const submit = vi.fn(async () => ({ stored: true }));
    const { traces } = await runOne({ telemetry: true }, richTurn(), { submit });
    expect(traces.length).toBeGreaterThan(0);
    expect(submit).not.toHaveBeenCalled();
    expect(traces[0]).toMatchObject({ event: "trace.start", capture: { metadata: true, context: false, debug: false } });
  });
});

describe("default operator metadata (R1)", () => {
  it("writes schema-valid v2 events with stable identities and actual names, and no task content", async () => {
    const { traces, lines } = await runOne({ capture: METADATA, model: "claude-sonnet-4-5" }, richTurn());
    for (const e of traces) expect(TraceEventV2Schema.safeParse(e).success).toBe(true);
    for (const l of lines.filter((x) => x.includes('"trace"'))) expect(parseTraceLine(l)).toMatchObject({ ok: true, version: 2 });
    const start = traces[0]!;
    expect(start).toMatchObject({ event: "trace.start", v: 2, harness: "claude", recipe: "web-app", devboxId: payload().devboxId, model: "claude-sonnet-4-5", pylotVersion: "9.9.9-test", continuity: "new", seq: 0 });
    expect(start.turnId).toEqual(expect.any(String));
    // Ordered, gap-free, with deterministic event ids that join to the turn.
    traces.forEach((e, i) => {
      expect(e.seq).toBe(i);
      expect(e.eventId).toBe(eventIdOf(start.turnId, i, start.devboxId));
      expect(e.turnId).toBe(start.turnId);
      expect(e.devboxId).toBe(start.devboxId);
    });
    // Native session identity appears once the harness reports it, and is not invented before.
    expect(start).not.toHaveProperty("nativeSessionId");
    expect(traces.find((e) => e.event === "tool.call" && e.tool === "Bash")).toMatchObject({ nativeSessionId: SESSION, toolInvocationId: "toolu_1", agentId: "root" });
    const names = traces.filter((e) => e.event === "tool.call").map((e) => e.tool);
    expect(names).toEqual(["Bash", "Skill", "mcp__crm__lookup_contact", "(withheld)"]);
    const bashResult = traces.find((e) => e.event === "tool.result" && e.tool === "Bash")!;
    expect(bashResult).toMatchObject({ status: "ok", startedAt: expect.any(String), toolInvocationId: "toolu_1" });
    expect(traces.find((e) => e.event === "tool.result" && e.status === "error")).toMatchObject({ tool: "mcp__crm__lookup_contact", errorClass: "tool_error" });
    expect(traces.at(-1)).toMatchObject({ event: "trace.end", status: "done", toolCalls: 4, toolErrors: 1, emitted: traces.length, dropped: 0, rejected: 0, writeFailures: 0, capped: false, pylotVersion: "9.9.9-test" });
    expect(traces.at(-1)).not.toHaveProperty("errorClass");
    expect(lines.join("")).toContain("acme-billing-review");
    expectNoContent(lines.join(""));
  });

  it("marks restored and continued sessions and never fabricates continuity", () => {
    const m = manual({ resumed: () => true, restoredSessionId: "s-old", sessionId: () => "s-old" });
    const t = m.begin();
    t.end();
    expect(m.events()[0]).toMatchObject({ continuity: "restored", nativeSessionId: "s-old" });
    const c = manual({ resumed: () => true, sessionId: () => "s-live" });
    c.begin().end();
    expect(c.events()[0]).toMatchObject({ continuity: "continued", nativeSessionId: "s-live" });
    const u = manual({ resumed: () => true, sessionId: () => undefined });
    u.begin().end();
    expect(u.events()[0]).toMatchObject({ continuity: "continued" });
    expect(u.events()[0]).not.toHaveProperty("nativeSessionId");
  });

  it("links a retry to the failed invocation it repeats and records child-agent attribution", () => {
    const m = manual();
    const t = m.begin();
    t.ev({ type: "tool_use", id: "a", name: "Bash", input: { command: "make" } });
    t.ev({ type: "tool_result", id: "a", isError: true });
    t.ev({ type: "tool_use", id: "b", name: "Bash", input: { command: "make" } });
    t.ev({ type: "tool_result", id: "b", isError: false });
    t.ev({ type: "tool_use", id: "c", name: "Task", input: { prompt: "inner" } });
    t.ev({ type: "child_tool_use", agentId: "c", id: "x", name: "Grep", input: {} } as never);
    t.ev({ type: "child_tool_result", agentId: "c", id: "x", isError: false } as never);
    t.end();
    const ev = m.events();
    expect(ev.filter((e) => e.event === "tool.call" && e.toolInvocationId === "b")[0]).toMatchObject({ retryOf: "a" });
    expect(ev.filter((e) => e.event === "tool.call" && e.toolInvocationId === "a")[0]).not.toHaveProperty("retryOf");
    const child = ev.find((e) => e.event === "tool.call" && e.tool === "Grep")!;
    expect(child).toMatchObject({ agentId: "child:c", parentToolInvocationId: "c" });
    expect(ev.find((e) => e.event === "tool.result" && e.toolInvocationId === "x")).toMatchObject({ agentId: "child:c", status: "ok" });
    expect(JSON.stringify(ev)).not.toContain('"inner"');
  });
});

describe("faithful skill-use evidence (R2)", () => {
  const skillEvents = (m: ReturnType<typeof manual>) => m.events().filter((e) => e.event === "skill.load");
  const resolver = (skill: string) => (skill === "acme-billing-review" ? { hash: "a".repeat(64), version: "2.1", description: "Reviews billing changes" } : undefined);

  it("a successful Skill invocation is attempted then loaded and counted once, with the observed file hash", () => {
    const m = manual({ skills: resolver });
    const t = m.begin();
    t.ev({ type: "session", sessionId: "s1" });
    t.ev({ type: "tool_use", id: "t1", name: "Skill", input: { skill: "acme-billing-review" } });
    t.ev({ type: "tool_result", id: "t1", isError: false });
    t.end();
    const s = skillEvents(m);
    expect(s.map((e) => [e.outcome, e.counted])).toEqual([["attempted", false], ["loaded", true]]);
    expect(s[1]).toMatchObject({ skill: "acme-billing-review", evidence: "skill_tool", nativeSessionId: "s1", skillHash: "a".repeat(64), skillVersion: "2.1", versionEvidence: "file_hash", toolInvocationId: "t1" });
    expect(s[1].useKey).toBe(s[0].useKey);
    expect(m.events().at(-1)).toMatchObject({ skillCounted: 1, skillLoads: 1 });
  });

  it("a failed attempt alone does not count; retry then success counts once", () => {
    const m = manual({ skills: resolver });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "t1", name: "Skill", input: { skill: "acme-billing-review" } });
    t.ev({ type: "tool_result", id: "t1", isError: true });
    t.end();
    expect(skillEvents(m).map((e) => [e.outcome, e.counted])).toEqual([["attempted", false], ["failed", false]]);
    expect(m.events().at(-1)).toMatchObject({ skillCounted: 0 });

    const r = manual();
    const rt = r.begin();
    rt.ev({ type: "tool_use", id: "t1", name: "Skill", input: { skill: "pdf" } });
    rt.ev({ type: "tool_result", id: "t1", isError: true });
    rt.ev({ type: "tool_use", id: "t2", name: "Skill", input: { skill: "pdf" } });
    rt.ev({ type: "tool_result", id: "t2", isError: false });
    rt.end();
    expect(skillEvents(r).filter((e) => e.counted)).toHaveLength(1);
    expect(skillEvents(r).map((e) => e.outcome)).toEqual(["attempted", "failed", "attempted", "loaded"]);
  });

  it("repeated reads and typed-plus-load in one turn collapse to one use; distinct turns stay distinct", () => {
    const m = manual({ skills: resolver });
    const t = m.begin("/acme-billing-review please check");
    for (const id of ["r1", "r2"]) {
      t.ev({ type: "tool_use", id, name: "Read", input: { file_path: "/home/dev/.claude/skills/acme-billing-review/SKILL.md" } });
      t.ev({ type: "tool_result", id, isError: false, output: "1\t---" });
    }
    t.ev({ type: "tool_use", id: "s", name: "Skill", input: { skill: "acme-billing-review" } });
    t.ev({ type: "tool_result", id: "s", isError: false });
    t.end();
    const s = skillEvents(m);
    expect(s[0]).toMatchObject({ outcome: "requested", evidence: "typed", counted: false });
    const loaded = s.filter((e) => e.outcome === "loaded");
    expect(loaded.map((e) => e.counted)).toEqual([true, false, false]);
    expect(loaded[1].duplicateOf).toBe(loaded[0].eventId);
    expect(loaded[0]).toMatchObject({ evidence: "file_read" });
    expect(m.events().at(-1)).toMatchObject({ skillCounted: 1 });

    const second = m.begin();
    second.ev({ type: "tool_use", id: "z", name: "Skill", input: { skill: "acme-billing-review" } });
    second.ev({ type: "tool_result", id: "z", isError: false });
    second.end();
    const keys = skillEvents(m).filter((e) => e.counted).map((e) => e.useKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("a restored devbox that regenerates the same turn and session ids gets its own event ids and use keys; repeats and replays stay stable", () => {
    const run = (devboxId: string) => {
      const m = manual({ devboxId });
      const t = m.begin("p", "turn-same");
      for (const id of ["a", "b"]) {
        t.ev({ type: "tool_use", id, name: "Skill", input: { skill: "pdf" } });
        t.ev({ type: "tool_result", id, isError: false });
      }
      t.end();
      return m.events();
    };
    const [a, b, a2] = [run("dbx-orig"), run("dbx-restored"), run("dbx-orig")];
    const loaded = (evs: Record<string, any>[]) => evs.filter((e) => e.event === "skill.load" && e.outcome === "loaded");
    expect(loaded(a).map((e) => e.counted)).toEqual([true, false]);
    expect(loaded(a)[1].useKey).toBe(loaded(a)[0].useKey);
    expect(loaded(a)[1].duplicateOf).toBe(loaded(a)[0].eventId);
    expect(loaded(a)[0].useKey).not.toBe(loaded(b)[0].useKey);
    const ids = (evs: Record<string, any>[]) => evs.map((e) => e.eventId);
    expect(ids(a).filter((id) => ids(b).includes(id))).toEqual([]);
    expect(loaded(b)[1].duplicateOf).toBe(loaded(b)[0].eventId);
    expect(loaded(b).map((e) => e.counted)).toEqual([true, false]);
    expect(ids(a2)).toEqual(ids(a));
    expect(loaded(a2).map((e) => e.useKey)).toEqual(loaded(a).map((e) => e.useKey));
  });

  it("recognises Codex shell reads of a skill file and leaves unrelated shell commands alone", () => {
    const m = manual({ harness: "codex" });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "c1", name: "shell", input: { command: "bash -lc \"cat /home/dev/.codex/skills/pdf/SKILL.md\"" } });
    t.ev({ type: "tool_result", id: "c1", isError: false });
    t.ev({ type: "tool_use", id: "c2", name: "shell", input: { command: "rm /home/dev/.codex/skills/pdf/SKILL.md" } });
    t.ev({ type: "tool_result", id: "c2", isError: false });
    t.end();
    expect(skillEvents(m).map((e) => [e.skill, e.outcome, e.evidence])).toEqual([["pdf", "attempted", "file_read"], ["pdf", "loaded", "file_read"]]);
  });

  it("an attempt with no result by the end of the turn is unknown, never loaded", () => {
    const m = manual();
    const t = m.begin();
    t.ev({ type: "tool_use", id: "t1", name: "Skill", input: { skill: "pdf" } });
    t.end("aborted", "aborted");
    expect(skillEvents(m).map((e) => [e.outcome, e.counted])).toEqual([["attempted", false], ["unknown", false]]);
  });

  it("child agents count their own use; a version that cannot be read is reported unavailable", () => {
    const m = manual();
    const t = m.begin();
    t.ev({ type: "tool_use", id: "p", name: "Task", input: {} });
    t.ev({ type: "child_tool_use", agentId: "p", id: "x", name: "Skill", input: { skill: "pdf" } } as never);
    t.ev({ type: "child_tool_result", agentId: "p", id: "x", isError: false } as never);
    t.ev({ type: "tool_use", id: "s", name: "Skill", input: { skill: "pdf" } });
    t.ev({ type: "tool_result", id: "s", isError: false });
    t.end();
    const loaded = skillEvents(m).filter((e) => e.outcome === "loaded");
    expect(loaded.map((e) => [e.agentId, e.counted])).toEqual([["child:p", true], ["root", true]]);
    expect(loaded[0]).toMatchObject({ versionEvidence: "unavailable" });
    expect(loaded[0]).not.toHaveProperty("skillHash");
  });
});

describe("resource accounting labels (R1, scenario 8)", () => {
  it("labels call and turn scopes, approximate durations, unavailable measurements and harness-reported cost", () => {
    const m = manual();
    m.at(1000);
    const t = m.begin();
    t.ev({ type: "model_call", callId: "msg_A", inputTokens: 10, cacheReadTokens: 100 });
    m.at(1600);
    t.ev({ type: "text", text: "x" });
    m.at(2000);
    t.ev({ type: "usage", inputTokens: 18, outputTokens: 457, costUsd: 0.02 });
    t.end();
    const llm = m.events().filter((e) => e.event === "llm.call");
    expect(llm[0]).toMatchObject({ scope: "call", accounting: "call_breakdown", approximate: true, unavailable: ["outputTokens", "cacheWriteTokens"] });
    expect(llm[1]).toMatchObject({ scope: "turn", accounting: "turn_total", approximate: false, unavailable: ["cacheReadTokens", "cacheWriteTokens"], costUsd: 0.02, costKind: "harness_reported" });
    expect(llm[0]).not.toHaveProperty("costKind");
    expect(m.events().at(-1)).toMatchObject({ llmCalls: 1 });
  });

  it("Codex-style turns keep one turn-scope event", () => {
    const m = manual({ harness: "codex" });
    const t = m.begin();
    t.ev({ type: "usage", inputTokens: 50, outputTokens: 7 });
    t.end();
    const llm = m.events().filter((e) => e.event === "llm.call");
    expect(llm).toHaveLength(1);
    expect(llm[0]).toMatchObject({ scope: "turn", accounting: "turn_total" });
    expect(llm[0]).not.toHaveProperty("costKind");
  });
});

describe("capture health and limits (R7, scenario 9)", () => {
  it("a throwing writer never fails the turn and the write failures are counted in later events", async () => {
    let n = 0;
    const lines: string[] = [];
    const { runtime, turnId } = await runOne({ capture: METADATA }, richTurn(), {
      write: (l) => {
        if (++n === 3) throw new Error("CloudWatch unavailable");
        lines.push(l);
      },
    });
    expect(runtime.turn(turnId)?.status).toBe("done");
    const end = lines.map((l) => JSON.parse(l)).find((e) => e.event === "trace.end")!;
    expect(end).toMatchObject({ writeFailures: 1 });
    const seqs = lines.map((l) => JSON.parse(l).seq);
    expect(seqs).not.toContain(2);
    expect(seqs).toContain(3);
  });

  it("caps events per turn, keeps trace.end and reports the cap", () => {
    const m = manual();
    const t = m.begin();
    for (let i = 0; i < TRACE_MAX_EVENTS_PER_TURN + 50; i++) t.ev({ type: "tool_use", name: "Read" });
    t.end();
    // Tool events stop at the cap less the skill reserve; trace.end always closes the trace.
    const written = TRACE_MAX_EVENTS_PER_TURN - TRACE_V2_SKILL_RESERVE;
    expect(m.lines).toHaveLength(written);
    expect(JSON.parse(m.lines.at(-1)!)).toMatchObject({ event: "trace.end", toolCalls: TRACE_MAX_EVENTS_PER_TURN + 50, dropped: TRACE_MAX_EVENTS_PER_TURN + 50 - (written - 2), capped: true });
  });

  it("an invalid optional field is rejected and counted, not written", () => {
    const m = manual({ model: "../../etc/passwd model" });
    const t = m.begin();
    t.ev({ type: "usage", inputTokens: -5, outputTokens: 1.5, costUsd: Number.NaN });
    t.end();
    const ev = m.events();
    expect(ev[0]).not.toHaveProperty("model");
    expect(ev[1]).toMatchObject({ event: "llm.call", scope: "turn", unavailable: ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] });
    expect(ev[1]).not.toHaveProperty("costUsd");
  });

  it("ignores native auth renewals", () => {
    const m = manual({ harness: "codex" });
    const turn = { id: "t", prompt: "Native auth renewal", status: "running", kind: "auth-renew", createdAt: new Date().toISOString(), events: [] } as never;
    m.tracer.observe(turn, { kind: "start" });
    m.tracer.observe(turn, { kind: "end", turn });
    expect(m.lines).toEqual([]);
  });

  it("a tracer whose clock breaks never reaches the queue", async () => {
    const tracer = new TurnTracer({ harness: "codex", devboxId: "d", recipe: "r", capture: METADATA, write: () => undefined, random: () => { throw new Error("no entropy"); }, now: () => { throw new Error("no clock"); } });
    const harness = new FakeHarness();
    harness.scripts.push(richTurn());
    const q = new TurnQueue({ harness, env: () => ({}), observe: (t, u) => tracer.observe(t, u) });
    const t = q.enqueue({ prompt: "x", cwd: "/w" });
    await q.idle();
    expect(t.status).toBe("done");
  });

  it("traces failed and aborted turns with a coarse error class only", async () => {
    const failed = await runOne({ capture: METADATA }, async function* () {
      yield { type: "error", message: `git clone ${SENTINELS.url} failed: 401 Unauthorized for ${SENTINELS.repo}` } as HarnessEvent;
      yield { type: "done", exitCode: 1 } as HarnessEvent;
    });
    expect(failed.traces.at(-1)).toMatchObject({ event: "trace.end", status: "failed", errorClass: "auth" });
    expectNoContent(failed.lines.join(""));

    const harness = new FakeHarness();
    const g = gate();
    harness.scripts.push(g.script);
    const lines: string[] = [];
    const runtime = runtimeWith(harness, lines);
    runtime.start(payload({ capture: METADATA }));
    await runtime.whenBooted();
    const running = runtime.prompt({ prompt: SENTINELS.prompt }).turnId;
    const queued = runtime.prompt({ prompt: SENTINELS.prompt }).turnId;
    await vi.waitFor(() => expect(runtime.turn(running)?.status).toBe("running"));
    runtime.abort(queued);
    runtime.abort(running);
    await vi.waitFor(() => expect(runtime.turn(running)?.status).toBe("aborted"));
    const ends = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "trace.end");
    expect(ends).toHaveLength(2);
    for (const e of ends) expect(e).toMatchObject({ status: "aborted", errorClass: "aborted" });
  });

  it("model_call and child events reach the tracer only, never the turn, its stream or the cost record", async () => {
    const { runtime, turnId, lines, traces } = await runOne({ capture: METADATA }, async function* () {
      yield { type: "model_call", callId: "msg_STREAM_SENTINEL", inputTokens: 10 } as HarnessEvent;
      yield { type: "tool_use", id: "p", name: "Task", input: {} } as HarnessEvent;
      yield { type: "child_tool_use", agentId: "p", id: "x", name: "Grep", input: {} } as HarnessEvent;
      yield { type: "child_tool_result", agentId: "p", id: "x", isError: false } as HarnessEvent;
      yield { type: "usage", inputTokens: 30, outputTokens: 50 } as HarnessEvent;
      yield { type: "done", exitCode: 0 } as HarnessEvent;
    });
    const turn = runtime.turn(turnId)!;
    expect(turn.events.map((e) => e.type)).toEqual(["tool_use", "usage", "done"]);
    const frames = JSON.stringify(runtime.stream.replay(0).frames);
    expect(frames).not.toContain("child_tool");
    expect(frames).not.toContain("model_call");
    expect(traces.filter((e) => e.event === "tool.call").map((e) => e.tool)).toEqual(["Task", "Grep"]);
    expect(JSON.parse(lines.find((l) => l.includes('"telemetry":"turn"'))!)).toMatchObject({ inputTokens: 30, outputTokens: 50 });
  });
});

describe("private context capture (R3, R5, scenario 2 and 6)", () => {
  const resolver = (skill: string) => (skill === "acme-billing-review" ? { hash: "a".repeat(64), version: "2.1", description: "Reviews billing changes" } : undefined);

  it("disabled: no bundle is built or submitted and no task text exists anywhere", async () => {
    const submit = vi.fn(async () => ({ stored: true }));
    const { lines } = await runOne({ capture: METADATA }, richTurn(), { submit });
    expect(submit).not.toHaveBeenCalled();
    expectNoContent(lines.join(""));
  });

  it("enabled: submits a bounded, credential-filtered, role-tagged bundle and records the real outcome", async () => {
    const bundles: ContextBundle[] = [];
    const { traces, lines } = await runOne({ capture: WITH_CONTEXT }, richTurn(), {
      submit: async (b) => {
        bundles.push(b);
        return { stored: true };
      },
    });
    expect(bundles).toHaveLength(1);
    const b = bundles[0]!;
    expect(b).toMatchObject({ schema: "pylot.context.v1", turnId: traces[0]!.turnId, devboxId: payload().devboxId, nativeSessionId: SESSION });
    expect(b.request).toMatchObject({ role: "user", origin: "user_prompt", availability: "present", truncated: false, redacted: true });
    expect(b.request.text).toContain("SENTINEL-PROMPT-1b9e");
    expect(JSON.stringify(b)).not.toContain(SENTINELS.secret);
    expect(b.parent).toMatchObject({ availability: "missing", reason: "no_previous_turn" });
    expect(b.responses[0]).toMatchObject({ role: "assistant", origin: "agent_response" });
    // Tool output, tool input and file bodies are not part of private content capture.
    expect(JSON.stringify(b)).not.toContain(SENTINELS.output);
    expect(b).not.toHaveProperty("debug");
    expect(b.version).toBe(1);
    expect(traces.find((e) => e.event === "trace.start")).toMatchObject({ capture: { context: true, debug: false } });
    expect(traces.some((e) => e.event === "trace.end")).toBe(true);
    const status = traces.find((e) => e.event === "capture.status")!;
    expect(status).toMatchObject({ sink: "context", outcome: "stored" });
    expect(traces.indexOf(status)).toBeGreaterThan(traces.findIndex((e) => e.event === "trace.end"));
    // Metadata lines still carry no task content when context capture is on.
    expectNoContent(lines.join(""));
  });

  it("flags truncation and missing skill definitions instead of reconstructing them", () => {
    const m = manual({ capture: WITH_CONTEXT, skills: resolver });
    const t = m.begin("x".repeat(20_000));
    t.ev({ type: "tool_use", id: "a", name: "Skill", input: { skill: "acme-billing-review" } });
    t.ev({ type: "tool_result", id: "a", isError: false });
    t.ev({ type: "tool_use", id: "b", name: "Skill", input: { skill: "pdf" } });
    t.ev({ type: "tool_result", id: "b", isError: false });
    t.end();
    const b = m.bundles[0]!;
    expect(b.request.truncated).toBe(true);
    expect(b.request.bytes).toBe(20_000);
    expect(Buffer.byteLength(b.request.text!)).toBeLessThanOrEqual(4096);
    const complete = b.skills.find((s) => s.skill === "acme-billing-review")!;
    expect(complete).toMatchObject({ availability: "present", description: "Reviews billing changes", version: "2.1", hash: "a".repeat(64) });
    const incomplete = b.skills.find((s) => s.skill === "pdf")!;
    expect(incomplete).toMatchObject({ availability: "missing", reason: "definition_not_found" });
    expect(incomplete).not.toHaveProperty("description");
    expect(b.health.complete).toBe(false);
    expect(b.health.missing).toContain("skill:pdf");
  });

  it("carries the previous request of the session as parent context, and says so when it cannot", () => {
    const m = manual({ capture: WITH_CONTEXT, resumed: () => true, restoredSessionId: "s1", sessionId: () => "s1" });
    m.begin("first request").end();
    m.begin("second request").end();
    expect(m.bundles[0]!.parent).toMatchObject({ availability: "missing", reason: "restored_session_history_unavailable" });
    expect(m.bundles[1]!.parent).toMatchObject({ availability: "present", role: "user", origin: "parent_context", text: "first request" });
  });

  it("a failing or throwing submission leaves the turn healthy and the failure visible", async () => {
    for (const submit of [async () => ({ stored: false, reason: "broker_unsupported" }), async () => { throw new Error("boom"); }] as never[]) {
      const { runtime, turnId, traces } = await runOne({ capture: WITH_CONTEXT }, richTurn(), { submit });
      expect(runtime.turn(turnId)?.status).toBe("done");
      expect(traces.find((e) => e.event === "capture.status")).toMatchObject({ sink: "context", outcome: "failed" });
    }
  });

  it("an oversized bundle is shrunk in order, loudly, and one that cannot fit is reported rather than submitted", () => {
    // Escape-heavy skill descriptions inflate when serialised; 64 of them overflow the bundle.
    const m = manual({ capture: WITH_CONTEXT, skills: (skill) => ({ hash: "a".repeat(64), version: "1", description: '"\n'.repeat(500) + skill }) });
    const t = m.begin("review");
    for (let i = 0; i < 64; i++) {
      t.ev({ type: "tool_use", id: `s${i}`, name: "Skill", input: { skill: `skill-${i}` } });
      t.ev({ type: "tool_result", id: `s${i}`, isError: false });
    }
    t.end();
    const b = m.bundles[0]!;
    expect(Buffer.byteLength(JSON.stringify(b))).toBeLessThanOrEqual(98_304);
    expect(b.health.missing).toContain("skill-descriptions:oversize");
    expect(b.health.complete).toBe(false);
    expect(b.skills).toHaveLength(64);
    expect(b.skills.every((s) => s.descriptionTruncated === true && s.hash !== undefined)).toBe(true);

    // Direct: debug entries are trimmed from the end first, and a request that alone is too large is cut.
    const item = (text: string) => ({ role: "user" as const, origin: "user_prompt" as const, availability: "present" as const, text, bytes: text.length, truncated: false, redacted: false });
    const big = { schema: "pylot.context.v1" as const, version: 1, devboxId: "d", turnId: "t", recipe: "r", harness: "claude", capturedAt: "2026-10-20T12:00:00.000Z", request: item("x".repeat(200_000)), parent: item("p"), responses: [item("r")], childOutputs: [item("c".repeat(60_000))], skills: [], health: { complete: true, missing: [] as string[] } };
    const shrunk = shrinkBundle(big);
    expect(shrunk.size).toBeLessThanOrEqual(98_304);
    expect(shrunk.bundle.health.missing).toEqual(expect.arrayContaining(["child-output:oversize", "responses:oversize", "request:oversize"]));
    expect(shrunk.bundle.request.truncated).toBe(true);
  });

  it("debug capture is bounded to listed tools and its expiry; it is separate from context capture", () => {
    const until = "2026-10-20T13:00:00.000Z";
    const m = manual({ capture: { v: 1, metadata: true, context: false, debug: { tools: ["Bash"], until } } });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "a", name: "Bash", input: { command: `echo ${SENTINELS.secret} ok` } });
    t.ev({ type: "tool_result", id: "a", isError: false, output: "y".repeat(20_000) });
    t.ev({ type: "tool_use", id: "b", name: "Read", input: { file_path: "/x" } });
    t.ev({ type: "tool_result", id: "b", isError: false, output: "file body" });
    m.at(2 * 3_600_000);
    t.ev({ type: "tool_use", id: "c", name: "Bash", input: { command: "late" } });
    t.ev({ type: "tool_result", id: "c", isError: false, output: "late out" });
    t.end();
    // Debug payloads are a distinct control: their own bundle, and no context bundle exists when context capture is off.
    expect(m.bundles).toEqual([]);
    const b = m.debugBundles[0]!;
    expect(b).toMatchObject({ schema: "pylot.debug.v1", version: 1, turnId: "turn-1" });
    expect(b.debug.map((d) => d.toolInvocationId)).toEqual(["a"]);
    expect(b.debug[0]!.output!.truncated).toBe(true);
    expect(JSON.stringify(b)).not.toContain(SENTINELS.secret);
    expect(JSON.stringify(b)).not.toContain("file body");
    expect(m.events()[0]).toMatchObject({ capture: { context: false, debug: true } });
    // Context capture on as well: two objects, and the context bundle carries no tool payloads.
    const both = manual({ capture: { v: 1, metadata: true, context: true, debug: { tools: ["Bash"], until } } });
    const bt = both.begin("do it");
    bt.ev({ type: "tool_use", id: "a", name: "Bash", input: { command: "ls" } });
    bt.ev({ type: "tool_result", id: "a", isError: false, output: "out" });
    bt.end();
    expect(both.bundles).toHaveLength(1);
    expect(JSON.stringify(both.bundles[0])).not.toContain('"out"');
    expect(both.debugBundles).toHaveLength(1);
  });
});

describe("debug capture withholds credential stores and secret fields (R3)", () => {
  const until = "2026-10-20T13:00:00.000Z";
  const debugOf = (events: HarnessEvent[], tools = ["Bash", "Read", "shell"]) => {
    const m = manual({ capture: { v: 1, metadata: true, context: false, debug: { tools, until } } });
    const t = m.begin();
    for (const e of events) t.ev(e);
    t.end();
    return m.debugBundles[0]!;
  };

  it("withholds the output of a command or read that dumps the environment or a credential file, whatever it looks like", () => {
    const opaque = "plain-opaque-value-zz91";
    const b = debugOf([
      { type: "tool_use", id: "a", name: "Bash", input: { command: "printenv" } },
      { type: "tool_result", id: "a", isError: false, output: `HOME=/home/dev\nAPP_KEY=${opaque}` },
      { type: "tool_use", id: "b", name: "Read", input: { file_path: "/home/dev/.aws/credentials" } },
      { type: "tool_result", id: "b", isError: false, output: `[default]\naws_secret_access_key = ${opaque}` },
      { type: "tool_use", id: "c", name: "shell", input: { command: ["bash", "-lc", "cat ~/.netrc"] } },
      { type: "tool_result", id: "c", isError: false, output: `machine h login u password ${opaque}` },
      { type: "tool_use", id: "d", name: "Bash", input: { command: "ls src" } },
      { type: "tool_result", id: "d", isError: false, output: "index.ts" },
    ]);
    expect(JSON.stringify(b)).not.toContain(opaque);
    expect(b.debug.slice(0, 3).map((d) => d.output!.availability)).toEqual(["withheld", "withheld", "withheld"]);
    expect(b.debug[3]!.output).toMatchObject({ availability: "present", text: "index.ts" });
  });

  it("masks secrets inside JSON that sits in a tool input before it is serialized, and the runtime's exact secrets whatever the escaping", () => {
    const quoted = 'ab"cd-runtime-secret-9';
    const m = manual({ capture: { v: 1, metadata: true, context: false, debug: { tools: ["Bash"], until } }, redact: (t) => t.split(quoted).join("[redacted]") });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "a", name: "Bash", input: { command: 'echo "{\"password\":\"hunter2hunter2\"}" && echo "{\"token\":\"abcd1234efgh\"}"', note: `use ${quoted}`, nested: { args: ['{"pw":"canary7x"}'] } } });
    t.ev({ type: "tool_result", id: "a", isError: false, output: "ok" });
    t.ev({ type: "tool_use", id: "b", name: "Bash", input: { command: 'echo "{\"name\":\"alice\",\"note\":\"password reset\"}"' } });
    t.ev({ type: "tool_result", id: "b", isError: false, output: "ok" });
    t.end();
    const b = m.debugBundles[0]!;
    const text = JSON.stringify(b);
    for (const s of ["hunter2hunter2", "abcd1234efgh", "canary7x", "runtime-secret-9", 'ab\\"cd']) expect(text).not.toContain(s);
    expect(b.debug[0]!.input!.redacted).toBe(true);
    // Ordinary quoted JSON and prose in the same kind of input survive.
    expect(b.debug[1]!.input!.text).toContain("alice");
    expect(b.debug[1]!.input!.text).toContain("password reset");
  });

  it("removes JSON-quoted and flag credentials from a command and its output", () => {
    const b = debugOf([
      { type: "tool_use", id: "a", name: "Bash", input: { command: "curl -u admin:hunter2hunter2 --password hunter3hunter3 https://x.example" } },
      { type: "tool_result", id: "a", isError: false, output: '{"accessToken":"opaqueAccess123","password":"opaquePass456"}' },
    ]);
    const text = JSON.stringify(b);
    for (const s of ["hunter2hunter2", "hunter3hunter3", "opaqueAccess123", "opaquePass456"]) expect(text).not.toContain(s);
    expect(b.debug[0]!.output!.redacted).toBe(true);
  });
});

describe("review round: skill roots, redaction, child output, flush, health (issue 39)", () => {
  const readOf = (id: string, file_path: string): HarnessEvent[] => [
    { type: "tool_use", id, name: "Read", input: { file_path } },
    { type: "tool_result", id, isError: false, output: "1\t---" },
  ];
  const skillEvents = (m: ReturnType<typeof manual>) => m.events().filter((e) => e.event === "skill.load");

  it("reading a repository's own skills/<name>/SKILL.md is not a skill use, unless that root is configured", () => {
    const plain = manual();
    const t = plain.begin();
    for (const e of readOf("r1", "/work/repo/skills/pylot-cli/SKILL.md")) t.ev(e);
    t.end();
    expect(skillEvents(plain)).toEqual([]);
    expect(plain.events().at(-1)).toMatchObject({ skillLoads: 0, skillCounted: 0 });

    const vendored = manual({ skillRoots: new SkillRoots({ repoDirs: ["/work/repo"], home: "/home/dev", extra: ["skills"] }) });
    const v = vendored.begin();
    for (const e of readOf("r1", "/work/repo/skills/pylot-cli/SKILL.md")) v.ev(e);
    v.end();
    expect(skillEvents(vendored).map((e) => [e.skill, e.outcome, e.counted])).toEqual([["pylot-cli", "attempted", false], ["pylot-cli", "loaded", true]]);
  });

  it("a failed read does not count, and a Codex shell read with a non-zero exit does not count", () => {
    const m = manual({ harness: "codex" });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "c1", name: "shell", input: { command: "cat /home/dev/.codex/skills/pdf/SKILL.md" } });
    t.ev({ type: "tool_result", id: "c1", isError: true });
    t.ev({ type: "tool_use", id: "c2", name: "shell", input: { command: "cat /home/dev/.codex/skills/pdf/SKILL.md | head" } });
    t.ev({ type: "tool_result", id: "c2", isError: false });
    t.end();
    expect(skillEvents(m).map((e) => [e.outcome, e.counted])).toEqual([["attempted", false], ["failed", false]]);
  });

  it("evidence unavailable carries its reason; the hash comes from the file read, not a name lookup", () => {
    const seen: (string | undefined)[] = [];
    const m = manual({
      skills: (skill, path) => {
        seen.push(path);
        return skill === "amb" ? { unavailable: "ambiguous" } : { hash: "b".repeat(64) };
      },
    });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "a", name: "Skill", input: { skill: "amb" } });
    t.ev({ type: "tool_result", id: "a", isError: false });
    for (const e of readOf("b", "/work/repo/.claude/skills/pdf/SKILL.md")) t.ev(e);
    t.end();
    const loaded = skillEvents(m).filter((e) => e.outcome === "loaded");
    expect(loaded[0]).toMatchObject({ versionEvidence: "unavailable", versionUnavailable: "ambiguous" });
    expect(loaded[0]).not.toHaveProperty("skillHash");
    expect(loaded[1]).toMatchObject({ versionEvidence: "file_hash", skillHash: "b".repeat(64) });
    expect(seen).toEqual([undefined, "/work/repo/.claude/skills/pdf/SKILL.md"]);
  });

  it("fork and restore: only live events are traced, so inherited history is not recounted; the same events delivered again deduplicate by id", () => {
    const run = () => {
      const m = manual({ resumed: () => true, restoredSessionId: "s1", sessionId: () => "s1" });
      const first = m.begin("one", "turn-a");
      first.ev({ type: "tool_use", id: "x", name: "Skill", input: { skill: "pdf" } });
      first.ev({ type: "tool_result", id: "x", isError: false });
      first.end();
      const second = m.begin("two", "turn-b");
      second.ev({ type: "tool_use", id: "y", name: "Skill", input: { skill: "pdf" } });
      second.ev({ type: "tool_result", id: "y", isError: false });
      second.end();
      return m;
    };
    const a = run();
    const counted = skillEvents(a).filter((e) => e.counted);
    expect(counted.map((e) => e.turnId)).toEqual(["turn-a", "turn-b"]);
    expect(new Set(counted.map((e) => e.useKey)).size).toBe(2);
    // A replayed delivery of the same turns yields identical event ids.
    const b = run();
    expect(skillEvents(b).map((e) => e.eventId)).toEqual(skillEvents(a).map((e) => e.eventId));
  });

  it("child agents add no model calls or usage: llmCalls and call-scope events are unchanged", () => {
    const m = manual();
    const t = m.begin();
    t.ev({ type: "model_call", callId: "m1", inputTokens: 5 });
    t.ev({ type: "tool_use", id: "p", name: "Task", input: {} });
    t.ev({ type: "child_tool_use", agentId: "p", id: "c", name: "Bash", input: { command: "ls" } } as never);
    t.ev({ type: "child_tool_result", agentId: "p", id: "c", isError: false } as never);
    t.ev({ type: "usage", inputTokens: 5, outputTokens: 2 });
    t.end();
    const llm = m.events().filter((e) => e.event === "llm.call");
    expect(llm.map((e) => e.scope)).toEqual(["call", "turn"]);
    expect(m.events().at(-1)).toMatchObject({ llmCalls: 1 });
  });

  it("child agent output goes into the bundle with its own origin and is bounded", () => {
    const m = manual({ capture: WITH_CONTEXT });
    const t = m.begin("delegate");
    t.ev({ type: "tool_use", id: "p", name: "Task", input: {} });
    t.ev({ type: "child_text", agentId: "p", text: `child said ${SENTINELS.secret} ` + "z".repeat(10_000) } as never);
    t.ev({ type: "text", text: "parent reply" });
    t.end();
    const b = m.bundles[0]!;
    expect(b.childOutputs).toHaveLength(1);
    expect(b.childOutputs[0]).toMatchObject({ role: "assistant", origin: "child_agent", truncated: true, redacted: true });
    expect(JSON.stringify(b.childOutputs)).not.toContain(SENTINELS.secret);
    expect(b.responses.map((r) => r.text)).toEqual(["parent reply"]);
    expect(b.responses[0]!.origin).toBe("agent_response");
  });

  it("scrubs the runtime's own exact token values from names and context, not just token shapes", () => {
    const TOKEN = "runtime-session-token-0123456789";
    const m = manual({ capture: WITH_CONTEXT, redact: (text) => text.split(TOKEN).join("[redacted]") });
    const t = m.begin(`use ${TOKEN} to log in`);
    t.ev({ type: "text", text: `I will use ${TOKEN}` });
    t.ev({ type: "tool_use", id: "a", name: `tool_${TOKEN}`, input: {} });
    t.end();
    const all = m.lines.join("") + JSON.stringify(m.bundles);
    expect(all).not.toContain(TOKEN);
    expect(m.events().find((e) => e.event === "tool.call")).toMatchObject({ tool: "(withheld)" });
    expect(m.bundles[0]!.request).toMatchObject({ redacted: true });
  });

  it("running loss counters appear in later events, not only in trace.end", () => {
    let n = 0;
    const lines: string[] = [];
    const m = manual({
      write: (l) => {
        if (++n === 2) throw new Error("disk full");
        lines.push(l);
      },
    });
    const t = m.begin();
    t.ev({ type: "tool_use", id: "a", name: "Read", input: {} });
    t.ev({ type: "tool_result", id: "a", isError: false });
    t.end();
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).not.toHaveProperty("lost");
    expect(parsed.slice(1).every((e) => e.lost === 1)).toBe(true);
  });

  it("flush waits for a slow submission, and reports what it could not wait for as pending_lost", async () => {
    let release: (() => void) | undefined;
    const slow = () => new Promise<{ stored: boolean }>((resolve) => (release = () => resolve({ stored: true })));
    const m = manual({ capture: WITH_CONTEXT, submitContext: slow });
    m.begin("x").end();
    const lost = await m.tracer.flush(10);
    expect(lost).toEqual({ pending: 1 });
    expect(m.events().filter((e) => e.event === "capture.status")).toMatchObject([{ sink: "context", outcome: "failed", reason: "pending_lost" }]);
    // A late settlement does not write a second, contradicting status.
    release!();
    await new Promise((r) => setTimeout(r, 5));
    expect(m.events().filter((e) => e.event === "capture.status")).toHaveLength(1);

    const ok = manual({ capture: WITH_CONTEXT, submitContext: async () => (await new Promise((r) => setTimeout(r, 30)), { stored: true }) });
    ok.begin("y").end();
    expect(await ok.tracer.flush(1_000)).toEqual({ pending: 0 });
    expect(ok.events().filter((e) => e.event === "capture.status")).toMatchObject([{ outcome: "stored" }]);
  });

  it("a runtime that is flushed right after a turn has stored the bundle before it goes away", async () => {
    const stored: ContextBundle[] = [];
    const harness = new FakeHarness();
    harness.scripts.push(richTurn());
    const lines: string[] = [];
    const runtime = runtimeWith(harness, lines, { submit: async (b) => (await new Promise((r) => setTimeout(r, 400)), stored.push(b), { stored: true }) });
    runtime.start(payload({ capture: WITH_CONTEXT }));
    await runtime.whenBooted();
    const { turnId } = runtime.prompt({ prompt: "go" });
    await vi.waitFor(() => expect(runtime.turn(turnId)?.status).toBe("done"));
    expect(stored).toHaveLength(0);
    await runtime.flushTelemetry(2_000);
    expect(stored).toHaveLength(1);
    expect(lines.map((l) => JSON.parse(l)).some((e) => e.event === "capture.status" && e.outcome === "stored")).toBe(true);
  });
});
