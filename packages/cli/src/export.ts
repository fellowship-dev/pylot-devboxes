import { createHash } from "node:crypto";
import { contextObjectPrefix, debugObjectPrefix, EXPORT_SCHEMA, filterCredentials, LEGACY_NOTE, parseObjectVersion, parseTraceLine, skillDetectionFor, type HarnessCoverage, type SkillEvidenceMethod, type SourceCoverage, type SourceState, type TraceEvent, type TraceEventV2 } from "@pylot-devboxes/core";
import { LogsError, type LogsClient } from "./cloudwatch.js";
import type { UsageObjects } from "./usage.js";

/**
 * `pylot devbox export` (docs/adr/0008-telemetry.md, "Amendment 2026-10-24"):
 * a durable, paginated export of skill observations and turn summaries for
 * unattended consumers. It reads CloudWatch Logs (the metadata trace lines)
 * and, only when asked, the operator's bucket (private context bundles) with
 * the operator's own identity. It never contacts a devbox, so it works after
 * the runtime is terminated, and it never reports a source it could not read
 * as an empty result: every source gets a coverage state.
 */

export class ExportRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportRequestError";
  }
}

/** One region's readers: its logs, namespace and (for context) its bucket. */
export interface ExportSource {
  region: string;
  /** Log groups are `/aws/lambda-microvms/<namespace>-<recipe>`. */
  namespace: string;
  logs: LogsClient;
  /** Reads context/ objects. Absent: context cannot be joined for this region. */
  objects?: Pick<UsageObjects, "get" | "list">;
}

export interface ExportRequest {
  /** Inclusive. */
  from: Date;
  /** Exclusive. */
  to: Date;
  /** Records per page, 1-10000. */
  limit: number;
  cursor?: string;
  includeContext: boolean;
  includeDebug: boolean;
  /** Permit a window that reaches into the current, incomplete UTC day. */
  allowPartial?: boolean;
  /** CloudWatch calls one invocation may make (default 200); past it the page is capped with a cursor. */
  maxCalls?: number;
  /** exportAll stops after this many records (default 1,000,000) with a cursor. */
  maxRecords?: number;
  /** Per-call timeout in ms (default 30,000). */
  timeoutMs?: number;
  /** A window that ended less than this ago (default 30 minutes) is reported unsettled: CloudWatch ingests late, so it may still be filling. It is exported, with that caveat, never refused. */
  settleMs?: number;
  /** The operator's current capture configuration, so an empty source can be told apart from a disabled capture. */
  captureNow?: { metadata: boolean; context: boolean };
  now: Date;
}

export const EXPORT_MAX_LIMIT = 10_000;
const DEFAULT_MAX_CALLS = 200;
const DEFAULT_MAX_RECORDS = 1_000_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** CloudWatch time can differ a little from the event's own time; the event's `ts` decides. */
const SKEW_MS = 10 * 60_000;
const FILTER = '{ $.telemetry = "trace" && ($.event = "skill.load" || $.event = "trace.end" || $.event = "capture.status") }';
const DEFAULT_SETTLE_MS = 30 * 60_000;
/**
 * A cursor wraps CloudWatch's opaque nextToken, which CloudWatch documents as valid for a limited time and which
 * is not relied on past 20 hours here. A cursor older than that is refused, never guessed at: start again, which
 * is safe because records have stable ids and a replay deduplicates. A cursor resumes the same query; events
 * ingested late into an already-read part of the window are not seen by it, which is why the window must have
 * settled and why a later full re-export is the way to reconcile.
 */
export const CURSOR_TTL_MS = 20 * 3_600_000;

type ContextAvailability = "present" | "missing" | "disabled" | "access_denied" | "unavailable" | "unsupported";

export interface ExportContext {
  availability: ContextAvailability;
  reason?: string;
  bundleSchema?: string;
  request?: unknown;
  parent?: unknown;
  responses?: unknown[];
  skill?: unknown;
  health?: unknown;
  bundleVersion?: number;
  childOutputs?: unknown[];
}

interface RecordBase {
  schema: typeof EXPORT_SCHEMA;
  /** Unique across regions, namespaces and devboxes: `<region>/<namespace>/<devboxId>/<eventId>` (a turn summary: `.../turn:<turnId>`). Turn ids alone are not unique: a restored snapshot can regenerate one. */
  recordId: string;
  /** For one recordId, the record with the highest revision supersedes the others. */
  revision: number;
  legacy: boolean;
  /** Present on legacy (trace v1) records: what that evidence could not carry. */
  capabilities?: { names: false; skillOutcomes: false; identity: false };
  region: string;
  source: { region: string; namespace: string; logGroup: string };
  ts: string;
  harness: string;
  /** Events lost so far in this turn when this record was written (dropped, rejected, failed writes). */
  lost?: number;
  context?: ExportContext;
}

export interface SkillObservation extends RecordBase {
  kind: "skill.observation";
  eventId?: string;
  devboxId?: string;
  recipe?: string;
  turnId?: string;
  nativeSessionId?: string;
  agentId?: string;
  skill: string;
  outcome: string;
  evidence: string;
  /** The one counted successful use per agent, native session, turn and skill. */
  counted: boolean;
  duplicateOf?: string;
  useKey?: string;
  toolInvocationId?: string;
  versionEvidence?: string;
  versionUnavailable?: string;
  skillHash?: string;
  skillVersion?: string;
  contextCapture?: boolean;
}

export interface TurnSummary extends RecordBase {
  kind: "turn.summary";
  devboxId?: string;
  recipe?: string;
  turnId?: string;
  nativeSessionId?: string;
  status: string;
  errorClass?: string;
  durationMs: number;
  toolCalls: number;
  toolErrors: number;
  llmCalls: number;
  skillLoads: number;
  skillCounted?: number;
  health: { emitted?: number; dropped: number; rejected?: number; writeFailures?: number; capped?: boolean };
  capture?: { metadata: boolean; context: boolean; debug: boolean };
  contextSubmission?: unknown;
  /**
   * What became of the private context bundle: stored, failed:<reason>, disabled, skipped:<reason>, or unknown when
   * it was submitted and no capture.status line was seen (the VM may have gone first). Set only when the export saw
   * the whole range; never "no context" by inference.
   */
  contextStatus?: string;
  /** What became of the targeted debug bundle when a capture.status line says: stored or failed:<reason>. Absent when the turn wrote none (no listed tool ran) or the line was not seen. */
  debugStatus?: string;
  /** Targeted debug excerpts of this turn, with --include-debug. */
  debug?: { availability: ContextAvailability; reason?: string; entries?: unknown[] };
  pylotVersion?: string;
  /** The effective model of the turn (a per-prompt override included), and how it continues: new, continued, or restored from `restoredFrom`. */
  model?: string;
  continuity?: "new" | "continued" | "restored";
  restoredFrom?: string;
  /** The harness CLI version its stream reported; harnessVersionUnavailable says it reported none. */
  harnessVersion?: string;
  harnessVersionUnavailable?: "not_reported";
  /** skill.load events the runtime could not write, in total and per skill: that skill's observations are incomplete, not absent. */
  skillEventsLost?: { total: number; skills: { skill: string; count: number }[] };
}

/** The runtime's own report of storing (or failing to store) a private bundle. */
export interface CaptureStatusRecord extends RecordBase {
  kind: "capture.status";
  devboxId?: string;
  turnId?: string;
  sink: string;
  outcome: string;
  reason?: string;
}

export type ExportRecord = SkillObservation | TurnSummary | CaptureStatusRecord;

export interface ExportPage {
  schema: typeof EXPORT_SCHEMA;
  request: { from: string; to: string; inclusive: "from"; timezone: "UTC"; regions: string[]; includeContext: boolean; includeDebug: boolean; partial: boolean; limit: number; asOf: string; settled: boolean; lateArrivalCaveat?: string };
  records: ExportRecord[];
  page: { limit: number; returned: number; complete: boolean; nextCursor?: string; cursorValidUntil?: string; capped?: { reason: "call_budget" | "max_records" } };
  coverage: {
    sources: SourceCoverage[];
    harnesses: HarnessCoverage[];
    rejectedLines: number;
    /** Events the runtime reports it lost (dropped, rejected, failed writes), summed over the turns seen. */
    lostEvents: number;
    /** skill.load events the runtimes report they could not write (event cap, failed write), per skill, summed over the turns seen: those skills' observations are incomplete, not absent. */
    skillEventsLost: { total: number; skills: { skill: string; count: number }[] };
    /** Turns with records but no turn summary (incomplete), evaluated only when the whole range was seen. */
    turns: { evaluated: false } | { evaluated: true; withSummary: number; incomplete: string[] };
  };
}

interface CursorBody {
  v: 1;
  fp: string;
  r: string;
  g: string;
  t?: string;
  /** When the cursor was issued (ms since epoch). */
  iat: number;
  /** Short hashes of the most recent record ids already returned: an event the log service delivered twice, once on each side of a page boundary, is returned once. */
  s?: string[];
}

const RECENT_IDS = 128;
const idHash = (recordId: string) => createHash("sha256").update(recordId).digest("hex").slice(0, 10);

export function encodeCursor(c: CursorBody): string {
  return Buffer.from(JSON.stringify(c)).toString("base64url");
}

export function decodeCursor(raw: string): CursorBody {
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorBody>;
    if (c.v === 1 && typeof c.fp === "string" && typeof c.r === "string" && typeof c.g === "string" && typeof c.iat === "number" && (c.t === undefined || typeof c.t === "string") && (c.s === undefined || (Array.isArray(c.s) && c.s.length <= RECENT_IDS && c.s.every((x) => typeof x === "string" && x.length <= 16)))) return c as CursorBody;
  } catch {
    // fall through
  }
  throw new ExportRequestError("the cursor is not valid; use the nextCursor of a previous page of the same request");
}

const startOfUtcDay = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00.000Z`);
const day = (d: Date | string) => (typeof d === "string" ? d : d.toISOString()).slice(0, 10);
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

function validate(sources: readonly ExportSource[], req: ExportRequest): { partial: boolean; fp: string; to: Date; settled: boolean } {
  if (sources.length === 0) throw new ExportRequestError("no sources: no region is configured for export");
  if (!(req.from.getTime() < req.to.getTime())) throw new ExportRequestError("from must be before to");
  if (!Number.isInteger(req.limit) || req.limit < 1 || req.limit > EXPORT_MAX_LIMIT) throw new ExportRequestError(`limit must be 1-${EXPORT_MAX_LIMIT}`);
  const partial = req.to.getTime() > startOfUtcDay(req.now).getTime();
  if (partial && !req.allowPartial) {
    throw new ExportRequestError(`the window reaches into the current UTC day (${day(req.now)}), which is still partial; end the window at ${startOfUtcDay(req.now).toISOString()} or earlier, or allow a partial window explicitly`);
  }
  // An explicitly partial window that reaches past now (e.g. --day today) ends at now: nothing later exists to read.
  if (req.to.getTime() > req.now.getTime() && !req.allowPartial) throw new ExportRequestError("to is in the future");
  const to = req.to.getTime() > req.now.getTime() ? req.now : req.to;
  if (!(req.from.getTime() < to.getTime())) throw new ExportRequestError("from is not before now: nothing to read yet");
  const settled = req.now.getTime() - to.getTime() >= (req.settleMs ?? DEFAULT_SETTLE_MS);
  const fp = createHash("sha256")
    .update(JSON.stringify([req.from.toISOString(), req.to.toISOString(), sources.map((s) => s.region).sort(), req.includeContext, req.includeDebug]))
    .digest("hex")
    .slice(0, 16);
  return { partial, fp, to, settled };
}

async function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function classify(err: unknown): { state: Extract<SourceState, "access_denied" | "unavailable" | "no_log_group">; detail: string } {
  const detail = String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 300);
  if (err instanceof LogsError) {
    if (/^AccessDenied|UnauthorizedOperation/.test(err.type ?? "") || err.status === 403) return { state: "access_denied", detail };
    if (err.type === "ResourceNotFoundException") return { state: "no_log_group", detail };
  }
  if ((err as { status?: number })?.status === 403) return { state: "access_denied", detail };
  return { state: "unavailable", detail };
}

interface Target {
  source: ExportSource;
  logGroup: string;
  retentionDays?: number;
}

const targetOrder = (a: Target, b: Target) => a.source.region.localeCompare(b.source.region) || a.logGroup.localeCompare(b.logGroup);

/** The identity of one turn: its source, devbox and turn id (a turn id alone can repeat across devboxes). */
function turnKey(r: { region: string; source: { namespace: string }; devboxId?: string; turnId?: string }): string | undefined {
  return r.turnId ? `${r.region}/${r.source.namespace}/${r.devboxId ?? ""}/${r.turnId}` : undefined;
}

/** Fixed per-invocation state shared by the log reads and the context joins. */
interface Run {
  req: ExportRequest;
  timeoutMs: number;
  sourceCoverage: Map<string, SourceCoverage>;
  rejectedLines: number;
}

function coverageEntry(run: Run, e: SourceCoverage): SourceCoverage {
  const key = `${e.kind}|${e.region}|${e.logGroup ?? ""}`;
  const existing = run.sourceCoverage.get(key);
  if (existing) return existing;
  run.sourceCoverage.set(key, e);
  return e;
}

async function discover(sources: readonly ExportSource[], run: Run): Promise<Target[]> {
  const targets: Target[] = [];
  for (const source of sources) {
    const prefix = `/aws/lambda-microvms/${source.namespace}-`;
    const found: { logGroupName: string; retentionInDays?: number }[] = [];
    try {
      if (typeof source.logs.describeLogGroups !== "function") throw new Error("this log client cannot list log groups");
      let token: string | undefined;
      for (let page = 0; page < 50; page++) {
        const res = await bounded(source.logs.describeLogGroups({ logGroupNamePrefix: prefix, limit: 50, ...(token ? { nextToken: token } : {}) }), run.timeoutMs);
        found.push(...(res.logGroups ?? []));
        token = res.nextToken;
        if (!token) break;
      }
    } catch (err) {
      const c = classify(err);
      coverageEntry(run, { kind: "metadata", region: source.region, state: c.state === "no_log_group" ? "unavailable" : c.state, detail: c.detail });
      continue;
    }
    if (found.length === 0) {
      coverageEntry(run, { kind: "metadata", region: source.region, state: "no_log_group", detail: `no log group with prefix ${prefix}: no devbox of this namespace has logged in this region` });
      continue;
    }
    for (const g of found) targets.push({ source, logGroup: g.logGroupName, ...(g.retentionInDays ? { retentionDays: g.retentionInDays } : {}) });
  }
  return targets.sort(targetOrder);
}

/**
 * Whose event this is. A v2 event names its namespace. An older line does not: its group `<ns>-<recipe>` is
 * unambiguous only when what follows `<ns>-` has no hyphen (a longer namespace `<ns>-x` with recipe `y` would
 * write to `<ns>-x-y`).
 */
function attribution(parsed: ReturnType<typeof parseTraceLine> & { ok: true }, t: Target): "this" | "other" | "ambiguous" {
  const ns = parsed.version === 2 ? parsed.event.namespace : undefined;
  if (ns !== undefined) return ns === t.source.namespace ? "this" : "other";
  const rest = t.logGroup.slice(`/aws/lambda-microvms/${t.source.namespace}-`.length);
  return rest.includes("-") ? "ambiguous" : "this";
}

function toRecord(parsed: ReturnType<typeof parseTraceLine> & { ok: true }, t: Target, cwEventId: string | undefined, ts: string): ExportRecord | undefined {
  const base = { schema: EXPORT_SCHEMA, revision: 1, region: t.source.region, source: { region: t.source.region, namespace: t.source.namespace, logGroup: t.logGroup } } as const;
  if (parsed.version === 2) {
    const e: TraceEventV2 = parsed.event;
    // Event ids and turn ids repeat across devboxes (a restored snapshot regenerates them): every record id is scoped to its devbox.
    const scope = `${t.source.region}/${t.source.namespace}/${e.devboxId}`;
    const common = { ...base, legacy: false, ts: e.ts, harness: e.harness, devboxId: e.devboxId, recipe: e.recipe, turnId: e.turnId, ...(e.nativeSessionId ? { nativeSessionId: e.nativeSessionId } : {}), ...(e.lost ? { lost: e.lost } : {}) };
    if (e.event === "capture.status") {
      return { ...common, kind: "capture.status", recordId: `${scope}/${e.eventId}`, sink: e.sink, outcome: e.outcome, ...(e.reason ? { reason: e.reason } : {}) };
    }
    if (e.event === "skill.load") {
      return {
        ...common,
        kind: "skill.observation",
        recordId: `${scope}/${e.eventId}`,
        eventId: e.eventId,
        agentId: e.agentId,
        skill: e.skill,
        outcome: e.outcome,
        evidence: e.evidence,
        counted: e.counted,
        ...(e.duplicateOf ? { duplicateOf: `${scope}/${e.duplicateOf}` } : {}),
        useKey: e.useKey,
        ...(e.toolInvocationId ? { toolInvocationId: e.toolInvocationId } : {}),
        versionEvidence: e.versionEvidence,
        ...(e.versionUnavailable ? { versionUnavailable: e.versionUnavailable } : {}),
        ...(e.skillHash ? { skillHash: e.skillHash } : {}),
        ...(e.skillVersion ? { skillVersion: e.skillVersion } : {}),
        ...(e.contextCapture !== undefined ? { contextCapture: e.contextCapture } : {}),
      };
    }
    if (e.event === "trace.end") {
      return {
        ...common,
        kind: "turn.summary",
        recordId: `${scope}/turn:${e.turnId}`,
        status: e.status,
        ...(e.errorClass ? { errorClass: e.errorClass } : {}),
        durationMs: e.durationMs,
        toolCalls: e.toolCalls,
        toolErrors: e.toolErrors,
        llmCalls: e.llmCalls,
        skillLoads: e.skillLoads,
        skillCounted: e.skillCounted,
        health: { emitted: e.emitted, dropped: e.dropped, rejected: e.rejected, writeFailures: e.writeFailures, capped: e.capped },
        capture: e.capture,
        ...(e.context ? { contextSubmission: e.context } : {}),
        ...(e.pylotVersion ? { pylotVersion: e.pylotVersion } : {}),
        ...(e.model ? { model: e.model } : {}),
        ...(e.continuity ? { continuity: e.continuity } : {}),
        ...(e.restoredFrom ? { restoredFrom: e.restoredFrom } : {}),
        ...(e.harnessVersion ? { harnessVersion: e.harnessVersion } : {}),
        ...(e.harnessVersionUnavailable ? { harnessVersionUnavailable: e.harnessVersionUnavailable } : {}),
        ...(e.skillEventsLost ? { skillEventsLost: e.skillEventsLost } : {}),
      };
    }
    return undefined;
  }
  const e: TraceEvent = parsed.event;
  const common = { ...base, legacy: true as const, capabilities: { names: false, skillOutcomes: false, identity: false } as const, recordId: `legacy:${cwEventId ?? `${ts}:${e.spanId}:${e.event}`}`, ts: e.ts, harness: e.harness };
  if (e.event === "skill.load") {
    // v1 wrote this at the start of the tool call: the most it shows is an attempt, with a collapsed name.
    return { ...common, kind: "skill.observation", skill: e.skill, outcome: "attempted", evidence: "skill_tool", counted: false };
  }
  if (e.event === "trace.end") {
    return { ...common, kind: "turn.summary", status: e.status, ...(e.errorClass ? { errorClass: e.errorClass } : {}), durationMs: e.durationMs, toolCalls: e.toolCalls, toolErrors: e.toolErrors, llmCalls: e.llmCalls, skillLoads: e.skillLoads, health: { dropped: e.dropped } };
  }
  return undefined;
}

/** Strings in context are filtered again on export, so a stored object from before a filter improvement cannot leak. */
function refilter<T>(v: T): T {
  if (typeof v === "string") return filterCredentials(v).text as T;
  if (Array.isArray(v)) return v.map(refilter) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, refilter(x)])) as T;
  return v;
}

async function pool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

type BundleFound = { availability: ContextAvailability; reason?: string; bundle?: Record<string, unknown>; version?: number };

/** The newest stored version of one turn's bundle: list its versions (both possible days), read the highest. */
async function newestBundle(source: ExportSource, kind: "context" | "debug", rec: { devboxId?: string; turnId?: string; ts: string }, run: Run): Promise<BundleFound> {
  if (!source.objects) return { availability: "unavailable", reason: "no_object_reader" };
  const prefix = kind === "context" ? contextObjectPrefix : debugObjectPrefix;
  const schema = kind === "context" ? "pylot.context.v1" : "pylot.debug.v1";
  try {
    // The broker names an object by the day the bundle was captured (when the turn ended): the event day, or one of the next two (a long turn).
    const keys: string[] = [];
    for (const d of [day(rec.ts), nextDay(day(rec.ts)), nextDay(nextDay(day(rec.ts)))]) keys.push(...(await bounded(source.objects.list(prefix(d, rec.devboxId!, rec.turnId!)), run.timeoutMs)));
    const versions = keys.map((k) => ({ k, v: parseObjectVersion(k) })).filter((x): x is { k: string; v: number } => x.v !== undefined).sort((x, y) => y.v - x.v);
    if (versions.length === 0) return { availability: "missing", reason: "no_bundle_found" };
    const text = await bounded(source.objects.get(versions[0]!.k), run.timeoutMs);
    if (text === undefined) return { availability: "missing", reason: "no_bundle_found" };
    const bundle = JSON.parse(text) as Record<string, unknown>;
    if (!bundle || typeof bundle !== "object" || bundle.schema !== schema) return { availability: "unavailable", reason: "invalid_bundle" };
    // The object path names the devbox and turn; a body that names another is not this turn's.
    if ((bundle.turnId !== undefined && bundle.turnId !== rec.turnId) || (bundle.devboxId !== undefined && bundle.devboxId !== rec.devboxId)) return { availability: "unavailable", reason: "bundle_identity_mismatch" };
    return { availability: "present", bundle, version: versions[0]!.v };
  } catch (err) {
    const c = classify(err);
    return { availability: c.state === "access_denied" ? "access_denied" : "unavailable", reason: c.detail };
  }
}

const SOURCE_RANK: Record<string, number> = { verified_empty: 0, ok: 1, unavailable: 2, access_denied: 3 };

async function joinBundles(kind: "context" | "debug", records: ExportRecord[], sources: readonly ExportSource[], run: Run): Promise<void> {
  const cache = new Map<string, Promise<BundleFound>>();
  const counts = new Map<string, SourceCoverage>();
  const entryFor = (region: string) => {
    let e = counts.get(region);
    if (!e) {
      e = coverageEntry(run, { kind, region, state: "verified_empty", found: 0, missing: 0, disabled: 0 });
      counts.set(region, e);
    }
    return e;
  };
  const worse = (e: SourceCoverage, state: SourceState, detail?: string) => {
    if ((SOURCE_RANK[state] ?? 0) > (SOURCE_RANK[e.state] ?? 0)) {
      e.state = state;
      if (detail) e.detail = detail;
    }
  };
  const fetch1 = (source: ExportSource, rec: { devboxId?: string; turnId?: string; ts: string }) => {
    const key = `${source.region}|${source.namespace}|${rec.devboxId}|${rec.turnId}`;
    let p = cache.get(key);
    if (!p) cache.set(key, (p = newestBundle(source, kind, rec, run)));
    return p;
  };
  const sourceOf = (rec: { region: string; source: { namespace: string } }) => sources.find((x) => x.region === rec.region && x.namespace === rec.source.namespace)!;
  const wanted = records.filter((r): r is SkillObservation | TurnSummary => (kind === "context" ? r.kind === "skill.observation" : r.kind === "turn.summary"));
  await pool(wanted, 8, async (rec) => {
    const entry = entryFor(rec.region);
    const set = (v: ExportContext & { entries?: unknown[] }) => (kind === "context" ? void (rec.context = v) : void ((rec as TurnSummary).debug = v as TurnSummary["debug"]));
    if (rec.legacy) return void set({ availability: "unsupported", reason: "trace_v1_has_no_turn_identity" });
    const off = kind === "context" ? (rec as SkillObservation).contextCapture === false : (rec as TurnSummary).capture?.debug === false;
    if (off) {
      entry.disabled = (entry.disabled ?? 0) + 1;
      return void set({ availability: "disabled", reason: `${kind}_capture_was_off_for_this_turn` });
    }
    const found = await fetch1(sourceOf(rec), rec);
    if (found.availability !== "present") {
      set({ availability: found.availability, ...(found.reason ? { reason: found.reason } : {}) });
      entry.missing = (entry.missing ?? 0) + 1;
      if (found.availability === "access_denied") worse(entry, "access_denied", found.reason);
      else if (found.availability === "unavailable") worse(entry, "unavailable", found.reason);
      else worse(entry, "ok");
      return;
    }
    const b = refilter(found.bundle!);
    if (kind === "context") {
      const skills = Array.isArray(b.skills) ? (b.skills as { skill?: unknown; agentId?: unknown }[]) : [];
      const r = rec as SkillObservation;
      set({
        availability: "present",
        bundleSchema: String(b.schema),
        bundleVersion: found.version,
        request: b.request,
        parent: b.parent,
        responses: Array.isArray(b.responses) ? b.responses : [],
        childOutputs: Array.isArray(b.childOutputs) ? b.childOutputs : [],
        skill: skills.find((x) => x.skill === r.skill && (x.agentId === undefined || x.agentId === r.agentId)) ?? skills.find((x) => x.skill === r.skill) ?? null,
        health: b.health,
      } as ExportContext);
    } else set({ availability: "present", entries: Array.isArray(b.debug) ? b.debug : [] });
    // A correction (a higher bundle version) raises the revision of the same record.
    rec.revision = 1 + found.version!;
    entry.found = (entry.found ?? 0) + 1;
    worse(entry, "ok");
  });
}

/** A source that was read fully (or whose emptiness is explained by disabled capture) is not a failure. */
export const isHealthy = (c: SourceCoverage) => c.state === "ok" || c.state === "verified_empty" || c.state === "capture_disabled";

/** An empty source under a currently disabled capture is reported as that, not as plain emptiness. */
function markDisabled(c: SourceCoverage, now: ExportRequest["captureNow"]): void {
  if (!now) return;
  const empty = c.state === "verified_empty" || (c.kind === "metadata" && c.state === "no_log_group");
  const off = c.kind === "metadata" ? !now.metadata : !now.context;
  if (!empty || !off) return;
  c.state = "capture_disabled";
  c.detail = `${c.kind} capture is disabled in the current configuration (${c.kind === "metadata" ? "telemetry" : "captureContext"}); an empty result may be that. History captured earlier, if any, would have been returned`;
}

function buildHarnessCoverage(records: readonly ExportRecord[]): HarnessCoverage[] {
  const turns = new Map<string, Set<string>>();
  const legacy = new Map<string, number>();
  for (const r of records) {
    if (!turns.has(r.harness)) turns.set(r.harness, new Set());
    if (r.kind !== "turn.summary") continue;
    if (r.legacy) legacy.set(r.harness, (legacy.get(r.harness) ?? 0) + 1);
    turns.get(r.harness)!.add(r.recordId);
  }
  return [...turns.keys()].sort().map((harness) => {
    const legacyTurns = legacy.get(harness) ?? 0;
    const detection: readonly SkillEvidenceMethod[] | "unsupported" = skillDetectionFor(harness);
    return { harness, turns: turns.get(harness)!.size, legacyTurns, skillDetection: detection, ...(legacyTurns ? { legacyNote: LEGACY_NOTE, legacySkillDetection: "unsupported" as const } : {}) };
  });
}

/** Per-skill loss reported by turn summaries, summed. */
function lostSkills(records: readonly ExportRecord[]): { total: number; skills: { skill: string; count: number }[] } {
  const by = new Map<string, number>();
  let total = 0;
  for (const r of records) {
    if (r.kind !== "turn.summary" || !r.skillEventsLost) continue;
    total += r.skillEventsLost.total;
    for (const s of r.skillEventsLost.skills) by.set(s.skill, (by.get(s.skill) ?? 0) + s.count);
  }
  return { total, skills: [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([skill, count]) => ({ skill, count })) };
}

/** Events lost, per turn the largest running counter seen anywhere (records and summaries), summed. */
function lostEvents(records: readonly ExportRecord[]): number {
  const byTurn = new Map<string, number>();
  for (const r of records) {
    const turnId = turnKey(r as never);
    if (!turnId) continue;
    const summaryLoss = r.kind === "turn.summary" ? r.health.dropped + (r.health.rejected ?? 0) + (r.health.writeFailures ?? 0) : 0;
    byTurn.set(turnId, Math.max(byTurn.get(turnId) ?? 0, r.lost ?? 0, summaryLoss));
  }
  return [...byTurn.values()].reduce((a, b) => a + b, 0);
}

/**
 * Judgements that need the whole range: which turns never delivered a summary, and what became of each turn's
 * private context. Evaluated only when every page was seen; a missing capture.status after a submitted bundle is
 * "unknown" (the VM may have ended first), never "no context".
 */
function finalizeTurns(records: ExportRecord[], whole: boolean): ExportPage["coverage"]["turns"] {
  if (!whole) return { evaluated: false };
  const seenTurns = new Set<string>();
  const summarized = new Set<string>();
  const statuses = new Map<string, CaptureStatusRecord>();
  const debugStatuses = new Map<string, CaptureStatusRecord>();
  for (const r of records) {
    if (r.legacy) continue;
    const turnId = turnKey(r as never);
    if (!turnId) continue;
    seenTurns.add(turnId);
    if (r.kind === "turn.summary") summarized.add(turnId);
    if (r.kind === "capture.status" && r.sink === "context") statuses.set(turnId, r);
    if (r.kind === "capture.status" && r.sink === "debug") debugStatuses.set(turnId, r);
  }
  for (const r of records) {
    if (r.kind !== "turn.summary" || r.legacy) continue;
    const dbg = debugStatuses.get(turnKey(r)!);
    if (dbg) r.debugStatus = dbg.outcome === "stored" ? "stored" : `failed:${dbg.reason ?? "unknown"}`;
    const sub = r.contextSubmission as { status?: string; reason?: string } | undefined;
    if (!sub) continue;
    if (sub.status === "disabled") r.contextStatus = "disabled";
    else if (sub.status === "skipped") r.contextStatus = `skipped:${sub.reason ?? "unknown"}`;
    else {
      const st = statuses.get(turnKey(r)!);
      r.contextStatus = !st ? "unknown" : st.outcome === "stored" ? "stored" : `failed:${st.reason ?? "unknown"}`;
    }
  }
  return { evaluated: true, withSummary: summarized.size, incomplete: [...seenTurns].filter((t) => !summarized.has(t)).sort() };
}

/** One page of at most `limit` records, with a cursor when more remain. */
export async function exportPage(sources: readonly ExportSource[], req: ExportRequest): Promise<ExportPage> {
  const { partial, fp, to: effectiveTo, settled } = validate(sources, req);
  const run: Run = { req, timeoutMs: req.timeoutMs ?? DEFAULT_TIMEOUT_MS, sourceCoverage: new Map(), rejectedLines: 0 };
  const maxCalls = req.maxCalls ?? DEFAULT_MAX_CALLS;
  const cursor = req.cursor ? decodeCursor(req.cursor) : undefined;
  if (cursor && req.now.getTime() - cursor.iat > CURSOR_TTL_MS) {
    throw new ExportRequestError("the cursor has expired (cursors are valid for about 20 hours, as the log service's page tokens are): start again without --cursor; records have stable ids, so replaying the range deduplicates");
  }
  if (cursor && cursor.fp !== fp) throw new ExportRequestError("the cursor belongs to a different request (window, regions or include options differ)");

  const targets = await discover(sources, run);
  let start = 0;
  if (cursor) {
    start = targets.findIndex((t) => t.source.region === cursor.r && t.logGroup === cursor.g);
    if (start < 0) throw new ExportRequestError("the cursor no longer matches the log groups of this request; restart the export");
  }

  const records: ExportRecord[] = [];
  const seen = new Set<string>();
  const prior = new Set(cursor?.s ?? []);
  const cursorFor = (t: Target, token: string | undefined) => {
    const recent = [...(cursor?.s ?? []), ...records.map((r) => idHash(r.recordId))].slice(-RECENT_IDS);
    return encodeCursor({ v: 1, fp, r: t.source.region, g: t.logGroup, iat: req.now.getTime(), ...(token ? { t: token } : {}), ...(recent.length ? { s: recent } : {}) });
  };
  let calls = 0;
  let nextCursor: string | undefined;
  let capped: ExportPage["page"]["capped"];
  const fromMs = req.from.getTime();
  const toMs = effectiveTo.getTime();

  scan: for (let i = start; i < targets.length; i++) {
    const t = targets[i]!;
    const cov = coverageEntry(run, { kind: "metadata", region: t.source.region, logGroup: t.logGroup, state: "verified_empty", ...(t.retentionDays ? { retentionDays: t.retentionDays } : {}) });
    if (t.retentionDays) {
      const boundary = req.now.getTime() - t.retentionDays * 86_400_000;
      cov.retentionBoundary = new Date(boundary).toISOString();
      if (toMs <= boundary) {
        cov.state = "expired";
        cov.detail = "the whole window is older than the log retention";
        continue;
      }
      if (fromMs < boundary) {
        cov.state = "partial_expired";
        cov.detail = "the window starts before the log retention boundary; older evidence has expired";
      }
    }
    let token = i === start && cursor?.t ? cursor.t : undefined;
    for (;;) {
      if (records.length >= req.limit) {
        nextCursor = cursorFor(t, token);
        break scan;
      }
      if (calls >= maxCalls) {
        capped = { reason: "call_budget" };
        nextCursor = cursorFor(t, token);
        break scan;
      }
      calls++;
      let res;
      try {
        res = await bounded(
          t.source.logs.filterLogEvents({ logGroupName: t.logGroup, startTime: fromMs - SKEW_MS, endTime: toMs + SKEW_MS, filterPattern: FILTER, limit: Math.min(req.limit - records.length, EXPORT_MAX_LIMIT), ...(token ? { nextToken: token } : {}) }),
          run.timeoutMs,
        );
      } catch (err) {
        const c = classify(err);
        cov.state = c.state;
        cov.detail = c.detail;
        break;
      }
      for (const ev of res.events ?? []) {
        const parsed = parseTraceLine(ev.message);
        if (!parsed.ok) {
          if (parsed.reason === "unsupported_version" || parsed.reason === "invalid") run.rejectedLines++;
          continue;
        }
        // The log group name cannot tell namespace `ns` from `ns-staging`: attribute by the event's own namespace.
        const owner = attribution(parsed, t);
        if (owner === "other") continue;
        if (owner === "ambiguous") {
          cov.ambiguous = (cov.ambiguous ?? 0) + 1;
          if (cov.state === "verified_empty" || cov.state === "ok") cov.state = "ambiguous_source";
          cov.detail = `${cov.ambiguous} event(s) carry no namespace (written before it was recorded) and this log group's name (${t.logGroup}) could belong to a longer namespace that starts with "${t.source.namespace}-": not attributed to this stack, not exported`;
          continue;
        }
        const rec = toRecord(parsed, t, ev.eventId, new Date(ev.timestamp).toISOString());
        if (!rec) continue;
        const tsMs = Date.parse(rec.ts);
        if (!(tsMs >= fromMs && tsMs < toMs)) continue;
        if (seen.has(rec.recordId) || prior.has(idHash(rec.recordId))) continue;
        seen.add(rec.recordId);
        records.push(rec);
        if (cov.state === "verified_empty") cov.state = "ok";
      }
      token = res.nextToken;
      if (!token) break;
    }
  }

  if (req.includeContext) await joinBundles("context", records, sources, run);
  if (req.includeDebug) await joinBundles("debug", records, sources, run);
  for (const kind of [...(req.includeContext ? (["context"] as const) : []), ...(req.includeDebug ? (["debug"] as const) : [])]) {
    for (const s of sources) coverageEntry(run, { kind, region: s.region, state: s.objects ? "verified_empty" : "unavailable", ...(s.objects ? {} : { detail: "no object reader for this region" }) });
  }
  const whole = !cursor && !nextCursor;
  const turns = finalizeTurns(records, whole);
  const sourceCoverage = [...run.sourceCoverage.values()].sort((a, b) => a.region.localeCompare(b.region) || a.kind.localeCompare(b.kind) || (a.logGroup ?? "").localeCompare(b.logGroup ?? ""));
  for (const c of sourceCoverage) markDisabled(c, req.captureNow);
  const healthy = sourceCoverage.every(isHealthy);
  return {
    schema: EXPORT_SCHEMA,
    request: {
      from: req.from.toISOString(),
      to: effectiveTo.toISOString(),
      inclusive: "from",
      timezone: "UTC",
      regions: sources.map((s) => s.region).sort(),
      includeContext: req.includeContext,
      includeDebug: req.includeDebug,
      partial,
      limit: req.limit,
      asOf: req.now.toISOString(),
      settled,
      ...(settled ? {} : { lateArrivalCaveat: "the window ended recently and CloudWatch (and the context upload) can still deliver events for it; this result is a snapshot as of asOf, not complete. Export the window again later: records have stable ids and a later revision supersedes this one" }),
    },
    records,
    page: { limit: req.limit, returned: records.length, complete: !nextCursor && healthy && settled, ...(nextCursor ? { nextCursor, cursorValidUntil: new Date(req.now.getTime() + CURSOR_TTL_MS).toISOString() } : {}), ...(capped ? { capped } : {}) },
    coverage: { sources: sourceCoverage, harnesses: buildHarnessCoverage(records), rejectedLines: run.rejectedLines, lostEvents: lostEvents(records), skillEventsLost: lostSkills(records), turns },
  };
}

/** Pages until the range is exhausted (or maxRecords), returning the merged result. */
export async function exportAll(sources: readonly ExportSource[], req: ExportRequest, onPage?: (page: ExportPage) => void): Promise<ExportPage> {
  const maxRecords = req.maxRecords ?? DEFAULT_MAX_RECORDS;
  const records: ExportRecord[] = [];
  const seen = new Set<string>();
  const coverage = new Map<string, SourceCoverage>();
  const rank: Record<string, number> = { verified_empty: 0, capture_disabled: 0, ok: 1, partial_expired: 2, ambiguous_source: 2, expired: 3, no_log_group: 3, not_requested: 3, unavailable: 4, access_denied: 5 };
  let rejectedLines = 0;
  let cursor = req.cursor;
  let last: ExportPage | undefined;
  let capped: ExportPage["page"]["capped"];
  let nextCursor: string | undefined;
  for (;;) {
    const page = await exportPage(sources, { ...req, ...(cursor ? { cursor } : {}) });
    last = page;
    onPage?.(page);
    for (const r of page.records) {
      if (seen.has(r.recordId)) continue;
      seen.add(r.recordId);
      records.push(r);
    }
    rejectedLines += page.coverage.rejectedLines;
    for (const c of page.coverage.sources) {
      const key = `${c.kind}|${c.region}|${c.logGroup ?? ""}`;
      const prev = coverage.get(key);
      if (!prev) coverage.set(key, { ...c });
      else {
        const worst = (rank[c.state] ?? 0) > (rank[prev.state] ?? 0) ? c : prev;
        // A source that returned events on any page is "ok", not "verified_empty".
        const state = worst.state === "verified_empty" && (c.state === "ok" || prev.state === "ok") ? "ok" : worst.state;
        coverage.set(key, { ...prev, ...worst, state, ...(prev.found !== undefined || c.found !== undefined ? { found: (prev.found ?? 0) + (c.found ?? 0), missing: (prev.missing ?? 0) + (c.missing ?? 0), disabled: (prev.disabled ?? 0) + (c.disabled ?? 0) } : {}) });
      }
    }
    if (!page.page.nextCursor) break;
    if (page.page.nextCursor === cursor) break;
    cursor = page.page.nextCursor;
    if (records.length >= maxRecords) {
      capped = { reason: "max_records" };
      nextCursor = cursor;
      break;
    }
  }
  const sourceCoverage = [...coverage.values()].sort((a, b) => a.region.localeCompare(b.region) || a.kind.localeCompare(b.kind) || (a.logGroup ?? "").localeCompare(b.logGroup ?? ""));
  const healthy = sourceCoverage.every(isHealthy);
  const first = last!;
  const whole = !req.cursor && !nextCursor && !first.page.nextCursor;
  const turns = finalizeTurns(records, whole);
  return {
    ...first,
    records,
    page: { limit: req.limit, returned: records.length, complete: !nextCursor && healthy && first.request.settled && !first.page.nextCursor, ...(nextCursor ? { nextCursor, cursorValidUntil: new Date(req.now.getTime() + CURSOR_TTL_MS).toISOString() } : {}), ...(capped ? { capped } : {}) },
    coverage: { sources: sourceCoverage, harnesses: buildHarnessCoverage(records), rejectedLines, lostEvents: lostEvents(records), skillEventsLost: lostSkills(records), turns },
  };
}
