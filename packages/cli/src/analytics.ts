import { createHash, randomBytes, randomInt } from "node:crypto";
import { Resolver } from "node:dns";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  type AnalyticsConsentState,
  type AnalyticsDay,
  type AnalyticsDisclosure,
  type AnalyticsFailStage,
  type AnalyticsInstall,
  type AnalyticsRoute,
  type AnalyticsStart,
} from "@pylot-devboxes/core";
import { UsageError, UserError } from "./ops/context.js";
import { defaultStateDir } from "./state-dir.js";

/**
 * Opt-in counts, CLI side (openwiki/reference/usage-counts.md). Everything is
 * in ~/.local/state/pylot-devboxes/analytics of the operating system account,
 * which no environment variable moves. `enroll` alone creates it, and needs a
 * person at a terminal. Every other path returns without touching the disk when
 * it is absent. The Cloudflare client loads this module too, so it imports little.
 */

type Env = Record<string, string | undefined>;

const DAY_MS = 86_400_000;
/** The longest a summary may hold up the end of a command, name lookup included. */
export const SEND_TIMEOUT_MS = 1_500;
const DELETE_TIMEOUT_MS = 10_000;
/** A lock older than this was left by a process that died: holders keep it for milliseconds. */
const STALE_LOCK_MS = 5_000;
const LOCK_WAIT_MS = 250;
/** For a command a person waits for: longer than a dead process can hold the lock. */
const PATIENT_MS = STALE_LOCK_MS + 1_000;
const MAX_SEEN = 256;

const utcDay = (now: Date) => now.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => utcDay(new Date(Date.parse(day) + n * DAY_MS));

// ---- what is in force --------------------------------------------------------

/**
 * The published disclosure, or the one of a test receiver on this machine named
 * by PYLOT_ANALYTICS_ENDPOINT. Another endpoint is another recipient, so it never
 * matches a consent given for the published one, nor the other way round.
 */
export function disclosureFor(env: Env): AnalyticsDisclosure {
  const endpoint = env.PYLOT_ANALYTICS_ENDPOINT;
  if (!endpoint) return ANALYTICS_DISCLOSURE;
  return {
    ...ANALYTICS_DISCLOSURE,
    recipient: "local test receiver, not Fellowship",
    infrastructure: "this machine",
    endpoint,
    retention: "up to whoever runs the test receiver",
    network: "the request stays on this machine unless the test receiver passes it on",
  };
}

/** Anything but the published receiver has to be on this machine: an address ending in /v1/day, with no credentials or query. */
export function endpointProblem(endpoint: string): string | undefined {
  if (endpoint === ANALYTICS_DISCLOSURE.endpoint) return undefined;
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

/** An earlier identifier's secret, kept until its last row has expired, so that `delete` still covers it. */
interface Retired {
  secret: string;
  /** The receiver that has the rows. */
  endpoint: string;
  /** The last UTC day to keep it. */
  until: string;
}

interface State {
  v: 1;
  consent: NonNullable<Parameters<typeof evaluateAnalyticsConsent>[0]>;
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
  /** Digests of turns, commands and operations already counted. */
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

const isRetired = (x: unknown): x is Retired[] =>
  Array.isArray(x) && x.every((p) => SECRET.test(p?.secret) && DAY.test(p.until) && typeof p.endpoint === "string");

function isState(x: unknown): x is State {
  const s = x as State;
  const c = s?.consent;
  return (
    s?.v === 1 &&
    typeof c?.schemaVersion === "number" && !Number.isNaN(Date.parse(c.consentedAt)) &&
    [c.recipient, c.endpoint, c.binding].every((t) => typeof t === "string") &&
    SECRET.test(s.secret) &&
    (ANALYTICS_STARTS as readonly string[]).includes(s.start) &&
    DAY.test(s.created) &&
    (s.install === undefined || (ANALYTICS_INSTALLS as readonly string[]).includes(s.install)) &&
    Array.isArray(s.open) && s.open.every((f) => (ANALYTICS_FAIL_STAGES as readonly string[]).includes(f)) &&
    Number.isSafeInteger(s.ops) &&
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

/** The analytics directory. Nothing here creates it except `create`. */
class Files {
  constructor(readonly dir: string) {}
  private get file() {
    return join(this.dir, "state.json");
  }
  /** Secrets whose deletion the receiver has not confirmed. Beside it there is no state: counting is off. */
  private get deleting() {
    return join(this.dir, "deleting.json");
  }
  private get lock() {
    return join(this.dir, "lock");
  }

  present(): boolean {
    return existsSync(this.file);
  }

  /** A file's content, only if it is a regular, private file of this user. */
  private own(file: string): unknown {
    try {
      const info = lstatSync(file);
      if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) || (process.getuid && info.uid !== process.getuid())) return undefined;
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return undefined;
    }
  }

  read(): State | undefined {
    const s = this.own(this.file);
    if (!isState(s)) return undefined;
    // A day in another format is dropped; the secret still has to be there for `delete`.
    return s.today === undefined || AnalyticsDaySchema.safeParse(s.today).success ? s : { ...s, today: undefined };
  }

  undeleted(): Retired[] {
    const list = this.own(this.deleting);
    return isRetired(list) ? list : [];
  }

  /** Atomic, and only in a directory that is still there. */
  private write(file: string, content: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(content) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  }

  /** Keeps only the secrets still to be deleted; with none left, nothing. */
  keepForDeletion(list: Retired[]): void {
    if (!list.length) return void this.remove();
    if (!existsSync(this.dir)) return; // Turned off meanwhile, which printed the codes.
    this.write(this.deleting, list);
    rmSync(this.file, { force: true });
  }

  /**
   * Runs f on the state while no other process can, and stores what it
   * returns. Undefined when there is no state, or when the lock stays taken.
   */
  update<T>(f: (s: State) => { state?: State; result: T }, waitMs = LOCK_WAIT_MS): T | undefined {
    if (!this.present()) return undefined;
    const token = randomBytes(8).toString("hex");
    const mine = () => {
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
        if (Date.now() - statSync(this.lock).mtimeMs > STALE_LOCK_MS) {
          rmSync(this.lock, { force: true });
          continue;
        }
      } catch {
        continue; // Just released.
      }
      if (Date.now() > until) return undefined;
      pause(5);
    }
    try {
      const s = this.read();
      if (!s) return undefined;
      const { state, result } = f(s);
      // The directory may have been removed and made again by a new enable: that one is not ours to write.
      if (state && mine()) this.write(this.file, state);
      return result;
    } finally {
      if (mine()) rmSync(this.lock, { force: true });
    }
  }

  create(s: State): void {
    this.remove();
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.write(this.file, s);
  }

  /** Gone in one step for every other process, which can then no longer write to it. Returns whether anything was there. */
  remove(): boolean {
    const gone = `${this.dir}.removed-${randomBytes(6).toString("hex")}`;
    try {
      renameSync(this.dir, gone);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    // Its own, and any that an interrupted removal left.
    for (const name of readdirSync(dirname(this.dir))) {
      if (name.startsWith(`${basename(this.dir)}.removed-`)) rmSync(join(dirname(this.dir), name), { recursive: true, force: true });
    }
    return true;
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

/** Something a command or MCP operation observed: a success, or the stage of a failure. */
export interface Reached {
  route?: AnalyticsRoute;
  surface: "cli" | "mcp";
  /** `setup` and `created` only clear earlier failures; the others are also reported. */
  did?: "setup" | "create_attempted" | "created" | "ready" | "useful_command" | "useful_turn" | "artifact" | "cleanup";
  failed?: AnalyticsFailStage;
  /** The turn or command observed. Each is counted once, whoever reads it again. */
  key?: string;
  /** A successful MCP operation. Each name is counted once a day. */
  op?: string;
}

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

/** Every secret with rows that may still exist: the current one, if it was ever sent under, and the earlier ones. */
function retire(s: State, day: string): Retired[] {
  const mine = s.sentDay ? [{ secret: s.secret, endpoint: s.consent.endpoint, until: addDays(s.sentDay, ANALYTICS_ROW_DAYS + 1) }] : [];
  return [...mine, ...s.previous].filter((p) => p.until >= day);
}

function replaceSecret(s: State, start: AnalyticsStart, day: string): State {
  const { today: _today, sentDay: _sent, usefulDay: _useful, ...rest } = s;
  return { ...rest, secret: newSecret(), start, created: day, open: [], ops: 0, previous: retire(s, day) };
}

/** The last UTC day of the current identifier, as far as is known today. */
const lastDay = (s: State) => (s.usefulDay ? addDays(s.usefulDay, ANALYTICS_USEFUL_ID_DAYS) : addDays(s.created, ANALYTICS_UNUSED_ID_DAYS - 1));

/** The state as of now: an identifier past its last day is replaced, and another day starts empty. */
function roll(s: State, now: Date): State {
  const day = utcDay(now);
  if (day > lastDay(s)) return replaceSecret(s, "rotation", day);
  const next: State = { ...s, previous: s.previous.filter((p) => p.until >= day) };
  return next.today && next.today.day !== day ? { ...next, today: undefined, open: [], ops: 0 } : next;
}

/** One observation added to the day. */
function applyReached(s: State, e: Reached, now: Date): State {
  const seen = (k: string) => s.seen.includes(digest(k));
  if (e.key && seen(e.key)) return s;
  const opKey = `op:${utcDay(now)}:${e.op}`;
  const op = e.op !== undefined && !seen(opKey);
  if (!e.did && !e.failed && !op) return s;
  // These two only end earlier failures: on a day with nothing else there is nothing to report.
  if (!s.today && !e.failed && !op && (e.did === "setup" || e.did === "created")) return s;
  const t: AnalyticsDay = { ...(s.today ?? blankDay(s, utcDay(now))), install: s.install ?? "unknown" };
  const fresh = s.today === undefined;
  t.surface = fresh || t.surface === e.surface ? e.surface : "both";
  if (e.route && e.route !== "unknown") t.route = t.route === "unknown" || t.route === e.route ? e.route : "mixed";
  const next: State = { ...s, seen: [...s.seen, ...(e.key ? [digest(e.key)] : []), ...(op ? [digest(opKey)] : [])].slice(-MAX_SEEN) };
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
  /** Why the endpoint in force cannot be used. */
  problem?: string;
  enrolled?: { since: string; id: string; created: string; lastDay: string; sentDay?: string; earlier: number };
  /** Identifiers whose deletion was asked for and not confirmed. */
  undeleted: number;
}

export class Counts {
  readonly disclosure: AnalyticsDisclosure;
  private readonly files: Files;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private dirty = false;
  private sending: Promise<void> | undefined;

  /** `home` is the operating system account's, where the state is; `profileHome` is where this Pylot profile is, if elsewhere. */
  constructor(private readonly opts: { env: Env; home: string; profileHome?: string; now?: () => Date; disclosure?: AnalyticsDisclosure; timeoutMs?: number }) {
    this.disclosure = opts.disclosure ?? disclosureFor(opts.env);
    this.files = new Files(analyticsDir(opts.home));
    this.now = opts.now ?? (() => new Date());
    this.timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  }

  private get profileHome() {
    return this.opts.profileHome ?? this.opts.home;
  }

  /** The gate in front of every record and every send: a current consent for exactly what is in force, and an endpoint that may be used. */
  private allowed(s: State | undefined): s is State {
    return s !== undefined && evaluateAnalyticsConsent(s.consent, this.disclosure).send && endpointProblem(this.disclosure.endpoint) === undefined;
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
    const body = this.files.update((s) => {
      const day = utcDay(this.now());
      if (!this.allowed(s) || s.today?.day !== day) return { result: undefined };
      return { state: { ...s, sentDay: day }, result: analyticsBody(s.today) };
    });
    if (body === undefined) return;
    // The receiver says this identifier was deleted. That was a person's request: stop.
    if ((await post(this.disclosure.endpoint, body, this.timeoutMs)) === 410) this.files.remove();
  }

  status(): CountsStatus {
    const s = this.files.read();
    const problem = endpointProblem(this.disclosure.endpoint);
    return {
      consent: evaluateAnalyticsConsent(s?.consent, this.disclosure),
      disclosure: this.disclosure,
      dir: this.files.dir,
      undeleted: this.files.undeleted().length,
      ...(problem ? { problem } : {}),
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
    if (!s) return { body: analyticsBody(blankDay({ secret: "example", start: "enrollment" }, utcDay(now))).replace(analyticsId("example"), "0".repeat(32)), example: true, empty: true };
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
    const problem = endpointProblem(this.disclosure.endpoint);
    if (problem) throw new UsageError(`cannot turn on usage counts: the endpoint ${problem}. Nothing was recorded`);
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
    const old = this.files.read();
    const install = old?.install ?? installKind(profileBirths(this.opts.env, this.profileHome, used ? stateDir : undefined), now.getTime());
    const previous = old ? retire(old, day) : this.files.undeleted();
    this.files.create({ v: 1, consent: consentFor(this.disclosure, now), secret: newSecret(), start: "enrollment", created: day, ...(install ? { install } : {}), open: [], ops: 0, seen: [], previous });
  }

  /** Off at once: removes everything kept here. Returns the deletion codes, which exist nowhere else afterwards. */
  disable(): { removed: boolean; codes: string[] } {
    const s = this.files.read();
    const kept = s ? [s, ...s.previous] : this.files.undeleted();
    return { removed: this.files.remove(), codes: kept.map((p) => p.secret) };
  }

  /** A new identifier, unconnected to the last one, whose deletion code is returned. Undefined when counting is off. */
  reset(): string | undefined {
    return this.files.update((s) => (this.allowed(s) ? { state: replaceSecret(s, "reset", utcDay(this.now())), result: s.secret } : { result: undefined }), PATIENT_MS);
  }

  /**
   * Stop counting, then ask the receiver to delete what was sent: under `code`,
   * or else under every identifier held here. Works without a consent. `show`
   * gets the codes before anything is asked. A secret is forgotten only once the
   * receiver confirmed its deletion, so this can be repeated. Undefined when
   * there is nothing to delete by.
   */
  async delete(show: (codes: string[]) => void, code?: string): Promise<{ left: number; status?: number } | undefined> {
    const day = utcDay(this.now());
    const held = (): Retired[] => {
      if (!this.files.present()) return this.files.undeleted();
      const list = this.files.update((s) => {
        const all = [{ secret: s.secret, endpoint: s.consent.endpoint, until: addDays(day, ANALYTICS_ROW_DAYS + 1) }, ...s.previous];
        this.files.keepForDeletion(all);
        return { result: all };
      }, PATIENT_MS);
      if (!list && this.files.read()) throw new UserError("another Pylot process is using the usage counts file; try again");
      return list ?? [];
    };
    let left = code === undefined ? held() : [{ secret: code, endpoint: this.disclosure.endpoint, until: day }];
    if (!left.length) return undefined;
    if (code === undefined) show(left.map((p) => p.secret));
    while (left.length) {
      const { secret, endpoint } = left[0]!;
      const problem = endpointProblem(endpoint);
      if (problem) throw new UsageError(`cannot ask for deletion: the endpoint ${problem}`);
      const status = await post(endpoint.replace(/\/v1\/day$/, "/v1/delete"), JSON.stringify({ secret }), DELETE_TIMEOUT_MS);
      if (status !== 204) return { left: left.length, ...(status !== undefined ? { status } : {}) };
      left = left.slice(1);
      if (code === undefined) this.files.keepForDeletion(left);
    }
    return { left: 0 };
  }
}

export const isDeletionCode = (code: string): boolean => SECRET.test(code);

/** Where the state is, under an account's home directory. */
export const analyticsDir = (home: string): string => join(home, ".local", "state", "pylot-devboxes", "analytics");

/** The counts of this operating system account; undefined for one without a home directory. */
export function accountCounts(env: Env): Counts | undefined {
  try {
    const { homedir: home } = userInfo();
    return home ? new Counts({ env, home, profileHome: homedir() }) : undefined;
  } catch {
    return undefined;
  }
}
