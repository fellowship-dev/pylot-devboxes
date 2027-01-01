import type { AnalyticsFailStage } from "@pylot-devboxes/core";
import { turnReached, type Reached } from "../analytics.js";
import { failStage } from "../analytics-stage.js";
import { EXIT } from "../exit-codes.js";
import { DevboxUnavailable } from "../ops/index.js";

/**
 * What one MCP call reached, for the opt-in counts (analytics.ts). It reads the
 * tool's name and the result's status fields and passes on no text from either.
 *
 * A successful operation is: a devbox started or stopped, a turn or command
 * that ended well, and a suspend, resume, persist, rerun, secrets_set or
 * recipe_sync that succeeded. Starting a turn or command is not one yet, and
 * listing tools, ls, status, turns, logs, secrets_list, wake_check and waiting
 * never are. A repeated call about the same thing counts once (Reached.key, .op).
 */

const DURING: Record<string, AnalyticsFailStage> = { up: "create", prompt: "turn", exec: "command", down: "cleanup" };
const OPERATIONS = new Set(["suspend", "resume", "persist", "rerun", "secrets_set", "recipe_sync"]);

type Observation = Omit<Reached, "surface" | "route">;

/** A call that threw. `target` is wait's argument. */
export function observeFailure(tool: string, target: unknown, err: unknown): Observation | undefined {
  // The box stopped before it was ready. Asleep is not a failure, and any other failed wait is called again.
  const asleep = err instanceof DevboxUnavailable && (err.state === "suspended" || err.state === "suspending");
  const during = tool === "wait" ? (target === "ready" && err instanceof DevboxUnavailable && !asleep ? "boot" : undefined) : DURING[tool];
  const failed = failStage(err, during);
  return failed ? { failed } : undefined;
}

export function observeResult(tool: string, target: unknown, s: Record<string, unknown>): Observation | undefined {
  const id = String(s.devbox ?? s.operation_id ?? "");
  if (tool === "up") return { did: "created", op: `up:${id}` };
  if (tool === "wait" || tool === "turn") {
    if (target === "ready") return s.status === "ready" ? { did: "ready" } : s.status === "failed" ? { failed: "boot" } : undefined;
    const exec = typeof s.exec === "string" ? s.exec : undefined;
    const turn = exec ?? (typeof s.turn === "string" ? s.turn : undefined);
    if (!turn) return undefined;
    const seen = turnReached({ id: turn, ...(exec ? { kind: "exec" } : {}), status: String(s.status), exitCode: s.command_exit as number | null });
    return seen?.did ? { ...seen, op: `ended:${turn}` } : seen;
  }
  if (tool === "down") return s.verified === true ? { did: "cleanup", op: `down:${id}` } : { failed: "cleanup" };
  if (OPERATIONS.has(tool) && s.exit === EXIT.DONE) return { op: `${tool}:${id}` };
  return undefined;
}
