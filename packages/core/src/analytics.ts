import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Opt-in counts for the Pylot maintainers (openwiki/reference/usage-counts.md):
 * the contract for the OPTIONAL daily summary an installation sends after a
 * person turned it on in a terminal. Off by default. It is not operator
 * telemetry: it reads no turn record, trace or context, and no capture
 * setting implies it.
 *
 * This file holds what both ends agree on: the strict body, the disclosure a
 * person accepts and the rule that decides whether an acceptance still covers
 * what is in force now. It does no I/O.
 */

export const ANALYTICS_SCHEMA_VERSION = 3;
/** Largest request body, in bytes. */
export const ANALYTICS_MAX_BYTES = 1_024;
/** An identifier is used for this many days from its first useful day on, that day included, so that a return can be counted... */
export const ANALYTICS_USEFUL_ID_DAYS = 14;
/** ...or for this many from the day it was made on, that day included, if none of them is useful. Together at most 30 days. */
export const ANALYTICS_UNUSED_ID_DAYS = 16;
/** A day's row is due for removal this many days after that day. The receiver's next cleanup that succeeds removes it. */
export const ANALYTICS_ROW_DAYS = 35;
/** How long the database provider's recovery history can still hold what was removed. */
const RECOVERY_DAYS = 30;

export const ANALYTICS_STARTS = ["enrollment", "reset", "rotation"] as const;
export const ANALYTICS_INSTALLS = ["new_profile", "existing_profile", "unknown"] as const;
export const ANALYTICS_ROUTES = ["cloudflare", "aws", "local", "mixed", "unknown"] as const;
export const ANALYTICS_SURFACES = ["cli", "mcp", "both"] as const;
export const ANALYTICS_FAIL_STAGES = ["none", "setup", "auth", "quota", "create", "boot", "ready_timeout", "command", "turn", "artifact", "cleanup", "unknown"] as const;
export const ANALYTICS_MCP_OPS = ["0", "1", "2_5", "6_20", "21_plus"] as const;
export const ANALYTICS_TTFU = ["none", "le2m", "le5m", "le15m", "le1h", "le1d", "gt1d"] as const;

export type AnalyticsStart = (typeof ANALYTICS_STARTS)[number];
export type AnalyticsInstall = (typeof ANALYTICS_INSTALLS)[number];
export type AnalyticsRoute = (typeof ANALYTICS_ROUTES)[number];
export type AnalyticsSurface = (typeof ANALYTICS_SURFACES)[number];
export type AnalyticsFailStage = (typeof ANALYTICS_FAIL_STAGES)[number];

/** A day that exists: 2027-02-31 is refused, not rolled over. */
const realDay = (day: string) => {
  const t = Date.parse(`${day}T00:00:00.000Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === day;
};

/** The body of POST /v1/day: exactly these keys, each from a closed list. */
export const AnalyticsDaySchema = z
  .object({
    v: z.literal(ANALYTICS_SCHEMA_VERSION),
    id: z.string().regex(/^[0-9a-f]{32}$/),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDay),
    start: z.enum(ANALYTICS_STARTS),
    install: z.enum(ANALYTICS_INSTALLS),
    route: z.enum(ANALYTICS_ROUTES),
    surface: z.enum(ANALYTICS_SURFACES),
    create_attempted: z.boolean(),
    ready: z.boolean(),
    useful_command: z.boolean(),
    useful_turn: z.boolean(),
    artifact: z.boolean(),
    cleanup: z.boolean(),
    fail_stage: z.enum(ANALYTICS_FAIL_STAGES),
    mcp_ops: z.enum(ANALYTICS_MCP_OPS),
    ttfu: z.enum(ANALYTICS_TTFU),
  })
  .strict();
export type AnalyticsDay = z.infer<typeof AnalyticsDaySchema>;

/** The one serialization of a day, in the schema's key order: what preview prints is what is sent. Throws on anything outside the schema. */
export function analyticsBody(day: AnalyticsDay): string {
  const body = JSON.stringify(AnalyticsDaySchema.parse(day));
  if (Buffer.byteLength(body) > ANALYTICS_MAX_BYTES) throw new Error("the summary is larger than the receiver accepts");
  return body;
}

/** The identifier derived from an installation's secret. The secret itself leaves the machine only to delete. */
export function analyticsId(secret: string): string {
  return createHash("sha256").update(`pylot-counts-id:${secret}`).digest("hex").slice(0, 32);
}

const list = (values: readonly string[]) => values.join(", ");
const YES = "true or false";

/** Every key of the body, its allowed values and what it means, in the body's order. */
export const ANALYTICS_FIELDS: readonly { key: keyof AnalyticsDay; values: string; meaning: string }[] = [
  { key: "v", values: String(ANALYTICS_SCHEMA_VERSION), meaning: "version of this format" },
  { key: "id", values: "32 hex characters", meaning: `random identifier, used for ${ANALYTICS_USEFUL_ID_DAYS} days counted from its first useful day, or for ${ANALYTICS_UNUSED_ID_DAYS} days if none is useful, or until you reset it` },
  { key: "day", values: "YYYY-MM-DD", meaning: "the UTC day described, with no time of day" },
  { key: "start", values: list(ANALYTICS_STARTS), meaning: "why the current identifier was created" },
  { key: "install", values: list(ANALYTICS_INSTALLS), meaning: "whether the files of this Pylot profile were first created within a day of turning this on" },
  { key: "route", values: list(ANALYTICS_ROUTES), meaning: "where devboxes ran" },
  { key: "surface", values: list(ANALYTICS_SURFACES), meaning: "the command line, the MCP server, or both" },
  { key: "create_attempted", values: YES, meaning: "a devbox start was attempted" },
  { key: "ready", values: YES, meaning: "a devbox became ready" },
  { key: "useful_command", values: YES, meaning: "a command in a devbox succeeded" },
  { key: "useful_turn", values: YES, meaning: "an agent turn finished successfully" },
  { key: "artifact", values: YES, meaning: "files were copied out of a devbox" },
  { key: "cleanup", values: YES, meaning: "a devbox was confirmed stopped" },
  { key: "fail_stage", values: list(ANALYTICS_FAIL_STAGES), meaning: "the stage of the day's last failure that was not followed by a success at that stage, never the error" },
  { key: "mcp_ops", values: list(ANALYTICS_MCP_OPS), meaning: "how many MCP operations succeeded, as a range" },
  { key: "ttfu", values: list(ANALYTICS_TTFU), meaning: "time from the first start attempt to the end of the first useful result, as a range, on the day it happens; none unless that attempt came before the result was asked for" },
];

export interface AnalyticsDisclosure {
  /** Who receives the summary. */
  recipient: string;
  /** Whose infrastructure it runs on. */
  infrastructure: string;
  /** Where it is sent. */
  endpoint: string;
  schemaVersion: number;
  purposes: readonly string[];
  /** How long the recipient keeps what it receives. */
  retention: string;
  /** The complete list of keys. Adding one needs a new acceptance. */
  fields: readonly string[];
  excludes: readonly string[];
  /** What a request shows beyond its body. */
  network: string;
  /** What this cannot promise. */
  limits: readonly string[];
}

export const ANALYTICS_DISCLOSURE: AnalyticsDisclosure = {
  recipient: "Fellowship (the Pylot maintainers)",
  infrastructure: "Cloudflare",
  endpoint: "https://pylot-counts.fellowshipdev.workers.dev/v1/day",
  schemaVersion: ANALYTICS_SCHEMA_VERSION,
  purposes: [
    "see at which step first use of Pylot stops working",
    "see how long a first useful result takes",
    "see how many installations come back for a second useful day",
  ],
  retention: `each day's row is due for removal ${ANALYTICS_ROW_DAYS} days after that day; a daily cleanup and each readout remove what is due, and if a cleanup fails, rows can stay until the next one that succeeds; Cloudflare's database recovery history can hold earlier copies for up to ${RECOVERY_DAYS} days after removal; the same goes for everything below that the database keeps for a number of days; an identifier's first useful day stays on its rows until the last of them is deleted; a deleted identifier is remembered for 40 days so that it stays deleted, and can be in that history after that; exact figures exist only in the receiver, where they expire with the rows. Fellowship keeps dated readings of the last 30 days indefinitely in its private project records. They hold no identifier, exact count or percentage: every count in them is a range of five (for example "10 to 14") or, from 10,000 up, "10,000 or more". With fewer than 20 installations enrolled, a reading holds only the range of how many are enrolled. From 20 on, it also holds the ranges of how many attempted a start, had a devbox ready, got a useful result, copied files out, stopped a devbox, used MCP operations, had their first useful day at least 14 days ago, and came back for a second one within 14 days, and of how many identifiers began with a reset or a rotation. It never holds a breakdown that adds up to the total: of failure stages, times to a first useful result and routes it holds only the name of the most common one, and it names a stage or a time only when at least five installations share it. Operator labels on internal and test identifiers are held in the database and a separate store for 100 days after labelling, or until deletion. Daily cap counters and cleanup markers carry no identifiers and are kept 35 days. A pending restore marker carries no identifier and lasts until the restore or for 35 days. The receiver keeps its maintenance-open status and change count indefinitely. A restore or table migration keeps its type, start time and progress until the receiver reopens; a migration also keeps the earlier tables, with the same data, until they have been compared with the new ones. During a restore, the receiver also keeps a copy of the in-force deletion markers, with their identifiers. A marker in that copy cannot be read any more once its own 40 days end, and is removed within about an hour; the whole copy is removed when the receiver reopens. The maintainers' commands for a restore or a migration write no identifier to their computer. Cloudflare recovery history can keep earlier data of the database and of that copy for up to ${RECOVERY_DAYS} days after it was removed or changed`,
  fields: ANALYTICS_FIELDS.map((f) => `${f.key}: ${f.values} (${f.meaning})`),
  excludes: [
    "prompts, responses and model names",
    "commands, arguments and output",
    "file names, paths and contents",
    "repository, branch, recipe and account names",
    "devbox, turn and session ids",
    "error messages",
    "credentials",
    "your name, host name or a hardware id",
  ],
  network: "like any HTTPS request it shows your IP address to Cloudflare while it is handled; the receiver does not store or log it",
  limits: [
    "With few participants, someone who knows when you enrolled or your setup might recognise your row. Cloudflare account administrators can read rows.",
    "Pylot gives coding agents no way to turn this on, but it cannot detect one that controls a terminal.",
    "Software already running as your account can write the files that hold your choice. Pylot gives it no command, tool, flag or setting to do so.",
  ],
};

/**
 * What a person accepted: who receives what, where, and a digest of everything they were shown that matters.
 * A different recipient, endpoint or disclosure is a different consent: nothing carries over.
 */
export interface AnalyticsConsent {
  schemaVersion: number;
  consentedAt: string;
  recipient: string;
  endpoint: string;
  binding: string;
}

type Bound = Pick<AnalyticsDisclosure, "recipient" | "infrastructure" | "endpoint" | "schemaVersion" | "purposes" | "retention" | "fields">;

/** A digest of recipient, infrastructure, endpoint, schema version, purposes, retention and fields. */
export function disclosureBinding(d: Bound): string {
  return createHash("sha256").update(JSON.stringify([d.recipient, d.infrastructure, d.endpoint, d.schemaVersion, d.purposes, d.retention, d.fields])).digest("hex");
}

/** The consent record to store for `d`. Building one records nothing. */
export function consentFor(d: AnalyticsDisclosure, now: Date): AnalyticsConsent {
  return { schemaVersion: d.schemaVersion, consentedAt: now.toISOString(), recipient: d.recipient, endpoint: d.endpoint, binding: disclosureBinding(d) };
}

export type AnalyticsConsentState =
  | { state: "off"; send: false }
  | { state: "active"; send: true }
  /** What is in force now is not what was accepted: off until a person enables again. */
  | { state: "renewal_required"; send: false; reason: "schema" | "recipient" | "endpoint" | "disclosure" };

export function evaluateAnalyticsConsent(consent: AnalyticsConsent | undefined, disclosure: AnalyticsDisclosure): AnalyticsConsentState {
  if (!consent) return { state: "off", send: false };
  if (consent.schemaVersion !== disclosure.schemaVersion) return { state: "renewal_required", send: false, reason: "schema" };
  if (consent.recipient !== disclosure.recipient) return { state: "renewal_required", send: false, reason: "recipient" };
  if (consent.endpoint !== disclosure.endpoint) return { state: "renewal_required", send: false, reason: "endpoint" };
  if (consent.binding !== disclosureBinding(disclosure)) return { state: "renewal_required", send: false, reason: "disclosure" };
  return { state: "active", send: true };
}
