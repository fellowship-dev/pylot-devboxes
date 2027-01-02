import type { AnalyticsFailStage } from "@pylot-devboxes/core";
import { bootOf, turnReached, type Reached } from "../analytics.js";
import { failStage } from "../analytics-stage.js";
import { EXIT } from "../exit-codes.js";
import { DevboxUnavailable } from "../ops/index.js";
import type { ToolOutcome } from "./tools.js";

/**
 * What one MCP call reached, for the opt-in counts (analytics.ts). It reads the
 * tool's name and the result's status fields and passes on no text from either.
 *
 * up, down, suspend, resume, persist, rerun, secrets_set and recipe_sync
 * are operations: each counts when it succeeds, and not when it found nothing
 * left to do, or when it repeats an earlier request: a down of a devbox that was
 * already stopping, or a secrets_set that names its operation. That one may have
 * been asked for while counts were off. An abort never counts: the devbox does not say
 * whether another call had asked for it already. prompt and exec only start one. It counts when its good end is
 * seen, by any process, so wait and turn are never operations themselves.
 * Neither are ls, status, turns, logs, secrets_list, wake_check and listing tools.
 */

const DURING: Record<string, AnalyticsFailStage> = { up: "create", prompt: "turn", exec: "command", down: "cleanup" };
const OPERATIONS = new Set(["suspend", "resume", "persist", "rerun", "secrets_set", "recipe_sync"]);

type Observation = Omit<Reached, "surface" | "route">;

type Args = Readonly<Record<string, unknown>>;

/** A call that threw. */
export function observeFailure(tool: string, { target }: Args, err: unknown): Observation | undefined {
  if (tool === "wait" && target === "ready" && err instanceof DevboxUnavailable) {
    // The box stopped before it was ready. Asleep is not a failure, and any other failed wait is called again.
    return err.state === "suspended" || err.state === "suspending" ? undefined : { failed: "boot", key: bootOf(err.devboxId) };
  }
  const failed = failStage(err, DURING[tool]);
  return failed ? { failed } : undefined;
}

const text = (x: unknown) => (typeof x === "string" ? x : undefined);

export function observeResult(tool: string, { target, operation_id }: Args, { structured: s, idle, finishedAt }: Pick<ToolOutcome, "structured" | "idle" | "finishedAt">): Observation | undefined {
  const id = String(s.devbox ?? s.operation_id ?? "");
  const exec = text(s.exec);
  const turn = exec ?? text(s.turn);
  if (tool === "up") return { did: "created", began: bootOf(id), op: `up:${id}` };
  if (tool === "prompt" || tool === "exec") return turn ? { began: turn } : undefined;
  if (tool === "wait" && target === "ready") return s.status === "ready" ? { did: "ready", key: bootOf(id) } : s.status === "failed" ? { failed: "boot", key: bootOf(id) } : undefined;
  if (tool === "wait" || tool === "turn") return turn ? turnReached({ id: turn, ...(exec ? { kind: "exec" } : {}), status: String(s.status), exitCode: s.command_exit as number | null, finishedAt }) : undefined;
  if (tool === "down") return s.verified === true ? (idle ? { did: "gone" } : { did: "cleanup", op: `down:${id}` }) : { failed: "cleanup" };
  if (!OPERATIONS.has(tool) || s.exit !== EXIT.DONE || idle) return undefined;
  if (tool === "secrets_set" && operation_id !== undefined) return undefined;
  // Registering what was already registered changes nothing.
  if (tool === "recipe_sync" && Array.isArray(s.results) && s.results.every((r: { unchanged?: unknown }) => r?.unchanged === true)) return undefined;
  return { op: `${tool}:${id}`, ...(tool === "resume" || tool === "rerun" ? { began: bootOf(id) } : {}), ...(tool === "secrets_set" ? {} : { again: true as const }) /* Its id is that of one update. */ };
}
