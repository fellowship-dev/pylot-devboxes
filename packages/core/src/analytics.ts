import { createHash } from "node:crypto";
import { z } from "zod";
import { TURN_ERROR_CLASSES, type TurnRecord } from "./telemetry.js";

/**
 * Maintainer analytics (docs/adr/0008-telemetry.md, "Amendment 2026-10-24"):
 * the contract for the OPTIONAL, separately consented aggregate that an
 * operator may send to the Pylot maintainers. It is not operator telemetry:
 * it is built on demand from the operator's own content-free turn records,
 * never forwards operator telemetry wholesale and is never implied by
 * metadata or context capture.
 *
 * Delivery state of this release: NO recipient is designated. The disclosure
 * below has no recipient or endpoint, so nothing can be enabled or sent. The
 * payload builder, allowlist, preview and consent evaluation exist so the
 * contract can be inspected and tested; a recipient must be designated by the
 * project owner and published in a release before delivery can be activated.
 */

export const ANALYTICS_SCHEMA_VERSION = 2;

const HARNESS_BUCKETS = ["claude", "codex", "opencode", "other"] as const;
const bucket = z.number().int().min(0).max(1e9);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A coarse yes/no observation, or an explicit "unknown": never a guess. */
const observed = z.enum(["on", "off", "unknown"]);
export type Observed = z.infer<typeof observed>;

export const AnalyticsPayloadSchema = z
  .object({
    schemaVersion: z.literal(ANALYTICS_SCHEMA_VERSION),
    pylotVersion: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/),
    /** UTC day boundaries of the aggregate; no timestamps finer than a day. */
    window: z.object({ from: z.string().regex(DAY), to: z.string().regex(DAY) }).strict(),
    turns: bucket,
    outcomes: z.object({ done: bucket, failed: bucket, aborted: bucket }).strict(),
    /** Provider/harness type: only the supported harness kinds, anything else as "other". */
    harnesses: z.record(z.enum(HARNESS_BUCKETS), bucket),
    /** Failure category only, never the error text. */
    errorClasses: z.record(z.enum(TURN_ERROR_CLASSES), bucket),
    /** Turn duration distribution. */
    durationBuckets: z.object({ le10s: bucket, le1m: bucket, le10m: bucket, le1h: bucket, gt1h: bucket }).strict(),
    /** Which operator-side captures were switched on when this was built: the settings only, never what was captured. "unknown" when the caller could not say. */
    features: z.object({ metadataCapture: observed, contextCapture: observed, debugCapture: observed }).strict(),
  })
  .strict();
export type AnalyticsPayload = z.infer<typeof AnalyticsPayloadSchema>;

const OUTCOMES = ["done", "failed", "aborted"] as const;

/**
 * Aggregates records into the allowlisted payload. A record with a status, error class or duration outside the
 * known sets contributes nothing to those fields (it is not turned into a key or a bucket); it still counts as a turn.
 */
export function buildAnalyticsPayload(records: readonly TurnRecord[], ctx: { pylotVersion: string; window: { from: string; to: string }; features?: Partial<AnalyticsPayload["features"]> }): AnalyticsPayload {
  const payload: AnalyticsPayload = {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    pylotVersion: ctx.pylotVersion,
    window: { from: ctx.window.from.slice(0, 10), to: ctx.window.to.slice(0, 10) },
    turns: 0,
    outcomes: { done: 0, failed: 0, aborted: 0 },
    harnesses: {},
    errorClasses: {},
    durationBuckets: { le10s: 0, le1m: 0, le10m: 0, le1h: 0, gt1h: 0 },
    features: { metadataCapture: ctx.features?.metadataCapture ?? "unknown", contextCapture: ctx.features?.contextCapture ?? "unknown", debugCapture: ctx.features?.debugCapture ?? "unknown" },
  };
  for (const r of records) {
    payload.turns++;
    if ((OUTCOMES as readonly string[]).includes(r.status)) payload.outcomes[r.status]++;
    const h = (HARNESS_BUCKETS as readonly string[]).includes(r.harness) ? (r.harness as (typeof HARNESS_BUCKETS)[number]) : "other";
    payload.harnesses[h] = (payload.harnesses[h] ?? 0) + 1;
    if (r.errorClass && (TURN_ERROR_CLASSES as readonly string[]).includes(r.errorClass)) payload.errorClasses[r.errorClass] = (payload.errorClasses[r.errorClass] ?? 0) + 1;
    const ms = r.durationMs;
    if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) payload.durationBuckets[ms <= 10_000 ? "le10s" : ms <= 60_000 ? "le1m" : ms <= 600_000 ? "le10m" : ms <= 3_600_000 ? "le1h" : "gt1h"]++;
  }
  return payload;
}

export interface AnalyticsDisclosure {
  /** Who receives the payload. Undefined: no recipient has been designated, so nothing can be sent. */
  recipient?: string;
  /** Where it is sent. */
  endpoint?: string;
  /** How long the recipient keeps what it receives. Undefined until the recipient states it. */
  retention?: string;
  purpose: string;
  schemaVersion: number;
  /** The complete list of data categories in the payload. Adding one requires renewed consent. */
  fields: readonly string[];
  excludes: readonly string[];
  installIdentifier: string;
  buffering: string;
  optOut: string;
}

export const ANALYTICS_DISCLOSURE: AnalyticsDisclosure = {
  purpose: "Aggregate adoption and reliability of Pylot: which versions and harness types are used, how often turns succeed, how long they take.",
  schemaVersion: ANALYTICS_SCHEMA_VERSION,
  fields: [
    "Pylot version",
    "UTC day window of the aggregate",
    "number of turns",
    "outcome counts (done, failed, aborted)",
    "harness type counts (claude, codex, opencode, other)",
    "failure category counts",
    "turn duration distribution (five buckets)",
    "which of metadata, context and debug capture were switched on (on, off or unknown; the settings only)",
  ],
  excludes: [
    "prompts and responses",
    "file paths and contents",
    "repository, branch and account names",
    "hostnames",
    "custom tool, skill and recipe names",
    "raw errors",
    "native session ids and devbox ids",
    "any private operator telemetry or context",
  ],
  installIdentifier: "none: no installation identifier is created or sent, so there is nothing to reset",
  buffering: "none: a payload is computed on demand from your own turn records when you ask to send it, and is never queued; disabling therefore leaves no unsent records",
  optOut: "Disabling stops all future sends. It does not delete data the recipient already received; ask the recipient to delete it.",
};

/**
 * What the operator consented to: the payload schema and exactly who receives it, where, under what retention and
 * which fields (`binding` is a digest of the disclosure). A different recipient, endpoint or disclosure is a different
 * consent: it is not carried over.
 */
export interface AnalyticsConsent {
  /** The payload schema version the operator consented to. */
  schemaVersion: number;
  consentedAt: string;
  recipient?: string;
  endpoint?: string;
  binding?: string;
}

/** A digest of everything the operator is told when consenting: recipient, endpoint, retention, schema and the field list. */
export function disclosureBinding(d: Pick<AnalyticsDisclosure, "recipient" | "endpoint" | "retention" | "schemaVersion" | "fields">): string {
  return createHash("sha256").update(JSON.stringify([d.recipient ?? null, d.endpoint ?? null, d.retention ?? null, d.schemaVersion, d.fields])).digest("hex");
}

/** The consent record to store for `d`. */
export function consentFor(d: AnalyticsDisclosure, now: Date): AnalyticsConsent {
  return { schemaVersion: d.schemaVersion, consentedAt: now.toISOString(), ...(d.recipient ? { recipient: d.recipient } : {}), ...(d.endpoint ? { endpoint: d.endpoint } : {}), binding: disclosureBinding(d) };
}

export type AnalyticsConsentState =
  | { state: "off"; send: false }
  | { state: "active"; send: true }
  /** The payload schema grew, or the recipient, endpoint or disclosure is not the one consented to; nothing is sent until the operator accepts again. */
  | { state: "renewal_required"; send: false; reason: "schema" | "recipient" | "endpoint" | "disclosure" };

/**
 * With a `disclosure` (the one in force now) the consent must name its recipient and endpoint and match its digest.
 * A consent recorded before it was bound (no recipient or digest) does not carry over to a recipient.
 */
export function evaluateAnalyticsConsent(consent: AnalyticsConsent | undefined, disclosure?: AnalyticsDisclosure): AnalyticsConsentState {
  if (!consent) return { state: "off", send: false };
  if (consent.schemaVersion < ANALYTICS_SCHEMA_VERSION) return { state: "renewal_required", send: false, reason: "schema" };
  if (disclosure && (disclosure.recipient || disclosure.endpoint)) {
    if (consent.recipient !== disclosure.recipient) return { state: "renewal_required", send: false, reason: "recipient" };
    if (consent.endpoint !== disclosure.endpoint) return { state: "renewal_required", send: false, reason: "endpoint" };
    if (consent.binding !== disclosureBinding(disclosure)) return { state: "renewal_required", send: false, reason: "disclosure" };
  }
  return { state: "active", send: true };
}
