import { createHash } from "node:crypto";
import { USAGE_PREFIX, usageDay, exportTurn, usageExport, type UsageExport, type UsageTurn, type TurnRecord } from "@pylot-devboxes/core";
import { signRequest, type CredentialProvider } from "./broker-client.js";

/**
 * `pylot devbox usage`: reads the broker's turn records straight from the
 * bucket (`usage/<YYYY-MM-DD>/<devboxId>/<turnId>.json`, ADR 0008) and
 * aggregates them locally. No database: a date range is a set of prefixes.
 */

/** The two S3 calls the command needs. */
export interface UsageObjects {
  /** Every key under `prefix` (all pages). */
  list(prefix: string): Promise<string[]>;
  /** Object body, or undefined when it does not exist. */
  get(key: string): Promise<string | undefined>;
}

export class UsageReadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "UsageReadError";
  }
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const MAX_LIST_PAGES = 1000;

/** ListObjectsV2 and GetObject over SigV4 and fetch, without another AWS SDK client. */
export function sigv4UsageObjects(opts: { bucket: string; region: string; credentials: CredentialProvider; fetch?: typeof fetch; endpoint?: string }): UsageObjects {
  const fetchImpl = opts.fetch ?? fetch;
  const base = (opts.endpoint ?? `https://${opts.bucket}.s3.${opts.region}.amazonaws.com`).replace(/\/+$/, "");
  async function call(path: string, query: Record<string, string> = {}): Promise<{ status: number; text: string }> {
    const qs = new URLSearchParams(query).toString();
    const url = `${base}${path}${qs ? `?${qs}` : ""}`;
    const signed = await signRequest(
      { url, method: "GET", headers: { "x-amz-content-sha256": EMPTY_SHA256 } },
      { region: opts.region, credentials: opts.credentials, service: "s3" },
    );
    const headers = { ...signed.headers };
    delete headers.host;
    const res = await fetchImpl(url, { method: "GET", headers });
    return { status: res.status, text: await res.text() };
  }
  const s3Error = (what: string, status: number, text: string) => {
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1];
    return new UsageReadError(status, `S3 ${what}: HTTP ${status}${code ? ` ${code}` : ""}${status === 403 ? " (does your operator policy include s3:GetObject/ListBucket on usage/*?)" : ""}`);
  };
  return {
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const { status, text } = await call("/", { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) });
        if (status !== 200) throw s3Error(`list ${prefix}`, status, text);
        for (const m of text.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(xmlUnescape(m[1]!));
        if (/<IsTruncated>false<\/IsTruncated>/.test(text)) return keys;
        const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(text)?.[1];
        if (!/<IsTruncated>true<\/IsTruncated>/.test(text) || !next || xmlUnescape(next) === token) {
          throw new UsageReadError(502, "incomplete S3 usage listing");
        }
        token = xmlUnescape(next);
      }
      throw new UsageReadError(502, "S3 usage listing exceeded page budget");
    },
    async get(key) {
      const { status, text } = await call(`/${key.split("/").map(encodeURIComponent).join("/")}`);
      if (status === 404) return undefined;
      if (status !== 200) throw s3Error(`get ${key}`, status, text);
      return text;
    },
  };
}

function xmlUnescape(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** "7d", "12h", "30m", or a date/time ("2026-10-01"). */
export function parseSince(v: string, now: Date): Date {
  const m = /^(\d+)([mhdw])$/.exec(v.trim());
  if (m) {
    const ms = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[m[2] as "m" | "h" | "d" | "w"];
    return new Date(now.getTime() - Number(m[1]) * ms);
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new Error(`--since must look like 7d, 12h, 30m or 2026-10-01 (got "${v}")`);
  return new Date(t);
}

/** UTC days from `since` through `now`, inclusive. */
export function usageDays(since: Date, now: Date): string[] {
  const days: string[] = [];
  const end = usageDay(now);
  for (let d = new Date(`${usageDay(since)}T00:00:00Z`); usageDay(d) <= end && days.length < 3660; d = new Date(d.getTime() + 86_400_000)) days.push(usageDay(d));
  return days;
}

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function asTurnRecord(text: string | undefined): TurnRecord | undefined {
  if (!text) return undefined;
  try {
    const r = JSON.parse(text) as Partial<TurnRecord>;
    if (typeof r.devboxId !== "string" || typeof r.turnId !== "string" || typeof r.finishedAt !== "string") return undefined;
    return r as TurnRecord;
  } catch {
    return undefined;
  }
}

/** Storage day is the broker's receipt date. Include late writes through observation time. */
async function readUsageObjects(objects: UsageObjects, since: Date, now: Date, concurrency: number) {
  const days = usageDays(since, now);
  if (since <= now && days.at(-1) !== usageDay(now)) throw new UsageReadError(400, "usage range exceeds day limit");
  const keys = (await pool(days, concurrency, day => objects.list(`${USAGE_PREFIX}${day}/`))).flat().filter(k => k.endsWith(".json"));
  return pool(keys, concurrency, async key => ({ key, record: asTurnRecord(await objects.get(key)) }));
}

/** Turn records stored on or after `since`'s day whose finishedAt is at or after `since`. */
export async function loadTurnRecords(objects: UsageObjects, since: Date, now: Date, opts: { concurrency?: number; warn?: (m: string) => void } = {}): Promise<TurnRecord[]> {
  const entries = await readUsageObjects(objects, since, now, opts.concurrency ?? 8);
  return entries.flatMap(({ key, record }) => {
    if (!record) opts.warn?.(`skipping unreadable turn record ${key}`);
    return record && Date.parse(record.finishedAt) >= since.getTime() ? [record] : [];
  });
}

/** Project explicitly: legacy objects can contain prompt text and private identifiers. */
function safeTurn(record: TurnRecord, unverified: boolean): UsageTurn {
  const { devboxId, turnId, recipe, harness, model, startedAt, finishedAt, status, durationMs, errorClass, abortReason, abortPhase,
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } = record;
  return exportTurn({
    devboxId, turnId, recipe, harness, model, startedAt, finishedAt, status, durationMs, errorClass, abortReason, abortPhase,
    ...(unverified ? {} : { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd }),
  });
}

function usageIdentity({ devboxId, turnId }: TurnRecord): string {
  return `${devboxId}/${turnId}`;
}

export async function exportUsageTurns(objects: UsageObjects, source: Pick<UsageExport, "account" | "region" | "namespace">,
  since: Date, until: Date, now: Date): Promise<UsageExport> {
  const envelope = usageExport.parse({
    schema: "pylot.usage.v1", provider: "aws", ...source, since: since.toISOString(), until: until.toISOString(),
    observedAt: now.toISOString(), retainedFrom: null, complete: true, turns: [], gaps: [],
  });
  const seen = new Map<string, { turn: UsageTurn; unverified: boolean } | null>();
  const entries = await readUsageObjects(objects, since, now, 8);
  // Include every scanned copy of an in-window identity, even if another
  // receipt claims it finished outside the window or arrived first.
  const inWindow = new Set<string>();
  for (const { record } of entries) {
    if (!record) continue;
    const finished = Date.parse(record.finishedAt);
    if (finished >= since.getTime() && finished < until.getTime()) inWindow.add(usageIdentity(record));
  }
  for (const { key, record } of entries) {
    if (!record || !Number.isFinite(Date.parse(record.finishedAt))) {
      if (record) seen.set(usageIdentity(record), null);
      envelope.gaps.push({ devboxId: null, turnId: null, reason: "missing" });
      continue;
    }
    const id = usageIdentity(record);
    if (!inWindow.has(id)) continue;
    const unverified = record.harness === "codex" && record.usageBasis !== "delta-v1";
    let turn: UsageTurn;
    try {
      turn = safeTurn(record, unverified);
    } catch {
      seen.set(id, null);
      envelope.gaps.push({ devboxId: null, turnId: null, reason: "partial" });
      continue;
    }
    const { devboxId, turnId } = turn;
    const previous = seen.get(id);
    if (previous === null) continue;
    const candidate = { turn, unverified };
    if (!key.endsWith(`/${id}.json`) || (previous && JSON.stringify(previous) !== JSON.stringify(candidate))) {
      envelope.gaps.push({ devboxId, turnId, reason: "conflict" });
      seen.set(id, null);
    } else {
      seen.set(id, candidate);
    }
  }
  envelope.complete = envelope.gaps.length === 0;
  for (const entry of seen.values()) {
    if (!entry) continue;
    const { turn, unverified } = entry;
    envelope.turns.push(turn);
    if (unverified) envelope.gaps.push({ devboxId: turn.devboxId, turnId: turn.turnId, reason: "unverified" });
  }
  return usageExport.parse(envelope);
}

export type UsageGroupBy = "recipe" | "devbox" | "model" | "day";
export const USAGE_GROUPS: readonly UsageGroupBy[] = ["recipe", "devbox", "model", "day"];

export interface UsageRow {
  key: string;
  turns: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  durationMs: number;
  /** Sum over turns whose cost is known; undefined when none is. */
  costUsd?: number;
  /** How many turns reported a cost. */
  costTurns: number;
}

function groupKey(r: TurnRecord, by: UsageGroupBy): string {
  switch (by) {
    case "recipe":
      return r.recipe;
    case "devbox":
      return r.devboxId;
    case "model":
      return r.model ?? "(default)";
    case "day":
      return r.finishedAt.slice(0, 10);
  }
}

function emptyRow(key: string): UsageRow {
  return { key, turns: 0, failed: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, durationMs: 0, costTurns: 0 };
}

function add(row: UsageRow, r: TurnRecord): void {
  row.turns++;
  if (r.status !== "done") row.failed++;
  row.inputTokens += r.inputTokens ?? 0;
  row.outputTokens += r.outputTokens ?? 0;
  row.cacheReadTokens += r.cacheReadTokens ?? 0;
  row.cacheWriteTokens += r.cacheWriteTokens ?? 0;
  row.durationMs += r.durationMs ?? 0;
  if (typeof r.costUsd === "number") {
    row.costUsd = (row.costUsd ?? 0) + r.costUsd;
    row.costTurns++;
  }
}

/** Rows sorted by key for `day`, else by total tokens (descending); plus a total row. */
export function aggregateUsage(records: TurnRecord[], by: UsageGroupBy): { rows: UsageRow[]; total: UsageRow } {
  const groups = new Map<string, UsageRow>();
  const total = emptyRow("TOTAL");
  for (const r of records) {
    const k = groupKey(r, by);
    let row = groups.get(k);
    if (!row) groups.set(k, (row = emptyRow(k)));
    add(row, r);
    add(total, r);
  }
  const tokens = (r: UsageRow) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
  const rows = [...groups.values()].sort((a, b) => (by === "day" ? a.key.localeCompare(b.key) : tokens(b) - tokens(a) || a.key.localeCompare(b.key)));
  return { rows, total };
}

/** 950, 12.3k, 4.56M. */
export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

/** "$1.23", "$1.23*" when only some turns reported a cost, "-" when none did. */
export function costCell(row: UsageRow): string {
  if (row.costUsd === undefined) return "-";
  return `$${row.costUsd.toFixed(2)}${row.costTurns < row.turns ? "*" : ""}`;
}
