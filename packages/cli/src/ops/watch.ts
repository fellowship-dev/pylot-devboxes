import {
  DevboxProviderError,
  STREAM_CAPABILITY,
  parseRuntimeInfo,
  type DevboxInfo,
  type DevboxState,
  type HarnessEvent,
  type RuntimeInfo,
  type StreamFrame,
  type Turn,
  type TurnStatus,
  type TurnSummary,
} from "@pylot-devboxes/core";
import { EXIT, type ExitCode } from "../exit-codes.js";
import type { DevboxStreamItem, RuntimeClient } from "../runtime-client.js";
import { timerMs, type OpsContext } from "./context.js";
import { DevboxUnavailable } from "./guard.js";
import { observeRuntime } from "./runtime-info.js";
import { resilientStream, streamTurn } from "./stream-turn.js";

/**
 * `watch` (R3, KTD7): a devbox's turns and execs as records, and its provider
 * state, without ever waking it (KTD3, R4).
 *
 * An open stream keeps a Lambda MicroVM awake (U9: the idle clock follows
 * bytes, keep-alives included), so the runtime stream is held only while a
 * turn or exec runs: the runtime says when it is idle and the stream is
 * closed. In between, only provider state is polled (control plane, not
 * traffic to the box), and the runtime is checked again once per idle window
 * (idleProbeMs, longer than the box's idle-suspend), at once when the box
 * resumes, and never while it is asleep. A turn that starts and ends between
 * checks is caught up afterwards from the stream's replay, with its server
 * timestamps; it is late, never lost.
 *
 * Without follow, the watch ends at the next turn or exec end. A runtime
 * without the stream capability (KTD4) falls back to per-turn SSE plus a
 * capped /v1/turns poll, with the same records (seq null).
 */

export const WATCH_SCHEMA = "pylot.devbox.watch";
export const WATCH_SCHEMA_VERSION = 1;
/** Provider state poll while idle or asleep. */
export const WATCH_POLL_MS = 15_000;
/** Past a box's idle-suspend window before the next idle runtime check, beyond the platform's few seconds of slack. */
export const WATCH_IDLE_MARGIN_MS = 30_000;
/** The runtime check period for a box that never idle-suspends. */
export const WATCH_NO_IDLE_PROBE_MS = 60_000;
/** The recipe default idle-suspend (900 s) plus the margin. */
export const WATCH_DEFAULT_IDLE_PROBE_MS = 900_000 + WATCH_IDLE_MARGIN_MS;
/** Legacy fallback: /v1/turns reads per runtime check before it waits for the next. */
const LEGACY_LIST_CAP = 20;
const LEGACY_QUEUED_MS = 1_000;
/** Consecutive failed provider reads before the watch gives up (exit 4). */
const PROVIDER_ATTEMPTS = 5;

/** How often an idle, awake box may be checked without keeping it awake: once per idle-suspend window. */
export function idleProbeMs(idleSuspendSeconds: number | undefined): number {
  if (idleSuspendSeconds === undefined) return WATCH_DEFAULT_IDLE_PROBE_MS;
  return idleSuspendSeconds > 0 ? idleSuspendSeconds * 1000 + WATCH_IDLE_MARGIN_MS : WATCH_NO_IDLE_PROBE_MS;
}

/** "turn" for an agent turn; exec and auth-renew ids are turn ids too. */
export type WatchKind = "turn" | "exec" | "auth-renew";

interface TurnKeys {
  devbox: string;
  turn: string;
  kind: WatchKind;
  /** The devbox stream's sequence id; null on a legacy runtime or for what a gap made it read back. */
  seq: number | null;
  /** Server timestamp; null where the runtime keeps none (events read back from a stored turn). */
  at: string | null;
}

/** One JSONL record of `watch`. */
export type WatchRecord =
  /** Provider state, at each change; at is the observation time. */
  | { type: "devbox.state"; devbox: string; state: DevboxState | "unknown"; at: string; source: "provider" }
  | ({ type: "turn.start" } & TurnKeys)
  /** index: the event's index in the turn: with turn, the dedup key. */
  | ({ type: "turn.event"; index: number; event: HarnessEvent } & TurnKeys)
  | ({ type: "turn.end"; status: TurnStatus; error?: string } & TurnKeys)
  /** The stream's replay had evicted frames after `after`; the turns listed were read back from their records. */
  | { type: "gap"; devbox: string; after: number; oldest: number; turns: string[]; at: string };

export interface WatchOptions {
  /** Keep watching past turn ends until signal aborts (exit 0) or the box is gone. */
  follow?: boolean;
  /** Stop after this long: exit 5. */
  timeoutMs?: number;
  signal?: AbortSignal;
  pollMs?: number;
  /** See idleProbeMs(). */
  idleProbeMs?: number;
}

export interface WatchResult {
  devboxId: string;
  /** done/failed/aborted: the turn that ended an unfollowed watch; gone: the box is asleep (unfollowed) or gone; interrupted: signal. */
  result: "done" | "failed" | "aborted" | "timeout" | "unreachable" | "gone" | "interrupted";
  exitCode: ExitCode;
  turnId?: string;
  state?: DevboxState | "unknown";
  error?: string;
}

const ASLEEP: ReadonlySet<string> = new Set(["suspending", "suspended"]);
const WAKING: ReadonlySet<string> = new Set(["booting", "resuming"]);
const TERMINAL: ReadonlySet<TurnStatus> = new Set(["done", "failed", "aborted"]);

interface Ended {
  turnId: string;
  status: TurnStatus;
  error?: string;
}

/** What has been emitted per turn, so a replay, a reconnect or a read-back never repeats a record. */
class Turns {
  private readonly seen = new Map<string, { started: boolean; next: number; ended: boolean; kind: WatchKind }>();
  constructor(
    private readonly devbox: string,
    private readonly emit: (r: WatchRecord) => void,
  ) {}

  private of(turn: string, kind?: string) {
    let s = this.seen.get(turn);
    if (!s) this.seen.set(turn, (s = { started: false, next: 0, ended: false, kind: (kind as WatchKind | undefined) ?? "turn" }));
    return s;
  }

  ended(turn: string): boolean {
    return this.seen.get(turn)?.ended ?? false;
  }

  /** A turn that ended before the watch began: never reported. */
  baseline(turn: string): void {
    this.of(turn).ended = true;
  }

  start(turn: string, kind: string | undefined, seq: number | null, at: string | null): void {
    const s = this.of(turn, kind);
    if (s.started || s.ended) return;
    s.started = true;
    this.emit({ type: "turn.start", devbox: this.devbox, turn, kind: s.kind, seq, at });
  }

  event(turn: string, kind: string | undefined, index: number, event: HarnessEvent, seq: number | null, at: string | null): void {
    const s = this.of(turn, kind);
    if (index < s.next || s.ended) return;
    s.next = index + 1;
    this.emit({ type: "turn.event", devbox: this.devbox, turn, kind: s.kind, seq, at, index, event });
  }

  /** Returns the end when it is new. */
  end(turn: string, kind: string | undefined, status: TurnStatus, error: string | undefined, seq: number | null, at: string | null): Ended | undefined {
    const s = this.of(turn, kind);
    if (s.ended) return undefined;
    s.ended = true;
    this.emit({ type: "turn.end", devbox: this.devbox, turn, kind: s.kind, seq, at, status, ...(error ? { error } : {}) });
    return { turnId: turn, status, ...(error ? { error } : {}) };
  }

  frame(f: StreamFrame): Ended | undefined {
    if (f.type === "turn.start") this.start(f.turnId, f.kind, f.seq, f.at);
    else if (f.type === "turn.event") this.event(f.turnId, f.kind, f.index, f.event, f.seq, f.at);
    else return this.end(f.turnId, f.kind, f.status, f.error, f.seq, f.at);
    return undefined;
  }

  /** Catch up from a stored turn: what was not emitted yet, without stream ids. */
  stored(t: Turn): Ended | undefined {
    if (t.status === "queued") return undefined;
    this.start(t.id, t.kind, null, t.startedAt ?? t.createdAt);
    t.events.forEach((e, i) => this.event(t.id, t.kind, i, e, null, null));
    return TERMINAL.has(t.status) ? this.end(t.id, t.kind, t.status, t.error, null, t.finishedAt ?? null) : undefined;
  }
}

function outcome(devboxId: string, e: Ended): WatchResult {
  const result = e.status === "done" ? "done" : e.status === "aborted" ? "aborted" : "failed";
  const exitCode = result === "done" ? EXIT.DONE : result === "aborted" ? EXIT.ABORTED : EXIT.FAILED;
  return { devboxId, result, exitCode, turnId: e.turnId, ...(e.error ? { error: e.error } : {}) };
}

/** How one check of an awake runtime ended. */
type Attach = { kind: "idle" } | { kind: "ended"; ended: Ended } | { kind: "stopped" } | { kind: "unreachable"; error: string };

/**
 * Watch a devbox (R3): records go to onRecord as they happen. Never wakes it:
 * the runtime is contacted only when provider state says it is ready.
 */
export async function watch(ctx: OpsContext, devboxId: string, onRecord: (r: WatchRecord) => void, opts: WatchOptions = {}): Promise<WatchResult> {
  const follow = Boolean(opts.follow);
  const pollMs = opts.pollMs ?? WATCH_POLL_MS;
  const probeMs = opts.idleProbeMs ?? WATCH_DEFAULT_IDLE_PROBE_MS;
  const finished = new AbortController();
  const stop = new AbortController();
  let timedOut = false;
  if (opts.timeoutMs !== undefined) {
    ctx.clock.sleep(timerMs(opts.timeoutMs), finished.signal).then(() => {
      timedOut = true;
      stop.abort();
    }, () => undefined);
  }
  const onAbort = () => stop.abort();
  if (opts.signal?.aborted) stop.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  const nap = (ms: number) => ctx.clock.sleep(ms, stop.signal).catch(() => undefined);
  const stopped = (): WatchResult =>
    timedOut ? { devboxId, result: "timeout", exitCode: EXIT.TIMEOUT } : { devboxId, result: "interrupted", exitCode: EXIT.DONE };

  const turns = new Turns(devboxId, onRecord);
  const provider = await ctx.provider();
  let lastState: string | undefined;
  let lastSeq: number | undefined;
  let legacyBaseline = false;
  let nextCheck = 0;
  let asleep = false;
  let providerFailures = 0;

  /** The stream route: hold it while anything runs, close it on idle. */
  const attachStream = async (info: DevboxInfo): Promise<Attach> => {
    let idleSeq: number | undefined;
    const r = await resilientStream<DevboxStreamItem, Attach>(
      ctx,
      devboxId,
      {
        connect: (rc, lastId, signal) => rc.stream({ signal, ...(lastId !== undefined ? { lastEventId: lastId } : {}) }),
        idOf: (item) => (item.kind === "frame" ? item.frame.seq : undefined),
        isControl: (item) => item.kind === "open" || item.kind === "keepalive",
        // The runtime replays from gap.oldest. A resume id past that (one it never issued: it restarted
        // and its seq started over) would make every new frame look like a replay, so resume from there.
        rebase: (item) => (item.kind === "gap" && item.gap.after > item.gap.oldest - 1 ? item.gap.oldest - 1 : undefined),
        closed: "the devbox stream closed",
        async onItem(item) {
          if (item.kind === "idle") {
            idleSeq = item.idle.seq;
            return { kind: "idle" };
          }
          if (item.kind === "gap") {
            const { after, oldest, turnIds } = item.gap;
            onRecord({ type: "gap", devbox: devboxId, after, oldest, turns: turnIds, at: ctx.clock.now().toISOString() });
            const rc = await ctx.client(devboxId);
            let first: Ended | undefined;
            for (const id of turnIds) {
              if (turns.ended(id)) continue;
              const ended = turns.stored(await rc.turn(id));
              first ??= ended;
            }
            return first && !follow ? { kind: "ended", ended: first } : undefined;
          }
          if (item.kind !== "frame") return undefined;
          const ended = turns.frame(item.frame);
          return ended && !follow ? { kind: "ended", ended } : undefined;
        },
      },
      { stop: stop.signal, info, ...(lastSeq !== undefined ? { lastId: lastSeq } : {}) },
    );
    // The stream's own resume id (rebased after a restart), or the runtime's head at idle when that is later.
    const seen = idleSeq === undefined ? r.lastId : Math.max(idleSeq, r.lastId ?? idleSeq);
    if (seen !== undefined) lastSeq = seen;
    if (r.kind === "value") return r.value;
    return r.kind === "stopped" ? { kind: "stopped" } : { kind: "unreachable", error: r.error };
  };

  /** Legacy fallback: list turns, follow each running one over its own SSE, re-list (capped) until none runs. */
  const attachLegacy = async (rc: RuntimeClient): Promise<Attach> => {
    for (let reads = 0; reads < LEGACY_LIST_CAP; reads++) {
      const list = [...(await rc.turns())].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (!legacyBaseline) {
        legacyBaseline = true;
        for (const t of list) if (TERMINAL.has(t.status)) turns.baseline(t.id);
      }
      for (const t of list) {
        if (!TERMINAL.has(t.status) || turns.ended(t.id)) continue;
        const ended = turns.stored(await rc.turn(t.id));
        if (ended && !follow) return { kind: "ended", ended };
      }
      const running = list.find((t) => t.status === "running" && !turns.ended(t.id));
      if (!running) {
        if (!list.some((t) => t.status === "queued")) return { kind: "idle" };
        await nap(LEGACY_QUEUED_MS);
        if (stop.signal.aborted) return { kind: "stopped" };
        continue;
      }
      const ended = await followLegacy(rc, running);
      if (ended.kind !== "ended" || !follow) return ended;
    }
    return { kind: "idle" };
  };

  const followLegacy = async (rc: RuntimeClient, t: TurnSummary): Promise<Attach> => {
    turns.start(t.id, t.kind, null, t.startedAt ?? t.createdAt);
    const r = await streamTurn(ctx, devboxId, t.id, (e) => {
      if (e.type === "turn.event" && e.index !== undefined) turns.event(t.id, t.kind, e.index, e.event, null, null);
    }, { signal: stop.signal });
    if (r.result === "timeout") return { kind: "stopped" };
    if (r.result === "unreachable") return { kind: "unreachable", error: r.error ?? "runtime unreachable" };
    let stored: Turn | undefined;
    try {
      stored = await (await ctx.client(devboxId)).turn(t.id);
    } catch {
      // The stream already delivered the events; only the end's timestamp is lost.
    }
    const status: TurnStatus = r.result === "done" ? "done" : r.result === "aborted" ? "aborted" : "failed";
    let ended: Ended | undefined;
    if (stored && TERMINAL.has(stored.status)) ended = turns.stored(stored);
    else stored?.events.forEach((e, i) => turns.event(t.id, t.kind, i, e, null, null));
    ended ??= turns.end(t.id, t.kind, status, r.error, null, stored?.finishedAt ?? null);
    return ended ? { kind: "ended", ended } : { kind: "idle" };
  };

  /** The runtime's capability report: recorded at boot, else asked once while the box is awake. */
  let runtime: RuntimeInfo | null | undefined;
  const streams = async (info: DevboxInfo, rc: RuntimeClient): Promise<boolean> => {
    runtime ??= info.runtime;
    if (runtime === undefined) {
      const status = await rc.status();
      await observeRuntime(ctx, info, status);
      runtime = parseRuntimeInfo(status.runtime) ?? null;
    }
    return Boolean(runtime?.capabilities.includes(STREAM_CAPABILITY));
  };

  try {
    for (;;) {
      if (stop.signal.aborted) return stopped();
      let info: DevboxInfo | undefined;
      try {
        info = await provider.get(devboxId);
        providerFailures = 0;
      } catch (err) {
        if (!(err instanceof DevboxProviderError) || err.kind !== "transient") throw err;
        if (++providerFailures >= PROVIDER_ATTEMPTS) return { devboxId, result: "unreachable", exitCode: EXIT.UNREACHABLE, error: err.message };
        await nap(pollMs);
        continue;
      }
      const state: DevboxState | "unknown" = info?.state ?? "unknown";
      if (state !== lastState) {
        lastState = state;
        onRecord({ type: "devbox.state", devbox: devboxId, state, at: ctx.clock.now().toISOString(), source: "provider" });
      }
      if (!info || (state !== "ready" && !ASLEEP.has(state) && !WAKING.has(state))) {
        return { devboxId, result: "gone", exitCode: EXIT.GONE, state, error: `devbox is ${state}` };
      }
      if (ASLEEP.has(state)) {
        // Never wake (KTD3): no runtime call until the provider says it is awake again.
        if (!follow) return { devboxId, result: "gone", exitCode: EXIT.GONE, state, error: `devbox is ${state}; it was left asleep` };
        asleep = true;
        await nap(pollMs);
        continue;
      }
      if (WAKING.has(state)) {
        await nap(pollMs);
        continue;
      }
      if (asleep) {
        // It woke: something reached it, very likely a prompt. Check at once.
        asleep = false;
        nextCheck = 0;
      }
      const now = ctx.clock.now().getTime();
      if (now < nextCheck) {
        await nap(Math.min(pollMs, nextCheck - now));
        continue;
      }
      let attached: Attach;
      try {
        const rc = await ctx.client(devboxId, { info });
        attached = (await streams(info, rc)) ? await attachStream(info) : await attachLegacy(rc);
      } catch (err) {
        // Asleep or gone mid-check: the next provider read reports it.
        if (err instanceof DevboxUnavailable) continue;
        throw err;
      }
      if (attached.kind === "stopped") return stopped();
      if (attached.kind === "unreachable") return { devboxId, result: "unreachable", exitCode: EXIT.UNREACHABLE, error: attached.error };
      if (attached.kind === "ended") return outcome(devboxId, attached.ended);
      nextCheck = ctx.clock.now().getTime() + probeMs;
    }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    finished.abort();
  }
}
