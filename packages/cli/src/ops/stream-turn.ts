import { DevboxProviderError, type DevboxInfo } from "@pylot-devboxes/core";
import { EXIT, type ExitCode } from "../exit-codes.js";
import { RuntimeHttpError, type RuntimeClient, type TurnStreamItem } from "../runtime-client.js";
import { timerMs, type EventSink, type OpsContext } from "./context.js";
import { DevboxUnavailable } from "./guard.js";

/** Failed connection attempts allowed in one gap (consecutive attempts that deliver no new event). Gaps per turn are unlimited. */
const GAP_ATTEMPTS = 5;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
/** Re-mint at this share of the token's remaining life: a fresh 59-minute token is replaced after 50 minutes. */
const REMINT_AFTER = 50 / 59;
/** Floor between proactive re-mints, so an endpoint with a near or past expiry cannot spin. */
const REMINT_MIN_MS = 60_000;
/** Proactive re-mint period when the endpoint's expiry cannot be parsed: a 59-minute token's 50 minutes. */
const REMINT_DEFAULT_MS = 50 * 60_000;
/**
 * Drop a connection that delivers nothing for this long, not even the
 * runtime's 15 s keep-alive comment, and reconnect: a half-open connection
 * would otherwise hang until the next re-mint.
 */
export const STREAM_IDLE_MS = 45_000;

export interface TurnOutcome {
  turnId: string;
  /** The turn's terminal status, or why waiting stopped first ("timeout": still running at --timeout). */
  result: "done" | "failed" | "aborted" | "timeout" | "unreachable";
  /** The KTD2 exit code for result. */
  exitCode: ExitCode;
  /** The end frame's error, or the last connection error when unreachable. */
  error?: string;
  /** When the end frame arrived here, by this machine's clock in ms. The turn ended at some time before. */
  endedAt?: number;
}

export interface StreamTurnOptions {
  /** Stop waiting after this long with result "timeout"; the turn itself is left alone. */
  timeoutMs?: number;
  /** Stop waiting when this aborts, also with result "timeout" (a caller's own deadline). */
  signal?: AbortSignal;
  /** The caller's own fresh provider read, which the first connection's never-wake check uses instead of reading again. */
  info?: DevboxInfo;
}

/** One SSE route behind the resilient connection loop: how to (re)connect and what each item means. */
export interface StreamSource<I, R> {
  /** Open one connection, resuming after lastId when set. */
  connect(rc: RuntimeClient, lastId: number | undefined, signal: AbortSignal): AsyncIterable<I>;
  /** The item's resume id, when it has one. */
  idOf(item: I): number | undefined;
  /** Items that only prove the connection alive ("open", keep-alives): never progress. */
  isControl(item: I): boolean;
  /**
   * A new resume id the item imposes, replacing the last one: a gap after the
   * runtime restarted (its sequence starts over) means ids at or below the old
   * last id are new frames, not replays, and must not be dropped.
   */
  rebase?(item: I): number | undefined;
  /** Why a connection that closed on its own counts as failed. */
  closed: string;
  /** Each new item, de-duplicated by id. A value ends the stream with it. */
  onItem(item: I): R | undefined | Promise<R | undefined>;
}

export type StreamEnd<R> =
  /** onItem returned a value. */
  | { kind: "value"; value: R; lastId: number | undefined }
  /** opts.stop aborted. */
  | { kind: "stopped"; lastId: number | undefined }
  /** A gap ran out of attempts. */
  | { kind: "unreachable"; error: string; lastId: number | undefined };

/** Jittered exponential backoff before the nth reconnect of a gap (1-based): 1 s doubling, capped at 30 s, scaled into [50%, 100%]. */
function backoff(n: number): number {
  const base = Math.min(BACKOFF_CAP_MS, BACKOFF_FIRST_MS * 2 ** (n - 1));
  return Math.round(base * (0.5 + Math.random() / 2));
}

/** When to re-mint proactively: never for an endpoint without expiry (a 403 still re-mints), the default for one we cannot parse. */
function remintDelay(expiresAt: string | undefined, nowMs: number): number | undefined {
  if (!expiresAt) return undefined;
  const at = Date.parse(expiresAt);
  if (!Number.isFinite(at)) return REMINT_DEFAULT_MS;
  return timerMs(Math.max(REMINT_MIN_MS, Math.floor((at - nowMs) * REMINT_AFTER)));
}

/** Socket-level error codes (Node and undici) that a reconnect can outlast. */
const TRANSPORT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETDOWN", "ENETUNREACH", "EHOSTDOWN", "EHOSTUNREACH"]);

/** A failure of the connection itself, not of the code handling it: a socket error code anywhere in the cause chain, or undici's fetch/body TypeErrors. */
function transportFailure(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && (TRANSPORT_CODES.has(code) || code.startsWith("UND_ERR_"))) return true;
  }
  // undici: "fetch failed" when the request cannot be made, "terminated" when the response body dies mid-stream.
  return err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated");
}

/**
 * Whether another attempt can succeed. HTTP answers: 403 (re-mints), 408, 429
 * and 5xx; anything else (404 unknown turn, 401) is final. Provider errors by
 * their kind. Otherwise only transport failures: a programming error or an
 * unknown failure propagates with its own message instead of exiting 4.
 */
function retryable(err: unknown): boolean {
  if (err instanceof RuntimeHttpError) return err.status === 403 || err.status === 408 || err.status === 429 || err.status >= 500;
  if (err instanceof DevboxProviderError) return err.kind === "transient";
  return transportFailure(err);
}

/**
 * The resilient connection loop under every runtime SSE route (R1): resumes
 * with the last id and de-duplicates by it; re-mints the endpoint proactively
 * before its token expires and on 403; drops a connection silent for
 * STREAM_IDLE_MS. A gap ends after five failed attempts (unreachable); an
 * error that no retry can fix propagates instead. Before every reconnect the
 * provider state is read (never waking the box): a box that is gone or asleep
 * throws DevboxUnavailable (exit 3).
 */
export async function resilientStream<I, R>(
  ctx: OpsContext,
  devboxId: string,
  source: StreamSource<I, R>,
  opts: { stop?: AbortSignal; lastId?: number; info?: DevboxInfo } = {},
): Promise<StreamEnd<R>> {
  const finished = new AbortController(); // cancels every timer once this returns
  const stopped = opts.stop ?? new AbortController().signal;
  let lastId = opts.lastId;
  let failures = 0; // failed attempts in the current gap; only a new item resets it
  let gapSleeps = 0; // backoffs taken in the current gap
  let fresh = false; // the next connection mints a new endpoint
  let lastError: unknown;
  try {
    for (let connection = 0; ; connection++) {
      if (stopped.aborted) return { kind: "stopped", lastId };
      const conn = new AbortController();
      const stop = AbortSignal.any([conn.signal, stopped]);
      const live = AbortSignal.any([conn.signal, finished.signal]); // this connection's timers
      let rotated = false;
      let idled = false;
      let progressed = false;
      let idle: AbortController | undefined;
      /** (Re)arm the idle watchdog: any item, keep-alives included, proves the connection alive. */
      const feed = () => {
        idle?.abort();
        const watch = (idle = new AbortController());
        const signal = AbortSignal.any([watch.signal, live]);
        ctx.clock.sleep(STREAM_IDLE_MS, signal).then(() => {
          if (signal.aborted) return;
          idled = true;
          conn.abort();
        }, () => undefined);
      };
      try {
        // The client source checks provider state first (KTD3): a reconnect never auto-resumes a suspended box.
        const rc = await ctx.client(devboxId, { ...(fresh ? { fresh: true } : {}), ...(connection === 0 && opts.info ? { info: opts.info } : {}) });
        fresh = false;
        const rotateIn = remintDelay(rc.expiresAt, ctx.clock.now().getTime());
        if (rotateIn !== undefined) {
          ctx.clock.sleep(rotateIn, live).then(() => {
            if (live.aborted) return;
            rotated = true;
            conn.abort();
          }, () => undefined);
        }
        feed();
        for await (const item of source.connect(rc, lastId, stop)) {
          feed();
          // "open" and keep-alives prove the connection, not progress: a 200 that never delivers must not reset the gap.
          if (source.isControl(item)) continue;
          const rebased = source.rebase?.(item);
          if (rebased !== undefined) lastId = rebased;
          const id = source.idOf(item);
          if (id !== undefined) {
            if (lastId !== undefined && id <= lastId) continue; // a replay of what we have is not progress either
            lastId = id;
          }
          progressed = true;
          failures = 0;
          gapSleeps = 0;
          const value = await source.onItem(item);
          feed();
          if (value !== undefined) return { kind: "value", value, lastId };
        }
        lastError = new Error(source.closed);
      } catch (err) {
        if (err instanceof DevboxUnavailable) throw err;
        // Our own aborts (stop, proactive re-mint) are not failures; an idle drop or a failed provider read is.
        if (!stopped.aborted && !rotated) {
          if (idled) lastError = new Error(`no data from the runtime for ${STREAM_IDLE_MS / 1000}s, not even a keep-alive`);
          else {
            if (!retryable(err)) throw err;
            if (err instanceof RuntimeHttpError && err.status === 403) fresh = true;
            lastError = err;
          }
        }
      } finally {
        conn.abort();
      }
      if (stopped.aborted) return { kind: "stopped", lastId };
      if (rotated) {
        fresh = true;
        continue;
      }
      if (!progressed) failures++;
      if (failures >= GAP_ATTEMPTS) return { kind: "unreachable", error: lastError instanceof Error ? lastError.message : String(lastError), lastId };
      await ctx.clock.sleep(backoff(++gapSleeps), AbortSignal.any([stopped, finished.signal])).catch(() => undefined);
    }
  } finally {
    finished.abort();
  }
}

/**
 * Stream a turn's events to onEvent until it ends, through the resilient
 * connection loop (R1). DevboxUnavailable (exit 3) when the box goes away or
 * to sleep meanwhile.
 */
export async function streamTurn(ctx: OpsContext, devboxId: string, turnId: string, onEvent: EventSink, opts: StreamTurnOptions = {}): Promise<TurnOutcome> {
  const finished = new AbortController();
  const expired = new AbortController(); // fires at --timeout or opts.signal
  if (opts.timeoutMs !== undefined) ctx.clock.sleep(timerMs(opts.timeoutMs), finished.signal).then(() => expired.abort(), () => undefined);
  const onAbort = () => expired.abort();
  if (opts.signal?.aborted) expired.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const r = await resilientStream<TurnStreamItem, TurnOutcome>(
      ctx,
      devboxId,
      {
        connect: (rc, lastId, signal) => rc.events(turnId, { signal, ...(lastId !== undefined ? { lastEventId: lastId } : {}) }),
        idOf: (item) => (item.kind === "event" ? item.id : undefined),
        isControl: (item) => item.kind === "open" || item.kind === "keepalive",
        closed: "the turn stream closed before the turn ended",
        onItem(item) {
          if (item.kind === "end") {
            const { status, error } = item.end;
            const result = status === "done" ? "done" : status === "aborted" ? "aborted" : "failed";
            const exitCode = result === "done" ? EXIT.DONE : result === "aborted" ? EXIT.ABORTED : EXIT.FAILED;
            return { turnId, result, exitCode, endedAt: ctx.clock.now().getTime(), ...(error ? { error } : {}) };
          }
          if (item.kind === "event") onEvent({ type: "turn.event", turnId, ...(item.id !== undefined ? { index: item.id } : {}), event: item.event });
          return undefined;
        },
      },
      { stop: expired.signal, ...(opts.info ? { info: opts.info } : {}) },
    );
    if (r.kind === "value") return r.value;
    if (r.kind === "stopped") return { turnId, result: "timeout", exitCode: EXIT.TIMEOUT };
    return { turnId, result: "unreachable", exitCode: EXIT.UNREACHABLE, error: r.error };
  } catch (err) {
    if (err instanceof DevboxUnavailable) throw new DevboxUnavailable(devboxId, err.state, `${err.message}\nthe outcome of turn ${turnId} is unknown`);
    throw err;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    finished.abort();
  }
}
