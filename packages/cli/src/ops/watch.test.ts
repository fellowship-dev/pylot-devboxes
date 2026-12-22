import { describe, expect, it } from "vitest";
import {
  DevboxNotFoundError,
  type DevboxInfo,
  type DevboxProvider,
  type DevboxState,
  type HarnessEvent,
  type RuntimeInfo,
  type StreamFrame,
  type Turn,
  type TurnStatus,
} from "@pylot-devboxes/core";
import type { CliConfig } from "../config.js";
import type { DevboxStreamItem, RuntimeClient, TurnStreamItem } from "../runtime-client.js";
import { createOps, type WatchRecord } from "./index.js";

const ID = "aaaaaaaa-1111-4111-8111-111111111111";
const T0 = Date.parse("2026-10-17T12:00:00.000Z");
const STREAM_RUNTIME: RuntimeInfo = { version: "2.2.0", capabilities: ["status.runtime", "turn.sse.resume", "stream"] };
const LEGACY_RUNTIME = null;
const POLL_MS = 15_000;
const PROBE_MS = 120_000;

/** The keys every record of a type carries, in stream mode and in the legacy fallback alike. */
const KEYS: Record<string, string[]> = {
  "devbox.state": ["type", "devbox", "state", "at", "source"],
  "turn.start": ["type", "devbox", "turn", "kind", "seq", "at"],
  "turn.event": ["type", "devbox", "turn", "kind", "seq", "at", "index", "event"],
  "turn.end": ["type", "devbox", "turn", "kind", "seq", "at", "status"],
  gap: ["type", "devbox", "after", "oldest", "turns", "at"],
};

type FramePart = { type: "turn.start"; turnId: string; kind?: "exec" } | { type: "turn.event"; turnId: string; kind?: "exec"; index: number; event: HarnessEvent } | { type: "turn.end"; turnId: string; kind?: "exec"; status: TurnStatus; error?: string };
const start = (turnId: string): FramePart => ({ type: "turn.start", turnId });
const text = (turnId: string, index: number, t = `e${index}`): FramePart => ({ type: "turn.event", turnId, index, event: { type: "text", text: t } });
const done = (turnId: string, index: number): FramePart => ({ type: "turn.event", turnId, index, event: { type: "done", exitCode: 0 } });
const end = (turnId: string, status: TurnStatus = "done"): FramePart => ({ type: "turn.end", turnId, status });

interface Connect {
  /** Frames recorded (by the box) just before this connection replays. */
  publish?: FramePart[];
  /** Evict every frame below this seq before replaying. */
  evictBelow?: number;
  /** Replay this many frames before Last-Event-ID too (an at-least-once server). */
  overlap?: number;
  /** The runtime restarted before this connection: its ring is empty and its seq starts over at 1. */
  restart?: boolean;
  /** Frames recorded live, after the replay (and after any gap). */
  live?: FramePart[];
  then: "idle" | "drop" | "hang";
}

/** One devbox: provider state, a runtime with a scripted /v1/stream, and one log of every call that could reach it. */
class FakeBox implements RuntimeClient {
  /** Provider reads, endpoint mints and runtime calls, in order. */
  log: string[] = [];
  state: DevboxState = "ready";
  runtime: RuntimeInfo | null | undefined = STREAM_RUNTIME;
  frames: StreamFrame[] = [];
  /** The latest seq issued. */
  head = 0;
  oldest = 1;
  stored = new Map<string, Turn>();
  connects: Connect[] = [];
  /** Legacy: run when a turn's events are first streamed. */
  onEvents: Record<string, () => void> = {};

  info(): DevboxInfo {
    return { devboxId: ID, providerId: "vm", recipe: "web", harness: "claude", state: this.state, createdAt: new Date(T0).toISOString(), tags: {}, ...(this.runtime !== undefined ? { runtime: this.runtime } : {}) };
  }

  record(part: FramePart): void {
    const seq = ++this.head;
    const at = new Date(T0 + seq * 1000).toISOString();
    this.frames.push({ seq, at, ...part } as StreamFrame);
    let t = this.stored.get(part.turnId);
    if (!t) this.stored.set(part.turnId, (t = { id: part.turnId, prompt: "p", status: "queued", createdAt: at, events: [] }));
    if (part.type === "turn.start") Object.assign(t, { status: "running", startedAt: at });
    else if (part.type === "turn.event") t.events[part.index] = part.event;
    else Object.assign(t, { status: part.status, finishedAt: at });
  }

  storeTurn(t: Turn): void {
    this.stored.set(t.id, t);
  }

  async status() {
    this.log.push("status");
    return { phase: "ready" as const, busy: false, turns: 0, phases: [], ...(this.runtime ? { runtime: this.runtime } : {}) };
  }
  async persist(): Promise<never> {
    throw new Error("unused");
  }
  async prompt(): Promise<never> {
    throw new Error("unused");
  }
  async renewAuth(): Promise<never> {
    throw new Error("unused");
  }
  async exec(): Promise<never> {
    throw new Error("unused");
  }
  async turns() {
    this.log.push("turns");
    return [...this.stored.values()].map(({ events, ...t }) => ({ ...t, eventCount: events.length }));
  }
  async turn(id: string) {
    this.log.push(`turn:${id}`);
    const t = this.stored.get(id);
    if (!t) throw new Error("no turn");
    return structuredClone(t);
  }
  async *events(id: string, opts: { signal?: AbortSignal; lastEventId?: number } = {}): AsyncGenerator<TurnStreamItem> {
    this.log.push(`events:${id}`);
    this.onEvents[id]?.();
    delete this.onEvents[id];
    const t = this.stored.get(id)!;
    yield { kind: "open" };
    for (let i = (opts.lastEventId ?? -1) + 1; i < t.events.length; i++) yield { kind: "event", id: i, event: t.events[i]! };
    if (["done", "failed", "aborted"].includes(t.status)) yield { kind: "end", end: { turnId: id, status: t.status } };
    else await hang(opts.signal);
  }
  async *stream(opts: { signal?: AbortSignal; lastEventId?: number } = {}): AsyncGenerator<DevboxStreamItem> {
    this.log.push(`stream@${opts.lastEventId ?? "-"}`);
    const script: Connect = this.connects.shift() ?? { then: "idle" };
    if (script.restart) {
      this.frames = [];
      this.head = 0;
      this.oldest = 1;
    }
    for (const p of script.publish ?? []) this.record(p);
    if (script.evictBelow) this.oldest = script.evictBelow;
    yield { kind: "open" };
    const held = this.frames.filter((f) => f.seq >= this.oldest);
    const last = opts.lastEventId;
    if (last === undefined) {
      const open = new Set(held.filter((f) => f.type === "turn.start").map((f) => f.turnId));
      for (const f of held) if (f.type === "turn.end") open.delete(f.turnId);
      for (const f of held) if (open.has(f.turnId)) yield { kind: "frame", frame: f };
    } else {
      // An evicted id, or one this runtime never issued (it restarted): every turn touched since may have lost frames.
      if (last < this.oldest - 1 || last > this.head) yield { kind: "gap", gap: { after: last, oldest: this.oldest, turnIds: [...new Set(this.frames.filter((f) => last > this.head || f.seq > last).map((f) => f.turnId))] } };
      for (const f of held) if (f.seq > last - (script.overlap ?? 0)) yield { kind: "frame", frame: f };
    }
    for (const p of script.live ?? []) {
      this.record(p);
      yield { kind: "frame", frame: this.frames.at(-1)! };
    }
    if (script.then === "drop") throw new TypeError("terminated");
    if (script.then === "idle") yield { kind: "idle", idle: { seq: this.head } };
    // The real server never ends the stream: the client must close it.
    await hang(opts.signal);
  }
}

function hang(signal: AbortSignal | undefined): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function setup(box: FakeBox, onSleep: (ms: number, sleeps: number[]) => void = () => undefined) {
  let now = T0 + 3_600_000;
  const sleeps: number[] = [];
  const provider = {
    name: "fake",
    capabilities: { suspendResume: true, explicitStop: true, arch: "arm64" as const },
    async get(id: string) {
      box.log.push(`get:${box.state}`);
      if (box.state === "terminated") throw new DevboxNotFoundError(id);
      return box.info();
    },
    async endpoint() {
      box.log.push("mint");
      return { baseUrl: "https://vm.example", headers: {} };
    },
    async recordRuntime(_id: string, runtime: RuntimeInfo | null) {
      box.runtime = runtime;
    },
  } as unknown as DevboxProvider;
  const ops = createOps({
    provider: async () => provider,
    broker: async () => {
      throw new Error("unused");
    },
    runtimeClient: () => box,
    clock: {
      now: () => new Date(now),
      sleep: async (ms, signal) => {
        // The stream's idle watchdog never fires on this clock.
        if (ms === 45_000 && signal) return hang(signal);
        sleeps.push(ms);
        now += ms;
        onSleep(ms, sleeps);
      },
    },
    config: { provider: "lambda-microvm", recipesDir: "/r" } as CliConfig,
    newId: () => "unused",
  });
  const records: WatchRecord[] = [];
  return { ops, records, sleeps, onRecord: (r: WatchRecord) => void records.push(r) };
}

/** A compact view: type, turn, seq and index or status. */
function view(rs: WatchRecord[]): string[] {
  return rs.map((r) => {
    if (r.type === "devbox.state") return `state ${r.state}`;
    if (r.type === "gap") return `gap after ${r.after} oldest ${r.oldest} [${r.turns.join(",")}]`;
    const tail = r.type === "turn.event" ? ` #${r.index} ${r.event.type}` : r.type === "turn.end" ? ` ${r.status}` : "";
    return `${r.type} ${r.turn} seq ${r.seq ?? "-"}${tail}`;
  });
}

function expectShape(rs: WatchRecord[]): void {
  for (const r of rs) {
    expect(Object.keys(r).sort(), r.type).toEqual([...KEYS[r.type]!].sort());
    expect((r as { devbox: string }).devbox).toBe(ID);
  }
}

describe("watch (U6, KTD7)", () => {
  it("--follow: two turns in sequence appear in order, with no duplicates after a reconnect, and the stream is closed while idle", async () => {
    const box = new FakeBox();
    box.connects = [
      { publish: [start("A"), text("A", 0), text("A", 1)], then: "drop" },
      { publish: [done("A", 2), end("A")], overlap: 2, then: "idle" },
      { publish: [start("B"), text("B", 0), done("B", 1), end("B")], then: "idle" },
    ];
    const stop = new AbortController();
    const t = setup(box, () => {
      if (box.connects.length === 0 && box.log.filter((l) => l.startsWith("stream")).length === 3) stop.abort();
    });
    const r = await t.ops.watch(ID, t.onRecord, { follow: true, signal: stop.signal, idleProbeMs: PROBE_MS, pollMs: POLL_MS });
    expect(r).toMatchObject({ result: "interrupted", exitCode: 0 });
    expect(view(t.records)).toEqual([
      "state ready",
      "turn.start A seq 1",
      "turn.event A seq 2 #0 text",
      "turn.event A seq 3 #1 text",
      "turn.event A seq 4 #2 done",
      "turn.end A seq 5 done",
      "turn.start B seq 6",
      "turn.event B seq 7 #0 text",
      "turn.event B seq 8 #1 done",
      "turn.end B seq 9 done",
    ]);
    expectShape(t.records);
    expect(t.records[1]).toMatchObject({ kind: "turn", at: new Date(T0 + 1000).toISOString() });
    // Resumed after the last seq it had; probed again only after the idle window, never holding an idle stream.
    expect(box.log.filter((l) => l.startsWith("stream"))).toEqual(["stream@-", "stream@3", "stream@5"]);
    const between = box.log.slice(box.log.indexOf("stream@3") + 1, box.log.indexOf("stream@5"));
    expect(between.every((l) => l.startsWith("get:") || l === "mint")).toBe(true);
    expect(t.sleeps.filter((ms) => ms <= POLL_MS).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(PROBE_MS);
  });

  it("a resume id older than the ring: a gap record, then the stored turn fills in what was evicted; without --follow it exits at that turn's end", async () => {
    const box = new FakeBox();
    box.connects = [
      { publish: [start("A"), text("A", 0), text("A", 1)], then: "drop" },
      { publish: [text("A", 2), text("A", 3), done("A", 4), end("A")], evictBelow: 6, then: "idle" },
    ];
    const t = setup(box);
    const r = await t.ops.watch(ID, t.onRecord, { idleProbeMs: PROBE_MS, pollMs: POLL_MS });
    expect(r).toMatchObject({ result: "done", exitCode: 0, turnId: "A" });
    expect(view(t.records)).toEqual([
      "state ready",
      "turn.start A seq 1",
      "turn.event A seq 2 #0 text",
      "turn.event A seq 3 #1 text",
      "gap after 3 oldest 6 [A]",
      "turn.event A seq - #2 text",
      "turn.event A seq - #3 text",
      "turn.event A seq - #4 done",
      "turn.end A seq - done",
    ]);
    expectShape(t.records);
    expect(box.log).toContain("turn:A");
    expect(t.records.at(-1)).toMatchObject({ at: new Date(T0 + 7000).toISOString() });
  });

  it("a runtime that restarted (its seq starts over): after the gap, new live frames are emitted and an unfollowed watch ends at the next turn end", async () => {
    const box = new FakeBox();
    box.head = 497;
    box.connects = [
      { publish: [start("A"), text("A", 0), text("A", 1)], then: "drop" },
      { restart: true, live: [start("B"), text("B", 0), done("B", 1), end("B")], then: "drop" },
    ];
    // A bound for the broken behaviour: frames dropped as replays, the watch would never end.
    const bound = new AbortController();
    const t = setup(box, (_ms, sleeps) => {
      if (sleeps.length > 40) bound.abort();
    });
    const r = await t.ops.watch(ID, t.onRecord, { idleProbeMs: PROBE_MS, pollMs: POLL_MS, signal: bound.signal });
    expect(box.log.filter((l) => l.startsWith("stream"))).toEqual(["stream@-", "stream@500"]);
    expect(view(t.records)).toEqual([
      "state ready",
      "turn.start A seq 498",
      "turn.event A seq 499 #0 text",
      "turn.event A seq 500 #1 text",
      "gap after 500 oldest 1 []",
      "turn.start B seq 1",
      "turn.event B seq 2 #0 text",
      "turn.event B seq 3 #1 done",
      "turn.end B seq 4 done",
    ]);
    expect(r).toMatchObject({ result: "done", exitCode: 0, turnId: "B" });
  });

  it("after a restart gap, an idle close resumes from the new seq, not the old one", async () => {
    const box = new FakeBox();
    box.head = 497;
    box.connects = [
      { publish: [start("A"), text("A", 0), text("A", 1)], then: "drop" },
      { restart: true, then: "idle" },
      { publish: [start("B"), done("B", 0), end("B")], then: "idle" },
    ];
    // A bound for the broken behaviour: frames dropped as replays, the watch would never end.
    const bound = new AbortController();
    const t = setup(box, (_ms, sleeps) => {
      if (sleeps.length > 40) bound.abort();
    });
    const r = await t.ops.watch(ID, t.onRecord, { idleProbeMs: PROBE_MS, pollMs: POLL_MS, signal: bound.signal });
    expect(box.log.filter((l) => l.startsWith("stream"))).toEqual(["stream@-", "stream@500", "stream@0"]);
    expect(r).toMatchObject({ result: "done", exitCode: 0, turnId: "B" });
  });

  it("a box that suspends during --follow: a devbox.state suspended record and no runtime call until it resumes", async () => {
    const box = new FakeBox();
    box.connects = [
      { publish: [start("A"), done("A", 0)], then: "drop" },
      { publish: [end("A")], then: "idle" },
    ];
    const stop = new AbortController();
    let polls = 0;
    const t = setup(box, (ms) => {
      if (ms !== POLL_MS) return; // the reconnect's backoff
      polls++;
      if (polls === 1) box.state = "suspended";
      if (polls === 5) box.state = "ready";
      if (box.log.includes("stream@3")) stop.abort();
    });
    const r = await t.ops.watch(ID, t.onRecord, { follow: true, signal: stop.signal, idleProbeMs: PROBE_MS, pollMs: POLL_MS });
    expect(r).toMatchObject({ result: "interrupted", exitCode: 0 });
    expect(view(t.records)).toEqual(["state ready", "turn.start A seq 1", "turn.event A seq 2 #0 done", "turn.end A seq 3 done", "state suspended", "state ready"]);
    expectShape(t.records);
    const asleep = box.log.slice(box.log.indexOf("get:suspended"), box.log.lastIndexOf("get:suspended") + 1);
    expect(asleep.length).toBeGreaterThanOrEqual(4);
    expect(asleep.every((l) => l === "get:suspended")).toBe(true);
    // Resumed: checked at once, without waiting out the idle window.
    expect(box.log.slice(box.log.indexOf("get:ready", box.log.lastIndexOf("get:suspended"))).slice(0, 2)).toEqual(["get:ready", "stream@3"]);
  });

  it("without --follow a suspended box is a devbox.state record and exit 3, with no runtime call", async () => {
    const box = new FakeBox();
    box.state = "suspended";
    const t = setup(box);
    const r = await t.ops.watch(ID, t.onRecord, { pollMs: POLL_MS });
    expect(r).toMatchObject({ result: "gone", exitCode: 3, state: "suspended" });
    expect(view(t.records)).toEqual(["state suspended"]);
    expect(box.log).toEqual(["get:suspended"]);
  });

  it("a legacy runtime falls back to per-turn SSE and a capped /v1/turns poll, with the same record shape", async () => {
    const box = new FakeBox();
    box.runtime = LEGACY_RUNTIME;
    const at = (s: number) => new Date(T0 + s * 1000).toISOString();
    box.storeTurn({ id: "T0", prompt: "old", status: "done", createdAt: at(1), startedAt: at(1), finishedAt: at(2), events: [{ type: "done", exitCode: 0 }] });
    box.storeTurn({ id: "T1", prompt: "p", status: "running", createdAt: at(3), startedAt: at(3), events: [{ type: "text", text: "e0" }] });
    box.onEvents.T1 = () => {
      Object.assign(box.stored.get("T1")!, { status: "done", finishedAt: at(5) }).events.push({ type: "done", exitCode: 0 });
      box.storeTurn({ id: "T2", prompt: "p", kind: "exec", status: "done", createdAt: at(6), startedAt: at(6), finishedAt: at(7), events: [{ type: "tool_result", name: "stdout", output: "hi" }, { type: "done", exitCode: 0 }] });
    };
    const stop = new AbortController();
    const t = setup(box, () => {
      if (box.log.filter((l) => l === "turns").length >= 3) stop.abort();
    });
    const r = await t.ops.watch(ID, t.onRecord, { follow: true, signal: stop.signal, idleProbeMs: PROBE_MS, pollMs: POLL_MS });
    expect(r).toMatchObject({ result: "interrupted", exitCode: 0 });
    expect(view(t.records)).toEqual([
      "state ready",
      "turn.start T1 seq -",
      "turn.event T1 seq - #0 text",
      "turn.event T1 seq - #1 done",
      "turn.end T1 seq - done",
      "turn.start T2 seq -",
      "turn.event T2 seq - #0 tool_result",
      "turn.event T2 seq - #1 done",
      "turn.end T2 seq - done",
    ]);
    expectShape(t.records);
    expect(t.records.find((x) => x.type === "turn.start" && x.turn === "T2")).toMatchObject({ kind: "exec", at: at(6) });
    expect(t.records.find((x) => x.type === "turn.end" && x.turn === "T1")).toMatchObject({ at: at(5) });
    expect(box.log.some((l) => l.startsWith("stream"))).toBe(false);
  });
});
