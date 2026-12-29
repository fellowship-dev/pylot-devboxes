import { expect, it } from "vitest";
import { localOutputRedactor } from "@pylot-devboxes/core";
import { streamTurn } from "./turn.js";

it("redacts stderr before either chunk or tail boundaries can cut a token", async () => {
  const secret = "synthetic-access-token";
  const filter = localOutputRedactor(() => [secret]);
  const events = [];
  const proc = {
    stdout: (async function* () {})(),
    stderr: (async function* () {
      yield secret.slice(0, 10);
      yield secret.slice(10) + "x".repeat(4080);
    })(),
    exit: Promise.resolve(1),
    kill() {},
  };
  for await (const event of streamTurn("fixture", proc, {
    push: () => [],
    finish: ({ stderrTail }) => [{ type: "text", text: stderrTail }],
    sessionId: undefined,
    result: undefined,
  }, undefined, async (chunk, flush) => filter(chunk, flush))) events.push(event);
  expect(events[0]).toMatchObject({ text: expect.stringMatching(/^\[redacted\]x/) });
});
