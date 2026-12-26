import { USAGE_TOTAL_FIELDS, classifyTurnError, type Turn, type TurnRecord, type TurnRecordStatus } from "@pylot-devboxes/core";
import type { Logger } from "./system.js";

/**
 * Turn telemetry (docs/adr/0008-telemetry.md). When a turn ends, the runtime
 * builds one TurnRecord from the harness's events, writes it as a JSON line
 * (`telemetry: "turn"`) to its own log, and posts it to the broker, which
 * stores it under usage/ and fans it out to the telemetry sinks. Durable providers wait for a bounded delivery attempt before publishing the result.
 *
 * This is cost accounting and is on whenever the broker is: it carries token
 * counts, timing, status, model and a coarse error class, never the prompt,
 * the response, the error text or the native session id.
 */

export interface TurnTelemetryContext {
  devboxId: string;
  recipe: string;
  harness: string;
  model?: string;
}

const TERMINAL: readonly TurnRecordStatus[] = ["done", "failed", "aborted"];

/** Undefined for a turn that is not terminal or never started. Usage events are summed; harnesses emit one per turn today. */
export function buildTurnRecord(turn: Turn, ctx: TurnTelemetryContext, now: () => Date = () => new Date()): TurnRecord | undefined {
  if (!TERMINAL.includes(turn.status as TurnRecordStatus)) return undefined;
  const finishedAt = turn.finishedAt ?? now().toISOString();
  // A turn aborted while queued never started; its duration is zero.
  const startedAt = turn.startedAt ?? finishedAt;
  const record: TurnRecord = {
    devboxId: ctx.devboxId,
    turnId: turn.id,
    recipe: ctx.recipe,
    harness: ctx.harness,
    status: turn.status as TurnRecordStatus,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
  };
  if (ctx.harness === "codex") record.usageBasis = "delta-v1";
  if (ctx.model) record.model = ctx.model;
  for (const e of turn.events) {
    if (e.type !== "usage") continue;
    for (const k of USAGE_TOTAL_FIELDS) {
      const v = e[k];
      if (typeof v === "number" && Number.isFinite(v)) record[k] = (record[k] ?? 0) + v;
    }
  }
  const errorClass = classifyTurnError(turn.status, turn.error);
  if (errorClass) record.errorClass = errorClass;
  if (turn.abortReason) record.abortReason = turn.abortReason;
  if (turn.abortPhase) record.abortPhase = turn.abortPhase;
  return record;
}

export interface TurnTelemetry {
  durable?: boolean;
  /** One JSON line per record (stdout in the VM, so the MicroVM log group has it). */
  write?: (line: string) => void;
  /** Posts the record to the broker (POST /v1/telemetry/turn). */
  report?: (record: TurnRecord) => Promise<unknown>;
}

/** Logs and reports one record. Never throws; a failed report is logged without the record's contents. */
export function emitTurnRecord(record: TurnRecord, telemetry: TurnTelemetry, logger: Logger): Promise<void> {
  try {
    telemetry.write?.(JSON.stringify({ telemetry: "turn", ...record }) + "\n");
  } catch {
    // ignore
  }
  if (!telemetry.report) return Promise.resolve();
  return telemetry.report(record).then(
    () => undefined,
    () => logger.error("turn telemetry report failed", { turnId: record.turnId }),
  );
}
