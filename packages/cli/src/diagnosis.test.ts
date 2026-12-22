import { describe, expect, it } from "vitest";
import { failureFields, findBakeFailure, ms, phaseDurations } from "./diagnosis.js";

describe("CLI diagnosis helpers", () => {
  it("formats durations", () => {
    expect([ms(850), ms(3200), ms(125_000)]).toEqual(["850ms", "3.2s", "2m05s"]);
  });

  it("computes phase durations, leaving out the terminal markers; a running phase counts up to now", () => {
    const d = phaseDurations(
      [
        { phase: "clone", startedAt: "2026-10-20T12:00:00.000Z", finishedAt: "2026-10-20T12:00:02.500Z" },
        { phase: "start-hook", startedAt: "2026-10-20T12:00:02.500Z" },
        { phase: "ready", startedAt: "2026-10-20T12:00:09.000Z", finishedAt: "2026-10-20T12:00:09.000Z" },
      ],
      new Date("2026-10-20T12:00:05.000Z"),
    );
    expect(d).toEqual([
      { phase: "clone", durationMs: 2500, running: false },
      { phase: "start-hook", durationMs: 2500, running: true },
    ]);
  });

  it("finds the last bake failure record among build log lines, ignoring other JSON and noise", () => {
    const events = [
      { message: "#5 RUN npm install" },
      { message: '{"level":"error","msg":"bake failed","error":"services: old"}' },
      { message: "2026-10-20T12:00:00Z " + JSON.stringify({ level: "error", msg: "bake failed", error: "script: boom", failure: { step: "script", exitCode: 2, logTail: "boom", command: 7 } }) },
      { message: '{"level":"info","msg":"bake output","text":"bake failed? no"}' },
    ];
    expect(findBakeFailure(events)).toEqual({ error: "script: boom", failure: { step: "script", exitCode: 2, logTail: "boom" } });
    expect(findBakeFailure([{ message: "bake failed {not json" }])).toBeUndefined();
  });

  it("keeps only enum-valid failure fields for MCP", () => {
    expect(failureFields({ kind: "setup", stage: "start-hook", exitCode: 1, diagnosable: true })).toEqual({ kind: "setup", stage: "start-hook", exit_code: 1, diagnosable: true, rerun_stage: "start", recovered: false });
    expect(failureFields({ kind: "setup", stage: "services", diagnosable: true })!.rerun_stage).toBe("start");
    expect(failureFields({ kind: "setup", stage: "setup-hook", diagnosable: true })!.rerun_stage).toBe("setup");
    expect(failureFields({ kind: "evil", stage: "start-hook" })).toBeUndefined();
    expect(failureFields({ kind: "app", stage: "ready-check", diagnosable: true }, true)).toMatchObject({ recovered: true, rerun_stage: null });
    expect(failureFields({ kind: "app", stage: "ready-check", exitCode: "22", diagnosable: "yes" })).toEqual({ kind: "app", stage: "ready-check", exit_code: null, diagnosable: false, rerun_stage: null, recovered: false });
  });
});
