import { createHash, randomBytes } from "node:crypto";
import {
  boundedExcerpt,
  filterCredentials,
  CAPTURE_LIMITS,
  CaptureSettingsSchema,
  classifyTurnError,
  CONTEXT_SCHEMA,
  DEBUG_SCHEMA,
  debugCaptures,
  readsCredentialStore,
  eventIdOf,
  safeName,
  SAFE_MODEL_NAME,
  skillUseKey,
  TOKEN_FIELDS,
  TRACE_MAX_DURATION_MS,
  TRACE_V2_MAX_EVENTS_PER_TURN,
  TRACE_V2_SKILL_RESERVE,
  TRACE_V2_VERSION,
  truncateUtf8,
  TraceEventV2Schema,
  type BootPayload,
  type CaptureSettings,
  type ContextBundle,
  type ContextItem,
  type DebugBundle,
  type DebugEntry,
  type HarnessEvent,
  type HarnessId,
  type SkillContext,
  type SkillOutcome,
  type TraceOnlyEvent,
  type TraceEventV2,
  type TraceV2EventType,
  type Turn,
  type TurnRecordStatus,
} from "@pylot-devboxes/core";
import { detectSkillUse, typedSkillRequest, type DetectedSkill, type SkillEvidenceResult, type SkillRoots } from "./skills.js";
import type { TurnUpdate } from "./turns.js";

/**
 * Agent traces v2 (docs/adr/0008-telemetry.md, "Amendment 2026-10-24"). Built
 * only when the boot payload enables capture; otherwise the runtime never
 * constructs one.
 *
 * The tracer watches each turn's start, harness events and end, and writes one
 * JSON line (`telemetry: "trace"`, `v: 2`) per event to its writer: stdout in
 * the VM, which is the devbox's own CloudWatch log stream. Every event is
 * built from an allowlist of metadata, schema-validated and written best
 * effort: any failure, including the writer throwing, is swallowed and
 * counted, so a trace can never fail, block or reorder a turn. What it could
 * not write is visible: sequence numbers are gapless per turn, so a missing
 * number is a dropped, rejected or unwritten event, and trace.end reports the
 * counts.
 *
 * Metadata only: names, ids, outcomes, timings and token counts. Task content
 * (request, responses, skill descriptions) goes to the separate context
 * bundle, built only when context capture is on and handed to
 * `submitContext`, never into a trace line. Targeted debug capture adds
 * bounded tool input/output excerpts to that bundle, for listed tools until
 * the setting expires.
 *
 * Harness coverage (core's HARNESS_SKILL_DETECTION): tool calls and results
 * are exact for both harnesses. Skill use is the `Skill` tool and skill-file
 * reads for Claude Code, skill-file reads for Codex; other harnesses report no
 * skill evidence. Child-agent tool calls are visible for Claude Code only.
 * `llm.call` scope "call" (Claude Code) and scope "turn" (both harnesses)
 * describe the same tokens: `accounting` says which is the total.
 */

/**
 * The capture settings a boot payload asks for, or undefined for no tracing.
 * `capture` wins; the legacy `telemetry: true` means ordinary metadata only.
 * Context and debug capture need metadata capture: with metadata off nothing is traced.
 */
export function effectiveCapture(payload: Pick<BootPayload, "capture" | "telemetry">): CaptureSettings | undefined {
  if (payload.capture !== undefined) {
    const parsed = CaptureSettingsSchema.safeParse(payload.capture);
    return parsed.success && parsed.data.metadata ? parsed.data : undefined;
  }
  return payload.telemetry === true ? { v: 1, metadata: true, context: false } : undefined;
}

export interface TracerOptions {
  harness: HarnessId;
  devboxId: string;
  recipe: string;
  region?: string;
  /** Written on every event so an export separates this stack from one whose namespace starts with it. */
  namespace?: string;
  pylotVersion?: string;
  /** The devbox's default model; a turn's own (per-prompt) model, when the queue reports one, replaces it on trace.start. */
  model?: string;
  capture: CaptureSettings;
  write: (line: string, event: TraceEventV2) => void;
  /** Stores one context bundle (the broker, in the VM). Absent: context capture cannot be delivered and says so. */
  submitContext?: (bundle: ContextBundle) => Promise<{ stored: boolean; reason?: string }>;
  /** Whether a harness session exists when a turn starts (the turn resumes a conversation). */
  resumed?: () => boolean;
  /** The harness's native session id, when known at turn start. */
  sessionId?: () => string | undefined;
  /** The session id restored from a checkpoint at boot: the first turn on it is "restored". */
  restoredSessionId?: string;
  /** The devbox this one was restored from, written on trace.start. */
  restoredFrom?: string;
  /** Stores one debug bundle (tool input/output excerpts); a separate object and grant from the context bundle. */
  submitDebug?: (bundle: DebugBundle) => Promise<{ stored: boolean; reason?: string }>;
  /** The skill roots: a SKILL.md directly inside one is a skill file. Without it only the Claude `Skill` tool is recognised. */
  skillRoots?: SkillRoots;
  /**
   * The definition of a skill as found on disk when its load completed: for a file read the exact path that was
   * read, for the Skill tool undefined. undefined back means not_found.
   */
  skills?: (skill: string, path?: string) => SkillEvidenceResult | undefined;
  /** Removes the runtime's own secret values (session tokens and the like) from text. Applied before anything is written or posted. */
  redact?: (text: string) => string;
  contextTimeoutMs?: number;
  now?: () => Date;
  /** Hex of `bytes` random bytes. */
  random?: (bytes: number) => string;
}

interface Span {
  spanId: string;
  tool: string;
  startMs: number;
  startedAt: string;
  agentId: string;
  invocationId?: string;
  parentInvocationId?: string;
  retryKey?: string;
  skill?: DetectedSkill;
  debug?: { input: string; /** A secret was masked in the input before it was serialized. */ scrubbed: boolean; /** The call reads a credential store or dumps the environment: its output is withheld. */ credentialStore: boolean };
}

/** A bundle submission in flight, so it can be waited for before the VM goes away. */
interface Pending {
  state: TurnState;
  sink: "context" | "debug";
  settled: boolean;
  lostMarked: boolean;
  promise: Promise<void>;
}

interface OpenCall {
  id: string;
  startMs: number;
  lastMs: number;
  usage: Record<string, unknown>;
}

interface TurnState {
  turnId: string;
  traceId: string;
  rootSpanId: string;
  startMs: number;
  prompt: string;
  sessionId?: string;
  continuity: "new" | "continued" | "restored";
  /** The effective model id of this turn, when it is a plain model id. */
  model?: string;
  cwd?: string;
  seq: number;
  emitted: number;
  dropped: number;
  rejected: number;
  writeFailures: number;
  capped: boolean;
  tools: Map<string, Span>;
  /** Last call per (agent, tool, input hash): a repeat after an error is a retry. */
  recent: Map<string, { invocationId: string; errored: boolean }>;
  toolCalls: number;
  toolErrors: number;
  modelCalls: number;
  usageReports: number;
  skillLoads: number;
  skillCounted: number;
  /** useKey -> event id of the first loaded event. */
  uses: Map<string, string>;
  /** Skill attempts by `agent|skill`: what the bundle reports about each. */
  skillAttempts: Map<string, { skill: string; agentId: string; loaded: boolean; context?: SkillContext }>;
  responses: string[];
  childOutputs: string[];
  debug: DebugEntry[];
  call?: OpenCall;
  /** What the harness reported about itself (Claude Code's init message), when it did. */
  harnessVersion?: string;
  /** skill.load events not written, by skill. */
  skillLost: Map<string, number>;
  callIds: Set<string>;
  lastCallEndMs: number;
  lastToolResultMs: number;
}

const SPAN_LIMIT = 512;
const CALL_ID_LIMIT = 4_096;
const SKILL_LIMIT = 64;
const RECENT_LIMIT = 512;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const WITHHELD = "(withheld)";
const ROOT = "root";

export class TurnTracer {
  private readonly turns = new Map<string, TurnState>();
  private readonly now: () => Date;
  private readonly random: (bytes: number) => string;
  private started = 0;
  private readonly pending = new Set<Pending>();
  private last: { prompt: string; sessionId: string | undefined } | undefined;

  constructor(private readonly opts: TracerOptions) {
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? ((n) => randomBytes(n).toString("hex"));
  }

  /** Same signature as TurnQueue's observe hook. Never throws. */
  observe(turn: Turn, update: { kind: "start"; model?: string; cwd?: string } | TurnUpdate): void {
    try {
      // Native auth renewals are maintenance, not agent turns.
      if (turn.kind) return;
      if (update.kind === "start") this.start(turn, update.model, update.cwd);
      else if (update.kind === "event") this.event(turn, update.event);
      else this.end(turn, update.model);
    } catch {
      // Telemetry never affects execution.
    }
  }

  /**
   * TurnQueue's traceOnly hook: harness events that never reach observe (the
   * devbox stream): `model_call` and child-agent tool events. A model call's
   * callId stays in memory as a join key and is never written. Never throws.
   */
  observeTraceOnly(turn: Turn, e: TraceOnlyEvent): void {
    try {
      if (turn.kind) return;
      const state = this.turns.get(turn.id);
      if (!state) return;
      if (e.type === "model_call") this.modelCall(state, e);
      else if (e.type === "harness_info") {
        if (typeof e.version === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(e.version)) state.harnessVersion = e.version;
      }
      else if (e.type === "child_text") {
        if (this.opts.capture.context && typeof e.text === "string") {
          state.childOutputs.push(e.text.slice(0, CAPTURE_LIMITS.childOutputBytes * 2));
          if (state.childOutputs.length > CAPTURE_LIMITS.childOutputs) state.childOutputs.shift();
        }
      } else if (e.type === "child_tool_use") this.toolUse(state, `child:${e.agentId}`, e.agentId, e.id, e.name, e.input);
      else this.toolResult(state, `child:${e.agentId}`, e.agentId, e.id, e.name, e.isError === true, e.output);
    } catch {
      // Telemetry never affects execution.
    }
  }

  /** Number of turns with an open trace (for tests). */
  get open(): number {
    return this.turns.size;
  }

  /** A name safe to record: an ordinary name that carries none of the runtime's own secret values. */
  private name(raw: unknown): string | undefined {
    const n = safeName(raw);
    if (n === undefined) return undefined;
    try {
      return this.opts.redact && this.opts.redact(n) !== n ? undefined : n;
    } catch {
      return undefined;
    }
  }

  /**
   * A copy of a tool input with every string value redacted (the runtime's exact secrets, then credential patterns)
   * before it is serialized, so JSON escaping cannot hide a value from the filters. Depth and node count are bounded;
   * what is deeper or beyond the budget is dropped, not passed through.
   */
  private scrubInput(input: unknown): { input: string; scrubbed: boolean } {
    let budget = 2_000;
    let scrubbed = false;
    const walk = (v: unknown, depth: number): unknown => {
      if (typeof v === "string") {
        let s = v;
        try {
          if (this.opts.redact) s = this.opts.redact(s);
        } catch {
          return "[withheld]";
        }
        const out = filterCredentials(s).text;
        if (out !== v) scrubbed = true;
        return out;
      }
      if (v === null || typeof v !== "object") return v;
      if (depth > 8 || budget-- <= 0) return "[withheld: too deep or large]";
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, depth + 1)]));
    };
    const cleaned = walk(input, 0);
    return { input: stringify(cleaned), scrubbed };
  }

  /** Whether a short recorded string is free of the runtime's own secret values and of recognisable credentials. */
  private clean(text: string): boolean {
    try {
      return (!this.opts.redact || this.opts.redact(text) === text) && filterCredentials(text).redactions === 0;
    } catch {
      return false;
    }
  }

  /** A bounded, filtered excerpt; the runtime's exact secret values are removed first and flagged as redaction. */
  private excerpt(text: string | undefined, maxBytes: number, withhold = false): ReturnType<typeof boundedExcerpt> {
    let input = text;
    let scrubbed = false;
    if (input !== undefined && this.opts.redact) {
      try {
        const r = this.opts.redact(input);
        scrubbed = r !== input;
        input = r;
      } catch {
        input = undefined;
      }
    }
    const ex = boundedExcerpt(input, maxBytes, { withhold });
    return scrubbed ? { ...ex, redacted: true } : ex;
  }

  private debugOn(): boolean {
    const d = this.opts.capture.debug;
    return d !== undefined && this.now().getTime() < Date.parse(d.until);
  }

  private start(turn: Turn, effectiveModel?: string, cwd?: string): void {
    const startMs = this.now().getTime();
    let sessionId: string | undefined;
    let resumed = false;
    try {
      sessionId = this.opts.sessionId?.();
      resumed = this.opts.resumed?.() === true;
    } catch {
      // ignore
    }
    const first = this.started++ === 0;
    const continuity = !resumed ? "new" : first && this.opts.restoredSessionId !== undefined && sessionId === this.opts.restoredSessionId ? "restored" : "continued";
    const traceId = createHash("sha256").update(`${this.opts.devboxId}\n${turn.id}`).digest("hex").slice(0, 32);
    const state: TurnState = {
      turnId: turn.id,
      traceId,
      rootSpanId: this.random(8),
      startMs,
      prompt: turn.prompt,
      ...(sessionId && ID_PATTERN.test(sessionId) ? { sessionId } : {}),
      continuity,
      // In memory only: used to resolve relative skill paths, never written.
      ...(cwd ? { cwd } : {}),
      seq: 0,
      emitted: 0,
      dropped: 0,
      rejected: 0,
      writeFailures: 0,
      capped: false,
      tools: new Map(),
      recent: new Map(),
      toolCalls: 0,
      toolErrors: 0,
      modelCalls: 0,
      usageReports: 0,
      skillLoads: 0,
      skillCounted: 0,
      uses: new Map(),
      skillAttempts: new Map(),
      responses: [],
      childOutputs: [],
      debug: [],
      skillLost: new Map(),
      callIds: new Set(),
      lastCallEndMs: startMs,
      lastToolResultMs: startMs,
    };
    // The model this turn runs with: its own override when it has one, else the devbox default.
    const wanted = effectiveModel ?? this.opts.model;
    const model = wanted && SAFE_MODEL_NAME.test(wanted) ? wanted : undefined;
    if (model) state.model = model;
    this.turns.set(turn.id, state);
    this.emit(state, "trace.start", state.rootSpanId, undefined, {
      ...(model ? { model } : {}),
      resumed,
      continuity,
      ...(this.opts.pylotVersion ? { pylotVersion: this.opts.pylotVersion } : {}),
      ...(this.opts.restoredFrom && ID_PATTERN.test(this.opts.restoredFrom) ? { restoredFrom: this.opts.restoredFrom } : {}),
      capture: this.captureFlags(),
    });
    // Typing `/skill` is a request, not a load; it never counts on its own.
    const typed = typedSkillRequest(turn.prompt);
    const name = typed === undefined ? undefined : this.name(typed);
    if (name) this.skillEvent(state, { skill: name, agentId: ROOT, outcome: "requested", evidence: "typed", parentSpanId: state.rootSpanId });
  }

  private captureFlags(): { metadata: boolean; context: boolean; debug: boolean } {
    return { metadata: true, context: this.opts.capture.context, debug: this.debugOn() };
  }

  private event(turn: Turn, e: HarnessEvent): void {
    const state = this.turns.get(turn.id);
    if (!state) return;
    switch (e.type) {
      case "session":
        if (typeof e.sessionId === "string" && ID_PATTERN.test(e.sessionId)) state.sessionId = e.sessionId;
        return;
      case "text":
        if (state.call) state.call.lastMs = this.now().getTime();
        if (this.opts.capture.context && typeof e.text === "string") {
          state.responses.push(e.text.slice(0, CAPTURE_LIMITS.responseBytes * 2));
          if (state.responses.length > CAPTURE_LIMITS.responses) state.responses.shift();
        }
        return;
      case "tool_use":
        if (state.call) state.call.lastMs = this.now().getTime();
        this.toolUse(state, ROOT, undefined, e.id, e.name, e.input);
        return;
      case "tool_result":
        state.lastToolResultMs = this.now().getTime();
        this.toolResult(state, ROOT, undefined, e.id, e.name, e.isError === true, e.output);
        return;
      case "usage": {
        // The turn's usage report comes after its last model call: write that call first.
        this.flushCall(state);
        state.usageReports++;
        const cost = typeof e.costUsd === "number" && Number.isFinite(e.costUsd) && e.costUsd >= 0 ? e.costUsd : undefined;
        const t = tokens(e);
        const uncertain = this.accountingUncertainty(state, cost !== undefined);
        this.emit(state, "llm.call", this.random(8), state.rootSpanId, {
          scope: "turn",
          accounting: "turn_total",
          approximate: uncertain.length > 0,
          ...(uncertain.length > 0 ? { uncertain } : {}),
          unavailable: unavailable(t),
          ...t,
          ...(cost !== undefined ? { costUsd: cost, costKind: "harness_reported" } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  /** What is known against a turn total on this base: resumed turns carry unverified or session-wide figures. */
  private accountingUncertainty(state: TurnState, hasCost: boolean): ("resumed_total_unverified" | "cost_may_include_session_total")[] {
    if (state.continuity === "new") return [];
    if (this.opts.harness === "codex") return ["resumed_total_unverified"];
    if (this.opts.harness === "claude" && hasCost) return ["cost_may_include_session_total"];
    return [];
  }

  private spanKey(agent: string, id: string | undefined): string | undefined {
    return id ? `${agent}|${id}` : undefined;
  }

  private toolUse(state: TurnState, agent: string, parentInvocation: string | undefined, rawId: string | undefined, rawName: string, input: unknown): void {
    const nowMs = this.now().getTime();
    state.toolCalls++;
    const tool = this.name(rawName) ?? WITHHELD;
    const spanId = this.random(8);
    const invocationId = typeof rawId === "string" && ID_PATTERN.test(rawId) ? rawId : undefined;
    const parentInvocationId = parentInvocation !== undefined && ID_PATTERN.test(parentInvocation) ? parentInvocation : undefined;
    const retryKey = input === undefined ? undefined : `${agent}|${tool}|${hashOf(input)}`;
    const previous = retryKey ? state.recent.get(retryKey) : undefined;
    const retryOf = previous?.errored ? previous.invocationId : undefined;
    const skill = detectSkillUse(this.opts.harness, typeof rawName === "string" ? rawName : "", input, this.opts.skillRoots, state.cwd);
    const span: Span = {
      spanId,
      tool,
      startMs: nowMs,
      startedAt: new Date(nowMs).toISOString(),
      agentId: agent,
      ...(invocationId ? { invocationId } : {}),
      ...(parentInvocationId ? { parentInvocationId } : {}),
      ...(retryKey ? { retryKey } : {}),
    };
    if (skill && this.name(skill.skill)) span.skill = skill;
    if (debugCaptures(this.opts.capture.debug, tool, this.now())) span.debug = { ...this.scrubInput(input), credentialStore: inputTexts(input).some(readsCredentialStore) };
    // A call with no usable id cannot be paired with its result; it stays open so an unresolved skill attempt ends as unknown.
    const key = this.spanKey(agent, invocationId) ?? (span.skill ? `${agent}|#${state.seq}` : undefined);
    if (key && state.tools.size < SPAN_LIMIT) state.tools.set(key, span);
    if (retryKey && invocationId) {
      if (state.recent.size >= RECENT_LIMIT) state.recent.delete(state.recent.keys().next().value!);
      state.recent.set(retryKey, { invocationId, errored: false });
    }
    const parentSpan = parentInvocationId ? (state.tools.get(`${ROOT}|${parentInvocationId}`)?.spanId ?? state.rootSpanId) : state.rootSpanId;
    this.emit(state, "tool.call", spanId, parentSpan, {
      tool,
      agentId: agent,
      ...(invocationId ? { toolInvocationId: invocationId } : {}),
      ...(parentInvocationId ? { parentToolInvocationId: parentInvocationId } : {}),
      ...(retryOf ? { retryOf } : {}),
    });
    if (span.skill) this.skillEvent(state, { skill: span.skill.skill, agentId: agent, outcome: "attempted", evidence: span.skill.method, parentSpanId: spanId, ...(invocationId ? { toolInvocationId: invocationId } : {}) });
  }

  private toolResult(state: TurnState, agent: string, parentInvocation: string | undefined, rawId: string | undefined, rawName: string | undefined, isError: boolean, output: string | undefined): void {
    const key = this.spanKey(agent, typeof rawId === "string" && ID_PATTERN.test(rawId) ? rawId : undefined);
    const open = key ? state.tools.get(key) : undefined;
    if (open && key) state.tools.delete(key);
    if (isError) state.toolErrors++;
    if (open?.retryKey && open.invocationId) {
      const r = state.recent.get(open.retryKey);
      if (r?.invocationId === open.invocationId) r.errored = isError;
    }
    const nowMs = this.now().getTime();
    const tool = open?.tool ?? (rawName === undefined ? WITHHELD : (this.name(rawName) ?? WITHHELD));
    const parentInvocationId = open?.parentInvocationId ?? (parentInvocation !== undefined && ID_PATTERN.test(parentInvocation) ? parentInvocation : undefined);
    this.emit(state, "tool.result", open?.spanId ?? this.random(8), state.rootSpanId, {
      tool,
      agentId: agent,
      status: isError ? "error" : "ok",
      ...(open ? { durationMs: clampDuration(nowMs - open.startMs), startedAt: open.startedAt } : {}),
      ...(open?.invocationId ? { toolInvocationId: open.invocationId } : {}),
      ...(parentInvocationId ? { parentToolInvocationId: parentInvocationId } : {}),
      ...(isError ? { errorClass: "tool_error" } : {}),
    });
    if (open?.debug && state.debug.length < CAPTURE_LIMITS.debugEntries) {
      state.debug.push({
        ...(open.invocationId ? { toolInvocationId: open.invocationId } : {}),
        tool,
        agentId: agent,
        input: item("tool", "tool_output", open.debug.scrubbed ? { ...this.excerpt(open.debug.input, CAPTURE_LIMITS.debugBytes), redacted: true } : this.excerpt(open.debug.input, CAPTURE_LIMITS.debugBytes)),
        output: item("tool", "tool_output", this.excerpt(output, CAPTURE_LIMITS.debugBytes, open.debug.credentialStore)),
      });
    }
    if (open?.skill) {
      const skill = open.skill;
      this.skillEvent(state, { skill: skill.skill, agentId: agent, outcome: isError ? "failed" : "loaded", evidence: skill.method, ...(skill.path ? { path: skill.path } : {}), parentSpanId: open.spanId, ...(open.invocationId ? { toolInvocationId: open.invocationId } : {}) });
    }
  }

  /** One skill.load event, with counting: only the first loaded event per (agent, session, turn, skill) counts. */
  private skillEvent(state: TurnState, p: { skill: string; agentId: string; outcome: SkillOutcome; evidence: "skill_tool" | "file_read" | "typed"; parentSpanId: string; toolInvocationId?: string; path?: string }): void {
    const useKey = skillUseKey({ devboxId: this.opts.devboxId, agentId: p.agentId, nativeSessionId: state.sessionId, turnId: state.turnId, skill: p.skill });
    const attemptKey = `${p.agentId}|${p.skill}`;
    const attempt = state.skillAttempts.get(attemptKey) ?? { skill: p.skill, agentId: p.agentId, loaded: false };
    if (p.outcome !== "requested" && state.skillAttempts.size < SKILL_LIMIT) state.skillAttempts.set(attemptKey, attempt);
    let counted = false;
    let duplicateOf: string | undefined;
    let evidence: SkillEvidenceResult | undefined;
    if (p.outcome === "loaded") {
      state.skillLoads++;
      attempt.loaded = true;
      try {
        // Read now, when the load has just completed and before the turn ends, from the file that was read when it is known.
        evidence = this.opts.skills?.(p.skill, p.path);
      } catch {
        evidence = { unavailable: "unreadable" };
      }
      // Every string taken from the skill file gets the same filtering as other captured text; the version is dropped, not trimmed, when it carries a secret.
      if (evidence && "hash" in evidence && evidence.version !== undefined && !this.clean(evidence.version)) {
        const { version: _dropped, ...rest } = evidence;
        evidence = rest;
      }
      const first = state.uses.get(useKey);
      if (first === undefined) {
        counted = true;
        state.skillCounted++;
        state.uses.set(useKey, eventIdOf(state.turnId, state.seq, this.opts.devboxId));
        attempt.context = this.skillContext(p.skill, p.agentId, evidence, eventIdOf(state.turnId, state.seq, this.opts.devboxId));
      } else duplicateOf = first;
    }
    const found = evidence && "hash" in evidence ? evidence : undefined;
    this.emit(state, "skill.load", this.random(8), p.parentSpanId, {
      skill: p.skill,
      agentId: p.agentId,
      outcome: p.outcome,
      evidence: p.evidence,
      counted,
      ...(duplicateOf ? { duplicateOf } : {}),
      useKey,
      ...(p.toolInvocationId ? { toolInvocationId: p.toolInvocationId } : {}),
      versionEvidence: found ? "file_hash" : "unavailable",
      ...(found ? { skillHash: found.hash, ...(found.version ? { skillVersion: found.version } : {}) } : p.outcome === "loaded" ? { versionUnavailable: unavailableReason(evidence) } : {}),
      contextCapture: this.opts.capture.context,
    });
  }

  private skillContext(skill: string, agentId: string, result: SkillEvidenceResult | undefined, eventId: string): SkillContext {
    if (!result || !("hash" in result)) return { skill, agentId, availability: "missing", reason: `definition_${unavailableReason(result)}`, eventId };
    const evidence = result;
    const description = evidence.description === undefined ? undefined : this.excerpt(evidence.description, CAPTURE_LIMITS.skillDescriptionBytes);
    return {
      skill,
      agentId,
      availability: "present",
      hash: evidence.hash,
      ...(evidence.version ? { version: evidence.version } : {}),
      ...(description?.text !== undefined ? { description: description.text, descriptionTruncated: description.truncated } : {}),
      eventId,
    };
  }

  /** Merge a model_call into the open call, or close that call and open this one. */
  private modelCall(state: TurnState, e: Extract<HarnessEvent, { type: "model_call" }>): void {
    if (typeof e.callId !== "string" || !e.callId) return;
    const nowMs = this.now().getTime();
    if (state.call?.id === e.callId) {
      state.call.lastMs = nowMs;
      state.call.usage = tokens(e);
      return;
    }
    if (state.callIds.has(e.callId)) return;
    this.flushCall(state);
    state.call = { id: e.callId, startMs: Math.min(nowMs, Math.max(state.lastCallEndMs, state.lastToolResultMs)), lastMs: nowMs, usage: tokens(e) };
  }

  private flushCall(state: TurnState): void {
    const call = state.call;
    if (!call) return;
    state.call = undefined;
    // The harness's message id is only a local join key; it is never written.
    if (state.callIds.size < CALL_ID_LIMIT) state.callIds.add(call.id);
    state.lastCallEndMs = call.lastMs;
    state.modelCalls++;
    this.emit(state, "llm.call", this.random(8), state.rootSpanId, {
      scope: "call",
      accounting: "call_breakdown",
      approximate: true,
      unavailable: unavailable(call.usage),
      durationMs: clampDuration(call.lastMs - call.startMs),
      ...call.usage,
    });
  }

  private end(turn: Turn, effectiveModel?: string): void {
    // A turn aborted while queued never started: give it a trace of its own so every terminal turn has one.
    if (!this.turns.has(turn.id)) this.start(turn, effectiveModel);
    const state = this.turns.get(turn.id)!;
    this.turns.delete(turn.id);
    // A call still open when the turn ends (completed, failed or aborted) is written before trace.end.
    this.flushCall(state);
    // A skill attempt that never completed has an unknown outcome; it is not a load.
    for (const span of state.tools.values()) {
      if (span.skill) this.skillEvent(state, { skill: span.skill.skill, agentId: span.agentId, outcome: "unknown", evidence: span.skill.method, parentSpanId: span.spanId, ...(span.invocationId ? { toolInvocationId: span.invocationId } : {}) });
    }
    const status = turn.status as TurnRecordStatus;
    const errorClass = classifyTurnError(status, turn.error);
    const built = this.buildBundle(turn, state);
    const bundle = built && built.size <= CAPTURE_LIMITS.bundleBytes ? built.bundle : undefined;
    const pending = bundle && this.opts.submitContext ? bundle : undefined;
    const debugBundle = this.buildDebugBundle(turn, state);
    const context = !built
      ? { status: "disabled" as const }
      : !bundle
        ? { status: "skipped" as const, reason: "oversize" }
        : !pending
          ? { status: "skipped" as const, reason: "no_submitter" }
          : { status: "submitted" as const, bytes: built.size, complete: bundle.health.complete, truncated: bundle.request.truncated };
    this.last = { prompt: state.prompt, sessionId: state.sessionId };
    // trace.end is always attempted, even past the per-turn cap, so the trace closes.
    this.emit(
      state,
      "trace.end",
      state.rootSpanId,
      undefined,
      {
        status,
        ...(errorClass ? { errorClass } : {}),
        durationMs: clampDuration(this.now().getTime() - state.startMs),
        toolCalls: state.toolCalls,
        toolErrors: state.toolErrors,
        llmCalls: state.modelCalls > 0 ? state.modelCalls : state.usageReports,
        skillLoads: state.skillLoads,
        skillCounted: state.skillCounted,
        capture: this.captureFlags(),
        context,
        ...(this.opts.pylotVersion ? { pylotVersion: this.opts.pylotVersion } : {}),
        ...(state.model ? { model: state.model } : {}),
        continuity: state.continuity,
        ...(this.opts.restoredFrom && ID_PATTERN.test(this.opts.restoredFrom) ? { restoredFrom: this.opts.restoredFrom } : {}),
        ...(state.harnessVersion ? { harnessVersion: state.harnessVersion } : { harnessVersionUnavailable: "not_reported" }),
        ...(state.skillLost.size > 0 ? { skillEventsLost: skillLossReport(state.skillLost) } : {}),
      },
      true,
    );
    if (pending) void this.submit(state, "context", pending, this.opts.submitContext!, pending.request.truncated);
    if (debugBundle) {
      if (this.opts.submitDebug) void this.submit(state, "debug", debugBundle, this.opts.submitDebug, false);
      else this.emit(state, "capture.status", this.random(8), state.rootSpanId, { sink: "debug", outcome: "failed", reason: "no_submitter" }, true);
    }
  }

  /** The debug bundle of a finished turn: the listed tools' bounded input/output excerpts, or undefined when there are none. */
  private buildDebugBundle(turn: Turn, state: TurnState): DebugBundle | undefined {
    if (state.debug.length === 0) return undefined;
    const bundle: DebugBundle = {
      schema: DEBUG_SCHEMA,
      version: 1,
      devboxId: this.opts.devboxId,
      turnId: turn.id,
      recipe: this.opts.recipe,
      harness: this.opts.harness,
      ...(this.opts.region ? { region: this.opts.region } : {}),
      ...(state.sessionId ? { nativeSessionId: state.sessionId } : {}),
      capturedAt: this.now().toISOString(),
      debug: [...state.debug],
    };
    // Trim from the end until it fits; the entries kept are exact, the rest are simply absent.
    while (bundle.debug.length > 0 && Buffer.byteLength(JSON.stringify(bundle)) > CAPTURE_LIMITS.bundleBytes) bundle.debug.pop();
    return bundle.debug.length > 0 ? bundle : undefined;
  }

  /** The context bundle of a finished turn, or undefined when neither context nor debug capture produced anything. */
  private buildBundle(turn: Turn, state: TurnState): { bundle: ContextBundle; size: number } | undefined {
    if (!this.opts.capture.context) return undefined;
    const request = item("user", "user_prompt", this.excerpt(state.prompt, CAPTURE_LIMITS.requestBytes));
    let parent: ContextItem;
    {
      const miss = (reason: string): ContextItem => ({ role: "user", origin: "parent_context", availability: "missing", reason, bytes: 0, truncated: false, redacted: false });
      if (state.continuity === "restored" && this.last === undefined) parent = miss("restored_session_history_unavailable");
      else if (this.last === undefined) parent = miss(state.continuity === "new" ? "no_previous_turn" : "history_unavailable");
      else if (this.last.sessionId !== state.sessionId) parent = miss("session_changed");
      else parent = item("user", "parent_context", this.excerpt(this.last.prompt, CAPTURE_LIMITS.parentBytes));
    }
    const skills: SkillContext[] = [];
    for (const a of state.skillAttempts.values()) skills.push(a.context ?? { skill: a.skill, agentId: a.agentId, availability: "missing", reason: "not_loaded" });
    const missing: string[] = [];
    if (request.availability !== "present") missing.push("request");
    else if (request.truncated) missing.push("request:truncated");
    if (parent.availability !== "present" && parent.reason !== "no_previous_turn") missing.push("parent");
    for (const s of skills) if (s.availability !== "present") missing.push(`skill:${s.skill}`);
    const bundle: ContextBundle = {
      schema: CONTEXT_SCHEMA,
      version: 1,
      devboxId: this.opts.devboxId,
      turnId: turn.id,
      recipe: this.opts.recipe,
      harness: this.opts.harness,
      ...(this.opts.region ? { region: this.opts.region } : {}),
      ...(state.sessionId ? { nativeSessionId: state.sessionId } : {}),
      capturedAt: this.now().toISOString(),
      ...(this.opts.pylotVersion ? { pylotVersion: this.opts.pylotVersion } : {}),
      request,
      parent,
      responses: state.responses.map((t) => item("assistant", "agent_response", this.excerpt(t, CAPTURE_LIMITS.responseBytes))),
      childOutputs: state.childOutputs.map((t) => item("assistant", "child_agent", this.excerpt(t, CAPTURE_LIMITS.childOutputBytes))),
      skills,
      health: { complete: missing.length === 0, missing },
    };
    return shrinkBundle(bundle);
  }

  /** Hands a bundle over, bounded in time, and records the real outcome. Never rejects. */
  private submit<B extends object>(state: TurnState, sink: "context" | "debug", bundle: B, send: (b: B) => Promise<{ stored: boolean; reason?: string }>, truncated: boolean): Promise<void> {
    const entry: Pending = { state, sink, settled: false, lostMarked: false, promise: Promise.resolve() };
    entry.promise = (async () => {
      let outcome: { outcome: "stored" | "failed"; reason?: string };
      try {
        const timeoutMs = this.opts.contextTimeoutMs ?? 10_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<{ stored: false; reason: string }>((resolve) => {
          timer = setTimeout(() => resolve({ stored: false, reason: "timeout" }), timeoutMs);
          timer.unref?.();
        });
        const result = await Promise.race([send(bundle), timeout]).finally(() => clearTimeout(timer));
        outcome = result.stored ? { outcome: "stored" } : { outcome: "failed", reason: result.reason ?? "not_stored" };
      } catch {
        outcome = { outcome: "failed", reason: "submit_error" };
      }
      entry.settled = true;
      this.pending.delete(entry);
      // flush() already reported this one as lost: do not contradict it.
      if (entry.lostMarked) return;
      try {
        this.emit(state, "capture.status", this.random(8), state.rootSpanId, { sink, outcome: outcome.outcome, ...(outcome.reason ? { reason: outcome.reason.slice(0, 64) } : {}), bytes: Buffer.byteLength(JSON.stringify(bundle)), truncated }, true);
      } catch {
        // Telemetry never affects execution.
      }
    })();
    this.pending.add(entry);
    return entry.promise;
  }

  /**
   * Waits up to `ms` for bundle submissions still in flight, so a suspend, checkpoint or shutdown right after a turn
   * does not lose them. A submission that did not settle in time is written as a failed `capture.status` with reason
   * `pending_lost` (its late result is then ignored) and counted in the return value. Never rejects.
   */
  async flush(ms: number): Promise<{ pending: number }> {
    try {
      const open = [...this.pending];
      if (open.length === 0) return { pending: 0 };
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(open.map((e) => e.promise)), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer));
      const left = open.filter((e) => !e.settled);
      for (const e of left) {
        e.lostMarked = true;
        this.pending.delete(e);
        this.emit(e.state, "capture.status", this.random(8), e.state.rootSpanId, { sink: e.sink, outcome: "failed", reason: "pending_lost" }, true);
      }
      return { pending: left.length };
    } catch {
      return { pending: 0 };
    }
  }

  private emit(state: TurnState, type: TraceV2EventType, spanId: string, parentSpanId: string | undefined, fields: Record<string, unknown>, closing = false): void {
    const seq = state.seq++;
    // Skill evidence has a reserve of its own: tool events stop earlier, so they cannot crowd it out.
    const limit = TRACE_V2_MAX_EVENTS_PER_TURN - 1 - (type === "skill.load" ? 0 : TRACE_V2_SKILL_RESERVE);
    if (!closing && state.emitted >= limit) {
      state.dropped++;
      state.capped = true;
      this.loseSkill(state, type, fields);
      return;
    }
    const lost = state.dropped + state.rejected + state.writeFailures;
    const end =
      type === "trace.end"
        ? { emitted: state.emitted + 1, dropped: state.dropped, rejected: state.rejected, writeFailures: state.writeFailures, capped: state.capped }
        : {};
    const candidate = {
      telemetry: "trace",
      v: TRACE_V2_VERSION,
      event: type,
      ts: this.now().toISOString(),
      eventId: eventIdOf(state.turnId, seq, this.opts.devboxId),
      seq,
      turnId: state.turnId,
      traceId: state.traceId,
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      harness: this.opts.harness,
      devboxId: this.opts.devboxId,
      recipe: this.opts.recipe,
      ...(this.opts.namespace ? { namespace: this.opts.namespace } : {}),
      ...(this.opts.region ? { region: this.opts.region } : {}),
      ...(state.sessionId ? { nativeSessionId: state.sessionId } : {}),
      ...(lost > 0 ? { lost } : {}),
      ...fields,
      ...end,
    };
    const parsed = TraceEventV2Schema.safeParse(candidate);
    if (!parsed.success) {
      state.rejected++;
      this.loseSkill(state, type, fields);
      return;
    }
    try {
      this.opts.write(JSON.stringify(parsed.data) + "\n", parsed.data);
      state.emitted++;
    } catch {
      // A failed write is counted and left as a gap in the sequence; it never reaches the turn.
      state.writeFailures++;
      this.loseSkill(state, type, fields);
    }
  }

  /** A skill.load that was not written: kept per skill so the end of the turn says whose coverage is incomplete. */
  private loseSkill(state: TurnState, type: TraceV2EventType, fields: Record<string, unknown>): void {
    if (type !== "skill.load") return;
    const skill = typeof fields.skill === "string" && safeName(fields.skill) ? fields.skill : "(unnamed)";
    const key = state.skillLost.has(skill) || state.skillLost.size < 64 ? skill : "(other)";
    state.skillLost.set(key, (state.skillLost.get(key) ?? 0) + 1);
  }
}

/**
 * An oversized bundle is shrunk before it is submitted, never silently: what was dropped is listed in
 * health.missing. Steps, in order: child output, responses, skill descriptions, the request text.
 * If it still does not fit, its size is reported above the limit and the caller does not submit it.
 */
export function shrinkBundle(bundle: ContextBundle): { bundle: ContextBundle; size: number } {
  const size = () => Buffer.byteLength(JSON.stringify(bundle));
  const limit = CAPTURE_LIMITS.bundleBytes;
  const note = (what: string) => {
    bundle.health.missing.push(what);
    bundle.health.complete = false;
  };
  if (size() > limit && bundle.childOutputs.length > 0) {
    bundle.childOutputs = [];
    note("child-output:oversize");
  }
  if (size() > limit && bundle.responses.length > 0) {
    bundle.responses = [];
    note("responses:oversize");
  }
  if (size() > limit && bundle.skills.some((s) => s.description !== undefined)) {
    bundle.skills = bundle.skills.map(({ description: _d, ...rest }) => ({ ...rest, descriptionTruncated: true }));
    note("skill-descriptions:oversize");
  }
  if (size() > limit && bundle.request.text !== undefined) {
    bundle.request = { ...bundle.request, text: truncateUtf8(bundle.request.text, 1_024), truncated: true };
    note("request:oversize");
  }
  return { bundle, size: size() };
}

/** Per-skill loss, at most 32 entries: the rest are summed into "(others)" so the entries always add up to the total. */
function skillLossReport(lost: Map<string, number>): { total: number; skills: { skill: string; count: number }[] } {
  const all = [...lost].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = all.reduce((n, [, c]) => n + c, 0);
  const shown = all.length > 32 ? all.slice(0, 31) : all;
  const rest = all.length > 32 ? all.slice(31).reduce((n, [, c]) => n + c, 0) : 0;
  return { total, skills: [...shown.map(([skill, count]) => ({ skill, count })), ...(rest > 0 ? [{ skill: "(others)", count: rest }] : [])] };
}

function item(role: ContextItem["role"], origin: ContextItem["origin"], ex: ReturnType<typeof boundedExcerpt>): ContextItem {
  return { role, origin, ...ex };
}

/** The non-negative integer token counts of a usage or model_call event; anything else is left out. */
function tokens(e: Partial<Record<(typeof TOKEN_FIELDS)[number], unknown>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of TOKEN_FIELDS) {
    const v = e[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) out[k] = v;
  }
  return out;
}

/** The token fields a report did not carry, in schema order. */
function unavailable(present: Record<string, unknown>): string[] {
  return TOKEN_FIELDS.filter((k) => present[k] === undefined);
}

function clampDuration(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.min(Math.round(ms), TRACE_MAX_DURATION_MS);
}

/** The strings a tool input carries (a command, a path, an argument list): each is checked on its own, so a JSON key is never mistaken for a command word. */
function inputTexts(input: unknown): string[] {
  if (typeof input === "string") return [input];
  if (!input || typeof input !== "object") return [];
  const out: string[] = [];
  for (const v of Object.values(input as Record<string, unknown>)) {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) out.push((v as string[]).join(" "));
  }
  return out;
}

function stringify(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
}

function unavailableReason(r: SkillEvidenceResult | undefined): "not_found" | "ambiguous" | "unsafe" | "unreadable" {
  return r && "unavailable" in r ? r.unavailable : "not_found";
}

/** A short hash of a tool input, kept in memory only to recognise a retry. */
function hashOf(input: unknown): string {
  return createHash("sha256").update(stringify(input)).digest("hex").slice(0, 16);
}
