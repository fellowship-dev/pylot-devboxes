import { z } from "zod";
import { CAPTURE_LIMITS } from "./capture.js";

/**
 * Private context bundle (docs/adr/0008-telemetry.md, "Amendment 2026-10-24").
 * One bounded object per turn, written to the operator's own bucket under
 * `context/<YYYY-MM-DD>/<devboxId>/<turnId>.json` (create-only). It exists only
 * when the operator enabled context capture (or targeted debug capture).
 *
 * Each excerpt carries its role and origin so harness instructions, user
 * requests, parent context and child-agent output are not confused, plus
 * truncation, redaction and availability flags. Missing or withheld context
 * stays visible as such and is never reconstructed from neighbouring records.
 * Credential filtering is best effort: task text can still hold confidential data.
 */

export const CONTEXT_PREFIX = "context/";
export const CONTEXT_SCHEMA = "pylot.context.v1";

/** Debug excerpts (tool input and output) live under their own prefix: their own read grant and a short lifecycle. */
export const DEBUG_PREFIX = "debug/";
export const DEBUG_SCHEMA = "pylot.debug.v1";

/** `context/<day>/<devboxId>/<turnId>.v<version>.json`: create-only, so a correction is a higher version, never an overwrite. */
export function contextObjectKey(day: string, devboxId: string, turnId: string, version = 1): string {
  return `${CONTEXT_PREFIX}${day}/${devboxId}/${turnId}.v${version}.json`;
}

export function debugObjectKey(day: string, devboxId: string, turnId: string, version = 1): string {
  return `${DEBUG_PREFIX}${day}/${devboxId}/${turnId}.v${version}.json`;
}

/** The listing prefix that finds every version of one turn's context. */
export function contextObjectPrefix(day: string, devboxId: string, turnId: string): string {
  return `${CONTEXT_PREFIX}${day}/${devboxId}/${turnId}.v`;
}

export function debugObjectPrefix(day: string, devboxId: string, turnId: string): string {
  return `${DEBUG_PREFIX}${day}/${devboxId}/${turnId}.v`;
}

/** The version in an object key (`….v3.json` -> 3), or undefined. */
export function parseObjectVersion(key: string): number | undefined {
  const m = /\.v([1-9][0-9]{0,1})\.json$/.exec(key);
  return m ? Number(m[1]) : undefined;
}

export const OBJECT_VERSION_MAX = 99;

const reason = z.string().max(64).optional();
const item = {
  availability: z.enum(["present", "missing", "withheld"]),
  text: z.string().max(CAPTURE_LIMITS.requestBytes * 4).optional(),
  /** Bytes of the original text before filtering and bounding. */
  bytes: z.number().int().min(0),
  truncated: z.boolean(),
  redacted: z.boolean(),
  reason,
};

export const ContextItemSchema = z
  .object({
    /** user: the person's request; assistant: the agent's own reply; tool: a tool's output. */
    role: z.enum(["user", "assistant", "tool"]),
    /** Where the text came from. harness instructions and child-agent output are not captured and say so. */
    origin: z.enum(["user_prompt", "parent_context", "agent_response", "child_agent", "tool_output"]),
    ...item,
  })
  .strict();
export type ContextItem = z.infer<typeof ContextItemSchema>;

export const SkillContextSchema = z
  .object({
    skill: z.string().max(CAPTURE_LIMITS.nameLength),
    agentId: z.string().max(200).optional(),
    availability: z.enum(["present", "missing"]),
    reason,
    description: z.string().max(CAPTURE_LIMITS.skillDescriptionBytes * 4).optional(),
    descriptionTruncated: z.boolean().optional(),
    version: z.string().max(64).optional(),
    /** sha256 of the SKILL.md the runtime found when the load completed. */
    hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    eventId: z.string().max(200).optional(),
  })
  .strict();
export type SkillContext = z.infer<typeof SkillContextSchema>;

export const DebugEntrySchema = z
  .object({
    toolInvocationId: z.string().max(200).optional(),
    tool: z.string().max(CAPTURE_LIMITS.nameLength),
    agentId: z.string().max(200).optional(),
    input: ContextItemSchema.optional(),
    output: ContextItemSchema.optional(),
  })
  .strict();
export type DebugEntry = z.infer<typeof DebugEntrySchema>;

export const ContextBundleSchema = z
  .object({
    schema: z.literal(CONTEXT_SCHEMA),
    /** Correction version of this turn's bundle, from 1. The highest stored version supersedes the others. */
    version: z.number().int().min(1).max(OBJECT_VERSION_MAX),
    devboxId: z.string().min(1).max(200),
    turnId: z.string().min(1).max(200),
    recipe: z.string().max(200),
    harness: z.string().max(32),
    region: z.string().max(32).optional(),
    nativeSessionId: z.string().max(200).optional(),
    capturedAt: z.string().datetime(),
    pylotVersion: z.string().max(40).optional(),
    request: ContextItemSchema,
    parent: ContextItemSchema,
    responses: z.array(ContextItemSchema).max(CAPTURE_LIMITS.responses),
    /** What child agents said, kept apart from the agent's own responses (origin child_agent). */
    childOutputs: z.array(ContextItemSchema).max(CAPTURE_LIMITS.childOutputs),
    skills: z.array(SkillContextSchema).max(64),
    health: z.object({ complete: z.boolean(), missing: z.array(z.string().max(160)).max(64) }).strict(),
  })
  .strict();
export type ContextBundle = z.infer<typeof ContextBundleSchema>;

/**
 * Targeted debug capture (tool input and output excerpts for listed tools, until an expiry): its own object under
 * `debug/`, never inside a context bundle, so reading task context does not read tool payloads and file bodies.
 */
export const DebugBundleSchema = z
  .object({
    schema: z.literal(DEBUG_SCHEMA),
    version: z.number().int().min(1).max(OBJECT_VERSION_MAX),
    devboxId: z.string().min(1).max(200),
    turnId: z.string().min(1).max(200),
    recipe: z.string().max(200),
    harness: z.string().max(32),
    region: z.string().max(32).optional(),
    nativeSessionId: z.string().max(200).optional(),
    capturedAt: z.string().datetime(),
    debug: z.array(DebugEntrySchema).max(CAPTURE_LIMITS.debugEntries),
  })
  .strict();
export type DebugBundle = z.infer<typeof DebugBundleSchema>;
