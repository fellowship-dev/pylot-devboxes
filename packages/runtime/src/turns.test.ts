import { describe, expect, it, vi } from "vitest";
import type { HarnessEvent } from "@pylot-devboxes/core";
import { TurnQueue, type TurnUpdate } from "./turns.js";
import { FakeHarness, gate } from "./test-support/fakes.js";

function queue(h = new FakeHarness(), extra: Partial<ConstructorParameters<typeof TurnQueue>[0]> = {}) {
  let n = 0;
  return new TurnQueue({ harness: h, env: () => ({ HOME: "/h" }), newId: () => `t${++n}`, ...extra });
}

describe("TurnQueue", () => {
  it("runs turns FIFO, one at a time", async () => {
    const h = new FakeHarness();
    const g = gate();
    h.scripts.push(g.script);
    const q = queue(h);
    const a = q.enqueue({ prompt: "a", cwd: "/w" });
    const b = q.enqueue({ prompt: "b", cwd: "/w" });
    await vi.waitFor(() => expect(a.status).toBe("running"));
    expect(b.status).toBe("queued");
    expect(h.requests).toHaveLength(1);
    g.release();
    await q.idle();
    expect([a.status, b.status]).toEqual(["done", "done"]);
    expect(h.requests.map((r) => r.prompt)).toEqual(["a", "b"]);
    expect(Date.parse(b.startedAt!)).toBeGreaterThanOrEqual(Date.parse(a.finishedAt!));
  });

  it("carries the harness session id into later turns", async () => {
    const h = new FakeHarness();
    const q = queue(h);
    const first = q.enqueue({ prompt: "one", cwd: "/w" });
    await q.idle();
    q.enqueue({ prompt: "two", cwd: "/w" });
    await q.idle();
    expect(h.requests[0]!.sessionId).toBeUndefined();
    expect(first.sessionId).toBe("sess-1");
    expect(h.requests[1]!.sessionId).toBe("sess-1");
    expect(q.sessionId).toBe("sess-1");
    expect(first.result).toBe("result 1");
  });

  it("starts from a restored session id", async () => {
    const h = new FakeHarness();
    const q = queue(h, { initialSessionId: "restored" });
    q.enqueue({ prompt: "x", cwd: "/w" });
    await q.idle();
    expect(h.requests[0]!.sessionId).toBe("restored");
  });

  describe("cost from a running session total (#4)", () => {
    // Live per-turn results from one Claude Code box: tokens are per turn, total_cost_usd is the session's running total.
    const LIVE = [
      { exitCode: 0, usage: { inputTokens: 4, outputTokens: 154, cacheReadTokens: 26344, cacheWriteTokens: 5761, sessionTotal: { costUsd: 0.0272264 } } },
      // B: a bad --model, no API call; the total did not move.
      { exitCode: 1, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, sessionTotal: { costUsd: 0.0272264 } } },
      { exitCode: 0, usage: { inputTokens: 6, outputTokens: 294, cacheReadTokens: 50059, cacheWriteTokens: 941, sessionTotal: { costUsd: 0.0389483 } } },
      { exitCode: 0, usage: { inputTokens: 2, outputTokens: 4, cacheReadTokens: 17145, cacheWriteTokens: 99, sessionTotal: { costUsd: 0.0411028 } } },
    ];
    const claudeTurn = (t: (typeof LIVE)[number], sessionId = "sess-live") => (req: { sessionId?: string }) =>
      (async function* () {
        yield { type: "session", sessionId: req.sessionId ?? sessionId } as HarnessEvent;
        yield { type: "usage", ...t.usage } as HarnessEvent;
        if (t.exitCode !== 0) yield { type: "error", message: "claude reported an error" } as HarnessEvent;
        yield { type: "done", exitCode: t.exitCode } as HarnessEvent;
      })();
    const usageOf = (turn: { events: HarnessEvent[] }) => turn.events.find((e) => e.type === "usage");

    it("reports each turn's delta, 0 for a failed turn whose total did not move, and per-turn tokens unchanged", async () => {
      const h = new FakeHarness();
      for (const t of LIVE) h.scripts.push(claudeTurn(t));
      const seen: HarnessEvent[] = [];
      const ended: Array<HarnessEvent | undefined> = [];
      const q = queue(h, {
        observe: (_t, u) => void (u.kind === "event" && u.event.type === "usage" && seen.push(u.event)),
        onTurnEnd: (t) => void ended.push(usageOf(t)),
      });
      const turns = [];
      for (const _ of LIVE) {
        turns.push(q.enqueue({ prompt: "p", cwd: "/w" }));
        await q.idle();
      }
      expect(turns.map((t) => t.status)).toEqual(["done", "failed", "done", "done"]);
      expect(turns.map((t) => (usageOf(t) as { costUsd?: number }).costUsd)).toEqual([0.0272264, 0, 0.0117219, 0.0021545]);
      expect(usageOf(turns[2]!)).toEqual({ type: "usage", inputTokens: 6, outputTokens: 294, cacheReadTokens: 50059, cacheWriteTokens: 941, costUsd: 0.0117219 });
      // Nothing downstream (stream/tracer via observe, telemetry via onTurnEnd) sees the running total.
      for (const e of [...seen, ...ended, ...turns.map(usageOf)]) expect(e).not.toHaveProperty("sessionTotal");
      expect(seen.map((e) => (e as { costUsd?: number }).costUsd)).toEqual([0.0272264, 0, 0.0117219, 0.0021545]);
      expect(q.sessionUsageTotals).toEqual({ costUsd: 0.0411028 });
    });

    it("subtracts a restored baseline for the resumed session", async () => {
      const h = new FakeHarness();
      h.scripts.push(claudeTurn(LIVE[3]!));
      const q = queue(h, { initialSessionId: "sess-live", initialSessionUsage: { sessionId: "sess-live", totals: { costUsd: 0.0389483 } } });
      const t = q.enqueue({ prompt: "reply ok", cwd: "/w" });
      await q.idle();
      expect((usageOf(t) as { costUsd?: number }).costUsd).toBe(0.0021545);
    });

    it("takes the whole total when it is below the baseline (a fresh or reset session)", async () => {
      const h = new FakeHarness();
      h.scripts.push(claudeTurn(LIVE[0]!));
      const q = queue(h, { initialSessionId: "sess-live", initialSessionUsage: { sessionId: "sess-live", totals: { costUsd: 0.0411028 } } });
      const t = q.enqueue({ prompt: "p", cwd: "/w" });
      await q.idle();
      expect((usageOf(t) as { costUsd?: number }).costUsd).toBe(0.0272264);
    });

    it("ignores a baseline for a session the turn did not resume", async () => {
      const h = new FakeHarness();
      h.scripts.push(claudeTurn(LIVE[2]!, "sess-new"));
      // No session to resume: a fresh session starts counting from 0.
      const q = queue(h, { initialSessionUsage: { sessionId: "sess-old", totals: { costUsd: 0.0272264 } } });
      const t = q.enqueue({ prompt: "p", cwd: "/w" });
      await q.idle();
      expect((usageOf(t) as { costUsd?: number }).costUsd).toBe(0.0389483);
      expect(q.sessionId).toBe("sess-new");
      expect(q.sessionUsageTotals).toEqual({ costUsd: 0.0389483 });
    });

    it("passes a harness's own per-turn costUsd through unchanged", async () => {
      const h = new FakeHarness();
      h.scripts.push(async function* () {
        yield { type: "usage", inputTokens: 1, costUsd: 0.5 } as HarnessEvent;
        yield { type: "done", exitCode: 0 } as HarnessEvent;
      });
      const q = queue(h);
      const t = q.enqueue({ prompt: "p", cwd: "/w" });
      await q.idle();
      expect(usageOf(t)).toEqual({ type: "usage", inputTokens: 1, costUsd: 0.5 });
      expect(q.sessionUsageTotals).toBeUndefined();
    });
  });

  describe("tokens from a running session total (#33)", () => {
    // Live codex-cli 0.147.0 (us-east-2, 2026-10-22): `turn.completed` usage is the thread's running total.
    // Uncached input / output as reported; Codex's own last_token_usage for turns 2 and 3 was 2033/5 and 259/5.
    // Cached input totals are illustrative (the receipt recorded uncached input and output only).
    const LIVE = [
      { inputTokens: 2205, outputTokens: 81, cacheReadTokens: 3000 },
      { inputTokens: 4238, outputTokens: 86, cacheReadTokens: 8000 },
      { inputTokens: 4497, outputTokens: 91, cacheReadTokens: 14000 },
      // After suspend and resume.
      { inputTokens: 8235, outputTokens: 102, cacheReadTokens: 20000 },
    ];
    const codexTurn = (sessionTotal: Partial<(typeof LIVE)[number]> | undefined, sessionId = "thread-1") => (req: { sessionId?: string }) =>
      (async function* () {
        yield { type: "session", sessionId: req.sessionId ?? sessionId } as HarnessEvent;
        if (sessionTotal) yield { type: "usage", sessionTotal } as HarnessEvent;
        else yield { type: "error", message: "codex turn failed" } as HarnessEvent;
        yield { type: "done", exitCode: sessionTotal ? 0 : 1 } as HarnessEvent;
      })();
    const usageOf = (turn: { events: HarnessEvent[] }) => turn.events.find((e) => e.type === "usage");
    const run = async (q: TurnQueue) => {
      const t = q.enqueue({ prompt: "Reply with only OK", cwd: "/w" });
      await q.idle();
      return t;
    };

    it("reports each turn's tokens: the first turn whole, then the increase, kept across suspend and resume", async () => {
      const h = new FakeHarness();
      for (const t of LIVE) h.scripts.push(codexTurn(t));
      const seen: HarnessEvent[] = [];
      const ended: Array<HarnessEvent | undefined> = [];
      const q = queue(h, {
        observe: (_t, u) => void (u.kind === "event" && u.event.type === "usage" && seen.push(u.event)),
        onTurnEnd: (t) => void ended.push(usageOf(t)),
      });
      const turns = [];
      // Suspend and resume keep the queue (and so the baseline) in memory.
      for (const _ of LIVE) turns.push(await run(q));
      expect(h.requests.map((r) => r.sessionId)).toEqual([undefined, "thread-1", "thread-1", "thread-1"]);
      const expected = [
        { type: "usage", inputTokens: 2205, outputTokens: 81, cacheReadTokens: 3000 },
        { type: "usage", inputTokens: 2033, outputTokens: 5, cacheReadTokens: 5000 },
        { type: "usage", inputTokens: 259, outputTokens: 5, cacheReadTokens: 6000 },
        { type: "usage", inputTokens: 3738, outputTokens: 11, cacheReadTokens: 6000 },
      ];
      expect(turns.map(usageOf)).toEqual(expected);
      expect(seen).toEqual(expected);
      expect(ended).toEqual(expected);
      expect(q.sessionUsageTotals).toEqual(LIVE[3]);
    });

    it("subtracts a restored baseline for the resumed thread", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[3]));
      const q = queue(h, { initialSessionId: "thread-1", initialSessionUsage: { sessionId: "thread-1", totals: LIVE[2]! } });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 3738, outputTokens: 11, cacheReadTokens: 6000 });
    });

    it("takes the whole totals when any total dropped (a fresh or reset thread)", async () => {
      const h = new FakeHarness();
      // Output dropped while input did not: still a reset, so every field is the whole total.
      h.scripts.push(codexTurn({ inputTokens: 9000, outputTokens: 50, cacheReadTokens: 25000 }));
      const q = queue(h, { initialSessionId: "thread-1", initialSessionUsage: { sessionId: "thread-1", totals: LIVE[3]! } });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 9000, outputTokens: 50, cacheReadTokens: 25000 });
    });

    it("reports 0 for totals that did not move", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[2]));
      const q = queue(h, { initialSessionId: "thread-1", initialSessionUsage: { sessionId: "thread-1", totals: LIVE[2]! } });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    });

    it("leaves the next delta unknown after a failed turn reports no usage", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[0]), codexTurn(undefined), codexTurn(LIVE[1]), codexTurn(LIVE[2]));
      const q = queue(h);
      const turns = [await run(q), await run(q), await run(q)];
      expect(turns.map((t) => t.status)).toEqual(["done", "failed", "done"]);
      expect(usageOf(turns[1]!)).toBeUndefined();
      expect(usageOf(turns[2]!)).toEqual({ type: "usage" });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 259, outputTokens: 5, cacheReadTokens: 6000 });
    });

    it("re-establishes both input baselines after an inconsistent Codex input pair", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[0]), codexTurn({ outputTokens: 86 }), codexTurn(LIVE[2]), codexTurn(LIVE[3]));
      const q = queue(h);
      await run(q);
      expect(usageOf(await run(q))).toEqual({ type: "usage", outputTokens: 5 });
      expect(q.sessionUsageTotals).toEqual({ outputTokens: 86 });
      expect(usageOf(await run(q))).toEqual({ type: "usage", outputTokens: 5 });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 3738, outputTokens: 11, cacheReadTokens: 6000 });
    });

    it("establishes a missing checkpoint baseline without charging past usage", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[1]), codexTurn(LIVE[2]));
      const q = queue(h, { initialSessionId: "thread-1" });
      expect(usageOf(await run(q))).toEqual({ type: "usage" });
      expect(usageOf(await run(q))).toEqual({ type: "usage", inputTokens: 259, outputTokens: 5, cacheReadTokens: 6000 });
    });

    it("subtracts only known fields of a partial checkpoint", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[1]));
      const q = queue(h, { initialSessionId: "thread-1", initialSessionUsage: { sessionId: "thread-1", totals: { outputTokens: 81 } } });
      expect(usageOf(await run(q))).toEqual({ type: "usage", outputTokens: 5 });
      expect(q.sessionUsageTotals).toEqual(LIVE[1]);
    });

    it("counts a new thread from 0, ignoring another thread's baseline", async () => {
      const h = new FakeHarness();
      h.scripts.push(codexTurn(LIVE[1], "thread-new"));
      const q = queue(h, { initialSessionUsage: { sessionId: "thread-1", totals: LIVE[0]! } });
      expect(usageOf(await run(q))).toEqual({ type: "usage", ...LIVE[1] });
      expect(q.sessionUsageTotals).toEqual(LIVE[1]);
    });

    it("drops an invalid total rather than reporting a wrong per-turn value", async () => {
      const h = new FakeHarness();
      h.scripts.push(async function* () {
        yield { type: "session", sessionId: "thread-1" } as HarnessEvent;
        yield { type: "usage", inputTokens: 7, outputTokens: 7, sessionTotal: { inputTokens: -1, outputTokens: 91 } } as HarnessEvent;
        yield { type: "done", exitCode: 0 } as HarnessEvent;
      });
      const q = queue(h);
      expect(usageOf(await run(q))).toEqual({ type: "usage", outputTokens: 91 });
      expect(q.sessionUsageTotals).toEqual({ outputTokens: 91 });
    });
  });

  it("aborts a running turn and moves on", async () => {
    const h = new FakeHarness();
    const g = gate();
    h.scripts.push(g.script);
    const q = queue(h);
    const a = q.enqueue({ prompt: "slow", cwd: "/w" });
    const b = q.enqueue({ prompt: "next", cwd: "/w" });
    await vi.waitFor(() => expect(a.status).toBe("running"));
    q.abort(a.id);
    await q.idle();
    expect(a.status).toBe("aborted");
    expect(h.requests[0]!.signal?.aborted).toBe(true);
    expect(b.status).toBe("done");
  });

  it("aborts a queued turn without running it", async () => {
    const h = new FakeHarness();
    const g = gate();
    h.scripts.push(g.script);
    const q = queue(h);
    q.enqueue({ prompt: "a", cwd: "/w" });
    const b = q.enqueue({ prompt: "b", cwd: "/w" });
    q.abort(b.id);
    expect(b.status).toBe("aborted");
    g.release();
    await q.idle();
    expect(h.requests).toHaveLength(1);
  });

  it("marks non-zero exits and harness exceptions as failed", async () => {
    const h = new FakeHarness();
    h.scripts.push(() =>
      (async function* () {
        yield { type: "error", message: "rate limited" } as HarnessEvent;
        yield { type: "done", exitCode: 1 } as HarnessEvent;
      })(),
    );
    h.scripts.push(() =>
      (async function* (): AsyncGenerator<HarnessEvent> {
        throw new Error("spawn failed");
      })(),
    );
    const q = queue(h);
    const a = q.enqueue({ prompt: "a", cwd: "/w" });
    const b = q.enqueue({ prompt: "b", cwd: "/w" });
    await q.idle();
    expect(a).toMatchObject({ status: "failed", error: "rate limited" });
    expect(b).toMatchObject({ status: "failed", error: "spawn failed" });
  });

  it("prepares the environment before every turn and fails a turn whose preparation fails", async () => {
    const h = new FakeHarness();
    let n = 0;
    const env = vi.fn(async () => {
      if (++n === 2) throw new Error("broker /v1/credentials/harness returned HTTP 503");
      return { TOKEN: `t${n}` };
    });
    const q = queue(h, { env });
    const a = q.enqueue({ prompt: "a", cwd: "/w" });
    const b = q.enqueue({ prompt: "b", cwd: "/w" });
    const c = q.enqueue({ prompt: "c", cwd: "/w" });
    await q.idle();
    expect(env).toHaveBeenCalledTimes(3);
    expect([a.status, b.status, c.status]).toEqual(["done", "failed", "done"]);
    expect(b.error).toMatch(/HTTP 503/);
    expect(h.requests.map((r) => r.prompt)).toEqual(["a", "c"]);
  });

  it("fans events out to subscribers and signals the end", async () => {
    const q = queue();
    const t = q.enqueue({ prompt: "a", cwd: "/w" });
    const seen: TurnUpdate[] = [];
    q.subscribe(t.id, (u) => seen.push(u));
    await q.idle();
    expect(seen.map((u) => (u.kind === "event" ? u.event.type : "end"))).toEqual(["session", "text", "done", "end"]);
    expect(t.events).toHaveLength(3);
  });

  it("reports idle and activity", async () => {
    const onIdle = vi.fn();
    const onActivity = vi.fn();
    const q = queue(new FakeHarness(), { onIdle, onActivity });
    q.enqueue({ prompt: "a", cwd: "/w" });
    q.enqueue({ prompt: "b", cwd: "/w" });
    await q.idle();
    expect(onActivity).toHaveBeenCalledTimes(2);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(q.busy).toBe(false);
  });
});
