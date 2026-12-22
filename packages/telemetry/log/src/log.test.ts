import { describe, expect, it } from "vitest";
import { createLogSink, createSink } from "./index.js";

describe("telemetry-log", () => {
  it("writes one JSON line per record, tagged usage or turn", async () => {
    const lines: string[] = [];
    const sink = createLogSink((l) => lines.push(l));
    await sink.usage!({ ts: "2026-10-12T00:00:00.000Z", devboxId: "b1", recipe: "web", harness: "claude", provider: "anthropic", route: "/v1/messages", status: 200, durationMs: 5, inputTokens: 3 });
    await sink.turn!({ devboxId: "b1", turnId: "t1", recipe: "web", harness: "claude", status: "done", startedAt: "a", finishedAt: "b", durationMs: 1 });
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => l.endsWith("\n") && !l.slice(0, -1).includes("\n"))).toBe(true);
    expect(JSON.parse(lines[0]!)).toMatchObject({ telemetry: "usage", devboxId: "b1", inputTokens: 3 });
    expect(JSON.parse(lines[1]!)).toMatchObject({ telemetry: "turn", turnId: "t1" });
  });

  it("the factory ignores config", () => {
    expect(createSink({ anything: "x" }).name).toBe("log");
  });
});
