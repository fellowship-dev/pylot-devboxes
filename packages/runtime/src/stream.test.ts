import { describe, expect, it } from "vitest";
import type { Turn } from "@pylot-devboxes/core";
import { StreamRing } from "./stream.js";

const turn = (id: string, status: Turn["status"] = "running"): Turn => ({ id, kind: "exec", prompt: "$ true", status, createdAt: "", events: [] });

function run(ring: StreamRing, id: string): void {
  ring.observe(turn(id), { kind: "start" });
  ring.observe(turn(id, "done"), { kind: "end", turn: turn(id, "done") });
}

describe("StreamRing per-turn bookkeeping (KTD7)", () => {
  it("tracks at most maxTrackedTurns finished turns, never dropping one still open", () => {
    const ring = new StreamRing({ maxFrames: 2, maxTrackedTurns: 3 });
    ring.observe(turn("open"), { kind: "start" });
    for (let i = 0; i < 10; i++) run(ring, `t${i}`);
    expect(ring.trackedTurns).toBe(4);
    // Resuming from an evicted id names the open turn and the most recent finished ones only.
    expect(ring.replay(0).gap?.turnIds.sort()).toEqual(["open", "t7", "t8", "t9"]);
  });

  it("forgets an evicted turn once it has ended, but not while it is open", () => {
    const ring = new StreamRing({ maxFrames: 1 });
    ring.observe(turn("a"), { kind: "start" });
    ring.forget("a");
    expect(ring.trackedTurns).toBe(1);
    ring.observe(turn("a", "done"), { kind: "end", turn: turn("a", "done") });
    run(ring, "b");
    ring.forget("a");
    expect(ring.trackedTurns).toBe(1);
    expect(ring.replay(1).gap?.turnIds).toEqual(["b"]);
  });
});
