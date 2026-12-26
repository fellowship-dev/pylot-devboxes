import { describe, expect, it, vi } from "vitest";
import type { HarnessEvent, Turn, TurnRecord } from "@pylot-devboxes/core";
import { buildTurnRecord, emitTurnRecord } from "./telemetry.js";
import { TurnQueue } from "./turns.js";
import { FakeHarness, gate } from "./test-support/fakes.js";
import { silentLogger } from "./system.js";

const CTX = { devboxId: "box1", recipe: "web", harness: "claude" };

function turn(over: Partial<Turn> = {}): Turn {
  return {
    id: "t1",
    prompt: "fix it",
    status: "done",
    createdAt: "2026-10-12T10:00:00.000Z",
    startedAt: "2026-10-12T10:00:01.000Z",
    finishedAt: "2026-10-12T10:00:04.500Z",
    sessionId: "sess",
    events: [],
    ...over,
  };
}

describe("buildTurnRecord", () => {
  it("sums usage events and carries identity and timing, never the prompt or session", () => {
    const events: HarnessEvent[] = [
      { type: "text", text: "x" },
      { type: "usage", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100 },
      { type: "usage", inputTokens: 1, outputTokens: 2, cacheWriteTokens: 7, costUsd: 0.25 },
      { type: "done", exitCode: 0 },
    ];
    expect(buildTurnRecord(turn({ events }), { ...CTX, model: "claude-sonnet-4-5" })).toEqual({
      devboxId: "box1",
      turnId: "t1",
      recipe: "web",
      harness: "claude",
      model: "claude-sonnet-4-5",
      status: "done",
      startedAt: "2026-10-12T10:00:01.000Z",
      finishedAt: "2026-10-12T10:00:04.500Z",
      durationMs: 3500,
      inputTokens: 11,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteTokens: 7,
      costUsd: 0.25,
    });
  });

  it("leaves unknown usage out and keeps only a coarse error class", () => {
    const r = buildTurnRecord(turn({ status: "failed", prompt: "é".repeat(3000), error: "harness exited 1" }), CTX)!;
    expect(r).not.toHaveProperty("inputTokens");
    expect(r).not.toHaveProperty("costUsd");
    expect(r).not.toHaveProperty("prompt");
    expect(r).not.toHaveProperty("error");
    expect(r.errorClass).toBe("harness_exit");
  });

  it("carries no sentinel content from the prompt, error or session", () => {
    const sentinels = ["SENTINEL-PROMPT-7f3a", "/home/devbox/acme-private", "acme/secret-repo", "feature/acme-launch", "https://internal.acme.example/x", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "native-sess-9"];
    const r = buildTurnRecord(turn({ status: "failed", prompt: sentinels.join(" "), error: `git push failed for ${sentinels.slice(1).join(" ")}`, sessionId: sentinels[6] }), CTX)!;
    const line = JSON.stringify(r);
    for (const s of sentinels) expect(line).not.toContain(s);
  });

  it("handles a turn aborted while queued and ignores non-terminal turns", () => {
    const r = buildTurnRecord(turn({ status: "aborted", startedAt: undefined }), CTX)!;
    expect(r.durationMs).toBe(0);
    expect(r.startedAt).toBe(r.finishedAt);
    expect(buildTurnRecord(turn({ status: "running" }), CTX)).toBeUndefined();
  });
});

describe("emitTurnRecord", () => {
  it("writes one JSON line and swallows report failures", async () => {
    const lines: string[] = [];
    const errors: unknown[] = [];
    const record = buildTurnRecord(turn(), CTX)!;
    await emitTurnRecord(record, { write: (l) => lines.push(l), report: async () => Promise.reject(new Error("broker down")) }, { info: () => {}, error: (m, f) => errors.push([m, f]) });
    expect(JSON.parse(lines[0]!)).toMatchObject({ telemetry: "turn", turnId: "t1", devboxId: "box1" });
    expect(errors).toEqual([["turn telemetry report failed", { turnId: "t1" }]]);
  });
});

describe("TurnQueue onTurnEnd", () => {
  it("fires once per terminal turn with the model the turn ran with", async () => {
    const ended: [string, string, string | undefined][] = [];
    const h = new FakeHarness();
    h.scripts.push(async function* () {
      yield { type: "usage", inputTokens: 3 } as HarnessEvent;
      yield { type: "done", exitCode: 1 } as HarnessEvent;
    });
    let n = 0;
    const q = new TurnQueue({
      harness: h,
      env: () => ({}),
      newId: () => `t${++n}`,
      defaultModel: "default-model",
      onTurnEnd: (t, { model }) => ended.push([t.id, t.status, model]),
    });
    q.enqueue({ prompt: "a", cwd: "/w" });
    q.enqueue({ prompt: "b", cwd: "/w", model: "other" });
    await q.idle();
    q.abort("t1");
    expect(ended).toEqual([
      ["t1", "failed", "default-model"],
      ["t2", "done", "other"],
    ]);
  });

  it("a throwing hook never breaks the queue", async () => {
    const q = new TurnQueue({ harness: new FakeHarness(), env: () => ({}), onTurnEnd: () => { throw new Error("x"); } });
    const t = q.enqueue({ prompt: "a", cwd: "/w" });
    await q.idle();
    expect(t.status).toBe("done");
  });

  it("records reach the reporter end to end", async () => {
    const reported: TurnRecord[] = [];
    const q = new TurnQueue({
      harness: new FakeHarness(),
      env: () => ({}),
      onTurnEnd: (t, { model }) => void emitTurnRecord(buildTurnRecord(t, { ...CTX, ...(model ? { model } : {}) })!, { report: async (r) => void reported.push(r) }, silentLogger),
    });
    q.enqueue({ prompt: "hello", cwd: "/w" });
    await q.idle();
    await vi.waitFor(() => expect(reported).toHaveLength(1));
    expect(reported[0]).toMatchObject({ status: "done" });
    expect(reported[0]).not.toHaveProperty("prompt");
    expect(reported[0]).not.toHaveProperty("sessionId");
  });
});

it("marks normalized Codex records and waits for durable delivery before completion", async () => {
  expect(buildTurnRecord(turn(), {...CTX, harness:"codex"})?.usageBasis).toBe("delta-v1");
  const order: string[] = [];
  const q = new TurnQueue({
    harness:new FakeHarness(), env:()=>({}),
    flushTurn: async snapshot => {
      await Promise.resolve();
      order.push(snapshot.status, q.get(snapshot.id)!.status);
      throw new Error("sink unavailable");
    },
    onTurnEnd: t => order.push(t.status),
  });
  q.enqueue({prompt:"a",cwd:"/w"});
  await q.idle();
  expect(order).toEqual(["done","running","done"]);
});

it("keeps a queued abort pending through delivery without cancelling its neighbour or draining early", async () => {
  let release!: () => void;
  const ack = new Promise<void>(resolve => { release = resolve; });
  const onIdle = vi.fn();
  const reported: TurnRecord[] = [];
  const q = new TurnQueue({
    harness: new FakeHarness(), env: () => ({}), onIdle,
    flushTurn: async snapshot => {
      reported.push(buildTurnRecord(snapshot, CTX)!);
      if (snapshot.status === "aborted") await ack;
    },
  });
  const first = q.enqueue({ prompt: "skip", cwd: "/w" });
  const second = q.enqueue({ prompt: "run", cwd: "/w" });
  q.abort(first.id);
  q.abort(first.id);
  let drained = false;
  const idle = q.idle().then(() => { drained = true; });
  await vi.waitFor(() => expect(second.status).toBe("done"));
  expect(first.status).toBe("queued");
  expect(q.busy).toBe(true);
  expect(drained).toBe(false);
  expect(onIdle).not.toHaveBeenCalled();
  release();
  await idle;
  expect(q.busy).toBe(false);
  expect(q.abort(first.id)?.status).toBe("aborted");
  expect(onIdle).toHaveBeenCalledTimes(1);
  expect(reported).toMatchObject([
    { turnId: first.id, status: "aborted", durationMs: 0 },
    { turnId: second.id, status: "done" },
  ]);
});

it("records why and in which phase a turn was aborted, on the turn and on the delivered record", async () => {
  for (const durable of [true, false]) {
    const records: TurnRecord[] = [];
    const report = (t: Turn) => void records.push(buildTurnRecord(t, CTX)!);
    const h = new FakeHarness();
    h.scripts.push(gate().script, gate().script);
    const q = new TurnQueue({ harness: h, env: () => ({}), ...(durable ? { flushTurn: async (t) => report(t) } : { onTurnEnd: report }) });
    const [running, bare, queued, done] = ["a", "b", "c", "d"].map((prompt) => q.enqueue({ prompt, cwd: "/w" }));
    await vi.waitFor(() => expect(running!.status).toBe("running"));
    q.abort(queued!.id, "client_timeout");
    q.abort(running!.id, "superseded");
    q.abort(running!.id, "other"); // The first abort is the one that stopped it.
    await vi.waitFor(() => expect(bare!.status).toBe("running"));
    q.abort(bare!.id);
    await q.idle();
    const expected = {
      [running!.id]: { status: "aborted", abortReason: "superseded", abortPhase: "running" },
      [bare!.id]: { status: "aborted", abortReason: "unspecified", abortPhase: "running" },
      [queued!.id]: { status: "aborted", abortReason: "client_timeout", abortPhase: "queued" },
    };
    for (const [id, fields] of Object.entries(expected)) {
      expect(q.get(id)).toMatchObject(fields);
      expect(records.find((r) => r.turnId === id)).toMatchObject({ ...fields, errorClass: "aborted" });
    }
    expect(done!.status).toBe("done");
    for (const t of [done, records.find((r) => r.turnId === done!.id)]) {
      expect(t).not.toHaveProperty("abortReason");
      expect(t).not.toHaveProperty("abortPhase");
    }
  }
});

it("claims no abort when saving the native login failed", async () => {
  const h = new FakeHarness();
  h.scripts.push(gate().script);
  const q = new TurnQueue({ harness: h, env: () => ({}), beforeFinish: async () => { throw new Error("x"); } });
  const t = q.enqueue({ prompt: "a", cwd: "/w" });
  await vi.waitFor(() => expect(t.status).toBe("running"));
  q.abort(t.id, "superseded");
  await q.idle();
  expect(t.status).toBe("failed");
  expect(t).not.toHaveProperty("abortReason");
});

it("retries a lost acknowledgement once and never retries a rejected record", async () => {
  const {BrokerClient,BrokerError}=await import("./broker-client.js");
  const broker=new BrokerClient({brokerUrl:"https://example.invalid"});
  const record=buildTurnRecord(turn(),CTX)!;
  const send=vi.spyOn(broker,"reportTurn").mockRejectedValueOnce(new Error("lost")).mockResolvedValueOnce({stored:true});
  await broker.reportDurableTurn(record);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockRejectedValue(new BrokerError("/turn",403));
  await expect(broker.reportDurableTurn(record)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});
