import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Turn } from "@pylot-devboxes/core";
import { UsageError } from "./ops/index.js";
import { renderTurnJsonl, renderTurnMarkdown, summaryLine, TURN_FILE_SCHEMA, writeTurnFile } from "./turn-file.js";

const BOX = "aaaaaaaa-1111-4111-8111-111111111111";
const TURN = "dddddddd-5555-4555-8555-555555555555";
const meta = { devboxId: BOX, region: "us-east-1" };

const done: Turn = {
  id: TURN,
  prompt: "fix the build",
  status: "done",
  createdAt: "2026-10-17T12:00:00.000Z",
  startedAt: "2026-10-17T12:00:01.000Z",
  finishedAt: "2026-10-17T12:03:13.000Z",
  sessionId: "s1",
  result: "Fixed the build: a missing import.",
  events: [
    { type: "session", sessionId: "s1" },
    { type: "text", text: "Looking." },
    { type: "tool_use", id: "u1", name: "Bash", input: { command: "npm test" } },
    { type: "tool_result", id: "u1", name: "Bash", isError: true, output: "1 failed" },
    { type: "usage", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 50_000, cacheWriteTokens: 3000, costUsd: 0.1 },
    { type: "tool_use", id: "u2", name: "Edit", input: { file_path: "src/a.ts" } },
    { type: "usage", inputTokens: 500, outputTokens: 100, costUsd: 0.05 },
    { type: "done", exitCode: 0, result: "Fixed the build: a missing import." },
  ],
};

const dir = () => mkdtemp(join(tmpdir(), "turn-file-"));
const lines = (s: string) => s.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

describe("turn files (U4)", () => {
  it("JSONL: a header, every stored event in order, then the result", () => {
    const out = lines(renderTurnJsonl(done, meta));
    expect(out[0]).toEqual({ kind: "header", schema: TURN_FILE_SCHEMA, devbox: BOX, turn: TURN, region: "us-east-1", turnKind: null, prompt: "fix the build", createdAt: "2026-10-17T12:00:00.000Z" });
    expect(out.slice(1, -1)).toEqual(done.events.map((event, seq) => ({ kind: "event", seq, event })));
    expect(out.at(-1)).toEqual({
      kind: "result",
      status: "done",
      exit: 0,
      usage: { inputTokens: 1500, outputTokens: 300, cacheReadTokens: 50_000, cacheWriteTokens: 3000, costUsd: 0.15000000000000002 },
      durationMs: 192_000,
      startedAt: "2026-10-17T12:00:01.000Z",
      finishedAt: "2026-10-17T12:03:13.000Z",
      sessionId: "s1",
      finalMessage: "Fixed the build: a missing import.",
      error: null,
    });
  });

  it("maps statuses onto the KTD2 table: failed 1, aborted 130, still running 5", () => {
    const exit = (status: Turn["status"]) => lines(renderTurnJsonl({ ...done, status }, meta)).at(-1)!.exit;
    expect([exit("failed"), exit("aborted"), exit("running"), exit("queued")]).toEqual([1, 130, 5, 5]);
  });

  it("a legacy runtime turn with missing fields writes nulls, not an error", () => {
    const legacy = { id: TURN, status: "done" } as unknown as Turn;
    const out = lines(renderTurnJsonl(legacy, { devboxId: BOX, region: null }));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ kind: "header", region: null, prompt: null, createdAt: null, turnKind: null });
    expect(out[1]).toEqual({
      kind: "result",
      status: "done",
      exit: 0,
      usage: { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null },
      durationMs: null,
      startedAt: null,
      finishedAt: null,
      sessionId: null,
      finalMessage: null,
      error: null,
    });
    expect(renderTurnMarkdown(legacy, meta)).toContain("(none)");
  });

  it("Markdown carries the final message and a tool-call digest", () => {
    const md = renderTurnMarkdown(done, meta);
    expect(md).toContain(`# Turn ${TURN}`);
    expect(md).toContain("## Final message\n\nFixed the build: a missing import.");
    expect(md).toMatch(/## Tool calls\n\n1\. `Bash` .*npm test.* \(failed\)\n2\. `Edit` .*src\/a\.ts/);
    expect(md).toContain("| status | done |");
  });

  it("writes JSONL with mode 0600, creating missing parent directories", async () => {
    const path = join(await dir(), "a", "b", "turn.jsonl");
    const s = await writeTurnFile(path, done, meta);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(lines(await readFile(path, "utf8")).at(-1)).toMatchObject({ kind: "result", status: "done" });
    expect(s).toMatchObject({ path, devboxId: BOX, turnId: TURN, region: "us-east-1", status: "done", exit: 0 });
  });

  it("writes Markdown when the path ends in .md", async () => {
    const path = join(await dir(), "turn.md");
    await writeTurnFile(path, done, meta);
    expect(await readFile(path, "utf8")).toContain("## Final message");
  });

  it("refuses an existing file without force (usage error) and leaves it untouched; force replaces it", async () => {
    const path = join(await dir(), "turn.jsonl");
    await writeFile(path, "keep me\n");
    await expect(writeTurnFile(path, done, meta)).rejects.toBeInstanceOf(UsageError);
    expect(await readFile(path, "utf8")).toBe("keep me\n");
    await writeTurnFile(path, done, meta, { force: true });
    expect(await readFile(path, "utf8")).toContain('"kind":"result"');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("validates the devbox and turn ids before touching the filesystem", async () => {
    const d = await dir();
    await expect(writeTurnFile(join(d, "x.jsonl"), { ...done, id: "../../etc/passwd" }, meta)).rejects.toThrow(/turn id/);
    await expect(writeTurnFile(join(d, "x.jsonl"), done, { ...meta, devboxId: "../x" })).rejects.toThrow(/devbox id/);
  });

  it("summary line: status, exit, tokens, cost, duration and path", async () => {
    const path = join(await dir(), "turn.jsonl");
    const line = summaryLine(await writeTurnFile(path, done, meta));
    expect(line).toBe(`turn ${TURN} done exit=0 tokens=54.5k/300 cost=$0.1500 duration=3m out=${path}`);
    expect(line).not.toContain("\n");
  });
});
