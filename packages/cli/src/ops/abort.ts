import { isTerminalTurn, type TurnStatus, type TurnSummary } from "@pylot-devboxes/core";
import { EXIT } from "../exit-codes.js";
import { shortId } from "../format.js";
import { RuntimeHttpError, type RuntimeClient } from "../runtime-client.js";
import { UserError, type OpsContext } from "./context.js";
import { DevboxUnavailable, ensureAwake, type AwakeOptions } from "./guard.js";

/**
 * Abort a turn (POST /v1/turns/:id/abort): the running agent turn by default,
 * or the turn or exec named. Never wakes a suspended box (KTD3): callers pass
 * no resume. Suspending a box does not abort its turn; it resumes and finishes.
 *
 * The runtime answers at once; a running turn then stops (SIGTERM, SIGKILL
 * after 5 s, native auth persisted) before it reports aborted, so this polls
 * the turn for up to settleMs. A queued turn is aborted on the spot.
 */

export type AbortKind = "turn" | "exec" | "auth-renew";

export interface AbortResult {
  devboxId: string;
  /** The turn aborted; the prefix given (or "") when the runtime was unreachable before it was resolved. */
  turnId: string;
  kind: AbortKind;
  /**
   * aborted: it stopped (exit 0). ended: it finished on its own before the
   * abort took effect (exit 1, status says how). stopping: the abort was
   * accepted but it was still stopping at the deadline (exit 5).
   * unreachable: the runtime stayed unreachable (exit 4); whether the abort
   * was delivered is in `requested`.
   */
  result: "aborted" | "ended" | "stopping" | "unreachable";
  /** The turn's last known status. */
  status?: TurnStatus;
  /** Whether the runtime accepted the abort request. */
  requested: boolean;
  exitCode: number;
  /** The last connection error when unreachable. */
  error?: string;
}

export interface AbortOptions {
  awake?: AwakeOptions;
  /** How long to wait for a running turn to stop; default ABORT_SETTLE_MS. */
  settleMs?: number;
}

/** Five seconds of SIGTERM grace plus native auth persistence, with room to spare. */
export const ABORT_SETTLE_MS = 20_000;
const POLL_MS = 500;
const ATTEMPTS = 3;
const RETRY_MS = 1_000;

/** A connection failure, or the endpoint proxy saying the VM did not answer. */
function unreachable(err: unknown): boolean {
  return !(err instanceof RuntimeHttpError) || err.status === 502 || err.status === 503 || err.status === 504;
}

class Unreachable extends Error {}

/** One runtime call, retried while unreachable; Unreachable once retries are spent. Other errors pass through. */
async function call<T>(ctx: OpsContext, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!unreachable(err)) throw err;
      last = err;
      if (i < ATTEMPTS - 1) await ctx.clock.sleep(RETRY_MS);
    }
  }
  throw new Unreachable(last instanceof Error ? last.message : String(last));
}

const kindOf = (t: Pick<TurnSummary, "kind">): AbortKind => t.kind ?? "turn";

/** The turn to abort: the named one (id or unique prefix), else the running agent turn. */
function pick(devboxId: string, turns: TurnSummary[], prefix: string | undefined): TurnSummary {
  const s = shortId(devboxId);
  if (prefix !== undefined) {
    const matches = turns.filter((t) => t.id.startsWith(prefix));
    if (matches.length === 0) throw new UserError(`no turn or exec on devbox ${s} matches "${prefix}"`);
    if (matches.length > 1) throw new UserError(`turn "${prefix}" is ambiguous on devbox ${s}`);
    const t = matches[0]!;
    if (isTerminalTurn(t.status)) throw new UserError(`${kindOf(t)} ${t.id} already ended (${t.status}); nothing to abort`);
    return t;
  }
  const running = turns.filter((t) => t.kind === undefined && t.status === "running");
  if (running.length === 0) {
    const queued = turns.filter((t) => t.kind === undefined && t.status === "queued").length;
    const execs = turns.filter((t) => t.kind === "exec" && t.status === "running").length;
    const others = [queued ? `${queued} queued turn(s)` : "", execs ? `${execs} running exec(s)` : ""].filter(Boolean).join(" and ");
    throw new UserError(`nothing is running on devbox ${s}${others ? `; ${others}: abort one by id (pylot devbox turns ${s})` : ""}`);
  }
  return running[0]!;
}

export async function abortTurn(ctx: OpsContext, devboxId: string, turnPrefix: string | undefined, opts: AbortOptions = {}): Promise<AbortResult> {
  const info = await ensureAwake(ctx, devboxId, opts.awake ?? {});
  const rc: RuntimeClient = await ctx.client(devboxId, { info });
  let target: TurnSummary | undefined;
  let requested = false;
  let status: TurnStatus | undefined;
  const out = (result: AbortResult["result"], exitCode: number, error?: string): AbortResult => ({
    devboxId,
    turnId: target?.id ?? turnPrefix ?? "",
    kind: target ? kindOf(target) : "turn",
    result,
    ...(status ? { status } : {}),
    requested,
    exitCode,
    ...(error !== undefined ? { error } : {}),
  });
  const settled = (s: TurnStatus): AbortResult => (s === "aborted" ? out("aborted", EXIT.DONE) : out("ended", EXIT.FAILED));
  try {
    target = pick(devboxId, await call(ctx, () => rc.turns()), turnPrefix);
    status = target.status;
    try {
      status = (await call(ctx, () => rc.abort(target!.id))).status;
    } catch (err) {
      if (err instanceof RuntimeHttpError && err.status === 404) throw new UserError(`${kindOf(target)} ${target.id} is not on devbox ${shortId(devboxId)} any more`);
      if (err instanceof RuntimeHttpError && err.status === 403) throw new UserError(`the runtime refused to abort ${kindOf(target)} ${target.id} without operator control (HTTP 403)`);
      throw err;
    }
    requested = true;
    if (isTerminalTurn(status)) return settled(status);
    const deadline = ctx.clock.now().getTime() + (opts.settleMs ?? ABORT_SETTLE_MS);
    while (ctx.clock.now().getTime() < deadline) {
      await ctx.clock.sleep(POLL_MS);
      // Never wake (KTD3): the box may have been suspended or terminated meanwhile, and any proxied request would resume it.
      try {
        await ensureAwake(ctx, devboxId);
      } catch (err) {
        if (!(err instanceof DevboxUnavailable)) throw err;
        throw new DevboxUnavailable(devboxId, err.state, `devbox ${shortId(devboxId)} became ${err.state} while ${kindOf(target)} ${target.id} was stopping; the abort was accepted but its outcome is unknown, and the box was not woken`);
      }
      status = (await call(ctx, () => rc.turn(target!.id))).status;
      if (isTerminalTurn(status)) return settled(status);
    }
    return out("stopping", EXIT.TIMEOUT);
  } catch (err) {
    if (err instanceof Unreachable) return out("unreachable", EXIT.UNREACHABLE, err.message);
    throw err;
  }
}
