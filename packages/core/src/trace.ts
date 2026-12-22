import { z } from "zod";
import { HarnessIdSchema } from "./recipe.js";
import { TURN_ERROR_CLASSES } from "./telemetry.js";

/**
 * Opt-in agent traces (docs/adr/0008-telemetry.md). When the operator
 * enables telemetry (`pylot devbox config set telemetry true`), the runtime
 * writes one JSON line per trace event to its stdout, which is the devbox's
 * own CloudWatch log stream. Off by default: nothing here runs unless the
 * boot payload says `telemetry: true`.
 *
 * Privacy contract: events carry bounded metadata only. No prompt, response,
 * tool input or output, file content, path, repository, branch, URL, account,
 * hostname, devbox id, native session id or harness tool id. The trace id is
 * random per turn and the span ids random per event, so nothing correlates
 * across turns, devboxes or days. Every event is validated against the strict
 * schema below before it is written; anything that does not validate is
 * dropped, never written.
 *
 * The shape follows OpenTelemetry concepts (trace id, span id, parent span id)
 * so a future OTLP sink can map it without changing the instrumentation.
 */

export const TRACE_SCHEMA_VERSION = 1;

export const TRACE_EVENT_TYPES = ["trace.start", "llm.call", "tool.call", "tool.result", "skill.load", "trace.end"] as const;
export type TraceEventType = (typeof TRACE_EVENT_TYPES)[number];

/** At most this many events per turn; later ones are dropped and counted in trace.end. */
export const TRACE_MAX_EVENTS_PER_TURN = 2_000;
/** A durationMs above this (one day) is out of bounds. */
export const TRACE_MAX_DURATION_MS = 86_400_000;
const MAX_TOKENS = 1e10;

/**
 * Built-in tool names of the supported harnesses, the only tool names kept
 * verbatim. Everything else (MCP servers, custom tools, token-shaped names)
 * collapses to "mcp" or "other", because those names are operator-chosen and
 * may identify a project.
 */
export const BUILTIN_TOOL_NAMES = [
  // Claude Code
  "Agent", "AskUserQuestion", "Bash", "BashOutput", "Edit", "ExitPlanMode", "Glob", "Grep", "KillShell", "LS", "MultiEdit", "NotebookEdit", "Read", "Skill", "SlashCommand", "Task", "TodoWrite", "ToolSearch", "WebFetch", "WebSearch", "Write",
  // Codex (as the codex parser names its items)
  "shell", "file_change", "web_search", "apply_patch", "update_plan",
  // OpenCode
  "bash", "read", "write", "edit", "multiedit", "patch", "glob", "grep", "list", "task", "todowrite", "todoread", "webfetch", "websearch", "skill", "lsp_diagnostics", "lsp_hover",
] as const;
export const TRACE_TOOL_NAMES = [...BUILTIN_TOOL_NAMES, "mcp", "other"] as const;

/**
 * Skill names kept verbatim: the skills this repository ships and Anthropic's
 * public document skills. Any other skill is recorded as "skill", or "plugin"
 * for a namespaced `plugin:skill`, so operator-made skill names never leave the box.
 */
export const KNOWN_SKILL_NAMES = ["pylot-cli", "devbox-recipe", "pdf", "docx", "xlsx", "pptx", "skill-creator"] as const;
export const TRACE_SKILL_NAMES = [...KNOWN_SKILL_NAMES, "skill", "plugin"] as const;
/** A model id (e.g. `claude-sonnet-4-5`, `gpt-5.1-codex`). */
export const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const traceId = z.string().regex(/^[0-9a-f]{32}$/);
const spanId = z.string().regex(/^[0-9a-f]{16}$/);
const count = z.number().int().min(0).max(MAX_TOKENS);
const durationMs = z.number().int().min(0).max(TRACE_MAX_DURATION_MS);

const base = {
  telemetry: z.literal("trace"),
  v: z.literal(TRACE_SCHEMA_VERSION),
  ts: z.string().datetime(),
  traceId,
  spanId,
  parentSpanId: spanId.optional(),
  harness: HarnessIdSchema,
};

export const TraceEventSchema = z.discriminatedUnion("event", [
  z.object({ ...base, event: z.literal("trace.start"), model: z.string().regex(SAFE_MODEL_NAME).optional(), resumed: z.boolean() }).strict(),
  z
    .object({
      ...base,
      event: z.literal("llm.call"),
      /**
       * "turn": the harness's usage report for the whole turn (Claude Code's
       * result message, Codex's turn.completed), with the turn's token totals
       * and harness-reported cost. One per turn per harness usage report.
       *
       * "call": one model (API) call, from Claude Code's stream-json assistant
       * messages grouped by message id. Input and cache token counts are the
       * call's; outputTokens appears only when the harness reported a final
       * count for the call (Claude Code's stream usually carries the count from
       * the start of the response, so it is omitted). durationMs is approximate:
       * from the later of the trace start, the previous call's last message
       * and the last tool result, to this call's last message.
       *
       * The two scopes are different views of the same tokens: sum one scope,
       * never both. Totals: scope "turn". Per-call breakdown: scope "call".
       */
      scope: z.enum(["turn", "call"]),
      durationMs: durationMs.optional(),
      inputTokens: count.optional(),
      outputTokens: count.optional(),
      cacheReadTokens: count.optional(),
      cacheWriteTokens: count.optional(),
      costUsd: z.number().min(0).max(1e6).optional(),
    })
    .strict(),
  z.object({ ...base, event: z.literal("tool.call"), tool: z.enum(TRACE_TOOL_NAMES) }).strict(),
  z.object({ ...base, event: z.literal("tool.result"), tool: z.enum(TRACE_TOOL_NAMES), status: z.enum(["ok", "error"]), durationMs: durationMs.optional() }).strict(),
  z.object({ ...base, event: z.literal("skill.load"), skill: z.enum(TRACE_SKILL_NAMES) }).strict(),
  z
    .object({
      ...base,
      event: z.literal("trace.end"),
      status: z.enum(["done", "failed", "aborted"]),
      errorClass: z.enum(TURN_ERROR_CLASSES).optional(),
      durationMs,
      toolCalls: count,
      toolErrors: count,
      /**
       * toolCalls, toolErrors, llmCalls and skillLoads count what the harness
       * did, including events dropped by the per-turn cap or validation.
       * llmCalls is model calls: the turn's scope "call" llm.call events when the harness
       * reports calls (Claude Code), otherwise its scope "turn" usage reports
       * (Codex: one per turn).
       */
      llmCalls: count,
      skillLoads: count,
      /** Events dropped because they failed validation or exceeded TRACE_MAX_EVENTS_PER_TURN. */
      dropped: count,
    })
    .strict(),
]);

export type TraceEvent = z.infer<typeof TraceEventSchema>;

/** The validated event, or undefined. Never throws. */
export function validateTraceEvent(e: unknown): TraceEvent | undefined {
  try {
    const r = TraceEventSchema.safeParse(e);
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A tool name that is safe to record: a harness built-in verbatim; an MCP
 * tool (`mcp__<server>__<tool>` in Claude Code, `<server>.<tool>` in Codex,
 * `<server>_<tool>` in OpenCode) as "mcp"; anything else as "other".
 */
export function redactToolName(name: unknown): (typeof TRACE_TOOL_NAMES)[number] {
  if (typeof name !== "string") return "other";
  if ((BUILTIN_TOOL_NAMES as readonly string[]).includes(name)) return name as (typeof BUILTIN_TOOL_NAMES)[number];
  if (/^mcp__/.test(name) || /^[A-Za-z0-9-]+[._][A-Za-z0-9_.-]+$/.test(name)) return "mcp";
  return "other";
}

/** A known skill verbatim; a namespaced `x:y` skill as "plugin"; any other as "skill". */
export function redactSkillName(name: unknown): (typeof TRACE_SKILL_NAMES)[number] {
  if (typeof name === "string" && (KNOWN_SKILL_NAMES as readonly string[]).includes(name)) return name as (typeof KNOWN_SKILL_NAMES)[number];
  return typeof name === "string" && name.includes(":") ? "plugin" : "skill";
}
