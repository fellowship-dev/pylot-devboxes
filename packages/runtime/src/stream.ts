import type { StreamFrame, StreamGap, Turn } from "@pylot-devboxes/core";
import type { TurnUpdate } from "./turns.js";

/**
 * The devbox-wide event stream (KTD7, GET /v1/stream): every turn and exec
 * start, event and end gets a devbox-wide sequence id and a server timestamp,
 * and is kept in a replay ring bounded by frame count and bytes. A client that
 * resumes from an evicted id gets a gap naming the turns it missed, so it can
 * read them back from the turn routes.
 */

export const STREAM_MAX_FRAMES = 4096;
export const STREAM_MAX_BYTES = 4 * 1024 * 1024;
/** Finished turns whose latest seq is kept for gap frames; open turns are always kept. */
export const STREAM_MAX_TRACKED_TURNS = 256;

export interface StreamRingOptions {
  maxFrames?: number;
  maxBytes?: number;
  maxTrackedTurns?: number;
  now?: () => Date;
}

/** One frame with its serialized form, which the ring's byte bound counts. */
export interface StoredFrame {
  frame: StreamFrame;
  json: string;
}

export type StreamUpdate = { kind: "frame"; stored: StoredFrame } | { kind: "idle"; seq: number };
export type StreamListener = (update: StreamUpdate) => void;

/** What the TurnQueue and the exec registry report about each turn. */
export type TurnObserver = (turn: Turn, update: { kind: "start" } | TurnUpdate) => void;

export class StreamRing {
  private readonly frames: StoredFrame[] = [];
  private bytes = 0;
  private head = 0;
  /** Each turn's latest seq, for the gap's turn list; least recently touched first, bounded once ended. */
  private readonly lastSeq = new Map<string, number>();
  /** Each turn's start seq, while it has not ended. */
  private readonly open = new Map<string, number>();
  private readonly listeners = new Set<StreamListener>();
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private readonly maxTrackedTurns: number;
  private readonly now: () => Date;

  constructor(opts: StreamRingOptions = {}) {
    this.maxFrames = Math.max(1, opts.maxFrames ?? STREAM_MAX_FRAMES);
    this.maxBytes = opts.maxBytes ?? STREAM_MAX_BYTES;
    this.maxTrackedTurns = Math.max(0, opts.maxTrackedTurns ?? STREAM_MAX_TRACKED_TURNS);
    this.now = opts.now ?? (() => new Date());
  }

  /** The latest seq issued (0 before any). */
  get latest(): number {
    return this.head;
  }

  /** The oldest seq the ring holds (head + 1 when empty). */
  get oldest(): number {
    return this.frames[0]?.frame.seq ?? this.head + 1;
  }

  /** Feed a turn's lifecycle into the ring; pass to TurnQueue and ExecRegistry. */
  readonly observe: TurnObserver = (turn, update) => {
    const base = { turnId: turn.id, ...(turn.kind ? { kind: turn.kind } : {}) };
    if (update.kind === "start") this.publish({ ...base, type: "turn.start" });
    else if (update.kind === "event") this.publish({ ...base, type: "turn.event", index: update.index, event: update.event });
    else this.publish({ ...base, type: "turn.end", status: update.turn.status, ...(update.turn.error ? { error: update.turn.error } : {}) });
  };

  /** Turns whose latest seq is tracked for gap frames. */
  get trackedTurns(): number {
    return this.lastSeq.size;
  }

  /** The turn's record is gone (evicted by its registry): stop naming it in gaps, unless it is still open. */
  forget(turnId: string): void {
    if (!this.open.has(turnId)) this.lastSeq.delete(turnId);
  }

  /** Nothing is running or queued any more: tell connected clients they may close. */
  idle(): void {
    for (const l of this.listeners) l({ kind: "idle", seq: this.head });
  }

  subscribe(listener: StreamListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * What a client connecting now is owed. With lastSeq: every held frame after
   * it, and a gap when frames after it were evicted (or the id is unknown).
   * Without: the frames of turns still in flight, and a gap for any whose
   * start was evicted.
   */
  replay(lastSeq: number | undefined): { gap?: StreamGap; frames: StoredFrame[] } {
    const oldest = this.oldest;
    if (lastSeq === undefined) {
      const frames = this.frames.filter((f) => this.open.has(f.frame.turnId));
      const lost = [...this.open].filter(([, start]) => start < oldest).map(([id]) => id);
      return { frames, ...(lost.length ? { gap: { after: -1, oldest, turnIds: lost } } : {}) };
    }
    const frames = this.frames.filter((f) => f.frame.seq > lastSeq);
    if (lastSeq >= oldest - 1 && lastSeq <= this.head) return { frames };
    // Evicted, or an id this runtime never issued: every turn touched since may have lost frames.
    const turnIds = [...this.lastSeq].filter(([, seq]) => lastSeq > this.head || seq > lastSeq).map(([id]) => id);
    return { gap: { after: lastSeq, oldest, turnIds }, frames };
  }

  private publish(partial: DistributiveOmit<StreamFrame, "seq" | "at">): void {
    const frame = { seq: ++this.head, at: this.now().toISOString(), ...partial } as StreamFrame;
    const stored = { frame, json: JSON.stringify(frame) };
    // Delete first so the map stays ordered by recency.
    this.lastSeq.delete(frame.turnId);
    this.lastSeq.set(frame.turnId, frame.seq);
    if (frame.type === "turn.start") this.open.set(frame.turnId, frame.seq);
    else if (frame.type === "turn.end") {
      this.open.delete(frame.turnId);
      this.pruneTracked();
    }
    this.frames.push(stored);
    this.bytes += Buffer.byteLength(stored.json);
    while (this.frames.length > 1 && (this.frames.length > this.maxFrames || this.bytes > this.maxBytes)) {
      this.bytes -= Buffer.byteLength(this.frames.shift()!.json);
    }
    for (const l of this.listeners) l({ kind: "frame", stored });
  }

  /** Drops the least recently touched finished turns beyond maxTrackedTurns. */
  private pruneTracked(): void {
    let over = this.lastSeq.size - this.open.size - this.maxTrackedTurns;
    for (const id of this.lastSeq.keys()) {
      if (over <= 0) break;
      if (this.open.has(id)) continue;
      this.lastSeq.delete(id);
      over--;
    }
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
