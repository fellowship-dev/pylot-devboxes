import { localOutputRedactor } from "@pylot-devboxes/core";
import { redactLocalEvent } from "./diagnosis.js";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { ABORTED_EXIT_CODE, EXEC_OUTPUT_MAX_BYTES, transitionTurn, type AbortReason, type HarnessEvent, type Turn, type TurnStatus } from "@pylot-devboxes/core";
import type { TurnListener, TurnUpdate } from "./turns.js";
import { silentLogger, type AgentUser, type Logger } from "./system.js";

/**
 * Operator exec (KTD6): deterministic commands in the box, outside the agent.
 *
 * A separate registry, not the TurnQueue: the queue runs one turn at a time,
 * so an exec there would wait for the agent. Records use the Turn shape with
 * kind "exec" so the turn routes read and stream them (see ExecRequest in
 * core), but an exec never counts toward the queue's busy, never touches the
 * harness session id, and never reaches turn telemetry. Its one audit line
 * carries the command's hash and length, never its arguments or output.
 *
 * Each exec gets its own process group, so a timeout, an abort or a lifecycle
 * stop kills everything it started. The group is killed when the exec ends
 * normally too: exec is for diagnostics, and a background child must not keep
 * running as the agent uid with the operator's env outside stopAll. Long-lived
 * processes belong in the agent's turn or the recipe's services.
 *
 * Output is complete: an exec ends only once both pipes have closed, or
 * EXEC_DRAIN_MS after the program exited when a background child still holds
 * them (the output is then marked truncated). The registry keeps the last
 * EXEC_MAX_RECORDS records, evicting the oldest finished ones.
 */

export const EXEC_TIMEOUT_EXIT_CODE = 124;
/** The image's PATH could not be used: the supervisor default. */
export const FALLBACK_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** After a group kill, how long a stopped exec may take to exit before the runtime stops waiting for it. */
const EXIT_DRAIN_MS = 250;
/** After the program exits, how long its pipes may stay open (a background child holding them) before the output is cut off. */
export const EXEC_DRAIN_MS = 2_000;
/** After the program exits, how long another process of its group may take to end by itself before it counts as left behind. */
const LEFT_BEHIND_MS = 200;
/** Exec records kept; the oldest finished ones are evicted beyond this. */
export const EXEC_MAX_RECORDS = 50;

/** PATH with only absolute entries, each once: no recipe `./node_modules/.bin` or empty (cwd) entry. */
export function sanitizedPath(path: string | undefined): string {
  const seen = new Set<string>();
  for (const entry of (path ?? "").split(":")) if (entry.startsWith("/")) seen.add(entry);
  return seen.size ? [...seen].join(":") : FALLBACK_PATH;
}

/** The command as a shell would read it, for the record's prompt and the audit hash. */
export function commandLine(argv: string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

export interface SpawnedExec {
  readonly pid?: number;
  onOutput(stream: "stdout" | "stderr", listener: (text: string) => void): void;
  /** Resolves once with the exit code, or the signal that ended it; code 127 when the program could not start. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>;
  /** Resolves once stdout and stderr have both closed (all output delivered). Absent: treated as closed at exit. */
  readonly closed?: Promise<void>;
  /** Names of the processes of the group that still run, without zombies. Absent or empty where the system does not tell. Never throws. */
  leftBehind?(): string[];
  /** Signal the whole process group. Never throws. */
  killGroup(signal: NodeJS.Signals): void;
}

export type ExecSpawner = (argv: string[], opts: { cwd: string; env: Record<string, string>; uid?: number; gid?: number }) => SpawnedExec;

/** Names of the running processes of a group, from Linux's /proc. A zombie has ended, although a signal still finds it. */
function groupMembers(group: number): string[] {
  try {
    return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
      try {
        // pid (name) state parent group ...; the name may hold spaces and parentheses.
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8"), end = stat.lastIndexOf(")");
        const [state, , pgrp] = stat.slice(end + 2).split(" ");
        if (Number(pgrp) !== group || state === "Z" || state === "X") return [];
        // The program as it was started: Node calls its own process "MainThread". Never an argument, which may be a secret.
        const program = readFileSync(`/proc/${pid}/cmdline`, "utf8").split(/[\0 ]/)[0]!.split("/").pop();
        return [(program || stat.slice(stat.indexOf("(") + 1, end)).replace(/[^\x20-\x7e]/g, "?").slice(0, 40)];
      } catch {
        return []; // It ended meanwhile.
      }
    });
  } catch {
    return [];
  }
}

/** child_process.spawn in a new process group (detached), no stdin, exactly the given env. */
export const nodeExecSpawner: ExecSpawner = (argv, opts) => {
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    ...(opts.uid === undefined ? {} : { uid: opts.uid }),
    ...(opts.gid === undefined ? {} : { gid: opts.gid }),
  });
  child.stdout!.setEncoding("utf8");
  child.stderr!.setEncoding("utf8");
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>((resolve) => {
    child.on("error", (err) => {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      resolve({ code: missing ? 127 : 126, signal: null, error: missing ? `${argv[0]}: not found` : `${argv[0]}: ${err.message}` });
    });
    // 'exit', not 'close': a background child holding the pipes must not keep the exec open; `closed` drains them.
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
  return {
    pid: child.pid,
    onOutput: (stream, listener) => void child[stream]!.on("data", listener),
    exited,
    closed,
    leftBehind: () => (child.pid === undefined ? [] : groupMembers(child.pid)),
    killGroup(signal) {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    },
  };
};

export interface ExecStart {
  argv: string[];
  redactions?: readonly string[];
  cwd: string;
  timeoutMs: number;
  env: Record<string, string>;
  user?: AgentUser;
}

export interface ExecRegistryOptions {
  spawner?: ExecSpawner;
  logger?: Logger;
  now?: () => Date;
  newId?: () => string;
  /** SIGTERM to SIGKILL on timeout or abort. Default 5 s. */
  killGraceMs?: number;
  outputMaxBytes?: number;
  /** After exit, how long to wait for the pipes to close. Default EXEC_DRAIN_MS. */
  drainMs?: number;
  /** Records kept. Default EXEC_MAX_RECORDS. */
  maxRecords?: number;
  /** Called when an exec ends. */
  onEnd?: () => void;
  /** Called with each record evicted from the registry. */
  onEvict?: (id: string) => void;
  /** Sees every exec's start, events and end (the devbox stream). */
  observe?: (turn: Turn, update: { kind: "start" } | TurnUpdate) => void;
}

interface Running {
  turn: Turn;
  proc: SpawnedExec;
  started: number;
  bytes: number;
  truncated: boolean;
  /** Why the runtime stopped it, if it did. */
  stop?: { status: TurnStatus; error: string; exitCode: number; timedOut?: boolean; abortReason?: AbortReason };
  timers: Array<ReturnType<typeof setTimeout>>;
  ended: Promise<void>;
  flushOutput: () => void;
}

export class ExecRegistry {
  private readonly records = new Map<string, Turn>();
  private readonly running = new Map<string, Running>();
  private readonly listeners = new Map<string, Set<TurnListener>>();
  private readonly spawner: ExecSpawner;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly opts: ExecRegistryOptions = {}) {
    this.spawner = opts.spawner ?? nodeExecSpawner;
    this.logger = opts.logger ?? silentLogger;
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? randomUUID;
  }

  get size(): number {
    return this.records.size;
  }

  /** Execs still running. */
  get active(): number {
    return this.running.size;
  }

  list(): Turn[] {
    return [...this.records.values()];
  }

  get(id: string): Turn | undefined {
    return this.records.get(id);
  }

  /** The process group leader's pid while the exec runs. */
  pid(id: string): number | undefined {
    return this.running.get(id)?.proc.pid;
  }

  subscribe(id: string, listener: TurnListener): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  start(req: ExecStart): Turn {
    const secrets = req.redactions ?? [];
    const at = this.now();
    const id = this.newId();
    const turn: Turn = { id, kind: "exec", prompt: `$ ${commandLine(redactLocalEvent(req.argv, secrets))}`, status: "running", createdAt: at.toISOString(), startedAt: at.toISOString(), events: [] };
    this.records.set(id, turn);
    this.opts.observe?.(turn, { kind: "start" });
    this.record(turn, { type: "tool_use", id, name: "exec", input: redactLocalEvent({ argv: req.argv, cwd: req.cwd, timeoutSeconds: req.timeoutMs / 1000 }, secrets) });
    const proc = this.spawner(req.argv, { cwd: req.cwd, env: req.env, ...(req.user ? { uid: req.user.uid, gid: req.user.gid } : {}) });
    let resolveEnded!: () => void;
    const flushers: Array<() => void> = [];
    const r: Running = { turn, proc, started: at.getTime(), bytes: 0, truncated: false, timers: [], flushOutput: () => { for (const flush of flushers) flush(); }, ended: new Promise((res) => (resolveEnded = res)) };
    this.running.set(id, r);
    this.evict();
    const max = this.opts.outputMaxBytes ?? EXEC_OUTPUT_MAX_BYTES;
    for (const stream of ["stdout", "stderr"] as const) {
      const safe = localOutputRedactor(() => secrets);
      const output = (text: string, flush = false) => {
        if (r.truncated || this.running.get(id) !== r) return;
        let chunk = safe(text, flush);
        const size = Buffer.byteLength(chunk);
        if (r.bytes + size > max) {
          chunk = Buffer.from(chunk).subarray(0, max - r.bytes).toString("utf8").replace(/�$/, "");
          r.truncated = true;
        }
        r.bytes += Buffer.byteLength(chunk);
        if (chunk) this.record(turn, { type: "tool_result", id, name: stream, output: chunk });
        if (r.truncated) this.record(turn, { type: "warning", message: `exec output truncated at ${max} bytes; the rest was dropped` });
      };
      proc.onOutput(stream, output);
      flushers.push(() => output("", true));
    }
    const limit = setTimeout(() => this.stop(r, { status: "failed", error: `exec timed out after ${req.timeoutMs / 1000}s; its process group was killed`, exitCode: EXEC_TIMEOUT_EXIT_CODE, timedOut: true }), req.timeoutMs);
    r.timers.push(limit);
    void proc.exited.then(async ({ code, signal, error }) => {
      if (error) this.record(turn, { type: "tool_result", id, name: "stderr", output: redactLocalEvent(`${error}\n`, secrets) });
      const exitCode = code ?? 128 + (signal ? (osConstants.signals[signal] ?? 0) : 0);
      if (!error && proc.closed && this.running.get(id) === r) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([proc.closed.then(() => true), new Promise<false>((res) => (timer = setTimeout(() => res(false), this.opts.drainMs ?? EXEC_DRAIN_MS)))]);
        clearTimeout(timer);
        if (!drained && this.running.get(id) === r && !r.truncated) {
          r.truncated = true;
          this.record(turn, { type: "warning", message: "exec output pipes still open after the program exited (a background process holds them); its process group was killed and later output was dropped" });
        } else if (drained && !r.stop && proc.leftBehind?.().length) {
          clearTimeout(limit); // The program has ended in time.
          // With its output redirected, a background process would otherwise vanish without a word.
          await new Promise((res) => setTimeout(res, LEFT_BEHIND_MS));
          const names = [...new Set(this.running.get(id) === r && !r.stop ? proc.leftBehind() : [])];
          if (names.length) {
            this.record(turn, { type: "warning", message: `the program exited while its background processes still ran, and they were killed: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}. Run a long command in the foreground, with a time limit that is long enough` });
          }
        }
      }
      this.finish(r, r.stop ?? { status: "done", error: "", exitCode });
      resolveEnded();
    });
    return turn;
  }

  /** Abort a running exec (group SIGTERM, then SIGKILL). Returns the record, or undefined if unknown. */
  abort(id: string, reason?: AbortReason): Turn | undefined {
    const r = this.running.get(id);
    if (r) this.stop(r, { status: "aborted", error: "aborted", exitCode: ABORTED_EXIT_CODE, ...(reason ? { abortReason: reason } : {}) });
    return this.records.get(id);
  }

  /**
   * Lifecycle stop: let running execs finish for up to graceMs, then SIGKILL
   * their groups and end them aborted without waiting for the processes.
   */
  async stopAll(graceMs: number, reason = "devbox stopping"): Promise<void> {
    const all = [...this.running.values()];
    if (!all.length) return;
    if (graceMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(all.map((r) => r.ended)), new Promise<void>((res) => (timer = setTimeout(res, graceMs)))]);
      clearTimeout(timer);
    }
    for (const r of this.running.values()) {
      r.proc.killGroup("SIGKILL");
      this.finish(r, { status: "aborted", error: `aborted: ${reason}`, exitCode: ABORTED_EXIT_CODE, ...(r.stop?.abortReason ? { abortReason: r.stop.abortReason } : {}) });
    }
  }

  private stop(r: Running, why: NonNullable<Running["stop"]>): void {
    if (r.stop || this.running.get(r.turn.id) !== r) return;
    r.stop = why;
    r.proc.killGroup("SIGTERM");
    r.timers.push(setTimeout(() => r.proc.killGroup("SIGKILL"), this.opts.killGraceMs ?? 5_000));
    // A process that ignores even SIGKILL (uninterruptible) must not hold the record open.
    r.timers.push(setTimeout(() => this.finish(r, why), (this.opts.killGraceMs ?? 5_000) + EXIT_DRAIN_MS));
  }

  /** Drops the oldest finished records beyond maxRecords; a running one is never evicted. */
  private evict(): void {
    const max = Math.max(1, this.opts.maxRecords ?? EXEC_MAX_RECORDS);
    if (this.records.size <= max) return;
    for (const id of this.records.keys()) {
      if (this.records.size <= max) break;
      if (this.running.has(id)) continue;
      this.records.delete(id);
      this.listeners.delete(id);
      try {
        this.opts.onEvict?.(id);
      } catch {
        // never affects the registry
      }
    }
  }

  private record(turn: Turn, event: HarnessEvent): void {
    turn.events.push(event);
    const index = turn.events.length - 1;
    for (const l of this.listeners.get(turn.id) ?? []) l({ kind: "event", event, index });
    this.opts.observe?.(turn, { kind: "event", event, index });
  }

  private finish(r: Running, how: NonNullable<Running["stop"]>): void {
    const { turn } = r;
    if (this.running.get(turn.id) !== r) return;
    r.flushOutput();
    this.running.delete(turn.id);
    for (const t of r.timers) clearTimeout(t);
    // Every finish, not only a stop: nothing an exec started outlives its record.
    r.proc.killGroup("SIGKILL");
    const finished = this.now();
    const durationMs = Math.max(0, finished.getTime() - r.started);
    this.record(turn, { type: "done", exitCode: how.exitCode });
    turn.status = transitionTurn(turn.status, how.status);
    turn.finishedAt = finished.toISOString();
    if (how.status !== "done") turn.error = how.error;
    // An exec is never queued. For a lifecycle stop, which no caller gave a reason for, `error` names the stop.
    if (how.status === "aborted") Object.assign(turn, { abortReason: how.abortReason ?? "unspecified", abortPhase: "running" } satisfies Partial<Turn>);
    turn.exec = { ...(how.status === "done" ? { exitCode: how.exitCode } : {}), ...(how.timedOut ? { timedOut: true } : {}), truncated: r.truncated, durationMs };
    for (const l of this.listeners.get(turn.id) ?? []) l({ kind: "end", turn });
    this.listeners.delete(turn.id);
    this.opts.observe?.(turn, { kind: "end", turn });
    const command = turn.prompt.slice(2);
    this.logger.info("exec", {
      execId: turn.id,
      commandSha256: createHash("sha256").update(command).digest("hex"),
      commandBytes: Buffer.byteLength(command),
      status: turn.status,
      exitCode: how.exitCode,
      durationMs,
    });
    try {
      this.opts.onEnd?.();
    } catch {
      // never affects the record
    }
  }
}
