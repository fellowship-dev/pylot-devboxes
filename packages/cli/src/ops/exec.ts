import { EXEC_CAPABILITY, EXEC_DEFAULT_TIMEOUT_SECONDS, parseRuntimeInfo, type ExecOutcome, type ExecRequest, type HarnessEvent, type Turn } from "@pylot-devboxes/core";
import { EXIT } from "../exit-codes.js";
import { shortId } from "../format.js";
import { RuntimeHttpError } from "../runtime-client.js";
import { UsageError, UserError, type EventSink, type OpsContext, type OpsEvent } from "./context.js";
import { ensureAwake, type AwakeOptions } from "./guard.js";
import { observeRuntime } from "./runtime-info.js";
import { streamTurn, type StreamTurnOptions, type TurnOutcome } from "./stream-turn.js";

/**
 * Operator exec (R5, KTD6): a command in the box as the agent user, with no
 * model involved. It shares the agent's uid, so its output is diagnostics,
 * never security or acceptance evidence.
 *
 * startExec returns the exec id at once (MCP); awaitExec streams it to its
 * end through the turn stream and maps the outcome onto KTD2: the command's
 * own exit code only when the exec completed, the table code otherwise.
 */

export interface ExecOptions {
  argv: string[];
  /** Repo path under /workspace. */
  cwd?: string;
  /** Default EXEC_DEFAULT_TIMEOUT_SECONDS. */
  timeoutSeconds?: number;
}

export interface ExecResult {
  devboxId: string;
  execId: string;
  /** How waiting ended: the exec's terminal status, or "unreachable"/"timeout" (still running at the wait's own timeout). */
  result: TurnOutcome["result"];
  /** The process exit code (KTD2): command_exit when result is done, else the table code (124 when the command timed out). */
  exit: number;
  /** The command's exit code; null unless it ran to completion. */
  command_exit: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  /** null when the exec's record could not be read. */
  durationMs: number | null;
  /** When it ended, from its record; absent when that could not be read. */
  finishedAt?: string;
  timedOut: boolean;
  /** Why the exec did not complete, when it did not. */
  error?: string;
}

/**
 * The runtime refused the exec (HTTP 400 or 409). The message is the
 * runtime's own text: remote, so MCP results carry it only under untrusted.
 */
export class RuntimeRefused extends UserError {
  constructor(
    message: string,
    readonly status: number,
    readonly path: string,
  ) {
    super(message);
  }
}

/** A refusal to run exec on this box: exit 2 (KTD4). */
function noExec(id: string, recipe: string | undefined, why: string): UsageError {
  return new UsageError(`devbox ${shortId(id)} ${why}, so it cannot run exec; rebuild the image with this pylot (pylot devbox build ${recipe ?? "<recipe>"}) and boot a new devbox`);
}

/** The runtime's {"error": ...} message from an HTTP error body, else the error's own message. */
function runtimeMessage(err: RuntimeHttpError): string {
  const body = err.message.replace(/^runtime [^:]+: HTTP \d+: ?/, "");
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // not JSON
  }
  return body || err.message;
}

/**
 * Start an exec behind the never-wake guard and the capability check; returns
 * its id without waiting. Exit 2 for a legacy runtime or one that shares the
 * agent's uid (no "exec" capability), recorded or asked once.
 */
export async function startExec(ctx: OpsContext, devboxId: string, opts: ExecOptions, awake: AwakeOptions = {}): Promise<{ devboxId: string; execId: string }> {
  const info = await ensureAwake(ctx, devboxId, awake);
  const rc = await ctx.client(devboxId, { info });
  let runtime = info.runtime;
  if (runtime === undefined) {
    const status = await rc.status();
    await observeRuntime(ctx, info, status);
    runtime = parseRuntimeInfo(status.runtime) ?? null;
  }
  if (!runtime) throw noExec(devboxId, info.recipe, "runs a runtime that predates exec");
  if (!runtime.capabilities.includes(EXEC_CAPABILITY)) throw noExec(devboxId, info.recipe, `runs a runtime (${runtime.version}) without exec, or one that shares the agent's uid`);
  const req: ExecRequest = { argv: opts.argv, ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}), timeoutSeconds: opts.timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_SECONDS };
  try {
    return { devboxId, execId: (await rc.exec(req)).turnId };
  } catch (err) {
    if (err instanceof RuntimeHttpError && err.status === 404) throw noExec(devboxId, info.recipe, "runs a runtime that predates exec");
    if (err instanceof RuntimeHttpError && (err.status === 400 || err.status === 409)) throw new RuntimeRefused(runtimeMessage(err), err.status, err.path);
    throw err;
  }
}

/** How an exec ended, from either its stream or its stored record. */
export interface ExecOutcomeInput {
  /** The exec's terminal status, or why waiting stopped first. */
  result: TurnOutcome["result"];
  /** The record's exec metadata, when it could be read. */
  exec?: ExecOutcome;
  /** Its events (streamed or stored), in order. */
  events: Iterable<HarnessEvent>;
}

export interface ExecExit {
  /** KTD2: command_exit when the exec completed, else the table code (124 when the command timed out). */
  exit: number;
  /** The command's own exit code; null unless it ran to completion. */
  command_exit: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** The runtime capped the output (a warning event, or the record says so). */
  truncated: boolean;
}

const TABLE: Record<TurnOutcome["result"], number> = { done: EXIT.DONE, failed: EXIT.FAILED, aborted: EXIT.ABORTED, timeout: EXIT.TIMEOUT, unreachable: EXIT.UNREACHABLE };

/**
 * The one exec-outcome mapping (KTD2) behind CLI `exec --json` and MCP
 * wait/turn: the command's exit code only when the exec completed, 124 when
 * it ran past its timeout, the table code otherwise.
 */
export function execOutcome(input: ExecOutcomeInput): ExecExit {
  const out = { stdout: "", stderr: "" };
  let cut = false;
  let doneExit: number | undefined;
  for (const e of input.events) {
    if (e.type === "tool_result" && (e.name === "stdout" || e.name === "stderr")) out[e.name] += e.output ?? "";
    else if (e.type === "warning") cut ||= /^exec output (truncated|pipes still open)/.test(e.message);
    else if (e.type === "done") doneExit = e.exitCode;
  }
  const completed = input.result === "done";
  const command_exit = completed ? (input.exec?.exitCode ?? doneExit ?? null) : null;
  const timedOut = input.result === "failed" && (input.exec?.timedOut ?? doneExit === EXIT.EXEC_TIMEOUT);
  const exit = completed ? (command_exit ?? EXIT.FAILED) : timedOut ? EXIT.EXEC_TIMEOUT : TABLE[input.result];
  return { exit, command_exit, timedOut, ...out, truncated: input.exec?.truncated ?? cut };
}

/** Stream a started exec to its end. Output events reach onEvent as they arrive. */
export async function awaitExec(ctx: OpsContext, devboxId: string, execId: string, onEvent: EventSink, opts: StreamTurnOptions = {}): Promise<ExecResult> {
  const events: HarnessEvent[] = [];
  const collect = (e: OpsEvent) => {
    if (e.type === "turn.event") events.push(e.event);
    onEvent(e);
  };
  const outcome = await streamTurn(ctx, devboxId, execId, collect, opts);
  let record: Turn | undefined;
  if (outcome.result !== "unreachable") {
    try {
      record = await (await ctx.client(devboxId)).turn(execId);
    } catch {
      // The stream already delivered the output; only the duration is lost.
    }
  }
  const r = execOutcome({ result: outcome.result, ...(record?.exec ? { exec: record.exec } : {}), events });
  return {
    devboxId,
    execId,
    result: outcome.result,
    exit: r.exit,
    command_exit: r.command_exit,
    stdout: r.stdout,
    stderr: r.stderr,
    truncated: r.truncated,
    durationMs: record?.exec?.durationMs ?? null,
    ...(record?.finishedAt ? { finishedAt: record.finishedAt } : {}),
    timedOut: r.timedOut,
    ...(outcome.error ? { error: outcome.error } : {}),
  };
}
