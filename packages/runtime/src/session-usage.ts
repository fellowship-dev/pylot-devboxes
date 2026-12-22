import { USAGE_TOTAL_FIELDS, type HarnessEvent, type UsageTotals } from "@pylot-devboxes/core";

type UsageEvent = Extract<HarnessEvent, { type: "usage" }>;

/**
 * Per-turn usage from a CLI that reports running totals for its native
 * session instead of the turn's own usage:
 *
 * - Claude Code: each turn is a new `claude -p --resume <session>` process
 *   whose `total_cost_usd` continues from the transcript's saved cost state
 *   (tokens are per turn).
 * - Codex: `turn.completed` usage after `codex exec resume` is the thread's
 *   running token total (#33).
 *
 * The runtime remembers the last totals it saw for the session, keeps them in
 * memory across suspend and resume, and persists them in state.json so a box
 * restored from a checkpoint (whose transcript, and so the running totals,
 * continues) keeps subtracting from the right baseline.
 */
export interface SessionUsage {
  /** The native session the totals belong to. */
  sessionId: string;
  /** The last running totals seen for it. */
  totals: UsageTotals;
}

export function validTotal(v: unknown, field: keyof UsageTotals = "costUsd"): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && (field === "costUsd" || Number.isSafeInteger(v));
}

/** The valid known fields of `v`, or undefined when it is not a plain object or a known field is invalid. Unknown keys are dropped. */
export function parseUsageTotals(v: unknown): UsageTotals | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: UsageTotals = {};
  for (const field of USAGE_TOTAL_FIELDS) {
    const value = (v as Record<string, unknown>)[field];
    if (value === undefined) continue;
    if (!validTotal(value, field)) return undefined;
    out[field] = value;
  }
  return out;
}

// Drop float noise from cost subtraction (0.0389483 - 0.0272264); 1e-10 USD is far below any price.
const roundCost = (usd: number) => Math.round(usd * 1e10) / 1e10;

/**
 * This turn's usage from the session's new running totals. The baseline
 * counts only when this turn resumed the session it belongs to. Any total
 * below its baseline means the CLI started counting again (a fresh session, a
 * reset): the whole totals are then this turn's. A field whose total did not
 * move is 0. A missing baseline on resume leaves that field unknown.
 */
export function turnUsage(totals: UsageTotals, baseline: SessionUsage | undefined, resumedSessionId: string | undefined): UsageTotals {
  const base = baseline && resumedSessionId !== undefined && baseline.sessionId === resumedSessionId ? baseline.totals : {};
  const reset = USAGE_TOTAL_FIELDS.some((f) => totals[f] !== undefined && base[f] !== undefined && totals[f]! < base[f]!);
  const out: UsageTotals = {};
  for (const f of USAGE_TOTAL_FIELDS) {
    const total = totals[f];
    if (total === undefined) continue;
    if (resumedSessionId !== undefined && !reset && base[f] === undefined) continue;
    const delta = reset ? total : total - (base[f] ?? 0);
    out[f] = f === "costUsd" ? roundCost(delta) : delta;
  }
  return out;
}

/**
 * The usage event with sessionTotal turned into this turn's fields, and the
 * new baseline to remember (undefined when no session id is known or no total
 * is usable). Events without sessionTotal pass through unchanged. An invalid
 * total field is dropped: the turn reports nothing for it rather than a wrong
 * per-turn value.
 */
export function perTurnUsage(
  event: UsageEvent,
  baseline: SessionUsage | undefined,
  resumedSessionId: string | undefined,
  currentSessionId: string | undefined,
): { event: UsageEvent; baseline?: SessionUsage } {
  if (!("sessionTotal" in event)) return { event };
  const { sessionTotal, ...rest } = event;
  const raw = (sessionTotal ?? {}) as Record<string, unknown>;
  const totals: UsageTotals = {};
  for (const f of USAGE_TOTAL_FIELDS) {
    if (!(f in raw)) continue;
    delete (rest as UsageTotals)[f]; // A field named in sessionTotal replaces the top-level one.
    if (validTotal(raw[f], f)) totals[f] = raw[f];
  }
  if (Object.keys(totals).length === 0) return { event: rest };
  const sameThread = !currentSessionId || currentSessionId === resumedSessionId;
  const out = { ...rest, ...turnUsage(totals, sameThread ? baseline : undefined, resumedSessionId) };
  const sessionId = currentSessionId ?? resumedSessionId;
  return { event: out, ...(sessionId ? { baseline: { sessionId, totals } } : {}) };
}
