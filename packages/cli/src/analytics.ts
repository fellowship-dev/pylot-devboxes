import { createHash, createHmac, randomBytes, randomInt } from "node:crypto";
import { Resolver } from "node:dns";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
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
import { UsageError, UserError } from "./ops/context.js";
import { defaultStateDir } from "./state-dir.js";

/**
 * Opt-in counts, CLI side (openwiki/reference/usage-counts.md). Everything is
 * in ~/.local/state/pylot-devboxes/analytics of the operating system account,
 * which no environment variable moves and no symbolic link may redirect. `enroll`
 * alone creates it, and needs a person at a terminal. Every other path returns
 * without touching the disk when it is absent. The Cloudflare client loads this module too, so it imports little.
 */

type Env = Record<string, string | undefined>;

const DAY_MS = 86_400_000;
/** The longest a summary may hold up the end of a command, the wait for the lock and the name lookup included. */
export const SEND_TIMEOUT_MS = 1_500;
const DELETE_TIMEOUT_MS = 10_000;
/** A lock older than this was left by a process that died: holders keep it for milliseconds. */
const STALE_LOCK_MS = 5_000;
const LOCK_WAIT_MS = 250;
/** For a command a person waits for: longer than a dead process can hold the lock. */
const PATIENT_MS = STALE_LOCK_MS + 1_000;
const MAX_SEEN = 256;
const MAX_STARTED = 256;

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
 * Why PYLOT_ANALYTICS_ENDPOINT cannot be used. It takes an address on this
 * machine that ends in /v1/day, without credentials or query, and no other: the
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
  return u.pathname.endsWith("/v1/day") ? undefined : "must end in /v1/day";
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

/** An earlier identifier's code, kept until its last row has expired, so that `delete` still covers it. */
interface Retired extends Code {
  /** The last UTC day to keep it. */
  until: string;
}

type Surface = Exclude<AnalyticsSurface, "both">;

interface State {
  v: 1;
  consent: AnalyticsConsent;
  /** Ties `consent` to this home, this user and this enable (Files.sealOf). */
  seal: string;
  secret: string;
  start: AnalyticsStart;
  /** UTC day the secret was created. */
  created: string;
  /** The first UTC day with a useful command, turn or artifact under this secret. */
  usefulDay?: string;
  /** Undefined until a Pylot profile exists to judge it by. */
  install?: AnalyticsInstall;
  today?: AnalyticsDay;
  /** Today's failed stages with no later success there, oldest first. */
  open: AnalyticsFailStage[];
  /** Today's successful MCP operations. */
  ops: number;
  /** Digests of turns, commands and boots started here whose end was not seen yet, and what started each. */
  started: [string, Surface][];
  /** Digests of what was counted today: ends, and MCP operations. */
  seen: string[];
  /** The last day a summary was sent under this secret. */
  sentDay?: string;
  firstCreateAt?: string;
  ttfuDone?: boolean;
  previous: Retired[];
}

const SECRET = /^[0-9a-f]{64}$/;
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
    (ANALYTICS_STARTS as readonly string[]).includes(s.start) &&
    DAY.test(s.created) &&
    (s.install === undefined || (ANALYTICS_INSTALLS as readonly string[]).includes(s.install)) &&
    Array.isArray(s.open) && s.open.every((f) => (ANALYTICS_FAIL_STAGES as readonly string[]).includes(f)) &&
    Number.isSafeInteger(s.ops) &&
    Array.isArray(s.started) && s.started.every((p) => Array.isArray(p) && typeof p[0] === "string" && ["cli", "mcp"].includes(p[1])) &&
    Array.isArray(s.seen) && s.seen.every((k) => typeof k === "string") &&
    (s.sentDay === undefined || DAY.test(s.sentDay)) &&
    (s.firstCreateAt === undefined || !Number.isNaN(Date.parse(s.firstCreateAt))) &&
    (s.usefulDay === undefined || DAY.test(s.usefulDay)) &&
    isRetired(s.previous)
  );
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Where the state is, below an account's home directory. */
const PLACE = [".local", "state", "pylot-devboxes", "analytics"];
const uid = () => process.getuid?.() ?? -1;
const mine = (info: { uid: number | bigint }) => !process.getuid || Number(info.uid) === uid();

/**
 * The analytics directory. Only `enroll` creates it. Every use first walks from
 * the home directory down and stops at a link or at anything of another user.
 */
class Files {
  private readonly home: string;
  readonly dir: string;
  private gaveUpAt = -Infinity;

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
  /** This enable's key. It is never written into the state file, so a copy of that file alone is worth nothing. */
  private get key() {
    return join(this.dir, "enrollment.key");
  }
  /** Codes whose deletion the receiver has not confirmed. Only a 204, or a `disable` that prints them, removes one. */
  private get deleting() {
    return join(this.dir, "deleting.json");
  }
  private get lock() {
    return join(this.dir, "lock");
  }

  /** Whether the directory is there, or what is in the way to it. `make` creates what is missing. */
  private walk(make = false): { there: boolean; problem?: string } {
    let at = this.home;
    for (const name of PLACE) {
      at = join(at, name);
      try {
        if (make && !lstatSync(at, { throwIfNoEntry: false })) mkdirSync(at, { mode: 0o700 });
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
   * The seal of a consent given here: a MAC under this enable's key over the
   * consent, the home directory, the user, and the key file itself (its inode
   * and creation time). A copy in another home, of another user, or of a whole
   * directory that was since removed has another seal and reads as off.
   */
  private sealOf(c: AnalyticsConsent): string | undefined {
    const key = this.open(this.key, true);
    if (!key || !SECRET.test(key.text)) return undefined;
    return createHmac("sha256", key.text)
      .update(JSON.stringify([this.home, uid(), String(key.info.ino), String(key.info.birthtimeNs), c.schemaVersion, c.consentedAt, c.recipient, c.endpoint, c.binding]))
      .digest("hex");
  }

  /** The state, only if its consent was given here. The one place a consent is read. */
  read(): State | undefined {
    if (!this.walk().there) return undefined;
    const s = this.json(this.file, true);
    if (!isState(s) || s.seal !== this.sealOf(s.consent)) return undefined;
    // A day in another format is dropped; the secret still has to be there for `delete`.
    return s.today === undefined || AnalyticsDaySchema.safeParse(s.today).success ? s : { ...s, today: undefined };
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

  /** Atomic, and only in a directory that is still there. */
  private write(file: string, content: string): void {
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmp, content, { mode: 0o600, flag: "wx" });
    renameSync(tmp, file);
  }
  private writeJson(file: string, content: unknown): void {
    this.write(file, JSON.stringify(content) + "\n");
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
    for (const until = Date.now() + waitMs; ; ) {
      try {
        writeFileSync(this.lock, token, { flag: "wx", mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined; // Turned off meanwhile.
      }
      try {
        if (Date.now() - lstatSync(this.lock).mtimeMs > STALE_LOCK_MS) {
          rmSync(this.lock, { force: true });
          continue;
        }
      } catch {
        continue; // Just released.
      }
      if (Date.now() > until) {
        this.gaveUpAt = Date.now();
        return undefined;
      }
      pause(5);
    }
    try {
      return f(held);
    } finally {
      if (held()) rmSync(this.lock, { force: true });
    }
  }

  /**
   * Runs f on the state while no other process can, and stores what it
   * returns. Undefined when no consent was given here, or when the lock stays
   * taken. One command waits for a taken lock once, not at every step.
   */
  update<T>(f: (s: State) => { state?: State; result: T }, waitMs = Date.now() - this.gaveUpAt < STALE_LOCK_MS ? 0 : LOCK_WAIT_MS): T | undefined {
    if (!this.present()) return undefined;
    return this.locked((held) => {
      const s = this.read();
      if (!s) return undefined;
      const { state, result } = f(s);
      // The directory may have been removed and made again by a new enable: that one is not ours to write.
      if (state && held()) this.writeJson(this.file, state);
      return result;
    }, waitMs);
  }

  /** Records a consent given here just now, under a new key. Codes that wait for their deletion stay. */
  enroll(s: Omit<State, "seal">): void {
    const { there, problem } = this.walk(true);
    if (!there) throw new UserError(`usage counts stay off: ${problem ?? `${this.dir} cannot be created`}`);
    chmodSync(this.dir, 0o700);
    const done = this.locked(() => {
      rmSync(this.file, { force: true });
      this.write(this.key, newSecret());
      this.writeJson(this.file, { ...s, seal: this.sealOf(s.consent) });
      return true;
    }, PATIENT_MS);
    if (!done) throw new UserError("another Pylot process is using the usage counts file, so they stay off; try again");
  }

  /** Off, with only these codes left; with none, nothing. */
  private keepOnly(codes: Code[]): void {
    if (!codes.length) return void this.remove();
    this.writeJson(this.deleting, distinct(codes));
    for (const file of [this.file, this.key]) rmSync(file, { force: true });
  }

  /**
   * Turns counting off before a deletion and keeps every code for it, `extra`
   * too. Where nothing is kept, nothing is written: then only `extra` is returned.
   */
  revoke(extra: Code[]): Code[] {
    const any = () => existsSync(this.file) || existsSync(this.deleting);
    if (!this.walk().there || !any()) return distinct(extra);
    const all = this.locked(() => {
      const { current, previous, undeleted } = this.codes();
      const codes = distinct([...(current ? [current] : []), ...previous, ...undeleted, ...(any() ? extra : [])]);
      this.keepOnly(codes);
      return distinct([...codes, ...extra]);
    }, PATIENT_MS);
    if (all) return all;
    if (!this.walk().there) return distinct(extra); // Turned off meanwhile, which printed the codes.
    throw new UserError("another Pylot process is using the usage counts file; try again");
  }

  /** The receiver says `id` was deleted: off, if that still is the identifier in use. The codes of others stay. */
  revokeDeleted(id: string, waitMs: number): void {
    this.locked(() => {
      const s = this.read();
      if (s && analyticsId(s.secret) === id) this.keepOnly([...s.previous, ...this.codes().undeleted]);
    }, waitMs);
  }

  /** The receiver confirmed this one deletion. */
  confirmed(code: Code): void {
    this.locked(() => {
      const left = this.codes().undeleted.filter((c) => c.secret !== code.secret || c.endpoint !== code.endpoint);
      if (left.length) this.writeJson(this.deleting, left);
      else if (existsSync(this.file)) rmSync(this.deleting, { force: true }); // Turned on again meanwhile.
      else this.remove();
    }, PATIENT_MS);
  }

  /**
   * Gone in one step for every other process, which can then no longer write to
   * it. Returns the codes that were there; undefined if nothing was. `leftovers`
   * also clears what an interrupted removal left; only a caller that shows the
   * codes may ask for that.
   */
  remove(leftovers = false): string[] | undefined {
    const at = this.walk();
    if (at.problem) return undefined;
    const parent = dirname(this.dir);
    const gone: string[] = [];
    if (at.there) {
      const name = `${basename(this.dir)}.removed-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(this.dir, join(parent, name));
        gone.push(name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (leftovers && existsSync(parent)) {
      for (const d of readdirSync(parent, { withFileTypes: true })) {
        if (d.isDirectory() && d.name.startsWith(`${basename(this.dir)}.removed-`) && !gone.includes(d.name)) gone.push(d.name);
      }
    }
    if (!gone.length) return undefined;
    const codes = gone.flatMap((name) => {
      const { current, previous, undeleted } = this.codesIn(join(parent, name));
      rmSync(join(parent, name), { recursive: true, force: true });
      return [...(current ? [current] : []), ...previous, ...undeleted];
    });
    return distinct(codes).map((c) => c.secret);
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
  /** `setup` and `created` only clear earlier failures; the others are also reported. */
  did?: "setup" | "create_attempted" | "created" | "ready" | "useful_command" | "useful_turn" | "artifact" | "cleanup";
  failed?: AnalyticsFailStage;
  /** A turn, command or boot that was just started. Nothing is counted yet. */
  began?: string;
  /**
   * The turn, command or boot whose end this is. It counts only if it began
   * here, once, whoever sees the end first: a good end is an MCP operation if it
   * began through MCP. Looking at anything else counts nothing.
   */
  key?: string;
  /** A successful MCP operation that is over when its call returns. Each name is counted once a day. */
  op?: string;
}

/** The name of a devbox's boot, as `began` and `key`. */
export const bootOf = (devboxId: string): string => `boot:${devboxId}`;

/**
 * What the end of a turn or command showed. One that was aborted or still runs
 * shows nothing. A command counts as useful when it exits 0; any other end is
 * a failure of that stage.
 */
export function turnReached(t: { id: string; kind?: string; status: string; exitCode?: number | null }): Pick<Reached, "did" | "failed" | "key"> | undefined {
  if (t.kind !== undefined && t.kind !== "exec") return undefined; // Maintenance, not work.
  const exec = t.kind === "exec";
  const stage = exec ? "command" : "turn";
  if (t.status === "unreachable") return { failed: stage };
  if (t.status === "failed" || (t.status === "done" && exec && t.exitCode !== 0)) return { failed: stage, key: t.id };
  return t.status === "done" ? { did: exec ? "useful_command" : "useful_turn", key: t.id } : undefined;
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
};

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
  return { ...rest, secret: newSecret(), start, created: day, open: [], ops: 0, seen: [], previous: retire(s, day) };
}

/** The last UTC day of the current identifier, as far as is known today. Its first useful day, or the day it was made, is the first of the days it has. */
const lastDay = (s: State) => (s.usefulDay ? addDays(s.usefulDay, ANALYTICS_USEFUL_ID_DAYS - 1) : addDays(s.created, ANALYTICS_UNUSED_ID_DAYS - 1));

/** The state as of now: an identifier past its last day is replaced, and another day starts empty. */
function roll(s: State, now: Date): State {
  const day = utcDay(now);
  if (day > lastDay(s)) return replaceSecret(s, "rotation", day);
  const next: State = { ...s, previous: s.previous.filter((p) => p.until >= day) };
  return next.today && next.today.day !== day ? { ...next, today: undefined, open: [], ops: 0 } : next;
}

const widen = (a: AnalyticsSurface, b: AnalyticsSurface): AnalyticsSurface => (a === b ? a : "both");

/** `day` with the surface and route of an observation added. */
function usedBy(day: AnalyticsDay, surface: AnalyticsSurface, route: AnalyticsRoute = "unknown"): AnalyticsDay {
  const routes = route === "unknown" || route === day.route ? day.route : day.route === "unknown" ? route : "mixed";
  return { ...day, surface: widen(day.surface, surface), route: routes };
}

/** One observation added to the state. What it holds afterwards does not depend on who saw an end first. */
function applyReached(before: State, e: Reached, now: Date): State {
  let s = before;
  const mark = (name: string) => digest(`${utcDay(now)}:${name}`);
  if (e.began !== undefined) {
    const began = digest(e.began);
    s = { ...s, started: [...s.started.filter(([k]) => k !== began), [began, e.surface] as [string, Surface]].slice(-MAX_STARTED) };
  }
  let surface: AnalyticsSurface = e.surface;
  let opName = e.op;
  const marks: string[] = [];
  if (e.key !== undefined) {
    const key = digest(e.key);
    const origin = s.started.find(([k]) => k === key)?.[1];
    if (origin === undefined) {
      // It did not begin here, or is counted. Reading today's result through the other surface still uses both.
      if (!s.today || !s.seen.includes(mark(`end:${e.key}`))) return s;
      return { ...s, today: usedBy(s.today, e.surface, e.route) };
    }
    s = { ...s, started: s.started.filter(([k]) => k !== key) };
    marks.push(mark(`end:${e.key}`));
    surface = widen(origin, e.surface);
    if (origin === "mcp" && (e.did === "useful_command" || e.did === "useful_turn")) opName = `ended:${e.key}`;
  }
  const op = opName !== undefined && !s.seen.includes(mark(`op:${opName}`));
  if (op) marks.push(mark(`op:${opName}`));
  if (!e.did && !e.failed && !op) return s;
  // These two only end earlier failures: on a day with nothing else there is nothing to report.
  if (!s.today && !e.failed && !op && (e.did === "setup" || e.did === "created")) return s;
  const t: AnalyticsDay = { ...usedBy(s.today ?? { ...blankDay(s, utcDay(now)), surface }, surface, e.route), install: s.install ?? "unknown" };
  const next: State = { ...s, seen: [...s.seen, ...marks].slice(-MAX_SEEN) };
  if (op) next.ops = s.ops + 1;
  t.mcp_ops = opsRange(next.ops);
  let open = s.open;
  const did = e.did;
  if (did) {
    open = open.filter((f) => f !== "unknown" && !CLEARS[did].includes(f));
    if (did !== "setup" && did !== "created") t[did] = true;
    if (did === "create_attempted") next.firstCreateAt ??= now.toISOString();
    if ((USEFUL as readonly string[]).includes(did)) {
      t.ready = true; // Nothing useful comes out of a box that never was.
      next.usefulDay ??= utcDay(now);
      if (next.firstCreateAt && !next.ttfuDone) {
        t.ttfu = ttfuRange(now.getTime() - Date.parse(next.firstCreateAt));
        next.ttfuDone = true;
      }
    }
  }
  if (e.failed && e.failed !== "none") open = [...open.filter((f) => f !== e.failed), e.failed];
  next.open = open;
  t.fail_stage = open.at(-1) ?? "none";
  next.today = t;
  return next;
}

// ---- requests ------------------------------------------------------------------------

/**
 * POSTs a body and resolves with the status, or undefined when there was no
 * answer in time. One request, no redirect, no cookie or authorization. Its
 * name lookup and socket end with it, so a dead network cannot hold the process.
 */
function post(endpoint: string, body: string, timeoutMs: number): Promise<number | undefined> {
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
    req.end(body);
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
  /** A state is there that reads as off: it was copied, changed, or others can read it. */
  foreign?: boolean;
  enrolled?: { since: string; id: string; created: string; lastDay: string; sentDay?: string; earlier: number };
  /** Identifiers whose deletion was asked for and not confirmed. */
  undeleted: number;
}

export class Counts {
  readonly disclosure: AnalyticsDisclosure;
  private readonly problem: string | undefined;
  private readonly files: Files;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private dirty = false;
  private sending: Promise<void> | undefined;

  /** `home` is the operating system account's, where the state is; `profileHome` is where this Pylot profile is, if elsewhere. */
  constructor(private readonly opts: { env: Env; home: string; profileHome?: string; now?: () => Date; disclosure?: AnalyticsDisclosure; timeoutMs?: number }) {
    this.disclosure = opts.disclosure ?? disclosureFor(opts.env);
    const override = opts.env.PYLOT_ANALYTICS_ENDPOINT;
    this.problem = override ? endpointProblem(override) : undefined;
    this.files = new Files(opts.home);
    this.now = opts.now ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  }

  private get profileHome() {
    return this.opts.profileHome ?? this.opts.home;
  }

  /** The gate in front of every record and every send: a current consent for exactly what is in force, and an endpoint that may be used. */
  private allowed(s: State | undefined): s is State {
    return s !== undefined && evaluateAnalyticsConsent(s.consent, this.disclosure).send && this.problem === undefined;
  }

  private today(): string | undefined {
    const s = this.files.read();
    return this.allowed(s) && s.today ? analyticsBody(s.today) : undefined;
  }

  /** Runs f, which starts other Pylot commands that record and leave the sending to this one (PYLOT_ANALYTICS=hold). */
  async around<T>(f: () => Promise<T>): Promise<T> {
    const before = this.today();
    try {
      return await f();
    } finally {
      if (this.today() !== before) this.dirty = true;
    }
  }

  /** Record something that just happened. Without a current consent it does nothing. Never throws, prints or sends. */
  note(e: Reached): void {
    try {
      if (this.opts.env.PYLOT_ANALYTICS === "off" || !this.files.present() || !this.allowed(this.files.read())) return;
      const changed = this.files.update((s) => {
        if (!this.allowed(s)) return { result: false };
        const now = this.now();
        const rolled = roll(s, now);
        rolled.install ??= installKind(profileBirths(this.opts.env, this.profileHome), Date.parse(s.consent.consentedAt));
        const state = applyReached(rolled, e, now);
        return { state, result: state.today !== undefined && (!s.today || analyticsBody(state.today) !== analyticsBody(s.today)) };
      });
      if (changed) this.dirty = true;
    } catch {
      // Counting never affects the command.
    }
  }

  /**
   * Send today's summary if this process changed it: one request with a hard
   * time limit. What fails is not kept or repeated. Call it after the output. Never throws.
   */
  async flush(): Promise<void> {
    while (this.sending) await this.sending; // Changes of a long-lived server that arrive meanwhile go together in one request.
    if (!this.dirty || this.opts.env.PYLOT_ANALYTICS === "hold") return;
    this.dirty = false;
    this.sending = this.send()
      .catch(() => undefined)
      .finally(() => (this.sending = undefined));
    await this.sending;
  }

  private async send(): Promise<void> {
    const until = performance.now() + this.timeoutMs;
    const sent = this.files.update((s) => {
      const day = utcDay(this.now());
      if (!this.allowed(s) || s.today?.day !== day) return { result: undefined };
      return { state: { ...s, sentDay: day }, result: { body: analyticsBody(s.today), id: s.today.id } };
    });
    const left = until - performance.now();
    if (sent === undefined || left <= 0) return;
    // Only 410 changes anything here: a person had this identifier deleted, so stop. Every other answer, 503 from a closed receiver included, loses this summary.
    if ((await post(this.disclosure.endpoint, sent.body, left)) === 410) this.files.revokeDeleted(sent.id, Math.max(0, until - performance.now()));
  }

  status(): CountsStatus {
    const s = this.files.read();
    const blocked = this.files.problem;
    return {
      consent: evaluateAnalyticsConsent(s?.consent, this.disclosure),
      disclosure: this.disclosure,
      dir: this.files.dir,
      undeleted: this.files.codes().undeleted.length,
      ...(this.problem ? { problem: this.problem } : {}),
      ...(blocked ? { blocked } : {}),
      ...(!s && this.files.present() ? { foreign: true } : {}),
      ...(s
        ? { enrolled: { since: s.consent.consentedAt, id: analyticsId(s.secret), created: s.created, lastDay: lastDay(s), ...(s.sentDay ? { sentDay: s.sentDay } : {}), earlier: s.previous.length } }
        : {}),
    };
  }

  /** The exact body for today. Without a current consent it is an example: no identifier exists, and nothing is written. */
  preview(): { body: string; example: boolean; empty: boolean } {
    const now = this.now();
    const s = this.allowed(this.files.read())
      ? this.files.update((current) => {
          const state = roll(current, now);
          return { state, result: state };
        })
      : undefined;
    if (!s) return { body: exampleBody(now), example: true, empty: true };
    return { body: analyticsBody(s.today ?? blankDay(s, utcDay(now))), example: false, empty: s.today === undefined };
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
    io.write(describe(this.disclosure, this.preview().body));
    const letters = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const code = Array.from({ length: 6 }, () => letters[randomInt(letters.length)]).join("");
    io.write(`\nTo turn this on, type ${code} and press Enter. Anything else leaves it off: `);
    const typed = (await io.readLine())?.trim().toUpperCase();
    if (typed !== code) throw new UserError("the code did not match, so usage counts stay off. Nothing was recorded");
    const now = this.now();
    const day = utcDay(now);
    const stateDir = defaultStateDir(this.opts.env, this.profileHome);
    const used = existsSync(stateDir) && readdirSync(stateDir).some((name) => !name.startsWith("analytics"));
    const { current, previous } = this.files.codes();
    // One that was never sent under has no rows to delete.
    const last = current && (current.sentDay || !current.whole) ? [{ secret: current.secret, endpoint: current.endpoint, until: rowsUntil(current.sentDay ?? day) }] : [];
    const install = this.files.read()?.install ?? installKind(profileBirths(this.opts.env, this.profileHome, used ? stateDir : undefined), now.getTime());
    this.files.enroll({
      v: 1, consent: consentFor(this.disclosure, now), secret: newSecret(), start: "enrollment", created: day, ...(install ? { install } : {}),
      open: [], ops: 0, started: [], seen: [], previous: [...last, ...previous].filter((p) => p.until >= day),
    });
  }

  /** Off at once: removes everything kept here. Returns the deletion codes, which exist nowhere else afterwards. */
  disable(): { removed: boolean; codes: string[] } {
    const codes = this.files.remove(true);
    return { removed: codes !== undefined, codes: codes ?? [] };
  }

  /** A new identifier, unconnected to the last one, whose deletion code is returned. Undefined when counting is off. */
  reset(): string | undefined {
    return this.files.update((s) => (this.allowed(s) ? { state: replaceSecret(s, "reset", utcDay(this.now())), result: s.secret } : { result: undefined }), PATIENT_MS);
  }

  /**
   * Turn counts off, then ask for the deletion of everything sent from here and
   * of what was sent under `code`. Works without a consent. `show` gets every
   * code before anything is asked. A code kept here is forgotten only after the
   * receiver's own 204 for it, so this can be repeated. Undefined when there is
   * nothing to delete by.
   */
  async delete(show: (codes: string[]) => void, code?: string): Promise<{ left: number; kept: boolean; status?: number } | undefined> {
    const given = code !== undefined && isDeletionCode(code) && !this.problem;
    const codes = this.files.revoke(given ? [{ secret: code, endpoint: this.disclosure.endpoint }] : []);
    if (code !== undefined && !given) {
      const why = this.problem ? `the endpoint ${this.problem}` : "--code is the 64-character code that `pylot devbox analytics disable` printed";
      throw new UsageError(`nothing was asked for: ${why}. Usage counts are off${codes.length ? ", and the codes of this machine are kept: run pylot devbox analytics delete again" : ""}`);
    }
    if (!codes.length) return undefined;
    show([...new Set(codes.map((c) => c.secret))]);
    let left = 0;
    let status: number | undefined;
    const silent = new Set<string>();
    for (const c of codes) {
      // A kept code only ever goes to the published receiver or to one on this machine.
      const usable = (c.endpoint === ANALYTICS_DISCLOSURE.endpoint || !endpointProblem(c.endpoint)) && !silent.has(c.endpoint);
      const answer = usable ? await post(c.endpoint.replace(/\/v1\/day$/, "/v1/delete"), JSON.stringify({ secret: c.secret }), DELETE_TIMEOUT_MS) : undefined;
      if (answer === 204) {
        this.files.confirmed(c);
        continue;
      }
      if (answer === undefined) silent.add(c.endpoint); // Not worth another wait.
      left++;
      status ??= answer;
    }
    return { left, kept: this.files.codes().undeleted.length > 0, ...(status !== undefined ? { status } : {}) };
  }
}

/** What a first body looks like, with an identifier that is nobody's. */
export const exampleBody = (now: Date): string =>
  analyticsBody({ ...blankDay({ secret: "", start: "enrollment" }, utcDay(now)), id: "0".repeat(32) });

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
