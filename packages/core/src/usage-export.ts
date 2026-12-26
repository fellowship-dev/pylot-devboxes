import { z } from "zod";
import { ABORT_PHASES, TURN_ABORT_REASONS, TURN_ERROR_CLASSES, type TurnRecord } from "./telemetry.js";

const label = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,159}$/);
const instant = z.string().datetime({precision:3}).refine(s => Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s);
const count = z.number().int().safe().nonnegative();
const ref = z.string().regex(/^[a-f0-9]{64}$/).nullable();
export const usageTurn = z.object({
  devboxId:label, turnId:label, recipe:label, harness:label, model:label.nullable(),
  startedAt:instant, finishedAt:instant, durationMs:count, status:z.enum(["done","failed","aborted"]),
  errorClass:z.enum(TURN_ERROR_CLASSES).optional(),
  abortReason:z.enum(TURN_ABORT_REASONS).optional(), abortPhase:z.enum(ABORT_PHASES).optional(),
  inputTokens:count.nullable(), outputTokens:count.nullable(), cacheReadTokens:count.nullable(),
  cacheWriteTokens:count.nullable(), costUsd:z.number().finite().nonnegative().nullable(),
  costSource:z.literal("harness").nullable(), currency:z.literal("USD").nullable(),
  sessionRef:ref, parentRef:ref, workRef:ref,
}).strict().refine(t => t.startedAt <= t.finishedAt && (t.costSource === null) === (t.costUsd === null)
  && (t.currency === null) === (t.costUsd === null));

export const usageExport = z.object({
  schema:z.literal("pylot.usage.v1"), provider:z.enum(["aws","cloudflare","sprites"]),
  account:label, region:label, namespace:label, since:instant, until:instant,
  observedAt:instant, retainedFrom:instant.nullable(), complete:z.boolean(),
  turns:z.array(usageTurn),
  gaps:z.array(z.object({devboxId:label.nullable(),turnId:label.nullable(),
    reason:z.enum(["expired","unavailable","conflict","unverified","missing","interrupted","unsupported","partial"])}).strict()),
}).strict().refine(e => e.since < e.until && e.turns.every(t => t.finishedAt >= e.since && t.finishedAt < e.until)
  && (e.complete ? (!e.retainedFrom || e.retainedFrom <= e.since) && e.gaps.every(g=>g.reason==="unverified") : e.gaps.length > 0)
  && (e.provider === "aws" || e.region === "global"));
export type UsageExport = z.infer<typeof usageExport>;
export type UsageTurn = z.infer<typeof usageTurn>;

export function exportTurn(record: TurnRecord, refs: Partial<Pick<UsageTurn,"sessionRef"|"parentRef"|"workRef">> = {}): UsageTurn {
  const priced = record.costUsd != null;
  return usageTurn.parse({
    model:null, inputTokens:null, outputTokens:null, cacheReadTokens:null, cacheWriteTokens:null,
    costUsd:null, ...Object.fromEntries(Object.entries(record).filter(([,v])=>v !== undefined)),
    costSource:priced ? "harness" : null, currency:priced ? "USD" : null,
    sessionRef:null, parentRef:null, workRef:null, ...refs,
  });
}
