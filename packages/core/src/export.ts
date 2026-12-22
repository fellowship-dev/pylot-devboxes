import { HARNESS_SKILL_DETECTION, type SkillEvidenceMethod } from "./trace-v2.js";

/**
 * Durable export contract (docs/adr/0008-telemetry.md, "Amendment 2026-10-24").
 * Records are immutable observations with a stable `recordId` and a
 * `revision`. A consumer keeps, per `recordId`, the record with the highest
 * revision; replaying an interval is therefore idempotent, and late evidence
 * (a context bundle that arrives after the metadata) raises the revision of
 * the same record instead of creating a second one.
 */

export const EXPORT_SCHEMA = "pylot.export.v1";

export type SourceState =
  /** The source answered and returned events. */
  | "ok"
  /** The source answered for the whole window and had no events. */
  | "verified_empty"
  /** The window is entirely older than the log retention. */
  | "expired"
  /** The window starts before the retention boundary: older evidence is gone. */
  | "partial_expired"
  | "access_denied"
  | "unavailable"
  /** No log group exists in this region/namespace: nothing ever logged here. Not an empty result. */
  | "no_log_group"
  /** Context was not requested, or there is no object reader for it. */
  | "not_requested"
  /** The source had nothing and the operator's current configuration has that capture disabled: the emptiness may be that, not "nothing happened". Earlier history may still have been captured. */
  | "capture_disabled"
  /** Events without a namespace sit in a log group whose name could belong to a longer namespace: they are not attributed to this stack or exported. */
  | "ambiguous_source";

export interface SourceCoverage {
  kind: "metadata" | "context" | "debug";
  region: string;
  logGroup?: string;
  state: SourceState;
  detail?: string;
  retentionDays?: number;
  retentionBoundary?: string;
  /** context only: bundles found / missing / skipped because capture was disabled. */
  found?: number;
  missing?: number;
  disabled?: number;
  /** metadata only: events not attributed (ambiguous_source). */
  ambiguous?: number;
}

export interface HarnessCoverage {
  harness: string;
  turns: number;
  /** Turns whose evidence is trace v1: no names, outcomes or identities. */
  legacyTurns: number;
  /** What skill-use detection the harness supports, or "unsupported". */
  skillDetection: readonly SkillEvidenceMethod[] | "unsupported";
  legacyNote?: string;
  /** Present when legacy v1 evidence was seen: v1 recorded no skill outcomes, so skill use there is unsupported, not zero. */
  legacySkillDetection?: "unsupported";
}

export const LEGACY_NOTE = "trace v1 evidence: skill names are collapsed, load outcomes and identities were not recorded; counts from these turns are lower bounds, not exhaustive";

export function skillDetectionFor(harness: string): HarnessCoverage["skillDetection"] {
  return HARNESS_SKILL_DETECTION[harness] ?? "unsupported";
}
