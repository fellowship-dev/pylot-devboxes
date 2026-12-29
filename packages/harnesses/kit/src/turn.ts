import { ABORTED_EXIT_CODE, type HarnessEvent, type SpawnedProcess } from "@pylot-devboxes/core";
import { collectTail, jsonLines, type JsonObject } from "./jsonl.js";

/** Translates one CLI's JSONL messages into harness events. */
export interface StreamParser {
  push(message: JsonObject): HarnessEvent[];
  /** Closing events before `done`. */
  finish(outcome: { exitCode: number; stderrTail: string }): HarnessEvent[];
  /** Session id and final result for `done`. */
  readonly sessionId: string | undefined;
  readonly result: string | undefined;
}

const KILL_GRACE_MS = 5_000;

/**
 * Drive one process to completion, honouring `signal` by terminating the
 * child. Always ends with exactly one `done`; an aborted turn ends with
 * `exitCode` ABORTED_EXIT_CODE whatever the CLI exited with.
 */
export async function* streamTurn(cli: string, proc: SpawnedProcess, parser: StreamParser, signal: AbortSignal | undefined, filter?: (chunk: string, flush?: boolean) => Promise<string>): AsyncGenerator<HarnessEvent> {
  // Drain stderr concurrently so a chatty CLI never blocks on a full pipe.
  const stderrTail = collectTail(filter ? filterStderr(proc.stderr, filter) : proc.stderr);
  let aborted = false;
  let escalation: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    aborted = true;
    proc.kill("SIGTERM");
    escalation = setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
    escalation.unref?.();
  };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });

  let exited = false;
  try {
    for await (const message of jsonLines(proc.stdout)) {
      if (aborted) continue;
      yield* parser.push(message);
    }
    let exitCode = await proc.exit;
    exited = true;
    if (aborted) {
      yield { type: "error", message: `${cli} turn aborted` };
      exitCode = ABORTED_EXIT_CODE;
    } else {
      yield* parser.finish({ exitCode, stderrTail: await stderrTail });
    }
    yield { type: "done", exitCode, sessionId: parser.sessionId, result: parser.result };
  } finally {
    // A consumer that stops iterating early must not leave the CLI running.
    if (!exited) {
      proc.kill("SIGTERM");
      // Never release native auth custody while its writer is still alive.
      await proc.exit;
    }
    signal?.removeEventListener("abort", onAbort);
    if (escalation) clearTimeout(escalation);
  }
}

async function* filterStderr(chunks: AsyncIterable<string>, filter: (chunk: string, flush?: boolean) => Promise<string>) {
  for await (const chunk of chunks) yield await filter(chunk);
  yield await filter("", true);
}

export function failureMessage(cli: string, exitCode: number, stderrTail: string): string {
  return `${cli} exited with code ${exitCode}${tailSuffix(stderrTail)}`;
}

/** ": <last 2000 chars of stderr>", or "" when stderr was empty. */
export function tailSuffix(stderrTail: string): string {
  const tail = stderrTail.trim().slice(-2000);
  return tail ? `: ${tail}` : "";
}

/** `${baseUrl}${path}` without a doubled slash. */
export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

/** Copy of `env` without the named variables. */
export function without(env: Record<string, string>, names: readonly string[]): Record<string, string> {
  const out = { ...env };
  for (const name of names) delete out[name];
  return out;
}
