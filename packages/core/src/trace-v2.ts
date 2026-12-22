import { createHash } from "node:crypto";
import { z } from "zod";
import { CAPTURE_LIMITS, NAMESPACE_PATTERN } from "./capture.js";
import { TURN_ERROR_CLASSES } from "./telemetry.js";
import { TraceEventSchema, type TraceEvent } from "./trace.js";

/**
 * Agent trace schema v2 (docs/adr/0008-telemetry.md, "Amendment 2026-10-24").
 *
 * v1 (trace.ts) deliberately collapsed names and carried no identity. v2 is the
 * operator's own metadata: it keeps the actual tool and skill names, the stable
 * identities needed to join a turn across tools, skills, restores and exports,
 * and the health of the capture itself. It still carries no task content: no
 * prompt, response, tool input or output, file body, path, repository or
 * branch. Credential-shaped names are withheld. Private task context lives in
 * the separate context bundle (context.ts), never in these lines.
 *
 * v1 lines stay readable (parseTraceLine) and are marked legacy.
 */

export const TRACE_V2_VERSION = 2;
export const TRACE_V2_MAX_EVENTS_PER_TURN = 2_000;
/** Events held back from the cap for skill.load, so a tool-heavy turn cannot crowd out the per-skill evidence. */
export const TRACE_V2_SKILL_RESERVE = 200;

export const TRACE_V2_EVENT_TYPES = ["trace.start", "llm.call", "tool.call", "tool.result", "skill.load", "capture.status", "trace.end"] as const;
export type TraceV2EventType = (typeof TRACE_V2_EVENT_TYPES)[number];

/**
 * requested: the operator typed `/skill`; says nothing about loading.
 * attempted: a skill invocation or skill-file read was started.
 * loaded: the invocation or read completed without error (the only counted outcome).
 * failed: it completed with an error.
 * unknown: no completion was seen before the turn ended.
 */
export const SKILL_OUTCOMES = ["requested", "attempted", "loaded", "failed", "unknown"] as const;
export type SkillOutcome = (typeof SKILL_OUTCOMES)[number];
export const SKILL_EVIDENCE = ["skill_tool", "file_read", "typed"] as const;
export type SkillEvidenceMethod = (typeof SKILL_EVIDENCE)[number];

export const TOKEN_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
export type TokenField = (typeof TOKEN_FIELDS)[number];

/** What each supported harness lets the runtime observe about skill use. Anything absent is unsupported, never zero use. */
export const HARNESS_SKILL_DETECTION: Record<string, readonly SkillEvidenceMethod[] | "unsupported"> = {
  claude: ["skill_tool", "file_read"],
  codex: ["file_read"],
  opencode: "unsupported",
};

const MAX_TOKENS = 1e10;
const count = z.number().int().min(0).max(MAX_TOKENS);
const durationMs = z.number().int().min(0).max(86_400_000);
const name = z.string().min(1).max(CAPTURE_LIMITS.nameLength);
const id = z.string().min(1).max(200);

const base = {
  telemetry: z.literal("trace"),
  v: z.literal(TRACE_V2_VERSION),
  ts: z.string().datetime(),
  /** `<devbox digest>:<turnId>:<seq>` (older events: `<turnId>:<seq>`): stable; an export scopes it by region, namespace and devbox. */
  eventId: id,
  /** Position in the turn, from 0. A gap means an event was dropped, rejected or failed to write. */
  seq: z.number().int().min(0).max(1_000_000),
  turnId: id,
  traceId: z.string().regex(/^[0-9a-f]{32}$/),
  spanId: z.string().regex(/^[0-9a-f]{16}$/),
  parentSpanId: z.string().regex(/^[0-9a-f]{16}$/).optional(),
  harness: z.string().regex(/^[a-z0-9-]{1,32}$/),
  devboxId: id,
  recipe: z.string().min(1).max(200),
  /** The stack namespace the devbox belongs to: log group names (`<namespace>-<recipe>`) alone cannot tell `ns` from `ns-staging`. Absent on lines from before it was written. */
  namespace: z.string().regex(NAMESPACE_PATTERN).optional(),
  region: z.string().regex(/^[a-z0-9-]{3,32}$/).optional(),
  /** The harness's own session id, only once the harness has reported it. */
  nativeSessionId: id.optional(),
  /** Events lost so far this turn (dropped + rejected + failed writes), present only when not zero. Later events show a loss even if trace.end itself is lost. */
  lost: count.optional(),
};

const agent = { agentId: z.string().min(1).max(200) };
const captureFlags = z.object({ metadata: z.boolean(), context: z.boolean(), debug: z.boolean() }).strict();

const BaseEvents = z.discriminatedUnion("event", [
  z
    .object({
      ...base,
      event: z.literal("trace.start"),
      model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
      resumed: z.boolean(),
      /** new: no native session yet; continued: an earlier session of this box; restored: the session restored from a checkpoint. */
      continuity: z.enum(["new", "continued", "restored"]),
      pylotVersion: z.string().max(40).optional(),
      /** The devbox this one was restored from (its predecessor), when it was booted with a restore. */
      restoredFrom: id.optional(),
      capture: captureFlags,
    })
    .strict(),
  z
    .object({
      ...base,
      event: z.literal("llm.call"),
      /**
       * "turn": the harness's usage report for the whole turn. "call": one model call.
       * They are two views of the same tokens: sum one scope, never both. `accounting` says which role
       * an event plays: "turn_total" is the total, "call_breakdown" is a part of it.
       */
      scope: z.enum(["turn", "call"]),
      accounting: z.enum(["turn_total", "call_breakdown"]),
      /** The duration (call scope) is measured by the runtime from the stream, not by the provider. */
      approximate: z.boolean(),
      /**
       * Why a turn total may be wrong, when it may be: resumed_total_unverified (a resumed Codex turn: whether its usage is
       * this turn's or the thread's running total is unverified), cost_may_include_session_total (a resumed Claude Code turn:
       * its cost can be a session running total after a restore or a session change). Absent: nothing known against it.
       */
      uncertain: z.array(z.enum(["resumed_total_unverified", "cost_may_include_session_total"])).max(2).optional(),
      /** Token fields the harness did not report; absent from the event rather than zero. */
      unavailable: z.array(z.enum(TOKEN_FIELDS)).max(4),
      durationMs: durationMs.optional(),
      inputTokens: count.optional(),
      outputTokens: count.optional(),
      cacheReadTokens: count.optional(),
      cacheWriteTokens: count.optional(),
      /** Present only with costKind: the harness's own figure, not a billed amount. */
      costUsd: z.number().min(0).max(1e6).optional(),
      costKind: z.literal("harness_reported").optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      ...agent,
      event: z.literal("tool.call"),
      tool: name,
      toolInvocationId: id.optional(),
      parentToolInvocationId: id.optional(),
      /** This call repeats an earlier errored call of the same tool with the same input. */
      retryOf: id.optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      ...agent,
      event: z.literal("tool.result"),
      tool: name,
      toolInvocationId: id.optional(),
      parentToolInvocationId: id.optional(),
      status: z.enum(["ok", "error"]),
      /** Measured by the runtime between observing the call and its result. */
      durationMs: durationMs.optional(),
      startedAt: z.string().datetime().optional(),
      errorClass: z.literal("tool_error").optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      ...agent,
      event: z.literal("skill.load"),
      skill: name,
      outcome: z.enum(SKILL_OUTCOMES),
      evidence: z.enum(SKILL_EVIDENCE),
      /** The one counted successful use per agent, native session, turn and skill. */
      counted: z.boolean(),
      duplicateOf: id.optional(),
      useKey: z.string().min(1).max(64),
      toolInvocationId: id.optional(),
      /** file_hash: the SKILL.md the runtime found when the load completed. unavailable: it could not be read. */
      versionEvidence: z.enum(["file_hash", "unavailable"]),
      /** Why the definition could not be read: not_found, ambiguous (several differing copies), unsafe (symlink or outside every skill root), unreadable. */
      versionUnavailable: z.enum(["not_found", "ambiguous", "unsafe", "unreadable"]).optional(),
      skillHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      skillVersion: z.string().max(64).optional(),
      /** Whether private context capture was on for this turn, so an export can tell missing from disabled. */
      contextCapture: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      event: z.literal("capture.status"),
      sink: z.enum(["context", "debug"]),
      outcome: z.enum(["stored", "failed"]),
      reason: z.string().max(64).optional(),
      bytes: count.optional(),
      truncated: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...base,
      event: z.literal("trace.end"),
      status: z.enum(["done", "failed", "aborted"]),
      errorClass: z.enum(TURN_ERROR_CLASSES).optional(),
      durationMs,
      toolCalls: count,
      toolErrors: count,
      llmCalls: count,
      /** `loaded` skill events, including repeats. */
      skillLoads: count,
      /** Counted uses: the number to aggregate. */
      skillCounted: count,
      /** Events written, this one included. */
      emitted: count,
      /** Events not written because of the per-turn cap. */
      dropped: count,
      /** Events that failed schema validation and were not written. */
      rejected: count,
      /** Writes that threw. Their sequence numbers are missing from the stream. */
      writeFailures: count,
      capped: z.boolean(),
      capture: captureFlags,
      context: z.object({ status: z.enum(["disabled", "submitted", "skipped"]), bytes: count.optional(), truncated: z.boolean().optional(), complete: z.boolean().optional(), reason: z.string().max(64).optional() }).strict().optional(),
      pylotVersion: z.string().max(40).optional(),
      /** Repeated from trace.start so a turn summary stands alone in an export (which reads trace.end, skill.load and capture.status only). */
      model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
      continuity: z.enum(["new", "continued", "restored"]).optional(),
      restoredFrom: id.optional(),
      /** The harness CLI's own version, when its stream reported one. */
      harnessVersion: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/).optional(),
      /** Set instead of harnessVersion when the harness did not report one (Codex never does): unknown, not a version. */
      harnessVersionUnavailable: z.literal("not_reported").optional(),
      /** skill.load events that were not written (cap, validation, failed write), in total and per skill: that skill's coverage is incomplete, not absent. */
      skillEventsLost: z.object({ total: count, skills: z.array(z.object({ skill: name, count })).max(32) }).strict().optional(),
    })
    .strict(),
]);

export const TraceEventV2Schema = BaseEvents.superRefine((e, ctx) => {
  if (e.event === "llm.call" && (e.scope === "turn") !== (e.accounting === "turn_total")) {
    ctx.addIssue({ code: "custom", message: "accounting must match scope (turn_total for turn, call_breakdown for call)" });
  }
});
export type TraceEventV2 = z.infer<typeof BaseEvents>;

/**
 * Id of one event. A turn id is generated per devbox and a restored snapshot can regenerate it, so a new event's id
 * carries a short digest of the devbox: `<devbox digest>:<turnId>:<seq>`. Without a devbox it is the older `<turnId>:<seq>`.
 */
export function eventIdOf(turnId: string, seq: number, devboxId?: string): string {
  return devboxId === undefined ? `${turnId}:${seq}` : `${createHash("sha256").update(devboxId).digest("hex").slice(0, 12)}:${turnId}:${seq}`;
}

/** Stable key of one skill use: the same devbox (when given), agent, native session, turn and skill give the same key. */
export function skillUseKey(p: { agentId: string; nativeSessionId: string | undefined; turnId: string; skill: string; devboxId?: string }): string {
  return createHash("sha256").update(`${p.devboxId === undefined ? "" : `${p.devboxId}\n`}${p.agentId}\n${p.nativeSessionId ?? "-"}\n${p.turnId}\n${p.skill}`).digest("hex").slice(0, 32);
}

export type ParsedTraceLine =
  | { ok: true; version: 2; legacy: false; event: TraceEventV2 }
  | { ok: true; version: 1; legacy: true; event: TraceEvent }
  | { ok: false; reason: "not_json" | "not_trace" | "unsupported_version" | "invalid" };

/** Reads one log line as a v1 or v2 trace event. Never throws. */
export function parseTraceLine(line: string): ParsedTraceLine {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (!raw || typeof raw !== "object" || (raw as { telemetry?: unknown }).telemetry !== "trace") return { ok: false, reason: "not_trace" };
  const v = (raw as { v?: unknown }).v;
  if (v === 2) {
    const r = TraceEventV2Schema.safeParse(raw);
    return r.success ? { ok: true, version: 2, legacy: false, event: r.data } : { ok: false, reason: "invalid" };
  }
  if (v === 1) {
    const r = TraceEventSchema.safeParse(raw);
    return r.success ? { ok: true, version: 1, legacy: true, event: r.data } : { ok: false, reason: "invalid" };
  }
  return { ok: false, reason: "unsupported_version" };
}
