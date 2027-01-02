import { expect, it, vi } from "vitest";
import { OPEN_SEO_REVISION } from "./openseo-replay.js";
import { liveTrialHolding, runLiveTrial } from "./live-trial.js";

const started = vi.hoisted((): { command: string; analytics?: string }[] => []);
vi.mock("node:child_process", () => ({
  execFile: (_node: string, args: string[], options: { env: NodeJS.ProcessEnv }, done: (error: Error | null, stdout: string, stderr: string) => void) => {
    started.push({ command: args[2]!, analytics: options.env.PYLOT_ANALYTICS });
    const answer = fixture(args[2] === "wait" ? "wait" : "").run(args.slice(2));
    void answer.then(r => done(r.ok ? null : new Error("failed"), r.stdout, r.stderr));
  },
}));

const box = "6b75a044-16c1-4c64-a421-e120d617dc2a";
const turn = "9333093d-8661-4a2d-8c87-53f1f1618846";

function fixture(failure = "") {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    const [cmd] = args;
    if (cmd === failure) return { ok: false, stdout: "guest-output-sentinel", stderr: "Starting " + box };
    const stdout = cmd === "up" ? box
      : cmd === "status" ? JSON.stringify({ id: box, recipe: "claude-openseo", state: "ready", profile: "claude" })
      : cmd === "submit-once" ? turn
      : cmd === "down" ? box + " terminated"
      : cmd === "exec" && args.includes("prepare") ? "SEO url api"
      : cmd === "exec" ? (failure === "wrong" ? "guest-output-sentinel" : "SEO URL API")
      : "guest-output-sentinel model output";
    return { stdout, stderr: "", ok: true };
  };
  return { calls, run };
}

it("verifies both labels, returns only the reviewed changes and tears down", async () => {
  const { calls, run } = fixture();
  const result = await runLiveTrial(run);
  expect(result).toMatchObject({ verified: true, boxId: box, turnId: turn });
  expect(result.patch).toContain("format.test.mjs");
  expect(result.patch).toContain('+  api: "API"');
  expect(JSON.stringify(result)).not.toContain("guest-output-sentinel");
  expect(calls.find(a => a[0] === "submit-once")!.join(" ")).toContain(OPEN_SEO_REVISION);
  expect(calls.at(-1)).toEqual(["down", box]);
});

it.each(["up", "status", "exec", "submit-once", "wait", "wrong", "down"])("fails closed on %s", async failure => {
  const { calls, run } = fixture(failure);
  await expect(runLiveTrial(run)).rejects.toThrow(/^Live trial (?!.*guest-output-sentinel)/);
  expect(calls.at(-1)).toEqual(["down", box]);
  const submits = calls.filter(a => a[0] === "submit-once");
  if (failure === "submit-once") {
    expect(submits).toHaveLength(2);
    expect(submits[0]).toEqual(submits[1]);
  }
  if (["up", "status", "exec"].includes(failure)) expect(submits).toHaveLength(0);
});

it("tells each of its commands what was in force when it began, and has none of them send", async () => {
  await expect(liveTrialHolding("hold:2026-10-11:digest")).rejects.toThrow(/^Live trial/);
  expect(started.map(s => s.command)).toEqual(expect.arrayContaining(["up", "submit-once", "wait", "down"]));
  // Its own checks in the box are not anyone's command.
  for (const { command, analytics } of started) expect(analytics, command).toBe(command === "exec" ? "off" : "hold:2026-10-11:digest");
  started.length = 0;
  await expect(runLiveTrial()).rejects.toThrow(/^Live trial/);
  expect(new Set(started.map(s => s.analytics))).toEqual(new Set(["off"]));
});
