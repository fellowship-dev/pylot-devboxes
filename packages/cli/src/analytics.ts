import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { Resolver } from "node:dns";
import { chmodSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync, writeSync, type BigIntStats } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ANALYTICS_DISCLOSURE,
  ANALYTICS_FAIL_STAGES,
  ANALYTICS_INSTALLS,
  ANALYTICS_ROW_DAYS,
  ANALYTICS_STARTS,
  ANALYTICS_UNUSED_ID_DAYS,
  ANALYTICS_USEFUL_ID_DAYS,
  AnalyticsDaySchema,
  analyticsBody,
  analyticsId,
  consentFor,
  evaluateAnalyticsConsent,
  type AnalyticsConsent,
  type AnalyticsConsentState,
  type AnalyticsDay,
  type AnalyticsDisclosure,
  type AnalyticsFailStage,
  type AnalyticsInstall,
  type AnalyticsRoute,
  type AnalyticsStart,
  type AnalyticsSurface,
} from "@pylot-devboxes/core";
import { fateOf, LAST_LOOK_MS, mark, type Fate, type Left } from "./analytics-sender.js";
import { UsageError, UserError } from "./ops/context.js";
import { defaultStateDir } from "./state-dir.js";

/**
 * Opt-in counts, CLI side (openwiki/reference/usage-counts.md). Everything is
 * in ~/.local/state/pylot-devboxes/analytics of the operating system account,
 * which no environment variable moves and no symbolic link may redirect. `enroll`
 * alone turns counting on, and needs a person at a terminal. Without it the only
 * file ever written is a deletion code that a person passed to `delete`. Every
 * other path returns without touching the disk. The Cloudflare client loads this module too, so it imports little.
 */

type Env = Record<string, string | undefined>;

const DAY_MS = 86_400_000;
/**
 * All the time counting may take from a command: recording, the wait for the
 * lock, the name lookup and the request. 1.5 s is promised; the rest is for a timer that fires late.
 */
const TIME_LIMIT_MS = 1_400;
/** How long `delete` waits for the answer to one request, and for those to all of them together. */
export const DELETE_ONE_MS = 10_000;
export const DELETE_ALL_MS = 30_000;
/** A lock older than this was left by a process that died: holders keep it for milliseconds. */
const STALE_LOCK_MS = 5_000;
/** The longest a send waits for the lock, within its time limit. Recording never waits. */
const LOCK_WAIT_MS = 250;
/**
 * All the time that `enable`, `disable`, `reset` and `delete` may take on this machine, by one clock for all
 * steps (Files.begin): the lock, other processes that are about to send, and their own writes. What a person
 * or a receiver takes to answer is not part of it. LOCAL_MS is promised and never exceeded by a command that
 * says it is done. WAIT_MS is when the waiting ends, which leaves the rest for what follows. It is longer than
 * any process may take to make a request (TIME_LIMIT_MS).
 */
export const LOCAL_MS = 2_000;
const WAIT_MS = 1_900;
/**
 * How soon an `enable` has to have its key (Files.answer) after the last moment at which the code was not typed yet
 * (typedAt). From then on a `disable` or `delete` finds it. One that was started after the code was typed cannot be done
 * before that: its program takes longer to start.
 */
const ANSWER_MS = 250;
/** How often an `enable` looks whether the code was typed. Two looks have to fit into ANSWER_MS with time to spare. */
const LOOK_MS = 25;
/** How far the clock of a devbox may be ahead of this machine's. */
const AHEAD_MS = 2 * 60_000;
const MAX_STARTED = 256;
const MAX_COUNTED = 2_048;

const utcDay = (now: Date) => now.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => utcDay(new Date(Date.parse(day) + n * DAY_MS));

// ---- what is in force --------------------------------------------------------

/**
 * The published disclosure, or the one of a test receiver on this machine named
 * by PYLOT_ANALYTICS_ENDPOINT. Another endpoint is another recipient, so it never
 * matches a consent given for the published one, nor the other way round. An
 * override that is refused (endpointProblem) is never shown as anyone's address.
 */
export function disclosureFor(env: Env): AnalyticsDisclosure {
  const endpoint = env.PYLOT_ANALYTICS_ENDPOINT;
  if (!endpoint || endpointProblem(endpoint)) return ANALYTICS_DISCLOSURE;
  return {
    ...ANALYTICS_DISCLOSURE,
    recipient: "local test receiver, not Fellowship",
    infrastructure: "this machine",
    endpoint,
    retention: "up to whoever runs the test receiver",
    network: "the request stays on this machine unless the test receiver passes it on",
  };
}

/**
 * Why PYLOT_ANALYTICS_ENDPOINT cannot be used. It takes an origin on this
 * machine followed by /v1/day, and no other spelling of it: what is accepted,
 * what gets the summaries and what is asked to delete are then one address. The
 * published receiver is the built-in default and cannot be named here.
 */
export function endpointProblem(endpoint: string): string | undefined {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "is not a URL";
  }
  if (!["http:", "https:"].includes(u.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return "is not on this machine: PYLOT_ANALYTICS_ENDPOINT takes loopback addresses only";
  if (u.username || u.password) return "has credentials in it";
  if (u.search || u.hash) return "has a query or fragment";
  return endpoint === `${u.origin}/v1/day` ? undefined : "must be written as the receiver's origin followed by /v1/day, such as http://127.0.0.1:8787/v1/day";
}

/** Where the receiver behind `endpoint` takes deletions. */
function deletionAddress(endpoint: string): string {
  const u = new URL(endpoint);
  u.pathname = "/v1/delete";
  return u.href;
}

const CI_VARIABLES = ["CI", "CONTINUOUS_INTEGRATION", "BUILD_NUMBER", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI", "JENKINS_URL", "TEAMCITY_VERSION", "TF_BUILD", "CODEBUILD_BUILD_ID"];
const AGENT_VARIABLES = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED", "CODEX_THREAD_ID", "CODEX_CI", "CURSOR_AGENT", "GEMINI_CLI", "OPENCODE", "AUGMENT_AGENT", "CLINE_ACTIVE", "GOOSE_TERMINAL", "AMP_CURRENT_THREAD_ID", "COPILOT_AGENT_SESSION_ID", "AI_AGENT", "AGENT"];

/** Why this process may not record a consent; undefined when a person seems to be at a terminal. */
export function enrollmentRefusal(env: Env, io: { stdinIsTTY: boolean; stdoutIsTTY: boolean }): string | undefined {
  if (!io.stdinIsTTY || !io.stdoutIsTTY) return "it needs a person at an interactive terminal: standard input and output must both be a terminal";
  const set = (name: string) => !["", "0", "false"].includes((env[name] ?? "").toLowerCase());
  const ci = CI_VARIABLES.find(set);
  if (ci) return `it is refused in CI (${ci} is set)`;
  const agent = AGENT_VARIABLES.find(set);
  if (agent) return `it is refused in a coding agent's environment (${agent} is set): a person has to decide this`;
  return undefined;
}

// ---- local state ---------------------------------------------------------------

/** A deletion code and the receiver that has its rows. */
interface Code {
  secret: string;
  endpoint: string;
}

/** A stage, when it last failed today and when it last succeeded, in ms. 0 is not yet. */
type StageTimes = [stage: AnalyticsFailStage, failed: number, passed: number];

/** An earlier identifier's code, kept until its last row has expired, so that `delete` still covers it. */
interface Retired extends Code {
  /** The last UTC day to keep it. */
  until: string;
}

type Surface = Exclude<AnalyticsSurface, "both">;

interface State {
  v: 1;
  consent: AnalyticsConsent;
  /** Ties `consent` to this home, this user and this enable or reset (Files.sealOf). */
  seal: string;
  /** Which key file this enable or reset has (Files.keyFile). */
  key: string;
  secret: string;
  start: AnalyticsStart;
  /** UTC day the secret was created. */
  created: string;
  /** The first UTC day with a useful command, turn or artifact under this secret. */
  usefulDay?: string;
  /** Undefined until a Pylot profile exists to judge it by. */
  install?: AnalyticsInstall;
  today?: AnalyticsDay;
  /** Today's stages with a failure or a success, the last one to fail at the end (settle). */
  stages: StageTimes[];
  /** Today's successful MCP operations. */
  ops: number;
  /** Digests of turns, commands and boots started here whose end was not seen yet, what started each, and a moment before its request was sent (Standing). */
  started: [string, Surface, string][];
  /**
   * Digests of the ends and MCP operations that were counted, and the day each
   * was. They outlive the day and the identifier, so that a replay is not counted
   * again while it is listed. For a useful day that does not depend on this list (Reached.endedAt).
   */
  counted: [string, string][];
  /** The last day a summary was sent under this secret. */
  sentDay?: string;
  /** When the identifier was last reset by hand. A turn or command that ended before belongs to the one before. */
  resetAt?: string;
  firstCreateAt?: string;
  /** There was a useful result, so the time to the first one is settled: measured then, or never. */
  ttfuDone?: boolean;
  previous: Retired[];
}

const SECRET = /^[0-9a-f]{64}$/;
const KEY = /^[0-9a-f]{16}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const newSecret = () => randomBytes(32).toString("hex");

const isCode = (c: Code | undefined): c is Code => SECRET.test(c?.secret ?? "") && typeof c?.endpoint === "string";
const isRetired = (x: unknown): x is Retired[] => Array.isArray(x) && x.every((p) => isCode(p) && DAY.test((p as Retired).until));
/** Each code once per receiver. */
const distinct = (codes: Code[]): Code[] => [...new Map(codes.map(({ secret, endpoint }) => [`${secret} ${endpoint}`, { secret, endpoint }])).values()];

function isState(x: unknown): x is State {
  const s = x as State;
  const c = s?.consent;
  return (
    s?.v === 1 &&
    typeof c?.schemaVersion === "number" && !Number.isNaN(Date.parse(c.consentedAt)) &&
    [c.recipient, c.endpoint, c.binding, s.seal].every((t) => typeof t === "string") &&
    SECRET.test(s.secret) &&
    KEY.test(s.key) &&
    (ANALYTICS_STARTS as readonly string[]).includes(s.start) &&
    DAY.test(s.created) &&
    (s.install === undefined || (ANALYTICS_INSTALLS as readonly string[]).includes(s.install)) &&
    Array.isArray(s.stages) && s.stages.every((t) => Array.isArray(t) && (ANALYTICS_FAIL_STAGES as readonly string[]).includes(t[0]) && Number.isFinite(t[1]) && Number.isFinite(t[2])) &&
    Number.isSafeInteger(s.ops) &&
    Array.isArray(s.started) && s.started.every((p) => Array.isArray(p) && typeof p[0] === "string" && ["cli", "mcp"].includes(p[1]) && !Number.isNaN(Date.parse(p[2]))) &&
    Array.isArray(s.counted) && s.counted.every((p) => Array.isArray(p) && p.length === 2 && p.every((t) => typeof t === "string")) &&
    (s.sentDay === undefined || DAY.test(s.sentDay)) &&
    (s.resetAt === undefined || !Number.isNaN(Date.parse(s.resetAt))) &&
    (s.firstCreateAt === undefined || !Number.isNaN(Date.parse(s.firstCreateAt))) &&
    (s.usefulDay === undefined || DAY.test(s.usefulDay)) &&
    isRetired(s.previous)
  );
}

/** A moment, by both clocks: one may stand still while the machine sleeps, and the other can be set. */
export interface Moment {
  ran: number;
  wall: number;
}
export const moment = (): Moment => ({ ran: performance.now(), wall: Date.now() });
/** How long ago that was, by the clock that says longer. */
const since = (m: Moment): number => Math.max(performance.now() - m.ran, Date.now() - m.wall);

/**
 * The line a person types, and a moment before which it was not typed. When a line is read says nothing about that: it
 * waits in the terminal for as long as this process is suspended, or too slow to get to it. So while it waits, this
 * process looks again and again. Node.js reads what is there between a timer and the `setImmediate` that the timer asked
 * for. If that runs and there was no line, none was typed before the timer. The look before the last one counts, because
 * on some systems another thread reads the terminal and may be a little behind. A process that does not get to look, for
 * whatever reason, keeps an old moment, and `answer` then refuses the line. `shown` is from before the code was shown.
 */
async function typedAt(shown: Moment, read: () => Promise<string | undefined>): Promise<{ line: string | undefined; untyped: Moment }> {
  let [untyped, last] = [shown, shown];
  const looks = setInterval(() => {
    const now = moment();
    setImmediate(() => {
      untyped = last;
      last = now;
    });
  }, LOOK_MS);
  try {
    const line = await read();
    return { line, untyped };
  } finally {
    clearInterval(looks);
  }
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Where the state is, below an account's home directory. */
const PLACE = [".local", "state", "pylot-devboxes", "analytics"];
const uid = () => process.getuid?.() ?? -1;
const mine = (info: { uid: number | bigint }) => !process.getuid || Number(info.uid) === uid();

/** The file of a process that is about to make a request (Files.sending), with its process id. */
const SENDER = /^sending-(\d+)-[0-9a-f]{16}$/;
/** Says that the receiver has deleted this identifier (Files.refuse). */
const REFUSED = /^deleted-[0-9a-f]{32}$/;
/** The key of an enable or reset (Files.keyFile). */
const KEY_FILE = /^enrollment\.key-[0-9a-f]{16}$/;
/** What `write` makes before it gives a file its name. */
const UNFINISHED = /\.[0-9a-f]{12}\.tmp$/;
/** Those of this process. It does not wait for itself: whatever it does next looks at the consent again first. */
const own = new Set<string>();

/** A process that may still send a summary of before a change, or something that keeps this command from seeing whether one can. */
export interface Lingering {
  /** Its `sending-…` file, which stays as long as that is so, or what is in the way. */
  file: string;
  /** Absent if only `file` is known. */
  pid?: number;
  why: Exclude<Fate, "gone"> | "hidden";
}

interface Sender {
  file: string;
  pid: number;
  fd: number;
}

/**
 * The analytics directory. Only `enroll` creates it, and `revoke` for a code it
 * was given. Every use first walks from the home directory down and stops at a
 * link or at anything of another user.
 */
class Files {
  private readonly home: string;
  readonly dir: string;
  /** What the last look at the senders could not rule out (settled). */
  lingering: Lingering[] = [];
  /** How long this command took here, in ms, if that was longer than LOCAL_MS. */
  late: number | undefined;
  /** When this command stops waiting, by performance.now(). */
  private until = 0;
  /** Identifiers that this process was told are deleted. */
  private readonly refused = new Set<string>();

  constructor(home: string) {
    try {
      this.home = realpathSync(home);
    } catch {
      this.home = home; // Not there: then nothing below it is either.
    }
    this.dir = analyticsDir(this.home);
  }
  private get file() {
    return join(this.dir, "state.json");
  }
  /**
   * The key of one enable or reset: random, in a file with a random name of its own, so that no two of them are the same,
   * whatever the clock says. The state file has the name and never the key, so a copy of that file alone is worth nothing.
   *
   * Without its key a consent is none, and no key is ever made again. That is what makes turning off final, without a lock:
   * `off` removes every key there is. Whatever was under way then, with the lock or waiting for it, has lost its own and can
   * only store a state that names a key that is gone. This holds because each makes its key first. An `enable` makes it as
   * soon as the code is typed. A `reset` makes it before it looks at the consent, so one that is too late for `off` to see
   * its new key finds the old one gone.
   */
  private keyFile(name: string) {
    return join(this.dir, `enrollment.key-${name}`);
  }
  /** Makes a key. Undefined when the directory is not there any more. */
  private claim(): string | undefined {
    const name = randomBytes(8).toString("hex");
    try {
      writeFileSync(this.keyFile(name), newSecret(), { mode: 0o600, flag: "wx" });
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }
  private has(key: string): boolean {
    return existsSync(this.keyFile(key));
  }
  private forget(key: unknown): void {
    if (typeof key === "string" && KEY.test(key)) rmSync(this.keyFile(key), { force: true });
  }
  /** Turns counting off for everything that runs now: no consent, and none that is about to be stored, has a key afterwards. */
  private off(): void {
    for (let keys: string[]; (keys = this.names(KEY_FILE)).length; ) for (const name of keys) rmSync(join(this.dir, name), { force: true });
  }
  /** The files here with such a name. */
  private names(like: RegExp): string[] {
    try {
      return readdirSync(this.dir).filter((name) => like.test(name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }
  /** Codes whose deletion the receiver has not confirmed. Only a 204, or a `disable` that prints them, removes one. */
  private get deleting() {
    return join(this.dir, "deleting.json");
  }
  private get lock() {
    return join(this.dir, "lock");
  }

  private make(at: string): void {
    try {
      mkdirSync(at, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; // Another process made it at this moment.
    }
  }
  /** Whether the directory is there, or what is in the way to it. `make` creates what is missing. */
  private walk(make = false): { there: boolean; problem?: string } {
    let at = this.home;
    for (const name of PLACE) {
      at = join(at, name);
      try {
        if (make && !lstatSync(at, { throwIfNoEntry: false })) this.make(at);
        const info = lstatSync(at);
        const problem = info.isSymbolicLink() ? "is a symbolic link" : !info.isDirectory() ? "is not a directory" : mine(info) ? undefined : "belongs to another user";
        if (problem) return { there: false, problem: `${at} ${problem}` };
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? { there: false } : { there: false, problem: `${at} cannot be used` };
      }
    }
    return { there: true };
  }
  /** Why nothing can be kept here. */
  get problem(): string | undefined {
    return this.walk().problem;
  }

  present(): boolean {
    return this.walk().there && existsSync(this.file);
  }

  /** A regular file of this user, opened without following a link. Consent and key also have to be private; a deletion code is worth keeping anyway. */
  private open(file: string, privately: boolean): { text: string; info: BigIntStats } | undefined {
    let fd: number | undefined;
    try {
      if (!lstatSync(file).isFile()) return undefined; // Opening a pipe would wait.
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || !mine(info) || (privately && process.platform !== "win32" && (Number(info.mode) & 0o777) !== 0o600)) return undefined;
      return { text: readFileSync(fd, "utf8"), info };
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  private json(file: string, privately: boolean): unknown {
    try {
      return JSON.parse(this.open(file, privately)!.text);
    } catch {
      return undefined;
    }
  }

  /**
   * The seal of a consent given here: a MAC under the key of this enable or reset over the
   * consent, the home directory, the user, and the key file itself (its inode
   * and creation time). A copy in another home, of another user, or of a whole
   * directory that was since removed has another seal and reads as off.
   */
  private sealOf(c: AnalyticsConsent, name: string): string | undefined {
    const key = this.open(this.keyFile(name), true);
    if (!key || !SECRET.test(key.text)) return undefined;
    return createHmac("sha256", key.text)
      .update(JSON.stringify([this.home, uid(), String(key.info.ino), String(key.info.birthtimeNs), c.schemaVersion, c.consentedAt, c.recipient, c.endpoint, c.binding]))
      .digest("hex");
  }

  /** The state, only if its consent was given here and the receiver has not deleted its identifier. The one place a consent is read. */
  read(): State | undefined {
    const s = this.sealed();
    return s && this.isRefused(analyticsId(s.secret)) ? undefined : s;
  }
  /** The state, only if its consent was given here. */
  private sealed(): State | undefined {
    if (!this.walk().there) return undefined;
    const s = this.json(this.file, true);
    if (!isState(s) || s.seal !== this.sealOf(s.consent, s.key)) return undefined;
    // A day in another format is dropped; the secret still has to be there for `delete`.
    return s.today === undefined || AnalyticsDaySchema.safeParse(s.today).success ? s : { ...s, today: undefined };
  }

  private refusal(id: string) {
    return join(this.dir, `deleted-${id}`);
  }
  private isRefused(id: string): boolean {
    if (this.refused.has(id)) return true;
    try {
      return lstatSync(this.refusal(id), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  }
  /** Whether the identifier of the state that is still here was deleted by the receiver. */
  get deleted(): boolean {
    const s = this.sealed();
    return s !== undefined && this.isRefused(analyticsId(s.secret));
  }
  /**
   * The receiver says that `id` was deleted. From here on no process reads a consent for it (read), whoever has the lock
   * and whatever becomes of the clean-up (revokeDeleted). This is an empty file with a name of its own beside the state,
   * so it can neither damage the state nor turn another identifier off, and it goes with the directory. Never throws.
   */
  refuse(id: string): void {
    this.refused.add(id); // This process, even if nothing can be written.
    const inUse = () => {
      const s = this.sealed();
      return s !== undefined && analyticsId(s.secret) === id;
    };
    try {
      if (!inUse()) return;
      writeFileSync(this.refusal(id), "", { flag: "wx", mode: 0o600 });
      if (!inUse()) rmSync(this.refusal(id), { force: true }); // Turned off or started over just now, which had nothing to remove yet.
    } catch {
      // Turned off meanwhile, or another process was told the same.
    }
  }
  private forgetRefusals(): void {
    for (const name of this.names(REFUSED)) rmSync(join(this.dir, name), { force: true });
  }
  /**
   * Directories with something of a command that is at work or was killed: this one if it has neither a state nor a code,
   * and each that was moved away. Not one where all there is are files of `known`, which are named on their own.
   */
  leftovers(known: readonly Lingering[]): string[] {
    const { there, problem } = this.walk();
    if (problem) return [];
    const named = new Set(known.map(({ file }) => file));
    /** Whether something else is there. */
    const more = (dir: string, empty: boolean): boolean => {
      try {
        const names = readdirSync(dir);
        return names.length ? names.some((name) => !named.has(join(dir, name))) : empty;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ENOENT" && !named.has(dir);
      }
    };
    const own = there && !existsSync(this.file) && !this.codes().undeleted.length && more(this.dir, false);
    return [...(own ? [this.dir] : []), ...this.aside().filter((dir) => more(dir, true))];
  }

  private codesIn(dir: string): { current?: Code & { sentDay?: string; whole: boolean }; previous: Retired[]; undeleted: Code[] } {
    const s = this.json(join(dir, basename(this.file)), false) as State | undefined;
    const current = { secret: s?.secret, endpoint: s?.consent?.endpoint } as Code;
    const undeleted = this.json(join(dir, basename(this.deleting)), false);
    return {
      ...(isCode(current) ? { current: { ...current, whole: isState(s), ...(DAY.test(s?.sentDay ?? "") ? { sentDay: s!.sentDay } : {}) } } : {}),
      previous: isRetired(s?.previous) ? s.previous : [],
      undeleted: Array.isArray(undeleted) ? undeleted.filter(isCode) : [],
    };
  }
  /** Every deletion code kept here, also those of a state that reads as off. */
  codes(): ReturnType<Files["codesIn"]> {
    return this.walk().there ? this.codesIn(this.dir) : { previous: [], undeleted: [] };
  }

  /** Atomic. False, and nothing is changed, if `still` says so at the last moment, or if the directory or the unfinished file was taken away. Needs the lock. */
  private writeJson(file: string, content: unknown, still: () => boolean = () => true): boolean {
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(content) + "\n", { mode: 0o600, flag: "wx" });
      if (still()) {
        renameSync(tmp, file);
        return true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    } finally {
      rmSync(tmp, { force: true });
    }
    return false;
  }
  /** With the lock: takes away what a process that was killed, or has lost the lock, had not finished writing. So it cannot finish it. */
  private sweep(): void {
    for (const name of this.names(UNFINISHED)) rmSync(join(this.dir, name), { force: true });
  }

  /** Runs f while no other process changes anything here. Undefined when the directory is not there, or when the lock stays taken. */
  private locked<T>(f: (mine: () => boolean) => T, waitMs: number): T | undefined {
    if (!this.walk().there) return undefined;
    const token = randomBytes(8).toString("hex");
    const held = () => {
      try {
        return readFileSync(this.lock, "utf8") === token;
      } catch {
        return false;
      }
    };
    for (const until = performance.now() + waitMs; ; ) {
      try {
        writeFileSync(this.lock, token, { flag: "wx", mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined; // Turned off meanwhile.
      }
      try {
        // Also one from the future: the clock was set back since.
        if (Math.abs(Date.now() - lstatSync(this.lock).mtimeMs) > STALE_LOCK_MS) {
          rmSync(this.lock, { force: true });
          continue;
        }
      } catch {
        // Just released, or not ours to remove.
      }
      const left = until - performance.now();
      if (left <= 0) return undefined;
      pause(Math.min(5, left));
    }
    try {
      return f(held);
    } finally {
      if (held()) rmSync(this.lock, { force: true });
    }
  }

  /**
   * Runs f on the state while no other process can, and stores what it
   * returns. Undefined when no consent was given here, when the lock is
   * still taken after `waitMs`, or when it was lost before the state was stored. With 0 it is tried once.
   */
  update<T>(f: (s: State) => { state?: State; result: T }, waitMs: number): T | undefined {
    if (!this.present()) return undefined;
    return this.locked((held) => {
      const s = this.read();
      if (!s) return undefined;
      const { state, result } = f(s);
      if (!state) return result;
      // The directory may have been removed and made again by a new enable: that one is not ours to write.
      return this.writeJson(this.file, state, held) ? result : undefined;
    }, waitMs);
  }

  /**
   * Says that this process is about to make a request, until `done` is called.
   * The consent has to be read after this and before the request. Whoever
   * changes the consent first changes it and then looks for these files
   * (settled), so either the change is seen here or this file is seen there.
   * `there` is false once someone took the file away: then nothing may be sent.
   * Undefined when the directory is not there. `left` is what the process has left for all of it.
   */
  sending(left: Left): { there(): boolean; done(): void } | undefined {
    if (!this.walk().there) return undefined;
    const name = `sending-${process.pid}-${randomBytes(8).toString("hex")}`;
    const file = join(this.dir, name);
    let fd: number | undefined;
    let made: BigIntStats;
    try {
      // What processes left that were killed meanwhile.
      const { found } = this.senders();
      try {
        for (const m of found) if (this.fate(m, left, true) === "gone") this.drop(m.file);
      } finally {
        for (const m of found) closeSync(m.fd);
      }
      const text = mark(left);
      fd = openSync(file, "wx", 0o600);
      writeSync(fd, text); // Empty is "not about to send", so this comes before the consent is read.
      made = fstatSync(fd, { bigint: true });
    } catch {
      if (fd !== undefined) closeSync(fd);
      rmSync(file, { force: true });
      return undefined; // Turned off meanwhile.
    }
    own.add(name);
    return {
      there: () => {
        try {
          const now = lstatSync(file, { bigint: true });
          return own.has(name) && now.ino === made.ino && now.dev === made.dev && now.size > 0n;
        } catch {
          return false;
        }
      },
      done: () => {
        if (!own.delete(name)) return;
        try {
          ftruncateSync(fd); // Seen also where the directory was moved away.
          closeSync(fd);
          rmSync(file, { force: true });
          for (const dir of this.aside()) this.drop(join(dir, name));
        } catch {
          // Then it is waited for.
        }
      },
    };
  }

  /** Directories that were moved away to be removed. One stays while a file in it says that a process may still send. */
  private aside(): string[] {
    const parent = dirname(this.dir);
    try {
      return readdirSync(parent, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith(`${basename(this.dir)}.removed-`))
        .map((d) => join(parent, d.name));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }
  /** Removes a sender's file, and its directory if that was moved away and has nothing else. */
  private drop(file: string): void {
    rmSync(file, { force: true });
    if (dirname(file) !== this.dir) this.removeEmpty(dirname(file));
  }

  /**
   * The files of other processes that are about to send, opened, and what there cannot be read. Another command can move
   * the directory away at any moment. So that one is read first, and only then is looked for directories that were moved.
   */
  private senders(): { found: Sender[]; hidden: Lingering[] } {
    const seen = new Map<string, Sender>();
    const hidden: Lingering[] = [];
    const add = (name: string, m: Sender) => {
      const before = seen.get(name); // Moved just now: where it is now counts.
      if (before) closeSync(before.fd);
      seen.set(name, m);
    };
    const unseen = (err: unknown, file: string, pid?: number) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") hidden.push({ file, ...(pid !== undefined ? { pid } : {}), why: "hidden" });
    };
    const search = (dir: string) => {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch (err) {
        unseen(err, dir);
      }
      for (const name of names) {
        const number = SENDER.exec(name)?.[1];
        if (number === undefined || own.has(name)) continue;
        const [file, pid] = [join(dir, name), Number(number)];
        try {
          const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          if (fstatSync(fd).isFile()) add(name, { file, pid, fd });
          else {
            closeSync(fd);
            hidden.push({ file, pid, why: "hidden" });
          }
        } catch (err) {
          unseen(err, file, pid); // ENOENT: just done, or just moved.
        }
      }
    };
    search(this.dir);
    for (const dir of this.aside()) search(dir);
    return { found: [...seen.values()], hidden };
  }
  private fate({ fd, pid }: Sender, left: Left, quick = false): Fate {
    const text = Buffer.alloc(1_024);
    return fateOf(pid, text.toString("utf8", 0, readSync(fd, text, 0, text.length, 0)) || "1", left, quick);
  }

  /**
   * After a change of the consent, and before a new one is asked for: waits
   * until no process can begin a request under the last consent. Each says itself
   * that it is done, and looks at the consent again before it goes on. So this
   * is over within a sender's time limit, unless one was suspended in between.
   * One that is not done and not known to be gone is then in `lingering`, and its
   * file stays, so that the next command finds it as well. A later step of the same command
   * looks again, and waits only for what is left of its time (begin).
   */
  settled(): void {
    this.lingering = this.look(this.left, true);
  }
  /** A command that changes the choice begins. It and everything it calls here has until then, and each step gets what is left. */
  begin(): void {
    this.until = performance.now() + WAIT_MS;
    this.lingering = [];
    this.late = undefined;
  }
  /** What is left of that. */
  private readonly left = (): number => Math.max(0, this.until - performance.now());
  /** Waits for someone else, a person or a receiver, which is not part of that time. */
  async apart<T>(f: () => Promise<T>): Promise<T> {
    const left = this.until - performance.now();
    try {
      return await f();
    } finally {
      this.until = performance.now() + left;
    }
  }
  /** That command is over. */
  end(): void {
    const took = WAIT_MS - (this.until - performance.now());
    this.late = took > LOCAL_MS ? took : undefined;
  }
  /** The same as `settled` without waiting, or changing anything. */
  pending(): Lingering[] {
    const until = performance.now() + WAIT_MS;
    return this.look(() => until - performance.now(), false);
  }
  private look(time: Left, act: boolean): Lingering[] {
    const { problem } = this.walk();
    if (problem) return [{ file: problem, why: "hidden" }];
    const { found, hidden } = this.senders();
    try {
      const about = ({ fd }: Sender) => fstatSync(fd).size > 0;
      let left = found.filter((m) => about(m) && this.fate(m, time) !== "gone");
      for (let more: number; act && left.length && (more = time() - LAST_LOOK_MS) > 0; left = left.filter((m) => about(m) && this.fate(m, time, true) !== "gone")) pause(Math.min(5, more));
      const stay = left.flatMap((m): (Lingering & Sender)[] => {
        const why = this.fate(m, time);
        return why === "gone" || !about(m) ? [] : [{ ...m, why }];
      });
      // One that is done takes its file away itself, unless it was killed just then or its directory was moved away.
      if (act) for (const m of found) if (!stay.some(({ file }) => file === m.file) && (dirname(m.file) !== this.dir || this.fate(m, time, true) === "gone")) this.drop(m.file);
      return [...stay.map(({ file, pid, why }) => ({ file, pid, why })), ...hidden];
    } finally {
      for (const { fd } of found) closeSync(fd);
    }
  }

  /**
   * The first thing after a person typed the code, which was not before `untyped`: a key for the consent that `enroll`
   * then stores. From here on, a `disable` or `delete` finds something to turn off. If that took too long, one may have
   * been done since the code was typed, and then this key would be one too many.
   */
  answer(untyped: Moment): string {
    let key: string | undefined;
    do {
      const { there, problem } = this.walk(true);
      if (problem) throw new UserError(`usage counts stay off: ${problem}`);
      try {
        if (there) chmodSync(this.dir, 0o700);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (there) key = this.claim(); // Else another command removed the directory at this moment.
    } while (key === undefined && this.left() > 0);
    if (key !== undefined && since(untyped) <= ANSWER_MS) return key;
    if (key !== undefined) this.giveUp(key);
    throw new UserError("this command was held up while you typed the code or just after, and you may have turned usage counts off since, so they stay off. Nothing was recorded; to turn them on, run pylot devbox analytics enable again");
  }
  /** Nothing is stored under this key after all. */
  giveUp(key: string): void {
    this.forget(key);
    this.removeEmpty();
  }

  /** Records a consent given here just now, under the key made for it (`answer`). Codes that wait for their deletion stay. */
  enroll(s: Omit<State, "seal" | "key">, key: string): void {
    const overtaken = "usage counts were turned off by another command after you typed the code, so they stay off; to turn them on, run pylot devbox analytics enable again";
    const done = this.locked((held) => {
      this.sweep();
      const last = (this.json(this.file, false) as State | undefined)?.key;
      if (!this.writeJson(this.file, { ...s, key, seal: this.sealOf(s.consent, key) }, () => held() && this.has(key))) return false;
      this.forgetRefusals();
      this.forget(last);
      return true;
    }, this.left());
    if (!done) throw new UserError(this.has(key) ? "another Pylot process is using the usage counts file, so they stay off; try again" : overtaken);
    this.settled();
    if (!this.read()) throw new UserError(overtaken);
  }

  /**
   * Another identifier under the same consent and a new key, after which the senders of before are looked for. A process
   * that looked before, or still writes what it read before, has nothing that counts. `stored` is false if nothing was
   * changed, because the lock was lost or counting was turned off meanwhile. Undefined if `f` was not even asked, or had no state.
   */
  replace<T>(f: (s: State) => { state: State; result: T } | undefined): { stored: boolean; result: T } | undefined {
    if (!this.read()) return undefined;
    const r = this.locked((held) => {
      this.sweep();
      const key = this.claim(); // Before the look at the consent: see keyFile.
      if (key === undefined) return undefined;
      let s: State | undefined;
      let stored = false;
      try {
        s = this.read();
        const next = s && f(s);
        if (!next) return undefined;
        stored = this.writeJson(this.file, { ...next.state, key, seal: this.sealOf(next.state.consent, key) }, () => held() && this.has(key));
        return { stored, result: next.result };
      } finally {
        this.forget(stored ? s?.key : key);
      }
    }, this.left());
    if (r?.stored) this.settled();
    return r;
  }

  /** Only these codes stay; with none, nothing. The state goes, and the `keys` given. False, and nothing is changed, if the codes could not be stored. Does not wait for other processes that are about to send. */
  private keepOnly(codes: Code[], keys: string[] = []): boolean {
    this.sweep();
    if (codes.length) {
      if (!this.writeJson(this.deleting, distinct(codes))) return false;
    } else rmSync(this.deleting, { force: true });
    rmSync(this.file, { force: true });
    for (const key of keys) this.forget(key);
    this.forgetRefusals();
    return true;
  }

  /**
   * Turns counting off before a deletion, without waiting for anything, and then keeps every code for it. `extra`
   * are codes a person gave: they are kept even where nothing else is, the one
   * thing written without a consent. Without any and with nothing here, nothing
   * is written. Where nothing can be kept they are only returned.
   */
  revoke(extra: Code[]): Code[] {
    for (;;) {
      const { there } = this.walk(extra.length > 0);
      if (there) this.off(); // Whoever has the lock can write the state once more, but that has no key.
      if (!there || (!extra.length && !existsSync(this.file) && !existsSync(this.deleting))) {
        this.settled(); // An earlier command may have left one.
        if (there) this.removeEmpty();
        return distinct(extra);
      }
      const all = this.locked(() => {
        const { current, previous, undeleted } = this.codes();
        const codes = distinct([...(current ? [current] : []), ...previous, ...undeleted, ...extra]);
        return this.keepOnly(codes) ? codes : undefined;
      }, this.left());
      if (all) {
        this.settled();
        if (this.names(KEY_FILE).length) return this.revoke(all); // An `enable` came while this waited, and this is about to say that counts are off.
        if (!all.length) this.removeEmpty();
        return all;
      }
      if (this.walk().there) {
        this.settled();
        this.off(); // The same.
        throw new UserError(`usage counts are off, but another Pylot process is using their file, so the receiver was not asked to delete anything. Run pylot devbox analytics delete again${extra.length ? " with the same --code, which is not kept here yet" : ""}. The codes of this machine are still kept`);
      }
      // Turned off meanwhile, which printed the codes that were here. What was given still has to be kept.
    }
  }

  /** The receiver says `id` was deleted: off, if that still is the identifier in use. The codes of others stay. */
  revokeDeleted(id: string, waitMs: number): void {
    const empty = this.locked(() => {
      const s = this.sealed();
      if (!s || analyticsId(s.secret) !== id) return false;
      const codes = [...s.previous, ...this.codes().undeleted];
      return this.keepOnly(codes, [s.key]) && !codes.length;
    }, waitMs);
    // This is the end of a command, so it does not wait for others that are about to send. Then the directory stays, for a `disable` to find them.
    if (empty) this.removeEmpty();
  }

  private removeEmpty(dir = this.dir): void {
    try {
      rmdirSync(dir);
    } catch {
      // Someone uses it.
    }
  }

  /** The receiver confirmed this one deletion. False if its code could not be forgotten here in time. */
  confirmed(code: Code): boolean {
    const same = (c: Code) => c.secret === code.secret && c.endpoint === code.endpoint;
    this.locked(() => {
      const left = this.codes().undeleted.filter((c) => !same(c));
      if (left.length) this.writeJson(this.deleting, left);
      else if (existsSync(this.file)) rmSync(this.deleting, { force: true }); // Turned on again meanwhile.
      else this.remove();
    }, this.left());
    return !this.codes().undeleted.some(same);
  }

  /**
   * Gone in one step for every other process, which can then no longer write to
   * it. Then it waits for those about to send. Only the files of those that may still do so stay, in the
   * directory that was moved away. Returns the codes that were there; undefined if nothing was. `leftovers`
   * also clears what an interrupted or earlier removal left; only a caller that shows the
   * codes may ask for that.
   */
  remove(leftovers = false): string[] | undefined {
    const at = this.walk();
    const gone: string[] = [];
    if (at.there) {
      const away = `${this.dir}.removed-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(this.dir, away);
        gone.push(away);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (leftovers && !at.problem) gone.push(...this.aside().filter((dir) => !gone.includes(dir)));
    const codes = gone.flatMap((dir) => {
      const { current, previous, undeleted } = this.codesIn(dir);
      return [...(current ? [current] : []), ...previous, ...undeleted];
    });
    this.settled();
    for (const dir of gone) {
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // The last sender in it can have cleared it.
      }
      for (const name of names) if (!this.lingering.some(({ file }) => file === join(dir, name))) rmSync(join(dir, name), { recursive: true, force: true });
      this.removeEmpty(dir);
    }
    // An `enable` came while this waited, and this is about to say that counts are off.
    if (leftovers && this.walk().there && this.names(KEY_FILE).length) return [...new Set([...codes.map((c) => c.secret), ...(this.remove(true) ?? [])])];
    return gone.length ? distinct(codes).map((c) => c.secret) : undefined;
  }
}

// ---- new or existing installation ------------------------------------------------

function bornAt(path: string): number | undefined {
  try {
    const s = statSync(path);
    return s.birthtimeMs > 0 ? Math.min(s.birthtimeMs, s.mtimeMs) : s.mtimeMs;
  } catch {
    return undefined;
  }
}

/** When each place a Pylot setup leaves files in was first created. */
function profileBirths(env: Env, home: string, stateDir?: string): number[] {
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const places = [
    join(config, "pylot-devboxes"),
    ...(env.PYLOT_DEVBOXES_CONFIG ? [env.PYLOT_DEVBOXES_CONFIG] : []),
    join(home, ".config", "pylot-cloudflare"),
    join(home, ".local", "share", "pylot-cloudflare"),
    env.PYLOT_DEVBOXES_LOCAL_STATE_DIR || join(home, ".pylot-devboxes"),
    ...(stateDir ? [stateDir] : []),
  ];
  return places.map(bornAt).filter((t): t is number => t !== undefined);
}

function installKind(births: number[], enrolledAt: number): AnalyticsInstall | undefined {
  if (!births.length) return undefined;
  const age = enrolledAt - Math.min(...births);
  return age > DAY_MS ? "existing_profile" : age >= -DAY_MS ? "new_profile" : "unknown";
}

// ---- what a command reached ------------------------------------------------------

/** Something a command or MCP operation observed: a start, a success, or the stage of a failure. */
export interface Reached {
  route?: AnalyticsRoute;
  surface: Surface;
  /** `setup`, `created` and `gone` (a devbox that was already stopping or stopped when it was asked to) only clear earlier failures; the others are also reported. */
  did?: "setup" | "create_attempted" | "created" | "gone" | "ready" | "useful_command" | "useful_turn" | "artifact" | "cleanup";
  failed?: AnalyticsFailStage;
  /**
   * A turn, command or boot that was just started. Nothing is counted yet. A
   * start whose end was counted is a replay of the same request, and none.
   */
  began?: string;
  /**
   * The turn, command or boot whose end this is. It counts only if it began
   * here, once, whoever sees the end first: a good end is an MCP operation if it
   * began through MCP. Looking at anything else counts nothing.
   */
  key?: string;
  /**
   * When the turn or command in `key` ended, as its devbox recorded it
   * (endInstant). It counts on that UTC day and on no other, so seeing it again
   * later cannot make another useful day, however long ago it was counted. A
   * boot has none: it counts only on the day it began.
   */
  endedAt?: string;
  /**
   * When that turn or command was made, as its devbox recorded it. Given where a
   * repeated request answers with the turn of the first one, which may be from before counts were on.
   */
  createdAt?: string | null;
  /**
   * Without `endedAt`: the moment this same process saw the turn end that it had
   * submitted itself. Never the time a record was read or saved. Without either it counts nothing.
   */
  watchedAt?: number;
  /** A successful MCP operation that is over when its call returns. Each name is counted once. */
  op?: string;
  /** `began` and `op` can really happen again under the same name, as a resume can: then once a day, and a new start each time. */
  again?: true;
}

/**
 * What was in force before a command or tool call sent its first request
 * (Counts.standing). It decides for all that the command or call records, however
 * long it waits: nothing counts if counts were off then, or if they were reset or
 * turned on again since.
 */
export interface Standing {
  /** The UTC day then. What has no time of its own counts only if it still is that day. */
  readonly day: string;
  /** The enable or reset then (generation). */
  readonly under: string;
  /** That moment. */
  readonly from: number;
  /** When it attempted a start since, just before the request for that. */
  attempt?: number;
}

const BOOT = "boot:";
/** The name of a devbox's boot, as `began` and `key`. */
export const bootOf = (devboxId: string): string => `${BOOT}${devboxId}`;

/**
 * What the end of a turn or command showed. One that was aborted or still runs
 * shows nothing. A command counts as useful when it exits 0; any other end is
 * a failure of that stage. `finishedAt` is the time in the turn's record.
 */
export function turnReached(t: { id: string; kind?: string; status: string; exitCode?: number | null; createdAt?: string | null; finishedAt?: string | null }): Pick<Reached, "did" | "failed" | "key" | "endedAt" | "createdAt"> | undefined {
  if (t.kind !== undefined && t.kind !== "exec") return undefined; // Maintenance, not work.
  const exec = t.kind === "exec";
  const stage = exec ? "command" : "turn";
  if (t.status === "unreachable") return { failed: stage };
  const end = { key: t.id, ...(t.createdAt !== undefined ? { createdAt: t.createdAt } : {}), ...(t.finishedAt ? { endedAt: t.finishedAt } : {}) };
  if (t.status === "failed" || (t.status === "done" && exec && t.exitCode !== 0)) return { failed: stage, ...end };
  return t.status === "done" ? { did: exec ? "useful_command" : "useful_turn", ...end } : undefined;
}

/** The failures a success proves are over. Reaching any later step needs a working setup and login. */
const CLEARS: Record<NonNullable<Reached["did"]>, AnalyticsFailStage[]> = {
  create_attempted: [],
  setup: ["setup"],
  created: ["setup", "auth", "quota", "create"],
  ready: ["setup", "auth", "boot", "ready_timeout"],
  useful_command: ["setup", "auth", "command"],
  useful_turn: ["setup", "auth", "turn"],
  artifact: ["setup", "auth", "artifact"],
  cleanup: ["setup", "auth", "cleanup"],
  gone: ["setup", "auth", "cleanup"],
};

/**
 * `stages` after `stage` failed or succeeded once more. `end` is when that ended, if it has a time of its
 * own. Anything else came after all that was seen before it. Only the last failure and the last success of
 * a stage count, by when they ended. So seeing one again, or late, changes nothing, and no list of what was
 * seen has to be kept for that.
 */
function settle(stages: StageTimes[], stage: AnalyticsFailStage, how: "failed" | "passed", now: number, end?: number): StageTimes[] {
  const [, failed, passed] = stages.find(([name]) => name === stage) ?? [stage, 0, 0];
  const others = stages.filter(([name]) => name !== stage);
  if (how === "failed") {
    const at = end ?? Math.max(now, passed + 1);
    return at > failed ? [...others, [stage, at, passed]] : stages;
  }
  return [[stage, failed, Math.max(passed, end ?? Math.max(now, failed))], ...others];
}

/** The stage of the last failure that no success at that stage followed. */
function openFailure(stages: StageTimes[]): AnalyticsFailStage {
  let last: StageTimes | undefined;
  for (const s of stages) if (s[1] > s[2] && s[1] >= (last?.[1] ?? 0)) last = s;
  return last?.[0] ?? "none";
}

const USEFUL = ["useful_command", "useful_turn", "artifact"] as const;
const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

function opsRange(n: number): AnalyticsDay["mcp_ops"] {
  return n <= 0 ? "0" : n === 1 ? "1" : n <= 5 ? "2_5" : n <= 20 ? "6_20" : "21_plus";
}

function ttfuRange(ms: number): AnalyticsDay["ttfu"] {
  const m = ms / 60_000;
  return m <= 2 ? "le2m" : m <= 5 ? "le5m" : m <= 15 ? "le15m" : m <= 60 ? "le1h" : m <= 1_440 ? "le1d" : "gt1d";
}

function blankDay(s: Pick<State, "secret" | "start" | "install">, day: string): AnalyticsDay {
  return {
    v: ANALYTICS_DISCLOSURE.schemaVersion as AnalyticsDay["v"],
    id: analyticsId(s.secret),
    day,
    start: s.start,
    install: s.install ?? "unknown",
    route: "unknown",
    surface: "cli",
    create_attempted: false,
    ready: false,
    useful_command: false,
    useful_turn: false,
    artifact: false,
    cleanup: false,
    fail_stage: "none",
    mcp_ops: "0",
    ttfu: "none",
  };
}

/** When the last row sent on `sentDay` has expired. */
const rowsUntil = (sentDay: string) => addDays(sentDay, ANALYTICS_ROW_DAYS + 1);

/** Every secret with rows that may still exist: the current one, if it was ever sent under, and the earlier ones. */
function retire(s: State, day: string): Retired[] {
  const current = s.sentDay ? [{ secret: s.secret, endpoint: s.consent.endpoint, until: rowsUntil(s.sentDay) }] : [];
  return [...current, ...s.previous].filter((p) => p.until >= day);
}

function replaceSecret(s: State, start: AnalyticsStart, day: string): State {
  const { today: _today, sentDay: _sent, usefulDay: _useful, ...rest } = s;
  return { ...rest, secret: newSecret(), start, created: day, stages: [], ops: 0, counted: notToday(s.counted), previous: retire(s, day) };
}

/** What was counted under another identifier: still never again, but not part of this one's day. */
const notToday = (counted: State["counted"]): State["counted"] => counted.map(([name]) => [name, ""]);

/** The last UTC day of the current identifier, as far as is known today. Its first useful day, or the day it was made, is the first of the days it has. */
const lastDay = (s: State) => (s.usefulDay ? addDays(s.usefulDay, ANALYTICS_USEFUL_ID_DAYS - 1) : addDays(s.created, ANALYTICS_UNUSED_ID_DAYS - 1));

/** The state as of now: an identifier past its last day is replaced, and another day starts empty. */
function roll(s: State, now: Date): State {
  const day = utcDay(now);
  if (day > lastDay(s)) return replaceSecret(s, "rotation", day);
  const next: State = { ...s, previous: s.previous.filter((p) => p.until >= day) };
  return next.today && next.today.day !== day ? { ...next, today: undefined, stages: [], ops: 0 } : next;
}

const widen = (a: AnalyticsSurface, b: AnalyticsSurface): AnalyticsSurface => (a === b ? a : "both");

/** `day` with the surface and route of an observation added. */
function usedBy(day: AnalyticsDay, surface: AnalyticsSurface, route: AnalyticsRoute = "unknown"): AnalyticsDay {
  const routes = route === "unknown" || route === day.route ? day.route : day.route === "unknown" ? route : "mixed";
  return { ...day, surface: widen(day.surface, surface), route: routes };
}

const END = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{3}))?(?:Z|([+-])(\d\d):(\d\d))$/;

/**
 * The instant in a devbox's record of an end: a string YYYY-MM-DDTHH:MM:SS, with
 * or without .mmm, followed by Z or an offset of at most 14 hours such as -03:00.
 * Anything else is undefined, a date that does not exist included. Date.parse
 * would read a time without a zone as this machine's, so as another day on another machine.
 */
export function endInstant(x: unknown): number | undefined {
  const m = typeof x === "string" ? END.exec(x) : null;
  if (!m) return undefined;
  const n = (i: number) => Number(m[i] ?? 0);
  const written = Date.UTC(n(1), n(2) - 1, n(3), n(4), n(5), n(6), n(7));
  if (new Date(written).toISOString().slice(0, 19) !== m[0].slice(0, 19)) return undefined; // Date.UTC rolls February 30 over.
  const offset = n(9) * 60 + n(10);
  if (n(10) > 59 || offset > 14 * 60) return undefined;
  return written - (m[8] === "-" ? -offset : offset) * 60_000;
}

/**
 * Names the last enable or reset, without showing the seal. Each has a random key of its own in the seal, so two are
 * never the same, also within one millisecond or after the clock was set back. Times say nothing about that.
 */
const generation = (s: State) => digest(JSON.stringify([s.seal, s.resetAt ?? null]));

/** The moment of the last enable or reset. What has this very time may be from before it, so only a later time is after it. */
const inForceSince = (s: State) => Date.parse(s.resetAt ?? s.consent.consentedAt);

/** When the turn or command in `e` ended, if that is certain to belong to this identifier's summary of today. */
function endedToday(s: State, e: Reached, now: Date, by: Standing): number | undefined {
  const since = inForceSince(s);
  if (e.createdAt !== undefined && !((endInstant(e.createdAt) ?? since) > since)) return undefined;
  const end = e.endedAt !== undefined ? endInstant(e.endedAt) : by.day === utcDay(now) ? e.watchedAt : undefined;
  if (end === undefined || end > now.getTime() + AHEAD_MS || end <= since) return undefined;
  return utcDay(new Date(end)) === utcDay(now) ? end : undefined;
}

/**
 * One observation added to the state, by a command or call that began as `by`
 * says. What the state holds afterwards does not depend on who saw an end first.
 */
function applyReached(before: State, e: Reached, now: Date, by: Standing): State {
  let s = before;
  const today = utcDay(now);
  /**
   * A moment before anything this command or call asked for since. Its own attempt came before that, also within one
   * millisecond, so then it is the next one (if that still is the same day). Any other order has to show in the times.
   */
  const sent = by.attempt === undefined ? by.from : by.attempt + (utcDay(new Date(by.attempt + 1)) === utcDay(new Date(by.attempt)) ? 1 : 0);
  // Also if the attempt itself could not be recorded: a later one is not the first.
  if (by.attempt !== undefined && !(Date.parse(s.firstCreateAt ?? "") <= by.attempt)) s = { ...s, firstCreateAt: new Date(by.attempt).toISOString() };
  /** The day `name` was counted, if it was. */
  const countedOn = (name: string) => {
    const mark = digest(name);
    return s.counted.find(([k]) => k === mark)?.[1];
  };
  if (e.began !== undefined) {
    const began = digest(e.began);
    const replay = !e.again && (s.started.some(([k]) => k === began) || countedOn(`end:${e.began}`) !== undefined);
    // A turn or command counts by times, and so only if it was asked for after the last enable or reset by its time as well.
    const after = e.began.startsWith(BOOT) || (by.attempt ?? by.from) > inForceSince(s);
    if (!replay && after) s = { ...s, started: [...s.started.filter(([k]) => k !== began), [began, e.surface, new Date(sent).toISOString()] as [string, Surface, string]].slice(-MAX_STARTED) };
  }
  let surface: AnalyticsSurface = e.surface;
  let opName = e.op;
  const marks: string[] = [];
  /** When this happened: a copy of files just now, a turn or command when it ended. And a moment before it was asked for. */
  let [ended, asked] = [now.getTime(), sent];
  const timed = e.key !== undefined && !e.key.startsWith(BOOT);
  // Without a time of its own it happened at some moment since the command or call began: on that day, or on one of two.
  if (!timed && by.day !== today) return s;
  if (e.key !== undefined) {
    // What is kept here about earlier ends is a bounded list. The time of the end is what rules out a second day.
    if (timed) {
      const end = endedToday(s, e, now, by);
      if (end === undefined) return s;
      ended = end;
    }
    const key = digest(e.key);
    const [, origin, from] = s.started.find(([k]) => k === key) ?? [];
    if (origin === undefined) {
      // It did not begin here, or is counted. Reading today's result through the other surface still uses both.
      if (!s.today || countedOn(`end:${e.key}`) !== today) return s;
      return { ...s, today: usedBy(s.today, e.surface, e.route) };
    }
    asked = Date.parse(from!);
    // Nothing says when a boot ended, only that it was between its start and now.
    if (!timed && utcDay(new Date(asked)) !== today) return s;
    s = { ...s, started: s.started.filter(([k]) => k !== key) };
    marks.push(digest(`end:${e.key}`));
    surface = widen(origin, e.surface);
    if (origin === "mcp" && (e.did === "useful_command" || e.did === "useful_turn")) opName = `ended:${e.key}`;
  }
  const last = opName === undefined ? undefined : countedOn(`op:${opName}`);
  const op = opName !== undefined && (last === undefined || (e.again === true && last !== today));
  if (op) marks.push(digest(`op:${opName}`));
  if (!e.did && !e.failed && !op) return s;
  // These only end earlier failures: on a day with nothing else there is nothing to report.
  const clears = e.did === "setup" || e.did === "created" || e.did === "gone";
  if (!s.today && !e.failed && !op && clears) return s;
  const t: AnalyticsDay = { ...usedBy(s.today ?? { ...blankDay(s, today), surface }, surface, e.route), install: s.install ?? "unknown" };
  const next: State = { ...s, counted: [...s.counted.filter(([k]) => !marks.includes(k)), ...marks.map((k): [string, string] => [k, today])].slice(-MAX_COUNTED) };
  if (op) next.ops = s.ops + 1;
  t.mcp_ops = opsRange(next.ops);
  /** A turn or command has a time of its own. */
  const end = timed ? ended : undefined;
  const did = e.did;
  if (did) {
    for (const stage of [...CLEARS[did], "unknown"] as const) next.stages = settle(next.stages, stage, "passed", now.getTime(), end);
    if (did !== "setup" && did !== "created" && did !== "gone") t[did] = true;
    if ((USEFUL as readonly string[]).includes(did)) {
      t.ready = true; // Nothing useful comes out of a box that never was.
      next.usefulDay ??= today;
      // Only the first result has this time, up to its end and not to when it was read. It has none unless the first start came before it was asked for, which the same millisecond does not show:
      // that is known by this machine's clock alone, while the end can be another clock's, or seen late after a lost connection.
      const first = Date.parse(next.firstCreateAt ?? "");
      if (!next.ttfuDone && first < asked && first < ended) t.ttfu = ttfuRange(ended - first);
      next.ttfuDone = true;
    }
  }
  if (e.failed && e.failed !== "none") next.stages = settle(next.stages, e.failed, "failed", now.getTime(), end);
  t.fail_stage = openFailure(next.stages);
  next.today = t;
  return next;
}

// ---- requests ------------------------------------------------------------------------

/**
 * POSTs a body and resolves with the status, or undefined when there was no
 * answer in time. One request, no redirect, no cookie or authorization. Its
 * name lookup and socket end with it, so a dead network cannot hold the process.
 * `may` is asked again before it connects and before it writes the request, and
 * `written` is called once the system has all of it.
 */
function post(endpoint: string, body: string, timeoutMs: number, may: () => boolean = () => true, written: () => void = () => undefined): Promise<number | undefined> {
  return new Promise((resolve) => {
    const url = new URL(endpoint);
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname.replace(/^\[|\]$/g, "");
    // Unlike the system lookup, this one can be cancelled.
    const resolver = new Resolver();
    const lookup = ((name: string, options: { all?: boolean }, done: (err: Error | null, address?: unknown, family?: number) => void) => {
      const found: { address: string; family: number }[] = [];
      let left = 2;
      const answer = (family: number) => (err: Error | null, addresses?: string[]) => {
        if (!err) found.push(...addresses!.map((address) => ({ address, family })));
        if (--left) return;
        if (!may()) return finish();
        found.sort((a, b) => a.family - b.family);
        if (!found.length) done(new Error("not found"));
        else if (options.all) done(null, found);
        else done(null, found[0]!.address, found[0]!.family);
      };
      resolver.resolve4(name, answer(4));
      resolver.resolve6(name, answer(6));
    }) as unknown as LookupFunction;
    let settled = false;
    const finish = (status?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolver.cancel();
      resolve(status);
    };
    const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      {
        method: "POST",
        host,
        ...(url.protocol === "https:" ? { servername: host } : {}),
        ...(url.port ? { port: Number(url.port) } : {}),
        path: url.pathname,
        agent: false,
        lookup,
        headers: { host: url.host, "content-type": "application/json", "content-length": Buffer.byteLength(body), "user-agent": "pylot-counts", connection: "close" },
      },
      (res) => {
        res.on("error", () => undefined);
        finish(res.statusCode);
      },
    );
    const timer = setTimeout(finish, timeoutMs);
    req.on("error", () => finish());
    req.on("finish", written);
    // Nothing of a request is written before its end() is called.
    req.on("socket", (socket) => socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => (may() ? void req.end(body) : finish())));
  });
}

// ---- the one object the CLI, the MCP server and the Cloudflare client use ---------------

export interface EnrollIo {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  write(text: string): void;
  /** One line typed by the person; undefined at the end of input. */
  readLine(): Promise<string | undefined>;
}

export interface CountsStatus {
  consent: AnalyticsConsentState;
  disclosure: AnalyticsDisclosure;
  dir: string;
  /** Why PYLOT_ANALYTICS_ENDPOINT cannot be used. */
  problem?: string;
  /** What is in the way to the directory. */
  blocked?: string;
  /** A state is there that reads as off: it was copied, changed, others can read it, or a delete could not finish. */
  foreign?: boolean;
  /** One is there whose identifier the receiver has deleted. */
  deleted?: boolean;
  enrolled?: { since: string; id: string; created: string; lastDay: string; sentDay?: string; earlier: number };
  /** Identifiers whose deletion was asked for and not confirmed. */
  undeleted: number;
  /** Directories with files of a command that is at work or was killed, which nothing else here is about. */
  leftovers: string[];
  /** While off: what the last change could not rule out, as of now. Empty if that was not asked for. */
  lingering: Lingering[];
}

export class Counts {
  readonly disclosure: AnalyticsDisclosure;
  private readonly problem: string | undefined;
  private readonly files: Files;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private dirty = false;
  /** What recording took since the last flush, in milliseconds. */
  private spent = 0;
  private sending: Promise<void> | undefined;

  /** `home` is the operating system account's, where the state is; `profileHome` is where this Pylot profile is, if elsewhere. */
  constructor(private readonly opts: { env: Env; home: string; profileHome?: string; now?: () => Date; disclosure?: AnalyticsDisclosure; timeoutMs?: number }) {
    this.disclosure = opts.disclosure ?? disclosureFor(opts.env);
    const override = opts.env.PYLOT_ANALYTICS_ENDPOINT;
    this.problem = override ? endpointProblem(override) : undefined;
    this.files = new Files(opts.home);
    this.now = opts.now ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? TIME_LIMIT_MS;
  }

  /**
   * After `enroll`, `reset`, `disable` and `delete`: processes that may still
   * send one summary under the consent or identifier of before, and what hides whether one can. Empty means that
   * there is none: each said that it was done, or does not exist any more (Files.settled).
   */
  get lingering(): readonly Lingering[] {
    return this.files.lingering;
  }
  /** After the same: how many milliseconds it took here, if that was more than LOCAL_MS. */
  get late(): number | undefined {
    return this.files.late;
  }

  private get profileHome() {
    return this.opts.profileHome ?? this.opts.home;
  }

  /** PYLOT_ANALYTICS=off: this process records nothing and sends nothing, whatever others do meanwhile. Only a person's `analytics` commands still work. */
  private get paused() {
    return this.opts.env.PYLOT_ANALYTICS === "off";
  }

  /** The gate in front of every record and every send: a current consent for exactly what is in force, and an endpoint that may be used. */
  private allowed(s: State | undefined): s is State {
    return s !== undefined && evaluateAnalyticsConsent(s.consent, this.disclosure).send && this.problem === undefined;
  }

  private today(): string | undefined {
    const s = this.files.read();
    return this.allowed(s) && s.today ? analyticsBody(s.today) : undefined;
  }

  /**
   * Runs f, which starts other Pylot commands that record and leave the sending
   * to this one. They are parts of this command, so they count by what is in
   * force now: f gets the PYLOT_ANALYTICS that says so, and has to pass it on.
   */
  async around<T>(f: (held: string) => Promise<T>): Promise<T> {
    const by = this.standing();
    if (!by) return f("off");
    const before = this.today();
    try {
      return await f(`hold:${by.day}:${by.under}`);
    } finally {
      if (this.standing()?.under === by.under && this.today() !== before) this.dirty = true;
    }
  }

  /** The standing of the command that this one is a part of (`around`). It can only take away: what is not in force here counts nothing. */
  private get held(): { day: string; under: string } | undefined {
    const [, day, under] = /^hold:([^:]*):?(.*)$/.exec(this.opts.env.PYLOT_ANALYTICS ?? "") ?? [];
    return day === undefined ? undefined : { day, under: under! };
  }

  /**
   * What is in force now, for `note`. Every command and tool call takes it once,
   * before it sends its first request. Undefined without a current consent, and then nothing
   * of that command or call is ever recorded, whatever a person does meanwhile. Never throws or writes.
   */
  standing(): Standing | undefined {
    if (this.paused) return undefined;
    const begun = performance.now();
    try {
      const s = this.files.read();
      if (!this.allowed(s)) return undefined;
      const now = this.now();
      const own = { day: utcDay(now), under: generation(s), from: now.getTime() };
      return this.held && this.held.under !== own.under ? undefined : { ...own, ...this.held };
    } catch {
      return undefined; // Counting never affects the command.
    } finally {
      this.spent += performance.now() - begun;
    }
  }

  /**
   * Record something that just happened in a command or call that began as `by`
   * says. Without that, or if counts were reset, turned off or turned on again
   * since, it does nothing. It never waits: while another process has the lock, this is lost. Never throws, prints or sends,
   * except that a caller which forgets `by` is told so in development and tests. TypeScript refuses it; the Cloudflare client is plain JavaScript.
   */
  note(e: Reached, by: Standing | undefined): void {
    if (arguments.length < 2 && ["test", "development"].includes(process.env.NODE_ENV ?? "")) throw new TypeError("Counts.note needs what Counts.standing returned before the command's first request, also when that is undefined");
    if (this.paused || !by) return;
    const begun = performance.now();
    try {
      if (!this.files.present() || !this.allowed(this.files.read())) return;
      if (e.did === "create_attempted") by.attempt = this.now().getTime();
      const changed = this.files.update((s) => {
        if (!this.allowed(s) || generation(s) !== by.under) return { result: false };
        const now = this.now();
        const rolled = roll(s, now);
        rolled.install ??= installKind(profileBirths(this.opts.env, this.profileHome), Date.parse(s.consent.consentedAt));
        const state = applyReached(rolled, e, now, by);
        return { state, result: state.today !== undefined && (!s.today || analyticsBody(state.today) !== analyticsBody(s.today)) };
      }, 0);
      if (changed) this.dirty = true;
    } catch {
      // Counting never affects the command.
    }
    this.spent += performance.now() - begun;
  }

  /**
   * Send today's summary if this process changed it: one request. One time
   * limit covers the recording before it, a request that is still out, the lock
   * and the request itself. What does not fit or fails is not kept or repeated.
   * Call it after the output. Never throws.
   */
  async flush(): Promise<void> {
    if (this.paused) return;
    const until = performance.now() + this.timeoutMs - this.spent;
    this.spent = 0;
    while (this.sending) await this.sending; // Changes of a long-lived server that arrive meanwhile go together in one request.
    if (!this.dirty || this.opts.env.PYLOT_ANALYTICS?.startsWith("hold")) return;
    this.dirty = false;
    this.sending = this.send(until)
      .catch(() => undefined)
      .finally(() => (this.sending = undefined));
    await this.sending;
  }

  private async send(until: number): Promise<void> {
    const wait = Math.min(LOCK_WAIT_MS, until - performance.now());
    if (wait <= 0) return;
    const sent = this.files.update((s) => {
      const day = utcDay(this.now());
      if (!this.allowed(s) || s.today?.day !== day) return { result: undefined };
      return { state: { ...s, sentDay: day }, result: { body: analyticsBody(s.today), id: s.today.id, secret: s.secret, under: generation(s) } };
    }, wait);
    if (sent === undefined) return;
    const marker = this.files.sending(() => until - performance.now());
    if (!marker) return;
    /** The same consent and identifier are still in force, no one took this sender's file away, and there is time. A change that comes after this finds that file. */
    const may = () => {
      const s = this.files.read();
      return this.allowed(s) && s.secret === sent.secret && generation(s) === sent.under && marker.there() && performance.now() < until;
    };
    let answer: number | undefined;
    try {
      if (may()) answer = await post(this.disclosure.endpoint, sent.body, until - performance.now(), may, marker.done);
      // A person had this identifier deleted, so stop: first for good, which needs nothing of anyone, and then clean up if there is time.
      if (answer === 410) this.files.refuse(sent.id);
    } finally {
      marker.done();
    }
    // Only 410 changes anything here. Every other answer, 503 from a closed receiver included, loses this summary.
    if (answer === 410) this.files.revokeDeleted(sent.id, Math.max(0, until - performance.now()));
  }

  /** What is in the way to the directory. */
  get blocked(): string | undefined {
    return this.files.problem;
  }

  /** Without `look` it does not ask the system about other processes, which takes time that a command that changes something does not have (`lingering` has what that found). */
  status(look = true): CountsStatus {
    const s = this.files.read();
    const { blocked } = this;
    const lingering = s || blocked || !look ? [] : this.files.pending();
    return {
      consent: evaluateAnalyticsConsent(s?.consent, this.disclosure),
      disclosure: this.disclosure,
      dir: this.files.dir,
      undeleted: this.files.codes().undeleted.length,
      lingering,
      leftovers: this.files.leftovers(look ? lingering : this.lingering),
      ...(this.problem ? { problem: this.problem } : {}),
      ...(blocked ? { blocked } : {}),
      ...(!s && this.files.present() ? (this.files.deleted ? { deleted: true } : { foreign: true }) : {}),
      ...(s
        ? { enrolled: { since: s.consent.consentedAt, id: analyticsId(s.secret), created: s.created, lastDay: lastDay(s), ...(s.sentDay ? { sentDay: s.sentDay } : {}), earlier: s.previous.length } }
        : {}),
    };
  }

  /**
   * The exact body for today. Without a current consent it is an example with nobody's identifier, and nothing is
   * written. It is also an example, and `unread`, if counts are on but another process keeps the lock.
   */
  preview(): { body: string; example: boolean; empty: boolean; unread?: true } {
    const on = () => this.allowed(this.files.read());
    const s = on()
      ? this.files.update((current) => {
          const now = this.now(); // Not before the wait: the day may end during it, and another process may have begun the next.
          const state = roll(current, now);
          return { state, result: { today: state.today, blank: blankDay(state, utcDay(now)) } };
        }, LOCK_WAIT_MS)
      : undefined;
    if (!s) return { body: exampleBody(this.now()), example: true, empty: true, ...(on() ? { unread: true } : {}) };
    return { body: analyticsBody(s.today ?? s.blank), example: false, empty: s.today === undefined };
  }

  /**
   * The only way a consent is recorded. It refuses without a person at a
   * terminal, shows everything, and then needs a code typed that exists only on
   * that screen. There is no flag or variable that stands in for it.
   */
  async enroll(io: EnrollIo, describe: (d: AnalyticsDisclosure, sample: string) => string): Promise<void> {
    const refusal = enrollmentRefusal(this.opts.env, io);
    if (refusal) throw new UsageError(`cannot turn on usage counts: ${refusal}. Nothing was recorded`);
    if (this.problem) throw new UsageError(`cannot turn on usage counts: the endpoint ${this.problem}. Nothing was recorded`);
    const blocked = this.files.problem;
    if (blocked) throw new UsageError(`cannot turn on usage counts: ${blocked}, and the choice is only kept in directories of your own account. Nothing was recorded`);
    this.files.begin();
    try {
      await this.ask(io, describe);
    } finally {
      this.files.end();
    }
  }
  private async ask(io: EnrollIo, describe: (d: AnalyticsDisclosure, sample: string) => string): Promise<void> {
    // Before the person reads and types all that for nothing. The old choice stays as it is.
    this.files.settled();
    if (this.lingering.length) throw new UserError(`cannot turn on usage counts yet. ${mayStillSend(this.lingering)} Nothing was recorded`);
    io.write(describe(this.disclosure, this.preview().body));
    const letters = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const code = Array.from({ length: 6 }, () => letters[randomInt(letters.length)]).join("");
    const shown = moment();
    io.write(`\nTo turn this on, type ${code} and press Enter. Anything else leaves it off: `);
    const { line, untyped } = await this.files.apart(() => typedAt(shown, () => io.readLine()));
    if (line?.trim().toUpperCase() !== code) throw new UserError("the code did not match, so usage counts stay off. Nothing was recorded");
    const key = this.files.answer(untyped);
    try {
      this.record(key);
    } catch (err) {
      this.files.giveUp(key);
      throw err;
    }
  }
  /** Stores what a person just accepted. */
  private record(key: string): void {
    const now = this.now();
    const day = utcDay(now);
    const stateDir = defaultStateDir(this.opts.env, this.profileHome);
    const used = existsSync(stateDir) && readdirSync(stateDir).some((name) => !name.startsWith("analytics"));
    const { current, previous } = this.files.codes();
    // One that was never sent under has no rows to delete.
    const last = current && (current.sentDay || !current.whole) ? [{ secret: current.secret, endpoint: current.endpoint, until: rowsUntil(current.sentDay ?? day) }] : [];
    const before = this.files.read();
    const install = before?.install ?? installKind(profileBirths(this.opts.env, this.profileHome, used ? stateDir : undefined), now.getTime());
    this.files.enroll({
      v: 1, consent: consentFor(this.disclosure, now), secret: newSecret(), start: "enrollment", created: day, ...(install ? { install } : {}),
      stages: [], ops: 0, started: [], counted: notToday(before?.counted ?? []), previous: [...last, ...previous].filter((p) => p.until >= day),
    }, key);
  }

  /** Off at once: removes everything kept here. Returns the deletion codes, which exist nowhere else afterwards. */
  disable(): { removed: boolean; codes: string[] } {
    this.files.begin();
    try {
      const codes = this.files.remove(true);
      return { removed: codes !== undefined, codes: codes ?? [] };
    } finally {
      this.files.end();
    }
  }

  /**
   * A new identifier `id`, unconnected to the last one. `codes` are all the deletion codes this command had, the last
   * identifier's first: another command that turned counts off at the same time may not have seen each. Without `id`
   * nothing was changed: the lock was lost, or counts were turned off meanwhile. Undefined when counts were off before, or the lock stays taken.
   */
  reset(): { id?: string; codes: string[] } | undefined {
    this.files.begin();
    try {
      const r = this.files.replace((s) => {
        if (!this.allowed(s)) return undefined;
        const now = this.now();
        // What began before belongs to the last identifier, whenever it ends.
        const state: State = { ...replaceSecret(s, "reset", utcDay(now)), started: [], resetAt: now.toISOString() };
        return { state, result: { id: analyticsId(state.secret), made: state.secret, codes: [...new Set([s.secret, ...s.previous.map((p) => p.secret)])] } };
      });
      if (!r) return undefined;
      const { id, made, codes } = r.result;
      return r.stored ? { id, codes: [...codes, made] } : { codes };
    } finally {
      this.files.end();
    }
  }

  /**
   * Turn counts off, then ask for the deletion of everything sent from here and
   * of what was sent under `code`. Works without a consent. Every code is kept
   * here and shown (`show`) before anything is asked, and forgotten only after
   * the receiver's own 204 for it, so this can be repeated. Undefined when there
   * is nothing to delete by. `left` deletions are not confirmed, and `uncleared` are, but their codes are still here.
   */
  async delete(show: (codes: string[]) => void, code?: string): Promise<{ left: number; kept: boolean; uncleared?: number; status?: number } | undefined> {
    this.files.begin();
    try {
      return await this.erase(show, code);
    } finally {
      this.files.end();
    }
  }
  private async erase(show: (codes: string[]) => void, code?: string): ReturnType<Counts["delete"]> {
    const given = code !== undefined && isDeletionCode(code) && !this.problem;
    const codes = this.files.revoke(given ? [{ secret: code, endpoint: this.disclosure.endpoint }] : []);
    if (code !== undefined && !given) {
      const why = this.problem ? `the endpoint ${this.problem}` : "--code is the 64-character code that `pylot devbox analytics disable` printed";
      throw new UsageError(`nothing was asked for: ${why}. Usage counts are off${codes.length ? ", and the codes of this machine are kept: run pylot devbox analytics delete again" : ""}`);
    }
    if (!codes.length) return undefined;
    show([...new Set(codes.map((c) => c.secret))]);
    const unconfirmed: Code[] = [];
    let status: number | undefined;
    let uncleared = 0;
    const silent = new Set<string>();
    const until = performance.now() + DELETE_ALL_MS;
    for (const c of codes) {
      const timeout = Math.min(DELETE_ONE_MS, until - performance.now());
      // A kept code only ever goes to the published receiver or to one on this machine.
      const usable = (c.endpoint === ANALYTICS_DISCLOSURE.endpoint || !endpointProblem(c.endpoint)) && !silent.has(c.endpoint) && timeout > 0;
      const answer = usable ? await this.files.apart(() => post(deletionAddress(c.endpoint), JSON.stringify({ secret: c.secret }), timeout)) : undefined;
      if (answer === 204) {
        if (!this.files.confirmed(c)) uncleared += 1;
        continue;
      }
      if (answer === undefined) silent.add(c.endpoint); // Not worth another wait.
      unconfirmed.push(c);
      status ??= answer;
    }
    this.files.settled(); // As it is now: one that could still send before the requests may be done, or gone.
    const { undeleted } = this.files.codes();
    const kept = unconfirmed.length > 0 && unconfirmed.every((c) => undeleted.some((k) => k.secret === c.secret && k.endpoint === c.endpoint));
    return { left: unconfirmed.length, kept, ...(uncleared ? { uncleared } : {}), ...(status !== undefined ? { status } : {}) };
  }
}

/** What a first body looks like, with an identifier that is nobody's. */
export const exampleBody = (now: Date): string =>
  analyticsBody({ ...blankDay({ secret: "", start: "enrollment" }, utcDay(now)), id: "0".repeat(32) });

/** What to say about processes that may still send one summary under what was in force before, and what to do about each. */
export function mayStillSend(lingering: readonly Lingering[]): string {
  const about = "about to send a summary under an earlier choice or identifier, and neither sent it nor gave up";
  const later = "could still send it when it goes on";
  return lingering.map(({ why, pid, file }) => {
    if (why === "running") return `Pylot process ${pid} was ${about}. It still runs, perhaps suspended, and ${later}. To rule that out, end it (kill -9 ${pid}).`;
    if (why === "unidentified") return `Pylot process ${pid} was ${about}. A process with that number still runs, this command cannot tell whether it is the same one, and if so it ${later}. To rule that out, end it. Only if it is not Pylot, remove ${file} instead.`;
    if (why === "elsewhere") return `Pylot process ${pid} on another machine, or in another container or sandbox, that uses this home directory was ${about}. It cannot be seen from here, and ${later}. To rule that out, end it there and then remove ${file}.`;
    return `This command cannot see whether a Pylot process is still about to send a summary under an earlier choice or identifier, and one that is could still send it: ${pid === undefined ? file : `${file} cannot be read`}.`;
  }).join(" ");
}

/** What to say about a command that was done, but not within LOCAL_MS. */
export const tookLonger = (ms: number): string =>
  `What this command did is done, but it took ${(ms / 1_000).toFixed(1)} seconds on this machine and not at most ${LOCAL_MS / 1_000}. Until then a summary could still be sent under the earlier choice or identifier.`;

export const isDeletionCode = (code: string): boolean => SECRET.test(code);

/** Where the state is, under an account's home directory. */
export const analyticsDir = (home: string): string => join(home, ...PLACE);

/** The counts of this operating system account; undefined for one without a home directory. */
export function accountCounts(env: Env): Counts | undefined {
  try {
    const { homedir: home } = userInfo();
    return home ? new Counts({ env, home, profileHome: homedir() }) : undefined;
  } catch {
    return undefined;
  }
}
