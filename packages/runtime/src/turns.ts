import { randomUUID } from "node:crypto";
import { transitionTurn, isTerminalTurn, isTraceOnlyEvent, type TraceOnlyEvent, type AgentHarness, type HarnessEvent, type Turn, type TurnStatus, type UsageTotals, type NativeAuthRenewalProof, type AbortPhase, type AbortReason, type TurnAbortReason } from "@pylot-devboxes/core";
import { perTurnUsage, type SessionUsage } from "./session-usage.js";

/**
 * FIFO turn queue: one running turn at a time against one harness. Captures
 * the harness session id and passes it to the next turn so the conversation
 * continues. Events fan out to subscribers per turn.
 */

export type TurnUpdate = { kind: "event"; event: HarnessEvent; index: number } | { kind: "end"; turn: Turn; model?: string };
export type TurnListener = (update: TurnUpdate) => void;

export interface EnqueueRequest {
  prompt: string;
  cwd: string;
  model?: string;
  kind?: "auth-renew";
}

export interface TurnQueueOptions {
  harness: AgentHarness;
  /** Called at the start of each turn so credential refreshes take effect; a rejection fails the turn. */
  env: () => Record<string, string> | Promise<Record<string, string>>;
  initialSessionId?: string;
  /** The last running usage totals seen for a native session (restored from state.json); see session-usage.ts. */
  initialSessionUsage?: SessionUsage;
  defaultModel?: string;
  now?: () => Date;
  newId?: () => string;
  /** Called when the queue drains (no running or queued turns). */
  onIdle?: () => void;
  /** Called when a turn is enqueued. */
  onActivity?: () => void;
  /** Awaited after native process termination, before terminal status or next turn. */
  beforeFinish?: () => Promise<void>;
  /** A quiescent native maintenance child, never an agent/model turn. */
  renewAuth?: (request: { cwd: string; signal: AbortSignal }, env: Record<string, string>) => Promise<NativeAuthRenewalProof>;
  /** Durable providers flush a terminal snapshot before publishing the status. */
  flushTurn?: (turn: Turn, info: { model?: string }) => Promise<void>;
  /** Terminal telemetry hook; must not throw. */
  onTurnEnd?: (turn: Turn, info: { model?: string }) => void;
  /** Sees every turn's start, events and end, after its own subscribers (the devbox stream). */
  observe?: (turn: Turn, update: { kind: "start"; model?: string; cwd?: string } | TurnUpdate) => void;
  /**
   * Trace-only harness events (`model_call`, child-agent tool events), which no other hook ever sees:
   * not turn.events, subscribers, observe (the devbox stream) or onTurnEnd.
   * Without it they are dropped. Must not throw.
   */
  traceOnly?: (turn: Turn, event: TraceOnlyEvent) => void;
}

interface Pending {
  turn: Turn;
  request: EnqueueRequest;
  abort: AbortController;
  /** Set by the first abort that took effect. */
  aborted?: { abortReason: TurnAbortReason; abortPhase: AbortPhase };
}

const ABORTED = Symbol("aborted");

export class TurnQueue {
  private readonly turns = new Map<string, Pending>();
  private readonly queue: Pending[] = [];
  private readonly listeners = new Map<string, Set<TurnListener>>();
  private current: Pending | undefined;
  private flushingAborts = 0;
  private drained: Promise<void> = Promise.resolve();
  private resolveDrained: (() => void) | undefined;
  private _sessionId: string | undefined;
  private sessionUsage: SessionUsage | undefined;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly opts: TurnQueueOptions) {
    this._sessionId = opts.initialSessionId;
    this.sessionUsage = opts.initialSessionUsage;
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? randomUUID;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /** The last running usage totals seen for the current native session, to persist beside its id. */
  get sessionUsageTotals(): UsageTotals | undefined {
    return this.sessionUsage && this.sessionUsage.sessionId === this._sessionId ? this.sessionUsage.totals : undefined;
  }

  get busy(): boolean {
    return this.current !== undefined || this.queue.length > 0 || this.flushingAborts > 0;
  }

  get size(): number {
    return this.turns.size;
  }

  get renewing(): boolean {
    return this.current?.request.kind === "auth-renew" || this.queue.some(p => p.request.kind === "auth-renew");
  }

  list(): Turn[] {
    return [...this.turns.values()].map((p) => p.turn);
  }

  get(id: string): Turn | undefined {
    return this.turns.get(id)?.turn;
  }

  /** Resolves when no turn is running or queued. */
  idle(): Promise<void> {
    return this.drained;
  }

  enqueue(request: EnqueueRequest): Turn {
    if (this.renewing) throw new Error("native auth renewal in progress");
    if (request.kind === "auth-renew" && (this.busy || !this.opts.renewAuth)) throw new Error("native auth renewal requires an idle supported harness");
    const turn: Turn = { id: this.newId(), prompt: request.prompt, status: "queued", createdAt: this.now().toISOString(), events: [], ...(request.kind ? {kind: request.kind, sessionId: this._sessionId} : {}) };
    const pending: Pending = { turn, request, abort: new AbortController() };
    this.turns.set(turn.id, pending);
    this.queue.push(pending);
    if (!this.resolveDrained) this.drained = new Promise((r) => (this.resolveDrained = r));
    this.opts.onActivity?.();
    queueMicrotask(() => void this.pump());
    return turn;
  }

  /** Abort a queued or running turn. Returns the turn, or undefined if unknown. Terminal turns are returned unchanged. */
  abort(id: string, reason?: AbortReason): Turn | undefined {
    const p = this.turns.get(id);
    if (!p) return undefined;
    if (p.turn.status === "queued") {
      const index = this.queue.indexOf(p);
      if (index < 0) return p.turn; // Already removed and awaiting a durable acknowledgement.
      this.queue.splice(index, 1);
      p.aborted = { abortReason: reason ?? "unspecified", abortPhase: "queued" };
      const extra = { error: "aborted before start" };
      if (this.opts.flushTurn && !p.request.kind) {
        this.flushingAborts++;
        void this.finish(p, "aborted", extra).finally(() => {
          this.flushingAborts--;
          this.checkDrained();
        });
      } else {
        void this.finish(p, "aborted", extra);
        this.checkDrained();
      }
    } else if (p.turn.status === "running") {
      p.aborted ??= { abortReason: reason ?? "unspecified", abortPhase: "running" };
      p.abort.abort();
    }
    return p.turn;
  }

  subscribe(turnId: string, listener: TurnListener): () => void {
    let set = this.listeners.get(turnId);
    if (!set) this.listeners.set(turnId, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  private async pump(): Promise<void> {
    if (this.current) return;
    let next: Pending | undefined;
    while ((next = this.queue.shift())) {
      this.current = next;
      try {
        await this.execute(next);
      } finally {
        this.current = undefined;
      }
    }
    this.checkDrained();
  }

  private checkDrained(): void {
    if (this.busy || !this.resolveDrained) return;
    const resolve = this.resolveDrained;
    this.resolveDrained = undefined;
    resolve();
    this.opts.onIdle?.();
  }

  private async execute(p: Pending): Promise<void> {
    const { turn, request, abort } = p;
    turn.status = transitionTurn(turn.status, "running");
    turn.startedAt = this.now().toISOString();
    const effectiveModel = request.model ?? this.opts.defaultModel;
    this.opts.observe?.(turn, { kind: "start", ...(effectiveModel ? { model: effectiveModel } : {}), ...(request.cwd ? { cwd: request.cwd } : {}) });
    let exitCode: number | undefined;
    let lastError: string | undefined;
    let iterator: AsyncIterator<HarnessEvent> | undefined;
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      if (abort.signal.aborted) resolve(ABORTED);
      abort.signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
    });
    try {
      const env = await this.opts.env();
      if (abort.signal.aborted) return this.finish(p, "aborted", { error: "aborted" });
      if (request.kind === "auth-renew") {
        const proof = await this.opts.renewAuth!({ cwd: request.cwd, signal: abort.signal }, env);
        if (abort.signal.aborted) return this.finish(p, "aborted", {error:"aborted"});
        await this.finish(p, "done", { renewalProof: proof });
        return;
      }
      const resumed = this._sessionId;
      // A turn without totals cannot establish the next turn's baseline.
      let baseline = this.sessionUsage;
      this.sessionUsage = undefined;
      iterator = this.opts.harness
        .runTurn(
          { prompt: request.prompt, cwd: request.cwd, model: request.model ?? this.opts.defaultModel, sessionId: resumed, signal: abort.signal },
          env,
        )
        [Symbol.asyncIterator]();
      for (;;) {
        const step = await Promise.race([iterator.next(), aborted]);
        if (step === ABORTED) {
          await iterator.return?.();
          await this.finish(p, "aborted", { error: "aborted" });
          return;
        }
        if (step.done) break;
        let event = step.value;
        if (event.type === "usage") {
          // Running session totals become this turn's usage before anything stores, streams or traces them.
          const r = perTurnUsage(event, baseline, resumed, this._sessionId);
          event = r.event;
          if (r.baseline) {
            baseline = r.baseline;
            this.sessionUsage = baseline;
          }
        }
        this.record(p, event);
        if (event.type === "session") this.setSession(turn, event.sessionId);
        if (event.type === "error") lastError = event.message;
        if (event.type === "done") {
          exitCode = event.exitCode;
          if (event.sessionId) this.setSession(turn, event.sessionId);
          if (event.result !== undefined) turn.result = event.result;
          await iterator.return?.();
          break;
        }
      }
    } catch (err) {
      if (abort.signal.aborted) return this.finish(p, "aborted", { error: "aborted" });
      const message = (err as Error).message;
      const safeProofErrors = ["native auth renewal unproved: access expiry unavailable", "native auth renewal unproved: new valid access credentials not observed"];
      return this.finish(p, "failed", { error: request.kind === "auth-renew"
        ? (safeProofErrors.includes(message) ? message : "native auth renewal failed; grant unproved")
        : message });
    }
    if (abort.signal.aborted) return this.finish(p, "aborted", { error: "aborted" });
    if (exitCode === undefined) return this.finish(p, "failed", { error: lastError ?? "harness ended without a done event" });
    if (exitCode !== 0) return this.finish(p, "failed", { error: lastError ?? `harness exited ${exitCode}` });
    await this.finish(p, "done");
  }

  private setSession(turn: Turn, sessionId: string): void {
    turn.sessionId = sessionId;
    this._sessionId = sessionId;
  }

  private record(p: Pending, event: HarnessEvent): void {
    // Trace-only: never stored, streamed (observe feeds GET /v1/stream) or summed into the turn's usage.
    // (the same set as core's isTraceOnlyEvent)
    if (isTraceOnlyEvent(event)) {
      try {
        this.opts.traceOnly?.(p.turn, event);
      } catch {
        // telemetry must never affect the queue
      }
      return;
    }
    p.turn.events.push(event);
    const index = p.turn.events.length - 1;
    for (const l of this.listeners.get(p.turn.id) ?? []) l({ kind: "event", event, index });
    this.opts.observe?.(p.turn, { kind: "event", event, index });
  }

  private async finish(p: Pending, status: TurnStatus, extra: { error?: string; renewalProof?: NativeAuthRenewalProof } = {}): Promise<void> {
    if (isTerminalTurn(p.turn.status)) return;
    if (p.turn.status === "running") {
      try { await this.opts.beforeFinish?.(); } catch { status = "failed"; extra = {error:"native auth persistence failed; recoverability unavailable"}; }
    }
    if (p.request.kind === "auth-renew" && status === "done" && p.abort.signal.aborted) {
      status = "aborted";
      extra = {error:"aborted"};
    }
    const finishedAt = this.now().toISOString();
    const aborted = status === "aborted" ? p.aborted : undefined;
    if (!p.request.kind && this.opts.flushTurn) {
      try {
        await this.opts.flushTurn({ ...p.turn, status, finishedAt, error: extra.error, ...aborted }, { model: p.request.model ?? this.opts.defaultModel });
      } catch {
        // Delivery failure leaves a gap at the provider. Preserve the harness outcome.
      }
    }
    p.turn.status = transitionTurn(p.turn.status, status);
    if (p.request.kind && status === "done" && extra.renewalProof) {
      p.turn.nativeAuthRenewal = extra.renewalProof;
      p.turn.result = JSON.stringify(extra.renewalProof);
    }
    if (p.request.kind && status !== "done") { delete p.turn.result; delete p.turn.nativeAuthRenewal; }
    p.turn.finishedAt = finishedAt;
    if (extra.error && status !== "done") p.turn.error = extra.error;
    Object.assign(p.turn, aborted);
    for (const l of this.listeners.get(p.turn.id) ?? []) l({ kind: "end", turn: p.turn });
    this.listeners.delete(p.turn.id);
    const model = p.request.model ?? this.opts.defaultModel;
    this.opts.observe?.(p.turn, { kind: "end", turn: p.turn, ...(model ? { model } : {}) });
    try {
      if (!p.request.kind) this.opts.onTurnEnd?.(p.turn, model ? { model } : {});
    } catch {
      // telemetry must never affect the queue
    }
  }
}
