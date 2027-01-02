import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";

/**
 * Whether the process that left a `sending-…` file (Files.sending in analytics.ts)
 * can still go on. Node.js has no file lock that ends with its process, so the
 * file says which process it is, and only evidence that this very process is gone
 * counts as gone. Whatever cannot be seen counts as still there.
 */

/** A process, so that another one that gets its number later is not taken for it. What could not be found out is absent. */
export interface Identity {
  /** A digest that names this machine or container. */
  machine?: string;
  /** One start of its system. */
  boot?: string;
  /** What its process number is valid in. Linux containers and sandboxes have their own; elsewhere it is "". */
  space?: string;
  /** When it started, in the system's own terms. It stays the same when the process is suspended or runs another program. */
  start?: string;
}

/** The longest that one question to macOS may take. Each also ends with the time its caller has left. */
const ASK_MS = 200;
/** What a command that waits for other processes keeps of its time for a last look at them. Linux answers from /proc at once. */
export const LAST_LOOK_MS = process.platform === "darwin" ? ASK_MS : 0;
/** The milliseconds a caller has left, as of now. No tool of the system is run without it. */
export type Left = () => number;

function text(read: () => string): string | undefined {
  try {
    return read().trim() || undefined;
  } catch {
    return undefined;
  }
}
/** The output of a macOS tool: the same in every language and time zone, and without the search path. Undefined without an answer in time, or any time. */
function ask(left: Left, tool: string, ...args: string[]): string | undefined {
  const timeout = Math.floor(Math.min(ASK_MS, left()));
  if (!(timeout >= 1)) return undefined; // 0 would be no limit.
  const r = spawnSync(tool, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] });
  return r.status === 0 ? text(() => r.stdout) : undefined;
}

/** When the process with that number started, and whether it is only waiting to be cleared away (a zombie runs nothing any more). */
export function look(pid: number, left: Left): { start?: string; ended: boolean } {
  let fields: string[] = [];
  if (process.platform === "linux") {
    // "pid (name) state ppid …": the name can hold anything, and the start is field 22.
    const stat = text(() => readFileSync(`/proc/${pid}/stat`, "latin1"));
    const rest = stat?.slice(stat.lastIndexOf(")") + 2).split(" ") ?? [];
    fields = [rest[0] ?? "", rest[19] ?? ""];
  } else if (process.platform === "darwin") {
    const [, state, start] = /^(\S+)\s+(.+)$/.exec(ask(left, "/bin/ps", "-o", "stat=", "-o", "lstart=", "-p", String(pid)) ?? "") ?? [];
    fields = [state ?? "", start ?? ""];
  }
  return { ...(fields[1] ? { start: fields[1] } : {}), ended: /^[ZXx]/.test(fields[0] ?? "") };
}

let self: Identity | undefined;
/** This process. It does not change, so what was found out is not asked again. */
export function identity(left: Left): Identity {
  if (self) return self;
  const linux = process.platform === "linux", mac = process.platform === "darwin";
  // Without its own id, a Linux machine cannot be told from another one with the same name.
  const id = linux ? text(() => readFileSync("/etc/machine-id", "utf8")) : "";
  const boot = linux ? text(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8")) : mac ? ask(left, "/usr/sbin/sysctl", "-n", "kern.bootsessionuuid") : undefined;
  const space = linux ? text(() => readlinkSync("/proc/self/ns/pid")) : "";
  const { start } = look(process.pid, left);
  const found: Identity = {
    ...(id !== undefined ? { machine: createHash("sha256").update(JSON.stringify([hostname(), id])).digest("hex").slice(0, 16) } : {}),
    ...(boot ? { boot } : {}),
    ...(space !== undefined ? { space } : {}),
    ...(start ? { start } : {}),
  };
  if (boot && start) self = found; // Else there may be more time for it the next time.
  return found;
}

/** What such a file holds while its process may send. */
export const mark = (left: Left): string => JSON.stringify({ v: 1, ...identity(left) });

/**
 * - `gone`: that process does not exist any more.
 * - `running`: it does.
 * - `unidentified`: one with its number does, and nothing says whether it is the same.
 * - `elsewhere`: it was on another machine or in another container, so it cannot be seen from here.
 */
export type Fate = "gone" | "running" | "unidentified" | "elsewhere";

function exists(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"; // One that may not be signalled is there.
  }
}

/** What became of the process `pid` that wrote `written`, as far as that can be found out in the time `left`. With `quick`, `running` only says that the number is in use. */
export function fateOf(pid: number, written: string, left: Left, quick = false): Fate {
  let then: Identity = {};
  // Versions before this file wrote only that: then there is nothing but the number.
  if (written !== "1") {
    const now = identity(left);
    try {
      const read = JSON.parse(written) as Identity & { v?: unknown };
      if (read?.v !== 1) return "elsewhere";
      then = read;
    } catch {
      return "elsewhere";
    }
    const sameBoot = then.boot !== undefined && then.boot === now.boot;
    if (!sameBoot && (then.machine === undefined || then.machine !== now.machine)) return "elsewhere";
    if (!sameBoot && then.boot !== undefined && now.boot !== undefined) return "gone"; // This machine was started again since.
    if (then.space === undefined || then.space !== now.space) return "elsewhere";
  }
  if (!exists(pid)) return "gone";
  if (quick) return "running";
  const { start, ended } = look(pid, left);
  if (ended) return "gone";
  if (start === undefined) return exists(pid) ? "unidentified" : "gone"; // It can have ended just now.
  return then.start === undefined ? "unidentified" : then.start === start ? "running" : "gone";
}
