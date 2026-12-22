import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDevboxId, isTurnId, type HarnessEvent, type Turn, type TurnStatus } from "@pylot-devboxes/core";
import { EXIT } from "./exit-codes.js";
import { duration } from "./format.js";
import { UsageError } from "./ops/context.js";
import { compactNumber } from "./usage.js";

/**
 * Turn files (R2): the complete stored turn written locally, so a caller
 * reads one summary line instead of every event. Built from the stored turn
 * (GET /v1/turns/:id), never from what a stream happened to deliver.
 *
 * JSONL (default), one object per line, told apart by `kind`:
 *   {"kind":"header","schema":1,"devbox","turn","region","turnKind","prompt","createdAt"}
 *   {"kind":"event","seq":n,"event":<HarnessEvent>}       every stored event, in order
 *   {"kind":"result","status","exit","usage",...}          always last
 * Markdown when the path ends in `.md`. A field the runtime did not report
 * is null. The CLI and the MCP server (KTD15) share this writer.
 */
export const TURN_FILE_SCHEMA = 1;

export interface TurnFileMeta {
  devboxId: string;
  region: string | null;
}

export interface TurnUsage {
  /** Uncached input tokens, summed over the turn's usage events. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  /** null when the harness reports none (Codex). */
  costUsd: number | null;
}

export interface TurnFileResult {
  status: TurnStatus | null;
  /** KTD2: done 0, failed 1, aborted 130, still queued or running 5. */
  exit: number | null;
  usage: TurnUsage;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  sessionId: string | null;
  finalMessage: string | null;
  error: string | null;
}

export interface TurnFileSummary extends TurnFileResult {
  devboxId: string;
  turnId: string;
  region: string | null;
  /** Absolute path of the written file. */
  path: string;
}

const USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const;

function exitFor(status: TurnStatus | undefined): number | null {
  switch (status) {
    case "done":
      return EXIT.DONE;
    case "failed":
      return EXIT.FAILED;
    case "aborted":
      return EXIT.ABORTED;
    case "queued":
    case "running":
      return EXIT.TIMEOUT;
    default:
      return null;
  }
}

function events(turn: Partial<Turn>): HarnessEvent[] {
  return Array.isArray(turn.events) ? turn.events : [];
}

export function turnResult(turn: Partial<Turn>): TurnFileResult {
  const usage: TurnUsage = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null };
  let doneResult: string | undefined;
  for (const e of events(turn)) {
    if (e.type === "done" && e.result) doneResult = e.result;
    if (e.type !== "usage") continue;
    for (const k of USAGE_KEYS) {
      const v = e[k];
      if (typeof v === "number" && Number.isFinite(v)) usage[k] = (usage[k] ?? 0) + v;
    }
  }
  const started = turn.startedAt ? Date.parse(turn.startedAt) : NaN;
  const finished = turn.finishedAt ? Date.parse(turn.finishedAt) : NaN;
  return {
    status: turn.status ?? null,
    exit: exitFor(turn.status),
    usage,
    durationMs: Number.isFinite(started) && Number.isFinite(finished) ? Math.max(0, finished - started) : null,
    startedAt: turn.startedAt ?? null,
    finishedAt: turn.finishedAt ?? null,
    sessionId: turn.sessionId ?? null,
    finalMessage: turn.result ?? doneResult ?? null,
    error: turn.error ?? null,
  };
}

export function renderTurnJsonl(turn: Partial<Turn>, meta: TurnFileMeta): string {
  const header = {
    kind: "header",
    schema: TURN_FILE_SCHEMA,
    devbox: meta.devboxId,
    turn: turn.id ?? null,
    region: meta.region,
    turnKind: turn.kind ?? null,
    prompt: turn.prompt ?? null,
    createdAt: turn.createdAt ?? null,
  };
  const out = [JSON.stringify(header)];
  events(turn).forEach((event, seq) => out.push(JSON.stringify({ kind: "event", seq, event })));
  out.push(JSON.stringify({ kind: "result", ...turnResult(turn) }));
  return out.join("\n") + "\n";
}

const cell = (v: unknown) => (v === null || v === undefined ? "-" : String(v).replace(/\|/g, "\\|").replace(/\s+/g, " "));
const inline = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ").replace(/`/g, "'").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
};

/** One line per tool call; "(failed)" when its result was an error. */
function toolDigest(evs: HarnessEvent[]): string[] {
  const out: string[] = [];
  const pending: { line: number; id?: string }[] = [];
  for (const e of evs) {
    if (e.type === "tool_use") {
      const input = e.input === undefined ? "" : ` \`${inline(typeof e.input === "string" ? e.input : JSON.stringify(e.input), 120)}\``;
      pending.push({ line: out.length, ...(e.id ? { id: e.id } : {}) });
      out.push(`${out.length + 1}. \`${inline(e.name, 60)}\`${input}`);
    } else if (e.type === "tool_result") {
      const i = e.id ? pending.findIndex((p) => p.id === e.id) : 0;
      const call = i >= 0 ? pending.splice(i, 1)[0] : undefined;
      if (call && e.isError) out[call.line] += " (failed)";
    }
  }
  return out;
}

function tokens(u: TurnUsage): string {
  const anyIn = u.inputTokens !== null || u.cacheReadTokens !== null || u.cacheWriteTokens !== null;
  if (!anyIn && u.outputTokens === null) return "-";
  const input = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  return `${anyIn ? compactNumber(input) : "-"}/${u.outputTokens === null ? "-" : compactNumber(u.outputTokens)}`;
}

const cost = (u: TurnUsage) => (u.costUsd === null ? "-" : `$${u.costUsd.toFixed(4)}`);
const took = (ms: number | null) => (ms === null ? "-" : duration(ms / 1000));

export function renderTurnMarkdown(turn: Partial<Turn>, meta: TurnFileMeta): string {
  const r = turnResult(turn);
  const evs = events(turn);
  const rows: [string, unknown][] = [
    ["devbox", meta.devboxId],
    ["region", meta.region],
    ["status", r.status],
    ["exit", r.exit],
    ["tokens in/out", tokens(r.usage)],
    ["cost", cost(r.usage)],
    ["duration", took(r.durationMs)],
    ["created", turn.createdAt],
    ["started", r.startedAt],
    ["finished", r.finishedAt],
    ["session", r.sessionId],
  ];
  const tools = toolDigest(evs);
  const errors = [...evs.flatMap((e) => (e.type === "error" ? [e.message] : [])), ...(r.error ? [r.error] : [])];
  const fence = (s: string) => "````text\n" + s.replace(/\n?$/, "\n") + "````";
  return [
    `# Turn ${turn.id ?? "(unknown)"}`,
    "",
    "| field | value |",
    "|---|---|",
    ...rows.map(([k, v]) => `| ${k} | ${cell(v)} |`),
    "",
    "## Prompt",
    "",
    turn.prompt != null ? fence(turn.prompt) : "(none)",
    "",
    "## Final message",
    "",
    r.finalMessage ?? "(none)",
    "",
    "## Tool calls",
    "",
    ...(tools.length ? tools : ["(none)"]),
    "",
    ...(errors.length ? ["## Errors", "", ...errors.map((m) => `- ${inline(m, 500)}`), ""] : []),
  ].join("\n");
}

/** Usage error (exit 2) when path exists and force is not set; checked before any remote call. */
export function refuseExisting(path: string, force: boolean | undefined): void {
  if (!force && existsSync(path)) throw exists(path);
}

function exists(path: string): UsageError {
  return new UsageError(`${path} already exists; pass --force to replace it`);
}

/**
 * Write the turn to path (Markdown for `.md`, else JSONL): ids checked against
 * their formats first, parents created, a 0600 temp file renamed into place.
 * Without force an existing file is a usage error and stays untouched; the
 * no-clobber publish is a hard link, so a file created meanwhile is not replaced.
 */
export async function writeTurnFile(path: string, turn: Partial<Turn>, meta: TurnFileMeta, opts: { force?: boolean } = {}): Promise<TurnFileSummary> {
  if (!isDevboxId(meta.devboxId)) throw new UsageError(`refusing to write a turn file: "${meta.devboxId}" is not a devbox id`);
  if (typeof turn.id !== "string" || !isTurnId(turn.id)) throw new UsageError(`refusing to write a turn file: "${String(turn.id)}" is not a turn id`);
  const abs = resolve(path);
  refuseExisting(abs, opts.force);
  const content = abs.endsWith(".md") ? renderTurnMarkdown(turn, meta) : renderTurnJsonl(turn, meta);
  await mkdir(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${basename(abs)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fh = await open(tmp, "wx", 0o600);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    if (opts.force) await rename(tmp, abs);
    else {
      await link(tmp, abs);
      await unlink(tmp);
    }
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw exists(abs);
    throw err;
  }
  return { devboxId: meta.devboxId, turnId: turn.id, region: meta.region, path: abs, ...turnResult(turn) };
}

/** The one line printed after a turn file is written; KTD15 reuses it as the MCP text result. */
export function summaryLine(s: TurnFileSummary): string {
  return `turn ${s.turnId} ${s.status ?? "unknown"} exit=${s.exit ?? "-"} tokens=${tokens(s.usage)} cost=${cost(s.usage)} duration=${took(s.durationMs)} out=${s.path}`;
}
