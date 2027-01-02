import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { ANALYTICS_DISCLOSURE, ANALYTICS_FIELDS, analyticsId, type AnalyticsDay, type AnalyticsDisclosure } from "@pylot-devboxes/core";
import { analyticsDir, bootOf, Counts, disclosureFor, endInstant, endpointProblem, enrollmentRefusal, moment, turnReached, type EnrollIo, type Moment, type Reached, type Standing } from "./analytics.js";
import { describeDisclosure } from "./analytics-command.js";
import { identity, look, mark } from "./analytics-sender.js";
import { run, type Deps } from "./app.js";

const ample = () => 1_000;
const T0 = Date.parse("2027-01-05T12:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;

interface Seen { url: string; method: string; headers: IncomingMessage["headers"]; raw: string[]; body: string }
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

/** A receiver on this machine. `answer` decides the response; without a call to end, it hangs. */
async function receiver(answer: (res: ServerResponse, body: string) => void = (res) => void res.writeHead(204).end()) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      seen.push({ url: req.url!, method: req.method!, headers: req.headers, raw: req.rawHeaders, body });
      answer(res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, origin, endpoint: `${origin}/v1/day` };
}

/** A person at a terminal who types what the screen asks for, or `typed`. */
function person(over: Partial<EnrollIo> & { typed?: string | undefined; says?: boolean } = {}) {
  let screen = "";
  const io: EnrollIo = {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    write: (s) => void (screen += s),
    readLine: async () => ("typed" in over ? over.typed : /type ([A-Z0-9]{6}) and press Enter/.exec(screen)![1]),
    ...over,
  };
  return { io, screen: () => screen };
}

/** Most events here are commands that begin and end at once: what is in force when they are recorded is what was in force when they began. */
class AtOnce extends Counts {
  override note(...[e, ...by]: [e: Reached, by?: Standing]): void {
    super.note(e, by.length ? by[0] : this.standing());
  }
}

function home(env: Record<string, string> = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pylot-counts-")));
  const clock = { t: T0 };
  const files = () => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.includes("analytics")).sort() : []);
  const counts = (over: { env?: Record<string, string>; disclosure?: AnalyticsDisclosure; timeoutMs?: number } = {}) =>
    new AtOnce({ env: { ...env, ...over.env }, home: dir, now: () => new Date(clock.t), ...(over.disclosure ? { disclosure: over.disclosure } : {}), ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}) });
  const state = analyticsDir(dir);
  /** The key file of the enable or reset in force. */
  const key = () => join(state, readdirSync(state).find((f) => f.startsWith("enrollment.key"))!);
  return { dir, clock, files, counts, state, key, file: join(state, "state.json"), read: () => JSON.parse(readFileSync(join(state, "state.json"), "utf8")) };
}

async function enrolled(endpoint = "http://127.0.0.1:9/v1/day") {
  const h = home({ PYLOT_ANALYTICS_ENDPOINT: endpoint });
  h.clock.t = T0 - 1; // What ends at the instant of the enable does not count.
  await h.counts().enroll(person().io, describeDisclosure);
  h.clock.t = T0;
  return h;
}
/** A reset, and the next millisecond. */
const reset = (h: { clock: { t: number }; counts(): Counts }) => { h.counts().reset(); h.clock.t += 1; };
const body = (c: Counts) => JSON.parse(c.preview().body) as AnalyticsDay;
const cli = (e: Partial<Reached>): Reached => ({ surface: "cli", route: "aws", ...e });
const mcp = (e: Partial<Reached>): Reached => ({ surface: "mcp", route: "aws", ...e });
/** The same moment as an end's `endedAt`. */
const at = (h: { clock: { t: number } }) => ({ endedAt: new Date(h.clock.t).toISOString() });
/** A turn or command that began here and ended, now unless `e` says when. */
const through = (c: AtOnce, e: Partial<Reached> & { key: string }, by = cli) => {
  const now = (c as unknown as { now(): Date }).now().toISOString();
  c.note(by({ began: e.key }));
  c.note(by({ endedAt: now, ...e }));
};
/**
 * How many milliseconds f let itself wait, for a lock and for an answer, by the
 * waits it asked for. How long it took also depends on how busy this machine is.
 */
async function allowed(f: () => unknown): Promise<number> {
  const [pauses, timers] = [vi.spyOn(Atomics, "wait"), vi.spyOn(globalThis, "setTimeout")];
  try {
    await f();
    return [...pauses.mock.calls.map((c) => c[3]), ...timers.mock.calls.map((c) => c[1])].reduce<number>((sum, ms) => sum + Number(ms), 0);
  } finally {
    pauses.mockRestore();
    timers.mockRestore();
  }
}
/** More results than the local list holds: everything counted before is forgotten. */
const crowd = (h: { file: string; read(): { counted: unknown[] } }) => {
  const s = h.read();
  writeFileSync(h.file, JSON.stringify({ ...s, counted: Array.from({ length: 2_048 }, (_, i) => [`newer-${i}`, "2027-01-05"]) }), { mode: 0o600 });
};

/** `pylot devbox analytics` in the home `h`. */
function cliOf(h: ReturnType<typeof home>, who = person(), c: Counts = h.counts()) {
  const [out, err] = [[] as string[], [] as string[]];
  const deps = {
    config: { config: { provider: "lambda-microvm", recipesDir: "/r" }, sources: {}, file: "/c", fileFound: false },
    provider: async () => { throw new Error("unused"); }, broker: async () => { throw new Error("unused"); },
    bundler: {}, resolveSha: async () => undefined, runtimeClient: () => { throw new Error("unused"); }, recipes: {},
    clock: { now: () => new Date(h.clock.t), sleep: async () => {} },
    out: { write: (s: string) => void out.push(s), error: (s: string) => void err.push(s), color: false },
    analytics: { counts: c, io: () => who.io },
    version: "2.27.0",
  } as unknown as Deps;
  return { run: (...args: string[]) => run(deps, ["devbox", "analytics", ...args]), out: () => out.splice(0).join(""), err: () => err.splice(0).join("") };
}

describe("without a person's enable", () => {
  it("every command and event leaves the disk untouched and sends nothing", async () => {
    const r = await receiver();
    const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    c.note(cli({ failed: "boot" }));
    await c.around(async () => undefined);
    await c.flush();
    expect(c.status().consent).toEqual({ state: "off", send: false });
    expect(c.preview()).toMatchObject({ example: true, empty: true });
    expect(JSON.parse(c.preview().body).id).toBe("0".repeat(32));
    expect(c.disable()).toEqual({ removed: false, codes: [] });
    expect(c.reset()).toBeUndefined();
    expect(await c.delete(() => { throw new Error("no code to show"); })).toBeUndefined();
    expect(readdirSync(h.dir)).toEqual([]);
    expect(r.seen).toEqual([]);
  });

  it("enable is refused off a terminal, in CI, in an agent's environment, and on a wrong or missing code", async () => {
    const h = home();
    const refused: [Record<string, string>, Parameters<typeof person>[0], RegExp][] = [
      [{}, { stdinIsTTY: false }, /interactive terminal/],
      [{}, { stdoutIsTTY: false }, /interactive terminal/],
      [{ CI: "true" }, {}, /refused in CI \(CI is set\)/],
      [{ GITHUB_ACTIONS: "1" }, {}, /refused in CI/],
      [{ CLAUDECODE: "1" }, {}, /coding agent's environment \(CLAUDECODE is set\)/],
      [{ CODEX_THREAD_ID: "x" }, {}, /coding agent's environment/],
      [{ PYLOT_ANALYTICS_ENDPOINT: "https://counts.example.test/v1/day" }, {}, /loopback addresses only/],
      [{ PYLOT_ANALYTICS_ENDPOINT: ANALYTICS_DISCLOSURE.endpoint }, {}, /loopback addresses only/],
      [{}, { typed: "y" }, /code did not match/],
      [{}, { typed: "yes" }, /code did not match/],
      [{}, { typed: "" }, /code did not match/],
      [{}, { typed: undefined }, /code did not match/],
    ];
    for (const [env, who, why] of refused) {
      const p = person(who);
      await expect(h.counts({ env }).enroll(p.io, describeDisclosure)).rejects.toThrow(why);
      if (!/code/.test(why.source)) expect(p.screen()).toBe("");
    }
    expect(h.files()).toEqual([]);
    expect(enrollmentRefusal({ CI: "false", CODEX_CI: "0", AGENT: "" }, { stdinIsTTY: true, stdoutIsTTY: true })).toBeUndefined();
  });

  it("no variable answers for the person, and the code is another one each time", async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const h = home({ PYLOT_ANALYTICS: "on", PYLOT_ANALYTICS_ACCEPT: "1", PYLOT_YES: "1" });
      const p = person({ typed: "" });
      await expect(h.counts().enroll(p.io, describeDisclosure)).rejects.toThrow(/did not match/);
      codes.add(/type ([A-Z0-9]{6}) and/.exec(p.screen())![1]!);
      expect(h.files()).toEqual([]);
    }
    expect(codes.size).toBe(5);
  });
});

describe("enable", () => {
  it("shows recipient, infrastructure, address, purposes, retention and every field before the code, and keeps a private file", async () => {
    const h = home();
    const p = person();
    await h.counts().enroll(p.io, describeDisclosure);
    const before = p.screen().slice(0, p.screen().indexOf("To turn this on"));
    const d = ANALYTICS_DISCLOSURE;
    for (const text of [d.recipient, d.infrastructure, d.endpoint, d.retention, ...d.purposes, ...d.fields, ...d.excludes, d.network, ...d.limits]) expect(before).toContain(text);
    expect(h.counts().status()).toMatchObject({ consent: { state: "active", send: true }, enrolled: { since: new Date(T0).toISOString(), created: "2027-01-05", lastDay: "2027-01-20", earlier: 0 } });
    expect(statSync(h.file).mode & 0o777).toBe(0o600);
    expect(statSync(h.state).mode & 0o777).toBe(0o700);
    expect(h.files().filter((f) => !f.endsWith("analytics"))).toEqual([expect.stringMatching(/enrollment\.key-[0-9a-f]{16}$/), expect.stringMatching(/state\.json$/)]);
    const key = h.key();
    expect(statSync(key).mode & 0o777).toBe(0o600);
    expect(readFileSync(h.file, "utf8")).not.toContain(readFileSync(key, "utf8"));
  });

  it("sends nothing by itself: a day without an event has no request", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    c.note(cli({ did: "setup" }));
    c.note(cli({ did: "created" }));
    await c.flush();
    expect(c.preview()).toMatchObject({ example: false, empty: true });
    expect(r.seen).toEqual([]);
  });

  it("says that another endpoint is not the maintainers' receiver", () => {
    const text = describeDisclosure(disclosureFor({ PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:1/v1/day" }), "{}");
    expect(text).toContain("Who receives them: local test receiver, not Fellowship");
    expect(text).not.toContain("35 days");
    expect(disclosureFor({})).toBe(ANALYTICS_DISCLOSURE);
  });

  it("tells a new profile from an existing one by the age of its files", async () => {
    for (const [ageDays, kind] of [[0, "new_profile"], [5, "existing_profile"]] as const) {
      const h = home();
      const config = join(h.dir, ".config", "pylot-devboxes");
      mkdirSync(config, { recursive: true });
      h.clock.t = Date.now() + ageDays * DAY;
      await h.counts().enroll(person().io, describeDisclosure);
      expect(body(h.counts()).install).toBe(kind);
    }
    const bare = await enrolled();
    expect(body(bare.counts()).install).toBe("unknown");
  });
});

describe("the consent gate, in front of every record and every send", () => {
  const differs: [string, (d: AnalyticsDisclosure) => AnalyticsDisclosure][] = [
    ["recipient", (d) => ({ ...d, recipient: "Someone Else" })],
    ["infrastructure", (d) => ({ ...d, infrastructure: "Another Cloud" })],
    ["endpoint", (d) => ({ ...d, endpoint: d.endpoint.replace("/v1/day", "/other/v1/day") })],
    ["schema version", (d) => ({ ...d, schemaVersion: 4 })],
    ["purposes", (d) => ({ ...d, purposes: [...d.purposes, "another purpose"] })],
    ["retention", (d) => ({ ...d, retention: "forever" })],
    ["fields", (d) => ({ ...d, fields: [...d.fields, "one more"] })],
  ];

  it.each(differs)("a different %s reads as off: nothing recorded, nothing sent", async (_name, change) => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    h.counts().note(cli({ did: "create_attempted" }));
    const stored = readFileSync(h.file, "utf8");
    const c = h.counts({ disclosure: change(disclosureFor({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint })) });
    expect(c.status().consent).toMatchObject({ state: "renewal_required", send: false });
    c.note(cli({ did: "ready" }));
    Object.assign(c, { dirty: true }); // Even if something had been recorded.
    await c.flush();
    expect(c.preview().example).toBe(true);
    expect(c.reset()).toBeUndefined();
    expect(readFileSync(h.file, "utf8")).toBe(stored);
    expect(r.seen).toEqual([]);
  });

  it("a consent for the published receiver does not cover a test one, nor the other way round", async () => {
    const r = await receiver();
    const h = home();
    await h.counts().enroll(person().io, describeDisclosure);
    const other = h.counts({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint } });
    other.note(cli({ did: "ready" }));
    await other.flush();
    expect(other.status().consent).toMatchObject({ state: "renewal_required", reason: "recipient" });
    expect(r.seen).toEqual([]);
    const test = await enrolled(r.endpoint);
    expect(new Counts({ env: {}, home: test.dir }).status().consent.send).toBe(false);
  });

  it("a file that others can read, a link, or other content is no consent", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const silent = async (c: Counts) => {
      c.note(cli({ did: "ready" }));
      Object.assign(c, { dirty: true });
      await c.flush();
      expect(c.status().consent.state).toBe("off");
      expect(r.seen).toEqual([]);
    };
    for (const mode of [0o644, 0o620, 0o700, 0o400]) {
      chmodSync(h.file, mode);
      await silent(h.counts());
    }
    chmodSync(h.file, 0o600);
    renameSync(h.file, join(h.dir, "elsewhere.json"));
    symlinkSync(join(h.dir, "elsewhere.json"), h.file);
    await silent(h.counts());
    renameSync(join(h.dir, "elsewhere.json"), h.file);
    expect(h.counts().status().consent.state).toBe("active");
    const good = h.read();
    for (const bad of ["", "{}", "null", JSON.stringify({ ...good, v: 2 }), JSON.stringify({ ...good, secret: "x" }), JSON.stringify({ ...good, consent: undefined }), JSON.stringify({ schemaVersion: 2, consentedAt: "2026-10-01T00:00:00Z" })]) {
      writeFileSync(h.file, bad);
      await silent(h.counts());
    }
  });

  describe("a consent counts only where it was given", () => {
    /** Whatever is there reads as off, sends nothing and is left as it is. */
    async function off(c: Counts, file: string, seen: Seen[]) {
      const before = readFileSync(file, "utf8");
      c.note(cli({ did: "ready" }));
      Object.assign(c, { dirty: true });
      await c.flush();
      expect(c.status()).toMatchObject({ consent: { state: "off", send: false } });
      expect(c.preview().example).toBe(true);
      expect(c.reset()).toBeUndefined();
      expect(seen).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(before);
    }

    it("a copy in another home of the same user is none, with its key or without", async () => {
      const r = await receiver();
      const a = await enrolled(r.endpoint);
      for (const names of [["state.json"], ["state.json", basename(a.key())]]) {
        const b = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
        mkdirSync(b.state, { recursive: true });
        for (const name of names) cpSync(join(a.state, name), join(b.state, name));
        expect(statSync(b.file).mode & 0o777).toBe(0o600);
        await off(b.counts(), b.file, r.seen);
        expect(b.counts().status().foreign).toBe(true);
      }
      expect(a.counts().status().consent.state).toBe("active");
    });

    it("the directory itself, moved to another home, is none there and counts again once it is back", async () => {
      const r = await receiver();
      const a = await enrolled(r.endpoint);
      const key = statSync(a.key()).ino;
      const b = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
      mkdirSync(dirname(b.state), { recursive: true });
      renameSync(a.state, b.state);
      expect(statSync(b.key()).ino).toBe(key);
      await off(b.counts(), b.file, r.seen);
      renameSync(b.state, a.state);
      expect(a.counts().status().consent.state).toBe("active");
    });

    it("its own file next to another enable's key is none", async () => {
      const r = await receiver();
      const a = await enrolled(r.endpoint);
      const b = await enrolled(r.endpoint);
      cpSync(a.file, b.file);
      await off(b.counts(), b.file, r.seen);
    });

    it("a changed record is none: each part of it is under the seal", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const good = h.read();
      for (const change of [{ consentedAt: "2027-01-01T00:00:00.000Z" }, { recipient: "x" }, { binding: "0".repeat(64) }, { schemaVersion: 4 }, { endpoint: "http://127.0.0.1:1/v1/day" }]) {
        writeFileSync(h.file, JSON.stringify({ ...good, consent: { ...good.consent, ...change } }));
        await off(h.counts(), h.file, r.seen);
      }
      writeFileSync(h.file, JSON.stringify(good));
      expect(h.counts().status().consent.state).toBe("active");
    });

    it("a backup of the whole directory put back after disable is none", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      cpSync(h.state, join(h.dir, "backup"), { recursive: true, preserveTimestamps: true });
      h.counts().disable();
      cpSync(join(h.dir, "backup"), h.state, { recursive: true, preserveTimestamps: true });
      await off(h.counts(), h.file, r.seen);
    });

    it.each([0, 1, 2, 3])("a link instead of directory %i below the home is not followed, to read or to enable", async (depth) => {
      const r = await receiver();
      const a = await enrolled(r.endpoint);
      const b = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
      const at = (base: string) => [a.state, dirname(a.state), dirname(dirname(a.state)), dirname(dirname(dirname(a.state)))].reverse()[depth]!.replace(a.dir, base);
      mkdirSync(dirname(at(b.dir)), { recursive: true });
      symlinkSync(at(a.dir), at(b.dir));
      await off(b.counts(), a.file, r.seen);
      expect(b.counts().status().blocked).toContain("is a symbolic link");
      await expect(b.counts().enroll(person().io, describeDisclosure)).rejects.toThrow(/symbolic link.*Nothing was recorded/);
      // Nor does turning it off or deleting reach through the link.
      expect(b.counts().disable()).toEqual({ removed: false, codes: [] });
      expect(await b.counts().delete(() => undefined)).toBeUndefined();
      expect(a.counts().status().consent.state).toBe("active");
    });

    it("the same link within one home is refused too, and the real directory counts again", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      renameSync(h.state, join(h.dir, "moved"));
      symlinkSync(join(h.dir, "moved"), h.state);
      await off(h.counts(), h.file, r.seen);
      rmSync(h.state);
      renameSync(join(h.dir, "moved"), h.state);
      expect(h.counts().status().consent.state).toBe("active");
    });

    it("anything of another user on the way is refused", async () => {
      const h = await enrolled();
      const uid = process.getuid!();
      const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      try {
        expect(h.counts().status()).toMatchObject({ consent: { state: "off" }, blocked: expect.stringContaining("belongs to another user") });
      } finally {
        spy.mockRestore();
      }
      expect(h.counts().status().consent.state).toBe("active");
    });

    it("its deletion codes still work: disable prints them, delete uses them", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const { secret } = h.read();
      chmodSync(h.file, 0o644);
      expect(h.counts().status().foreign).toBe(true);
      expect(await h.counts().delete(() => undefined)).toMatchObject({ left: 0 });
      expect(r.seen.map((x) => x.body)).toEqual([JSON.stringify({ secret })]);
      const again = await enrolled(r.endpoint);
      rmSync(again.key());
      expect(again.counts().disable().codes).toHaveLength(1);
    });
  });

  it("no variable moves the file, so none can point at a prepared one", async () => {
    const h = await enrolled();
    const other = home();
    for (const env of [{ PYLOT_DEVBOXES_STATE_DIR: join(h.dir, ".local/state/pylot-devboxes") }, { XDG_STATE_HOME: join(h.dir, ".local/state") }, { HOME: h.dir }]) {
      expect(other.counts({ env: { ...env, PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" } }).status()).toMatchObject({ consent: { state: "off" }, dir: other.state });
    }
  });

  it("PYLOT_ANALYTICS can pause and never grant", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const paused = h.counts({ env: { PYLOT_ANALYTICS: "off" } });
    paused.note(cli({ did: "ready" }));
    await paused.flush();
    expect(h.read().today).toBeUndefined();
    expect(r.seen).toEqual([]);
    // Nor does it send what another process records meanwhile, whichever way it would have noticed.
    const peer = h.counts();
    await paused.around(async () => peer.note(cli({ did: "ready" })));
    await paused.flush();
    Object.assign(paused, { dirty: true });
    await paused.flush();
    expect(h.read().today).toMatchObject({ ready: true });
    expect(h.read().sentDay).toBeUndefined();
    expect(r.seen).toEqual([]);
    h.counts().reset();
    const held = h.counts({ env: { PYLOT_ANALYTICS: "hold" } });
    const outer = h.counts();
    await outer.around(async () => { held.note(cli({ did: "ready" })); await held.flush(); });
    expect(r.seen).toEqual([]);
    await outer.flush();
    expect(r.seen).toHaveLength(1);
  });
});

describe("what a day holds", () => {
  it("turns a first use into the plan's fields", async () => {
    const h = await enrolled();
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    expect(body(c)).toMatchObject({ v: 3, day: "2027-01-05", start: "enrollment", route: "aws", surface: "cli", create_attempted: true, ready: false, fail_stage: "none", ttfu: "none", mcp_ops: "0" });
    h.clock.t += MIN;
    c.note(cli({ did: "ready" }));
    h.clock.t += 3 * MIN;
    through(c, { did: "useful_command", key: "t1" });
    c.note(cli({ did: "cleanup" }));
    expect(body(c)).toMatchObject({ ready: true, useful_command: true, useful_turn: false, artifact: false, cleanup: true, ttfu: "le5m" });
  });

  it("gives the time to a first result once, on the day it happens", async () => {
    const h = await enrolled();
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    h.clock.t += 2 * DAY;
    through(c, { did: "useful_turn", key: "t1" });
    expect(body(c)).toMatchObject({ day: "2027-01-07", ttfu: "gt1d" });
    h.clock.t += DAY;
    c.note(cli({ did: "create_attempted" }));
    through(c, { did: "useful_turn", key: "t2" });
    expect(body(c).ttfu).toBe("none");
  });

  it("takes the time to a first result from the first one only, which has none if no start was seen before it", async () => {
    const h = await enrolled();
    const c = h.counts();
    const day = () => body(c);
    through(c, { did: "useful_command", key: "old-box" });
    expect(day()).toMatchObject({ useful_command: true, ttfu: "none" });
    h.clock.t += MIN;
    c.note(cli({ did: "create_attempted" }));
    h.clock.t += MIN;
    through(c, { did: "useful_command", key: "new-box" });
    c.note(cli({ did: "artifact" }));
    expect(day()).toMatchObject({ create_attempted: true, artifact: true, ttfu: "none" });
    for (const next of [() => void (h.clock.t += DAY), () => reset(h), () => void (h.clock.t += 20 * DAY)]) {
      next();
      c.note(cli({ did: "create_attempted" }));
      through(c, { did: "useful_turn", key: `turn-${h.clock.t}-${h.read().start}` });
      expect(day()).toMatchObject({ create_attempted: true, useful_turn: true, ttfu: "none" });
    }
    // The other order: a start first. Later results leave the time as it is.
    const other = await enrolled();
    const o = other.counts();
    o.note(cli({ did: "create_attempted" }));
    other.clock.t += 4 * MIN;
    through(o, { did: "useful_turn", key: "t1" });
    expect(body(o).ttfu).toBe("le5m");
    other.clock.t += 60 * MIN;
    o.note(cli({ did: "create_attempted" }));
    o.note(cli({ did: "artifact" }));
    expect(body(o).ttfu).toBe("le5m");
  });

  it("measures the time to a first result up to its end, not to when it was read", async () => {
    for (const [ended, ttfu] of [[1, "le2m"], [4, "le5m"], [29, "le1h"], [-1, "none"]] as const) {
      const h = await enrolled();
      const c = h.counts();
      h.clock.t += 5 * MIN;
      c.note(cli({ did: "create_attempted" }));
      h.clock.t += 1;
      c.note(cli({ began: "t1" }));
      const endedAt = new Date(h.clock.t + ended * MIN).toISOString();
      h.clock.t += 30 * MIN;
      c.note(cli({ did: "useful_turn", key: "t1", endedAt }));
      expect(body(c), `${ended} minutes after the start`).toMatchObject({ useful_turn: true, ttfu });
      // It is settled, also by a result that ended before the first start.
      through(c, { did: "useful_turn", key: "t2" });
      expect(body(c).ttfu).toBe(ttfu);
    }
    // Followed by the process that submitted it: the moment it saw the end.
    const h = await enrolled();
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    h.clock.t += 1;
    const by = c.standing();
    c.note(cli({ began: "t1" }), by);
    h.clock.t += 4 * MIN;
    c.note(cli({ did: "useful_turn", key: "t1", watchedAt: h.clock.t - MIN / 2 }), by); // When it ended, not when that is recorded.
    expect(body(c).ttfu).toBe("le5m");
  });

  describe("the time in a devbox's record", () => {
    const zones = ["UTC", "America/Santiago", "Asia/Tokyo", "Pacific/Kiritimati", "Pacific/Pago_Pago"];
    /** Runs f with this process in each time zone, and proves that it is. */
    async function everywhere(f: (zone: string) => unknown) {
      const before = process.env.TZ;
      const offsets = new Set<number>();
      try {
        for (const zone of zones) {
          process.env.TZ = zone;
          offsets.add(new Date(T0).getTimezoneOffset());
          await f(zone);
        }
      } finally {
        if (before === undefined) delete process.env.TZ;
        else process.env.TZ = before;
      }
      expect(offsets.size).toBe(zones.length);
    }

    it("is one exact form with a zone, and the same instant on every machine", async () => {
      const noon = Date.parse("2027-01-05T12:00:00.000Z");
      const good: [string, number][] = [
        ["2027-01-05T12:00:00.000Z", noon], ["2027-01-05T12:00:00Z", noon], ["2027-01-05T12:00:00.250Z", noon + 250],
        ["2027-01-05T09:00:00.000-03:00", noon], ["2027-01-05T17:45:00+05:45", noon], ["2027-01-06T02:00:00+14:00", noon],
        ["2028-02-29T00:00:00Z", Date.parse("2028-02-29T00:00:00.000Z")],
      ];
      const bad: unknown[] = [
        "2027-01-05T12:00:00", "2027-01-05T12:00:00.000", "2027-01-05", "2027-01-05 12:00:00Z", "2027-01-05T12:00Z", "2027-01-05T12:00:00z", "2027-01-05t12:00:00Z",
        "2027-01-05T12:00:00.0Z", "2027-01-05T12:00:00.000000Z", "2027-01-05T12:00:00+0300", "2027-01-05T12:00:00+03", "2027-01-05T12:00:00 GMT", "Tue, 05 Jan 2027 12:00:00 GMT", "2027-1-5T12:00:00Z",
        " 2027-01-05T12:00:00Z", "2027-01-05T12:00:00Z\n", "+002027-01-05T12:00:00Z", "0027-01-05T12:00:00Z",
        "2027-02-29T12:00:00Z", "2027-02-30T12:00:00Z", "2027-13-01T12:00:00Z", "2027-00-10T12:00:00Z", "2027-01-00T12:00:00Z", "2027-01-05T24:00:00Z", "2027-01-05T12:60:00Z", "2027-01-05T12:00:60Z",
        "2027-01-05T12:00:00+14:01", "2027-01-05T12:00:00+03:60", "2027-01-05T12:00:00-99:00",
        "", "soon", String(noon), noon, null, undefined, true, new Date(noon), ["2027-01-05T12:00:00.000Z"], { toString: () => "2027-01-05T12:00:00.000Z" }, new String("2027-01-05T12:00:00.000Z"),
      ];
      await everywhere((zone) => {
        for (const [text, instant] of good) expect(endInstant(text), `${text} in ${zone}`).toBe(instant);
        for (const text of bad) expect(endInstant(text), `${String(text)} in ${zone}`).toBeUndefined();
      });
    });

    it("counts the same on every machine: never without a zone, and with one on one day only", async () => {
      await everywhere(async (zone) => {
        const h = await enrolled();
        const c = h.counts();
        const useful: string[] = [];
        // On the evening it ended and on the next morning, each time as if it was never seen: the local list is bounded.
        for (const now of ["2027-01-05T23:59:50Z", "2027-01-06T00:00:05Z", "2027-01-06T05:00:00Z"]) {
          h.clock.t = Date.parse(now);
          for (const endedAt of ["2027-01-05T23:59:40", "2027-01-05T20:59:40-03:00"]) {
            crowd(h);
            through(c, { did: "useful_turn", key: "t1", endedAt });
            if (c.preview().empty === false && body(c).useful_turn) useful.push(`${endedAt} on ${body(c).day}`);
          }
        }
        expect(useful, zone).toEqual(["2027-01-05T20:59:40-03:00 on 2027-01-05"]);
      });
    }, 60_000); // Hundreds of writes: slow on a busy machine.

    it("counts nothing of another type, or more than two minutes ahead of this machine", async () => {
      const ahead = (ms: number) => new Date(T0 + ms).toISOString();
      for (const [endedAt, counts] of [[ahead(0), true], [ahead(2 * MIN), true], [ahead(2 * MIN + 1), false], [ahead(11 * 60 * MIN), false], [[ahead(0)], false], [T0, false]] as [unknown, boolean][]) {
        const h = await enrolled();
        through(h.counts(), { did: "useful_turn", key: "t1", endedAt: endedAt as string });
        expect(h.counts().preview().empty, String(endedAt)).toBe(!counts);
      }
    });
  });

  describe("a turn without a recorded end, followed by the process that submitted it", () => {
    /** Submits at 23:59 on the first day, lets `meanwhile` happen, and sees the end. */
    async function followed(meanwhile: (h: Awaited<ReturnType<typeof enrolled>>) => unknown, over: Partial<Reached> = {}) {
      const h = await enrolled();
      h.clock.t = Date.parse("2027-01-05T23:59:00Z");
      const c = h.counts();
      const by = c.standing();
      expect(by).toBeDefined();
      await meanwhile(h);
      c.note(cli({ began: "t1" }), by);
      c.note(cli({ did: "useful_turn", key: "t1", watchedAt: h.clock.t, ...over }), by);
      return h;
    }

    it("counts once if the day and the identifier are still those of before the submit", async () => {
      const h = await followed((x) => void (x.clock.t += 30_000));
      expect(body(h.counts())).toMatchObject({ day: "2027-01-05", useful_turn: true });
      h.clock.t += DAY;
      const c = h.counts();
      c.note(cli({ did: "useful_turn", key: "t1", watchedAt: h.clock.t }));
      expect(c.preview().empty).toBe(true);
    });

    it.each([
      ["midnight passed", (h) => void (h.clock.t += MIN)],
      ["counts were reset", (h) => void h.counts().reset()],
      ["counts were turned off and on", async (h) => { h.counts().disable(); await h.counts().enroll(person().io, describeDisclosure); }],
    ] as [string, (h: Awaited<ReturnType<typeof enrolled>>) => unknown][])("counts nothing if %s", async (_name, meanwhile) => {
      const h = await followed(async (x) => { await meanwhile(x); x.clock.t += 1_000; });
      expect(h.counts().preview().empty).toBe(true);
      expect(h.read().usefulDay).toBeUndefined();
    });

    it("counts nothing if this process did not submit it, and a recorded end that is no good is not replaced", async () => {
      for (const over of [{ watchedAt: undefined }, { endedAt: "2027-01-05T23:59:00" }, { endedAt: "2027-01-04T23:59:00Z" }]) {
        const h = await followed(() => undefined, over);
        expect(h.counts().preview().empty).toBe(true);
      }
    });

    it("counts the first turn under an identifier that was due to end", async () => {
      const h = await enrolled();
      h.clock.t += 20 * DAY;
      const c = h.counts();
      const by = c.standing();
      c.note(cli({ began: "t1" }), by);
      c.note(cli({ did: "useful_turn", key: "t1", watchedAt: h.clock.t }), by);
      expect(body(c)).toMatchObject({ start: "rotation", useful_turn: true });
    });
  });

  describe("what was in force before a command's first request decides for all of it", () => {
    type Home = Awaited<ReturnType<typeof enrolled>>;
    /** Everything one long command can record: with a time of its own, without one, and the end of a boot or turn that began in it. */
    const everything = (h: Home): Partial<Reached>[] => [
      { did: "create_attempted" }, { did: "created", began: bootOf("b1") }, { did: "ready", key: bootOf("b1") }, { failed: "boot", key: bootOf("b1") },
      { began: "t1" }, { did: "useful_turn", key: "t1", ...at(h) }, { did: "useful_turn", key: "t1", watchedAt: h.clock.t }, { did: "useful_command", key: "t1", ...at(h) },
      { failed: "turn" }, { failed: "create" }, { did: "artifact" }, { did: "cleanup" }, { did: "setup" }, { op: "down:b1" }, { op: "suspend:b1", again: true }, { op: "resume:b1", again: true, began: bootOf("b1") },
    ];
    const enrol = (h: Home) => h.counts().enroll(person().io, describeDisclosure);

    it.each([
      ["counts were off and were turned on", async (h: Home) => { h.counts().disable(); return async () => enrol(h); }],
      ["counts were reset", async (h: Home) => async () => void h.counts().reset()],
      ["counts were turned off", async (h: Home) => async () => void h.counts().disable()],
      ["counts were turned off and on", async (h: Home) => async () => { h.counts().disable(); await enrol(h); }],
      ["counts were enabled again without turning them off", async (h: Home) => async () => enrol(h)],
    ])("%s while it waited: nothing of it is recorded, counted or sent", async (_name, before) => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const meanwhile = await before(h);
      const c = h.counts() as Counts;
      const by = c.standing();
      h.clock.t += MIN;
      await meanwhile();
      h.clock.t += MIN;
      const now = existsSync(h.file) ? readFileSync(h.file, "utf8") : undefined;
      for (const by_ of [cli, mcp]) for (const e of everything(h)) c.note(by_(e), by);
      await c.flush();
      expect(existsSync(h.file) ? readFileSync(h.file, "utf8") : undefined).toBe(now);
      expect(r.seen).toEqual([]);
    });

    it("midnight while it waited: only an end with a time of its own counts, and on the day of that time", async () => {
      const h = await enrolled();
      h.clock.t = Date.parse("2027-01-05T23:59:50Z");
      const c = h.counts();
      const by = c.standing();
      c.note(cli({ did: "create_attempted" }), by);
      h.clock.t += MIN;
      for (const e of everything(h).filter((x) => !x.endedAt)) { c.note(cli(e), by); c.note(mcp(e), by); }
      expect(c.preview().empty).toBe(true);
      expect(h.read().usefulDay).toBeUndefined();
      c.note(cli({ did: "useful_turn", key: "t1", endedAt: "2027-01-05T23:59:58Z" }), by);
      expect(c.preview().empty).toBe(true);
      c.note(cli({ did: "useful_turn", key: "t1", ...at(h) }), by);
      expect(body(c)).toMatchObject({ day: "2027-01-06", useful_turn: true, create_attempted: false, cleanup: false, fail_stage: "none", mcp_ops: "0", ttfu: "le2m" });
    });

    it("a boot counts on the day it began only: nothing says when it ended", async () => {
      const h = await enrolled();
      h.counts().note(cli({ did: "created", began: bootOf("b1") }));
      h.counts().note(cli({ did: "created", began: bootOf("b2") }));
      h.counts().note(mcp({ did: "ready", key: bootOf("b1") }));
      expect(body(h.counts())).toMatchObject({ ready: true });
      h.clock.t += DAY;
      for (const e of [{ did: "ready" }, { failed: "boot" }] as const) h.counts().note(mcp({ ...e, key: bootOf("b2") }));
      expect(h.counts().preview().empty).toBe(true);
      // Started again today, it counts today.
      h.counts().note(mcp({ began: bootOf("b2"), again: true }));
      h.counts().note(mcp({ did: "ready", key: bootOf("b2") }));
      expect(body(h.counts())).toMatchObject({ day: "2027-01-06", ready: true });
    });

    it("what began before a reset counts nothing after it, also when another command sees the end", async () => {
      const h = await enrolled();
      for (const began of ["t1", "t2", bootOf("b1")]) h.counts().note(mcp({ began }));
      h.clock.t += MIN;
      h.counts().reset();
      h.clock.t += MIN;
      h.counts().note(cli({ did: "useful_turn", key: "t1", ...at(h) }));
      h.counts().note(mcp({ failed: "turn", key: "t2", ...at(h) }));
      h.counts().note(mcp({ did: "ready", key: bootOf("b1") }));
      expect(h.counts().preview().empty).toBe(true);
    });

    it("an end at the very instant of an enable or reset does not count, and one a millisecond later does", async () => {
      for (const [ms, useful] of [[-1, false], [0, false], [1, true]] as const) {
        for (const reset of [false, true]) {
          const h = await enrolled();
          const since = reset ? T0 + MIN : Date.parse(h.read().consent.consentedAt);
          h.clock.t = T0 + MIN;
          if (reset) h.counts().reset();
          h.clock.t = T0 + 2 * MIN;
          through(h.counts(), { did: "useful_turn", key: "t1", endedAt: new Date(since + ms).toISOString() });
          expect(!h.counts().preview().empty, `${ms} ms after the ${reset ? "reset" : "enable"}`).toBe(useful);
        }
      }
    });

    it("two enables or resets in one millisecond are two: what looked between them records nothing after the second", async () => {
      const twice: [string, (h: Awaited<ReturnType<typeof enrolled>>) => unknown][] = [
        ["reset", (h) => h.counts().reset()],
        ["enable", async (h) => { h.counts().disable(); await h.counts().enroll(person().io, describeDisclosure); }],
      ];
      for (const [what, change] of twice) {
        const h = await enrolled();
        await change(h);
        const c = h.counts();
        const between = c.standing()!;
        await change(h);
        expect(c.standing()!.under, what).not.toBe(between.under);
        c.note(cli({ did: "artifact" }), between);
        c.note(cli({ began: "t" }), between);
        expect([h.read().today, h.read().started], what).toEqual([undefined, []]);
        c.note(cli({ did: "artifact" }), c.standing());
        expect(h.read().today, what).toMatchObject({ artifact: true });
      }
    });

    it("a turn or command that was asked for in the very millisecond of an enable or reset does not count, and one a millisecond later does", async () => {
      const changes: [string, (h: Awaited<ReturnType<typeof enrolled>>) => unknown][] = [
        ["reset", (h) => h.counts().reset()],
        ["enable", async (h) => { h.counts().disable(); await h.counts().enroll(person().io, describeDisclosure); }],
      ];
      for (const [what, change] of changes) for (const attempt of [false, true]) for (const later of [0, 1]) for (const end of ["recorded", "watched"]) {
        const h = await enrolled();
        await change(h);
        h.clock.t += later;
        const c = h.counts();
        const by = c.standing()!;
        if (attempt) c.note(cli({ did: "create_attempted" }), by);
        c.note(cli({ began: "t" }), by);
        h.clock.t += 1_000;
        c.note(cli({ did: "useful_turn", key: "t", ...(end === "recorded" ? at(h) : { watchedAt: h.clock.t }) }), by);
        expect(h.read().today?.useful_turn ?? false, `${what}, ${attempt ? "after a start attempt, " : ""}${later} ms, ${end}`).toBe(later === 1);
      }
    });

    it("a repeated request whose turn was made before the enable or reset counts nothing, and neither does one with no time it was made", async () => {
      const when = (ms: number) => new Date(T0 + ms).toISOString();
      for (const [createdAt, useful] of [[when(-MIN), false], [when(-1), false], [when(0), true], [when(MIN), true], [null, false], ["", false], ["2027-01-05T12:00:30", false]] as const) {
        const h = await enrolled(); // At T0 - 1.
        h.clock.t += 2 * MIN;
        through(h.counts(), { did: "useful_turn", key: "t1", createdAt });
        expect(!h.counts().preview().empty, String(createdAt)).toBe(useful);
      }
    });

    it("looks at nothing and writes nothing without a consent or when paused", async () => {
      const off = home();
      expect(off.counts().standing()).toBeUndefined();
      expect(off.files()).toEqual([]);
      const h = await enrolled();
      const before = readFileSync(h.file, "utf8");
      expect(h.counts({ env: { PYLOT_ANALYTICS: "off" } }).standing()).toBeUndefined();
      expect(JSON.stringify(h.counts().standing())).not.toContain(h.read().seal);
      expect(readFileSync(h.file, "utf8")).toBe(before);
    });

    it("decides for the commands it runs as well, and can only take away from them", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      /** One command that runs two others, with `meanwhile` between them. */
      const outer = async (meanwhile: () => unknown) => {
        const c = h.counts();
        await c.around(async (held) => {
          const part = () => h.counts({ env: { PYLOT_ANALYTICS: held } });
          for (const did of ["ready", "cleanup"] as const) {
            part().note(cli({ did }));
            await part().flush();
            if (did === "ready") await meanwhile();
          }
        });
        await c.flush();
        return r.seen.splice(0).map((x) => JSON.parse(x.body) as AnalyticsDay);
      };
      expect(await outer(() => undefined)).toMatchObject([{ ready: true, cleanup: true }]);
      h.clock.t += DAY;
      expect(await outer(() => void h.counts().reset())).toEqual([]);
      expect(h.counts().preview().empty).toBe(true);
      h.clock.t = Date.parse("2027-01-06T23:59:59Z");
      expect(await outer(() => void (h.clock.t += MIN))).toEqual([]);
      expect(h.counts().preview().empty).toBe(true);
      h.counts().disable();
      expect(await outer(() => h.counts().enroll(person().io, describeDisclosure))).toEqual([]);
      expect(h.counts().preview().empty).toBe(true);
      for (const PYLOT_ANALYTICS of ["hold:", "hold:2027-01-07", "hold:2027-01-07:0000000000000000"]) expect(h.counts({ env: { PYLOT_ANALYTICS } }).standing(), PYLOT_ANALYTICS).toBeUndefined();
    });

    it("preview behind a lock that is held over midnight leaves the next day's summary alone", async () => {
      const h = await enrolled();
      h.clock.t = Date.parse("2027-01-05T23:59:59Z");
      const c = h.counts();
      const update = (c as unknown as { files: { update(...a: unknown[]): unknown } }).files;
      const real = update.update.bind(update);
      vi.spyOn(update, "update").mockImplementationOnce((...args) => {
        h.clock.t += MIN;
        h.counts().note(cli({ did: "cleanup" })); // Another process, before this one gets the lock.
        return real(...args);
      });
      expect(JSON.parse(c.preview().body)).toMatchObject({ day: "2027-01-06", cleanup: true });
      expect(body(h.counts()).cleanup).toBe(true);
    });
  });

  it("gives no time to a first result unless the first start came before it was asked for", async () => {
    // [the start, the end], in minutes after the submit. The record's clock can be ahead, and a stream can bring the end late.
    const ms = 1 / MIN;
    for (const [start, end, ttfu] of [[-1, 1, "le2m"], [-ms, 1, "le2m"], [0, 1, "none"], [1, 2, "none"], [3, 2, "none"]] as const) {
      for (const how of ["recorded", "watched", "a copy"] as const) {
        const h = await enrolled();
        h.clock.t += 10 * MIN;
        const t = h.clock.t;
        const c = h.counts();
        if (start < 0) { h.clock.t = t + start * MIN; c.note(cli({ did: "create_attempted" })); h.clock.t = t; }
        if (start === 0) c.note(cli({ did: "create_attempted" }));
        const by = c.standing();
        c.note(cli({ began: "t1" }), by);
        if (start > 0) { h.clock.t = t + start * MIN; h.counts().note(cli({ did: "create_attempted" })); }
        h.clock.t = t + 4 * MIN;
        const ended = how === "recorded" ? { endedAt: new Date(t + end * MIN).toISOString() } : { watchedAt: t + end * MIN };
        if (how === "a copy") { h.clock.t = t + Math.max(start, end) * MIN; c.note(cli({ did: "artifact" }), by); }
        else c.note(cli({ did: "useful_turn", key: "t1", ...ended }), by);
        expect(body(c).ttfu, `start ${start}, end ${end}, ${how}`).toBe(ttfu);
      }
    }
    // A command that starts the box and uses it: its own start came before what it asked of it.
    const h = await enrolled();
    const c = h.counts();
    const by = c.standing();
    for (const e of [{ did: "create_attempted" }, { did: "created", began: bootOf("b") }, { did: "ready", key: bootOf("b") }, { began: "x" }, { did: "useful_command", key: "x" }] as const) {
      h.clock.t += 50_000;
      c.note(cli({ ...e, ...(e.did === "useful_command" ? at(h) : {}) }), by);
    }
    expect(body(c)).toMatchObject({ useful_command: true, ttfu: "le5m" });
  });

  it("does not take a start attempt and a request in one millisecond for the start that came first", async () => {
    // Two processes, and either one records first.
    for (const order of [["asks", "starts"], ["starts", "asks"]]) {
      const h = await enrolled();
      h.clock.t += 10_000;
      for (const who of order) {
        const c = h.counts();
        c.note(who === "asks" ? mcp({ began: "x" }) : cli({ did: "create_attempted" }), c.standing());
      }
      h.clock.t += MIN;
      h.counts().note(mcp({ did: "useful_command", key: "x", ...at(h) }));
      expect(body(h.counts()), order.join(" before ")).toMatchObject({ create_attempted: true, useful_command: true, ttfu: "none" });
    }
    // One command that starts a box and uses it knows the order, however fast it is.
    for (const t of [T0 + 10_000, Date.parse("2027-01-05T23:59:59.998Z")]) {
      const h = await enrolled();
      h.clock.t = t;
      const c = h.counts(), by = c.standing();
      c.note(cli({ did: "create_attempted" }), by);
      c.note(cli({ began: "x" }), by);
      h.clock.t += 1;
      c.note(cli({ did: "useful_command", key: "x", ...at(h) }), by);
      expect(body(c)).toMatchObject({ useful_command: true, ttfu: "le2m" });
    }
    // In the last millisecond of a day nothing that began then is moved to the next one.
    const h = await enrolled();
    h.clock.t = Date.parse("2027-01-05T23:59:59.999Z");
    const c = h.counts(), by = c.standing();
    c.note(cli({ did: "create_attempted" }), by);
    c.note(cli({ did: "created", began: bootOf("b") }), by);
    h.clock.t += 1;
    h.counts().note(cli({ did: "ready", key: bootOf("b") }));
    expect(h.counts().preview().empty).toBe(true);
  });

  it("measures from the first start even if another process had the lock at that moment", async () => {
    const h = await enrolled();
    const c = h.counts();
    const by = c.standing();
    writeFileSync(join(h.state, "lock"), "someone");
    c.note(cli({ did: "create_attempted" }), by);
    rmSync(join(h.state, "lock"));
    h.clock.t += 10 * MIN;
    c.note(cli({ did: "created", began: bootOf("b") }), by);
    h.counts().note(cli({ did: "create_attempted" })); // A second one.
    through(h.counts(), { did: "useful_command", key: "x", endedAt: new Date(h.clock.t + 1_000).toISOString() });
    expect(body(c).ttfu).toBe("le15m");
  });

  it("names the last failure that no success at the same stage followed", async () => {
    const h = await enrolled();
    const c = h.counts();
    const stage = (e: Partial<Reached>) => { if (e.key) c.note(cli({ began: e.key })); c.note(cli({ ...at(h), ...e })); return body(c).fail_stage; };
    expect(stage({ failed: "quota" })).toBe("quota");
    expect(stage({ failed: "command", key: "a" })).toBe("command");
    expect(stage({ failed: "turn", key: "b" })).toBe("turn");
    expect(stage({ did: "useful_turn", key: "c" })).toBe("command");
    expect(stage({ did: "useful_command", key: "d" })).toBe("quota");
    expect(stage({ did: "created" })).toBe("none");
    expect(stage({ failed: "ready_timeout" })).toBe("ready_timeout");
    expect(stage({ did: "ready" })).toBe("none");
  });

  describe("a failure that a success followed is over, whatever the local list still holds", () => {
    const min = (n: number) => new Date(T0 + n * MIN).toISOString();
    const turn = (key: string, how: "done" | "failed", n: number) => ({ ...(how === "done" ? { did: "useful_turn" } : { failed: "turn" }), key, endedAt: min(n) }) as const;
    const command = (key: string, how: "done" | "failed", n: number) => ({ ...(how === "done" ? { did: "useful_command" } : { failed: "command" }), key, endedAt: min(n) }) as const;

    it.each([["turn", turn], ["command", command]] as const)("seeing the %s that failed again, after 2,048 newer results", async (stage, one) => {
      const h = await enrolled();
      const c = h.counts();
      h.clock.t = T0 + 10 * MIN;
      through(c, one("a", "failed", 1));
      expect(body(c).fail_stage).toBe(stage);
      h.clock.t += MIN;
      through(c, one("b", "done", 2));
      expect(body(c).fail_stage).toBe("none");
      h.clock.t += MIN;
      crowd(h);
      through(c, one("a", "failed", 1));
      expect(body(c).fail_stage).toBe("none");
      // The other way round: an old success does not hide a newer failure.
      through(c, one("c", "failed", 3));
      crowd(h);
      through(c, one("b", "done", 2));
      expect(body(c).fail_stage).toBe(stage);
    });

    it("by when each ended, in whatever order they are seen", async () => {
      const ends = [turn("a", "failed", 1), turn("b", "done", 2), command("c", "failed", 3), turn("d", "failed", 4), command("e", "done", 5)];
      const orders = (xs: typeof ends): (typeof ends)[] => (xs.length < 2 ? [xs] : xs.flatMap((x, i) => orders(xs.toSpliced(i, 1)).map((rest) => [x, ...rest])));
      const h = await enrolled();
      h.clock.t = T0 + 10 * MIN;
      const fresh = readFileSync(h.file, "utf8");
      const seen = new Set<string>();
      for (const order of orders(ends)) {
        writeFileSync(h.file, fresh, { mode: 0o600 });
        for (const e of order) through(h.counts(), e);
        seen.add(body(h.counts()).fail_stage);
      }
      expect([...seen]).toEqual(["turn"]);
    }, 60_000); // Hundreds of writes: slow on a busy machine.

    it("every stage: what has no time of its own comes after all that was seen before it", async () => {
      const passes: [AnalyticsDay["fail_stage"], Reached["did"]][] = [["setup", "setup"], ["auth", "created"], ["quota", "created"], ["create", "created"], ["boot", "ready"], ["ready_timeout", "ready"], ["command", "useful_command"], ["turn", "useful_turn"], ["artifact", "artifact"], ["cleanup", "cleanup"], ["cleanup", "gone"], ["unknown", "artifact"]];
      for (const [failed, did] of passes) {
        const h = await enrolled();
        const c = h.counts();
        for (let i = 0; i < 2; i++) {
          c.note(cli({ failed }));
          expect(body(c).fail_stage, failed).toBe(failed);
          crowd(h);
          if (did === "useful_command" || did === "useful_turn") through(c, { did, key: `${did}-${i}` });
          else c.note(cli({ did }));
          expect(body(c).fail_stage, failed).toBe("none");
          crowd(h);
          h.clock.t += MIN;
        }
      }
    }, 60_000); // Hundreds of writes: slow on a busy machine.

    it("and nothing else of the day comes back or is measured again either", async () => {
      const h = await enrolled();
      const c = h.counts();
      const all = [{ did: "useful_command", key: "x", endedAt: min(4) }, { failed: "command", key: "y", endedAt: min(3) }, { did: "useful_turn", key: "z", endedAt: min(20) }] as const;
      c.note(cli({ did: "create_attempted" }));
      h.clock.t += 2 * MIN;
      for (const e of all) { c.note(cli({ began: e.key })); }
      h.clock.t = T0 + 30 * MIN;
      for (const e of all) c.note(cli(e));
      c.note(cli({ failed: "cleanup" }));
      c.note(cli({ did: "cleanup" }));
      const day = body(c);
      expect(day).toMatchObject({ useful_command: true, useful_turn: true, cleanup: true, fail_stage: "none", ttfu: "le5m" });
      for (const e of [...all, ...all.toReversed()]) {
        crowd(h);
        h.clock.t += MIN;
        through(c, e);
        expect(body(c)).toEqual(day);
      }
    });
  });

  it("recording without saying what was in force is refused in tests, and records nothing elsewhere", async () => {
    const h = await enrolled();
    const c = new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" }, home: h.dir, now: () => new Date(h.clock.t) });
    const forgetful = c as unknown as { note(e: Reached): void };
    expect(() => forgetful.note(cli({ did: "ready" }))).toThrow(/Counts\.standing/);
    vi.stubEnv("NODE_ENV", "production");
    try {
      forgetful.note(cli({ did: "ready" }));
    } finally {
      vi.unstubAllEnvs();
    }
    c.note(cli({ did: "ready" }), undefined); // Counts were off when the command began.
    expect(c.preview().empty).toBe(true);
  });

  describe("one turn or command seen by both surfaces", () => {
    const end = { did: "useful_command", key: "t1" } as const;
    const orders: [string, ((e: Partial<Reached>) => Reached)[]][] = [["the command line first", [cli, mcp]], ["the MCP server first", [mcp, cli]], ["each several times", [cli, mcp, mcp, cli, mcp]]];

    it.each(orders)("begun through MCP, seen by %s: one operation, both surfaces", async (_name, by) => {
      const h = await enrolled();
      h.counts().note(mcp({ began: "t1" }));
      expect(h.counts().preview().empty).toBe(true); // A start is not a result.
      for (const who of by) h.counts().note(who({ ...end, ...at(h) }));
      expect(body(h.counts())).toMatchObject({ useful_command: true, mcp_ops: "1", surface: "both" });
    });

    it.each(orders)("begun on the command line, seen by %s: no operation, both surfaces", async (_name, by) => {
      const h = await enrolled();
      h.counts().note(cli({ began: "t1" }));
      for (const who of by) h.counts().note(who({ ...end, ...at(h) }));
      expect(body(h.counts())).toMatchObject({ useful_command: true, mcp_ops: "0", surface: "both" });
    });

    it("seen by one surface only, it counts as begun", async () => {
      for (const [began, seen, ops, surface] of [[mcp, mcp, "1", "mcp"], [cli, cli, "0", "cli"], [mcp, cli, "1", "both"], [cli, mcp, "0", "both"]] as const) {
        const h = await enrolled();
        h.counts().note(began({ began: "t1" }));
        h.counts().note(seen({ ...end, ...at(h) }));
        expect(body(h.counts())).toMatchObject({ mcp_ops: ops, surface });
      }
    });

    it("looking at one that did not begin here counts nothing, in any order", async () => {
      for (const by of [[cli, mcp], [mcp, cli]]) {
        const h = await enrolled();
        for (const who of by) { h.counts().note(who({ ...end, ...at(h) })); h.counts().note(who({ failed: "turn", key: "t2", ...at(h) })); h.counts().note(who({ did: "ready", key: bootOf("b") })); }
        expect(h.counts().preview().empty).toBe(true);
        expect(h.read().usefulDay).toBeUndefined();
      }
    });

    it("a result that was counted yesterday is not counted or used again today", async () => {
      const h = await enrolled();
      const ended = { ...end, ...at(h) };
      through(h.counts(), ended, mcp);
      h.clock.t += DAY;
      h.counts().note(mcp(ended));
      expect(h.counts().preview().empty).toBe(true);
      h.counts().note(cli({ did: "cleanup" }));
      h.counts().note(mcp(ended));
      expect(body(h.counts())).toMatchObject({ surface: "cli", mcp_ops: "0", useful_command: false });
    });

    it("one that begins on one day and ends on the next counts on the day it ended", async () => {
      const h = await enrolled();
      h.counts().note(mcp({ began: "t1" }));
      h.clock.t += DAY;
      h.counts().note(cli({ ...end, ...at(h) }));
      expect(body(h.counts())).toMatchObject({ day: "2027-01-06", useful_command: true, mcp_ops: "1", surface: "both" });
    });

    it("one whose end is first seen on a later day, or has no time that can be trusted, counts nothing", async () => {
      const h = await enrolled();
      const c = h.counts();
      const began = Date.parse("2027-01-05T12:30:00Z");
      h.clock.t = began + DAY;
      const times = { yesterday: new Date(began).toISOString(), tomorrow: new Date(began + 2 * DAY).toISOString(), none: undefined, empty: "", garbage: "soon" };
      for (const [name, endedAt] of Object.entries(times)) {
        for (const e of [{ did: "useful_turn" }, { did: "useful_command" }, { failed: "turn" }] as const) {
          const key = `${name}-${Object.values(e)[0]}`;
          c.note(mcp({ began: key }));
          c.note(mcp({ ...e, key, ...(endedAt !== undefined ? { endedAt } : {}) }));
        }
      }
      expect(c.preview().empty).toBe(true);
      expect(h.read().usefulDay).toBeUndefined();
      // A box whose clock is ahead: it still counts once, when that day has come here too.
      h.clock.t += DAY;
      c.note(mcp({ did: "useful_turn", key: "tomorrow-useful_turn", endedAt: times.tomorrow }));
      expect(body(c)).toMatchObject({ day: "2027-01-07", useful_turn: true, mcp_ops: "1" });
    });

    it("a failure begun through MCP is no operation", async () => {
      const h = await enrolled();
      through(h.counts(), { failed: "command", key: "t1" }, mcp);
      expect(body(h.counts())).toMatchObject({ fail_stage: "command", mcp_ops: "0", surface: "mcp" });
    });
  });

  describe("a replay on a later day", () => {
    const replays: [string, Partial<Reached> & { key: string }, (e: Partial<Reached>) => Reached][] = [
      ["submit-once and wait on a turn", { did: "useful_turn", key: "t1" }, cli],
      ["a command begun and polled through MCP", { did: "useful_command", key: "t1" }, mcp],
      ["a turn that failed", { failed: "turn", key: "t1" }, cli],
      ["up and wait for the same boot", { did: "ready", key: bootOf("b1") }, mcp],
    ];

    it.each(replays)("%s counts on the day it was first seen only", async (_name, end, by) => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      h.clock.t = Date.parse("2027-01-05T23:59:50Z");
      if (!end.key.startsWith("boot:")) end = { ...end, ...at(h) };
      through(h.counts(), end, by);
      const { usefulDay } = h.read();
      h.clock.t = Date.parse("2027-01-06T00:00:05Z");
      for (let i = 0; i < 2; i++) {
        const c = h.counts();
        through(c, end, by);
        c.note(mcp(end));
        await c.flush();
      }
      expect(h.counts().preview().empty).toBe(true);
      expect(h.read()).toMatchObject({ started: [], ...(usefulDay ? { usefulDay } : {}) });
      expect(r.seen).toEqual([]);
      // And a day that has something else of its own does not take it in.
      h.counts().note(cli({ did: "cleanup" }));
      through(h.counts(), end, by);
      expect(body(h.counts())).toMatchObject({ day: "2027-01-06", ready: false, useful_turn: false, useful_command: false, fail_stage: "none", mcp_ops: "0", surface: "cli" });
    });

    it.each([["submit-once, wait and turns", "useful_turn", cli], ["MCP polling", "useful_command", mcp]] as const)("is never a second useful day, even if 2,048 newer results pushed the first out of the list: %s", async (_name, did, by) => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      h.clock.t = Date.parse("2027-01-05T23:59:50Z");
      const end = { did, key: "t1", ...at(h) };
      const replay = async () => {
        for (let i = 0; i < 2; i++) {
          crowd(h);
          const c = h.counts();
          through(c, end, by);
          c.note(mcp(end));
          c.note(cli(end));
          await c.flush();
        }
      };
      /** [day, start] of every useful summary that was sent, each once. */
      const useful = () => [...new Set(r.seen.map((x) => JSON.parse(x.body) as AnalyticsDay).filter((b) => b.useful_turn || b.useful_command).map((b) => `${b.day} ${b.start}`))];
      await replay();
      expect(useful()).toEqual(["2027-01-05 enrollment"]); // Saying it again on its own day changes nothing.
      h.clock.t = Date.parse("2027-01-06T00:00:05Z");
      await replay();
      expect(useful()).toEqual(["2027-01-05 enrollment"]);
      h.counts().reset();
      await replay();
      h.clock.t += 20 * DAY;
      await replay();
      expect(h.read().usefulDay).toBeUndefined();
      expect(h.counts().preview().empty).toBe(true);
      expect(JSON.parse(h.counts().preview().body)).toMatchObject({ start: "rotation" });
      expect(useful()).toEqual(["2027-01-05 enrollment"]);
      // A new one on a later day counts.
      const c = h.counts();
      through(c, { did, key: "t2" }, by);
      await c.flush();
      expect(useful()).toEqual(["2027-01-05 enrollment", "2027-01-26 rotation"]);
    }, 30_000);

    it("counts nothing under the identifier that a reset makes on the same day", async () => {
      const h = await enrolled();
      const end = { did: "useful_turn", key: "t1", ...at(h) } as const;
      through(h.counts(), end);
      h.clock.t += MIN;
      reset(h);
      crowd(h);
      through(h.counts(), end);
      expect(h.counts().preview().empty).toBe(true);
      expect(h.read().usefulDay).toBeUndefined();
      through(h.counts(), { did: "useful_turn", key: "t2" });
      expect(body(h.counts())).toMatchObject({ start: "reset", useful_turn: true });
    });

    it("counts nothing under a later enable, which forgets what was counted before", async () => {
      const h = await enrolled();
      const end = { did: "useful_turn", key: "t1", ...at(h) } as const;
      through(h.counts(), end);
      h.clock.t += MIN;
      h.counts().disable();
      await h.counts().enroll(person().io, describeDisclosure);
      h.clock.t += 1;
      through(h.counts(), end);
      expect(h.counts().preview().empty).toBe(true);
      through(h.counts(), { did: "useful_turn", key: "t2" });
      expect(body(h.counts()).useful_turn).toBe(true);
    });

    it("counts nothing after a reset, a rotation or a busy day either", async () => {
      const h = await enrolled();
      const end = { did: "useful_turn", key: "t1", ...at(h) } as const;
      const c = h.counts();
      through(c, end);
      reset(h);
      through(c, end);
      expect(c.preview().empty).toBe(true);
      for (let i = 0; i < 300; i++) c.note(mcp({ op: `down:${i}` }));
      h.clock.t += DAY;
      through(c, end);
      expect(c.preview().empty).toBe(true);
      h.clock.t += 20 * DAY;
      through(c, end);
      expect(c.preview().empty).toBe(true);
      expect(h.read()).toMatchObject({ start: "rotation" });
      expect(h.read().usefulDay).toBeUndefined();
      // Accepting a changed disclosure begins anew and still knows what was counted.
      await h.counts({ disclosure: { ...c.disclosure, retention: "longer" } }).enroll(person().io, describeDisclosure);
      expect(h.read().counted.length).toBeGreaterThan(300);
    }, 30_000);

    it("a repeated start keeps the surface that began it, and the end still counts once", async () => {
      const h = await enrolled();
      h.counts().note(mcp({ began: "t1" }));
      h.clock.t += DAY;
      h.counts().note(cli({ began: "t1" }));
      h.counts().note(cli({ did: "useful_turn", key: "t1", ...at(h) }));
      expect(body(h.counts())).toMatchObject({ day: "2027-01-06", useful_turn: true, mcp_ops: "1", surface: "both" });
    });

    it("an operation that happens once counts once ever, and one that can happen again once a day", async () => {
      const h = await enrolled();
      const again = { op: "suspend:b", again: true } as const;
      for (const e of [{ op: "secrets_set:o1" }, again, again]) h.counts().note(mcp(e));
      expect(h.read().ops).toBe(2);
      h.clock.t += DAY;
      h.counts().note(mcp({ op: "secrets_set:o1" }));
      expect(h.counts().preview().empty).toBe(true);
      for (const e of [again, again]) h.counts().note(mcp(e));
      expect(body(h.counts())).toMatchObject({ mcp_ops: "1" });
    });
  });

  it("a boot counts each time it begins, and waiting for it again does not", async () => {
    const h = await enrolled();
    const c = h.counts();
    const key = bootOf("b1");
    c.note(cli({ did: "create_attempted" }));
    c.note(cli({ did: "created", began: key }));
    c.note(cli({ failed: "boot", key }));
    expect(body(c)).toMatchObject({ ready: false, fail_stage: "boot" });
    c.note(cli({ did: "ready", key }));
    expect(body(c)).toMatchObject({ ready: false, fail_stage: "boot" });
    c.note(cli({ began: key, again: true })); // rerun or resume
    c.note(cli({ did: "ready", key }));
    expect(body(c)).toMatchObject({ ready: true, fail_stage: "none" });
  });

  it("counts an operation once a day, whichever process repeats it, and a new day starts empty", async () => {
    const h = await enrolled();
    const [first, second] = [h.counts(), h.counts()];
    for (const c of [first, second, first]) c.note(mcp({ op: "suspend:b" }));
    expect(body(first)).toMatchObject({ surface: "mcp", mcp_ops: "1" });
    second.note(cli({ route: "cloudflare", did: "cleanup" }));
    expect(body(first)).toMatchObject({ surface: "both", route: "mixed" });
    for (let i = 0; i < 20; i++) first.note({ surface: "mcp", op: `down:${i}` });
    expect(body(first).mcp_ops).toBe("21_plus");
    h.clock.t += DAY;
    expect(first.preview()).toMatchObject({ empty: true });
    first.note(cli({ did: "cleanup" }));
    expect(body(first)).toMatchObject({ surface: "cli", route: "aws", mcp_ops: "0", useful_command: false });
  });

  it("keeps no turn id, devbox id or other text it was given", async () => {
    const h = await enrolled();
    through(h.counts(), { did: "useful_turn", key: "turn-secret-1", op: "down:box-secret-1" }, mcp);
    h.counts().note(mcp({ began: "turn-secret-2" }));
    expect(readFileSync(h.file, "utf8")).not.toMatch(/turn-secret|box-secret/);
  });

  it("reads a turn's end: useful only when it succeeded, nothing when aborted or still running", () => {
    const finishedAt = "2027-01-05T12:00:00.000Z";
    expect(turnReached({ id: "a", status: "done", finishedAt })).toEqual({ did: "useful_turn", key: "a", endedAt: finishedAt });
    expect(turnReached({ id: "a", status: "failed", finishedAt })).toEqual({ failed: "turn", key: "a", endedAt: finishedAt });
    expect(turnReached({ id: "a", status: "done" })).toEqual({ did: "useful_turn", key: "a" });
    expect(turnReached({ id: "a", kind: "exec", status: "done", exitCode: 0 })).toEqual({ did: "useful_command", key: "a" });
    expect(turnReached({ id: "a", kind: "exec", status: "done", exitCode: 3 })).toEqual({ failed: "command", key: "a" });
    expect(turnReached({ id: "a", status: "failed" })).toEqual({ failed: "turn", key: "a" });
    expect(turnReached({ id: "a", status: "unreachable" })).toEqual({ failed: "turn" });
    for (const t of [{ status: "aborted" }, { status: "running" }, { status: "queued" }, { status: "done", kind: "auth-renew" }]) expect(turnReached({ id: "a", ...t })).toBeUndefined();
  });
});

describe("sending", () => {
  it("posts exactly what preview prints, with a fixed set of headers", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    await c.flush();
    await c.flush(); // Nothing new: nothing sent.
    expect(r.seen).toHaveLength(1);
    const sent = r.seen[0]!;
    expect(sent).toMatchObject({ method: "POST", url: "/v1/day", body: h.counts().preview().body });
    expect(sent.raw.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()).sort()).toEqual(["connection", "content-length", "content-type", "host", "user-agent"]);
    expect(sent.headers).toMatchObject({ "content-type": "application/json", "user-agent": "pylot-counts" });
    expect(h.counts().status().enrolled).toMatchObject({ sentDay: "2027-01-05" });
    // An event that changes nothing in the summary sends nothing.
    c.note(cli({ did: "create_attempted" }));
    await c.flush();
    expect(r.seen).toHaveLength(1);
  });

  it("gives up in time on a receiver that hangs, redirects, fails or is not there, and keeps nothing to repeat", async () => {
    const elsewhere = await receiver();
    const answers: [string, ((res: ServerResponse) => void) | undefined][] = [
      ["hang", () => undefined],
      ["half an answer", (res) => void res.write("x")],
      ["redirect", (res) => void res.writeHead(307, { location: elsewhere.endpoint }).end()],
      ["500", (res) => void res.writeHead(500).end("x")],
      ["429", (res) => void res.writeHead(429).end()],
      ["503", (res) => void res.writeHead(503).end()],
      ["400", (res) => void res.writeHead(400).end()],
    ];
    for (const [name, answer] of answers) {
      const r = await receiver(answer);
      const h = await enrolled(r.endpoint);
      const c = h.counts({ timeoutMs: 300 });
      c.note(cli({ did: "ready" }));
      expect(await allowed(() => c.flush()), name).toBeLessThanOrEqual(300);
      await h.counts().flush();
      expect(r.seen, name).toHaveLength(1);
    }
    expect(elsewhere.seen).toEqual([]);
    const h = await enrolled("http://127.0.0.1:9/v1/day");
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await expect(c.flush()).resolves.toBeUndefined();
  });

  it("joins changes that arrive while a request is out into one more", async () => {
    const held: ServerResponse[] = [];
    const r = await receiver((res) => void held.push(res));
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    const all = [c.flush()];
    while (!held.length) await new Promise((done) => setTimeout(done, 5));
    for (const did of ["ready", "useful_command", "cleanup"] as const) {
      c.note(cli({ did }));
      all.push(c.flush());
    }
    held[0]!.writeHead(204).end();
    while (held.length < 2) await new Promise((done) => setTimeout(done, 5));
    held[1]!.writeHead(204).end();
    await Promise.all(all);
    expect(r.seen).toHaveLength(2);
    expect(JSON.parse(r.seen[1]!.body)).toMatchObject({ ready: true, useful_command: true, cleanup: true });
  });

  it("stops for good when the receiver says the identifier was deleted", async () => {
    const r = await receiver((res) => void res.writeHead(410).end());
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    expect(h.files()).toEqual([]);
    c.note(cli({ did: "cleanup" }));
    await c.flush();
    expect(r.seen).toHaveLength(1);
  });

  it("waits for a taken lock within its time limit, and only when it sends", async () => {
    const r = await receiver(() => undefined);
    const h = await enrolled(r.endpoint);
    const c = h.counts({ timeoutMs: 400 });
    c.note(cli({ did: "ready" }));
    const lock = join(h.state, "lock");
    writeFileSync(lock, "someone");
    const first = await allowed(() => c.flush());
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(400); // Nothing to send without the state.
    expect(await allowed(() => { for (let i = 0; i < 5; i++) c.note(cli({ did: "cleanup" })); })).toBe(0);
    rmSync(lock);
    const free = h.counts({ timeoutMs: 400 });
    free.note(cli({ did: "cleanup" }));
    setTimeout(() => rmSync(lock, { force: true }), 200);
    writeFileSync(lock, "someone");
    expect(await allowed(() => free.flush())).toBeLessThanOrEqual(400);
  });

  it("recording tries a held lock once, without waiting, and all of it together stays under 1.5 seconds", async () => {
    const r = await receiver(() => undefined);
    const h = await enrolled(r.endpoint);
    const lock = join(h.state, "lock");
    for (let i = 0; i < 3; i++) {
      h.counts().reset();
      const c = h.counts();
      const other = spawn(process.execPath, ["-e", "process.stdin.once('data', () => setTimeout(() => require('fs').rmSync(process.argv[1]), 180)); console.log('ready')", lock]);
      await once(other.stdout, "data");
      writeFileSync(lock, "someone");
      other.stdin.end("go");
      const pauses = vi.spyOn(Atomics, "wait"); // The only way it can wait.
      c.note(cli({ did: "create_attempted" }));
      expect(pauses).not.toHaveBeenCalled();
      pauses.mockRestore();
      expect(h.read().today).toBeUndefined();
      const gone = once(other, "exit");
      Object.assign(c, { dirty: true });
      await c.flush(); // Waits for the lock.
      await gone; // A busy machine can keep it longer than that wait, and what follows needs it free.
      h.counts().note(cli({ did: "ready" }));
      Object.assign(c, { dirty: true });
      expect(await allowed(async () => {
        c.note(cli({ did: "cleanup" }));
        await c.flush(); // Sends, to a receiver that hangs.
      })).toBeLessThanOrEqual(1_400);
    }
    expect(r.seen).toHaveLength(3);
  }, 20_000);

  it("takes at most 1.5 seconds by the clock behind a held lock, with a receiver that hangs", async () => {
    const r = await receiver(() => undefined);
    const h = await enrolled(r.endpoint);
    const lock = join(h.state, "lock");
    const took: number[] = [];
    for (let i = 0; i < 5; i++) {
      h.counts().reset();
      const c = h.counts();
      const by = c.standing();
      let all = -performance.now();
      c.note(cli({ did: "cleanup" }), by);
      all += performance.now();
      const other = spawn("sh", ["-c", 'echo ready; sleep 0.09; rm -f "$1"', "sh", lock]);
      const gone = once(other, "exit");
      writeFileSync(lock, "another process", { flag: "wx" });
      await once(other.stdout, "data");
      all -= performance.now();
      await c.flush();
      took.push(all + performance.now());
      await gone;
    }
    expect(r.seen).toHaveLength(5);
    // A busy machine only adds to this. A limit that is too long would show in every run.
    expect(Math.min(...took), String(took)).toBeLessThanOrEqual(1_500);
  }, 30_000);

  it("recording, a request that is still out and the next one share one time limit", async () => {
    const r = await receiver(() => undefined);
    const h = await enrolled(r.endpoint);
    const c = h.counts({ timeoutMs: 600 });
    c.note(cli({ did: "ready" }));
    Object.assign(c, { spent: 400 }); // As if recording had taken that long.
    expect(await allowed(() => c.flush())).toBeLessThanOrEqual(200);
    c.note(cli({ did: "cleanup" }));
    Object.assign(c, { spent: 600 });
    await c.flush();
    expect(r.seen).toHaveLength(1); // No time left: not even tried.
    c.note(cli({ did: "create_attempted" }));
    let between = 0;
    const both = await allowed(async () => {
      const begun = performance.now();
      const first = c.flush();
      c.note(cli({ did: "artifact" }));
      const second = c.flush();
      between = performance.now() - begun;
      await Promise.all([first, second]);
    });
    expect(both).toBeLessThanOrEqual(600 + between); // The second limit began with the second call, and not after the first request.
  });

  it("time spent waiting for the lock is taken off what the request may use", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const c = h.counts({ timeoutMs: 5000 });
    c.note(cli({ did: "ready" }));
    const lock = join(h.state, "lock");
    // Waiting blocks this process, so another one lets go.
    const other = spawn(process.execPath, ["-e", "process.stdin.once('data', () => setTimeout(() => require('fs').rmSync(process.argv[1]), 100)); console.log('ready')", lock]);
    await once(other.stdout, "data");
    writeFileSync(lock, "someone");
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      other.stdin.write("go");
      await c.flush();
      const limits = timers.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms > 4000 && ms <= 5000);
      expect(r.seen).toHaveLength(1);
      expect(limits).toHaveLength(1);
      expect(limits[0]).toBeLessThan(4950);
    } finally {
      timers.mockRestore();
      other.kill();
    }
  });

  it("PYLOT_ANALYTICS_ENDPOINT takes addresses on this machine only, and the published one is refused there", () => {
    for (const good of ["http://127.0.0.1:8787/v1/day", "http://localhost:1/v1/day", "http://[::1]:1/v1/day"]) expect(endpointProblem(good), good).toBeUndefined();
    for (const bad of [ANALYTICS_DISCLOSURE.endpoint, "https://x.example.test/v1/day", "http://u:p@127.0.0.1/v1/day", "http://127.0.0.1/v1/day?a=b", "http://127.0.0.1/", "ftp://127.0.0.1/v1/day", `${ANALYTICS_DISCLOSURE.endpoint}?x=1`, "http://127.0.0.1:1/v1/./day", "http://127.0.0.1:1/x/../v1/day", "http://127.0.0.1:1/v1/%64ay", "http://127.0.0.1:1/other/v1/day", "http://127.0.0.1:1//v1/day", "http://127.0.0.1:1/v1/day?", "http://127.0.0.1:1/v1/day#", "http://127.0.0.1:80/v1/day", "http://LOCALHOST:1/v1/day", "http:\\\\127.0.0.1:1\\v1\\day", " http://127.0.0.1:1/v1/day", "http://127.0.0.1.example.test/v1/day", "http://localhost.example.test/v1/day", "nope", " "]) {
      expect(endpointProblem(bad), bad).toBeTypeOf("string");
      expect(disclosureFor({ PYLOT_ANALYTICS_ENDPOINT: bad }), bad).toBe(ANALYTICS_DISCLOSURE); // Never the published address under another name.
    }
  });

  it("another spelling of the address enrolls nobody, and a code kept with one is never reported as deleted", async () => {
    const r = await receiver();
    const spelled = `${r.origin}/v1/./day`;
    const h = home({ PYLOT_ANALYTICS_ENDPOINT: spelled });
    await expect(h.counts().enroll(person().io, describeDisclosure)).rejects.toThrow(/followed by \/v1\/day.*Nothing was recorded/);
    expect(h.files()).toEqual([]);
    const secret = "f".repeat(64);
    mkdirSync(h.state, { recursive: true });
    writeFileSync(join(h.state, "deleting.json"), JSON.stringify([{ secret, endpoint: spelled }]), { mode: 0o600 });
    expect(await h.counts().delete(() => undefined)).toEqual({ left: 1, kept: true });
    expect(r.seen).toEqual([]);
    expect(h.counts().disable().codes).toEqual([secret]);
    // The accepted spelling gets its deletion where its summaries went.
    const good = await enrolled(r.endpoint);
    const c = good.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    expect(await c.delete(() => undefined)).toEqual({ left: 0, kept: false });
    expect(r.seen.map((x) => x.url)).toEqual(["/v1/day", "/v1/delete"]);
  });

  it("a refused override stops a consent given for the published receiver as well", async () => {
    const h = home();
    await h.counts().enroll(person().io, describeDisclosure);
    const c = h.counts({ env: { PYLOT_ANALYTICS_ENDPOINT: ANALYTICS_DISCLOSURE.endpoint } });
    c.note(cli({ did: "ready" }));
    expect(c.status()).toMatchObject({ problem: expect.stringContaining("loopback addresses only"), disclosure: { recipient: ANALYTICS_DISCLOSURE.recipient } });
    expect(c.preview().example).toBe(true);
    expect(h.read().today).toBeUndefined();
  });
});

describe("turning it off, starting over and deleting", () => {
  it("disable removes every file at once and nothing is sent afterwards, not even by a process that was already counting", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const running = h.counts();
    running.note(cli({ did: "ready" }));
    const { secret } = h.read();
    expect(h.counts().disable()).toEqual({ removed: true, codes: [secret] });
    expect(h.files()).toEqual([]);
    await running.flush();
    running.note(cli({ did: "cleanup" }));
    await running.flush();
    expect(r.seen).toEqual([]);
    expect(h.files()).toEqual([]);
  });

  describe("while another process is about to send", () => {
    // Two real processes that meet at each step are in packages/providers/cloudflare/counts.test.mjs.
    const changes: [string, (c: Counts) => unknown][] = [["disable", (c) => c.disable()], ["reset", (c) => c.reset()], ["delete", (c) => c.delete(() => undefined)], ["enable", (c) => c.enroll(person().io, describeDisclosure)]];
    let n = 0;
    /** The file of a process that is about to send. */
    const marker = (dir: string, pid: number, written: string) => {
      const file = join(dir, `sending-${pid}-${(n++).toString(16).padStart(16, "0")}`);
      writeFileSync(file, written, { mode: 0o600 });
      return file;
    };
    const saying = (over: object = {}) => JSON.stringify({ v: 1, ...identity(ample), ...over });
    /** A process that says it is about to send, and how it goes on. */
    async function sender(h: Awaited<ReturnType<typeof enrolled>>, goesOn = "") {
      const child = spawn(process.execPath, ["-e", `const fs = require("fs"); process.stdin.once("data", (d) => { const file = String(d); ${goesOn} }); console.log("here"); setTimeout(() => {}, 60_000);`]);
      cleanup.push(() => child.kill("SIGKILL"));
      const exit = once(child, "exit");
      await once(child.stdout, "data");
      const pid = child.pid!;
      const file = marker(h.state, pid, saying({ start: look(pid, ample).start }));
      child.stdin.write(file);
      return { pid, file, kill: async () => { child.kill("SIGKILL"); await exit; } };
    }
    /** How long f let itself wait for other processes, in ms. */
    async function waited(f: () => unknown): Promise<number> {
      const pauses = vi.spyOn(Atomics, "wait");
      try {
        const begun = performance.now();
        await f();
        return pauses.mock.calls.length ? performance.now() - begun : 0;
      } finally {
        pauses.mockRestore();
      }
    }
    const pids = (c: Counts) => c.lingering.map((l) => l.pid);

    it.each(changes)("%s waits until it has sent or given up", async (_name, change) => {
      const h = await enrolled((await receiver()).endpoint);
      await sender(h, "const fd = fs.openSync(file, 'r+'); setTimeout(() => fs.ftruncateSync(fd), 300);");
      const c = h.counts();
      expect(await waited(() => change(c))).toBeGreaterThan(200);
      expect(c.lingering).toEqual([]);
    });

    it.each(changes)("%s does not wait for one that was killed, and removes its file", async (_name, change) => {
      const h = await enrolled((await receiver()).endpoint);
      const s = await sender(h);
      await s.kill();
      const c = h.counts();
      expect(await waited(() => change(c))).toBe(0);
      expect(c.lingering).toEqual([]);
      expect(h.files().filter((f) => f.includes("sending-"))).toEqual([]);
    });

    it.each(changes.slice(0, 3))("%s names several that are suspended, and so does every command after it, until each has ended", async (name) => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const [one, two] = [await sender(h), await sender(h)];
      const t = cliOf(h);
      expect(await t.run(name)).toBe(1);
      const [out, err] = [t.out(), t.err()];
      for (const { pid } of [one, two]) expect(err).toContain(`process ${pid} was about to send`);
      expect(err).toContain(`kill -9 ${one.pid}`);
      expect(out).toMatch(/[0-9a-f]{64}/); // It is off or reset all the same, and the codes are shown.
      expect(existsSync(h.file)).toBe(name === "reset");
      if (name !== "reset") {
        // Nothing else is left.
        expect(h.files().filter((f) => !/analytics(\.removed-[0-9a-f]{12})?(\/sending-.*)?$/.test(f))).toEqual([]);
        expect(await t.run("status")).toBe(0);
        expect(t.out()).toMatch(new RegExp(`^usage counts: off\n[^]*process ${one.pid} was about to send`));
      }
      // Whatever a person tries next.
      for (const again of [["disable"], ["disable"], ["delete"], ["delete", "--code", "e".repeat(64)], ["enable"], ["disable"]]) {
        expect(await t.run(...again), again.join(" ")).toBe(1);
        const said = t.err() + t.out();
        for (const { pid } of [one, two]) expect(said, again.join(" ")).toContain(`process ${pid} was about to send`);
        if (again[0] === "enable") expect(said).toContain("Nothing was recorded");
        expect(existsSync(h.file)).toBe(false);
      }
      await one.kill();
      const c = h.counts();
      c.disable();
      expect(pids(c)).toEqual([two.pid]);
      await two.kill();
      expect(await t.run("disable")).toBe(0);
      expect(t.err()).toBe("");
      expect(h.files()).toEqual([]);
      expect(await t.run("enable")).toBe(0);
    }, 60_000);

    it("enable is refused before it asks, and leaves the choice of before as it is", async () => {
      const h = await enrolled();
      const before = readFileSync(h.file, "utf8");
      const { pid } = await sender(h);
      const who = person();
      await expect(h.counts({ env: { PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:8/v1/day" } }).enroll(who.io, describeDisclosure)).rejects.toThrow(`process ${pid} was about to send`);
      expect(who.screen()).toBe("");
      expect(readFileSync(h.file, "utf8")).toBe(before);
    }, 20_000);

    it("enable names one that began while the person was reading", async () => {
      const h = await enrolled();
      let pid = 0;
      const who = person();
      const readLine = async () => { ({ pid } = await sender(h)); return who.io.readLine(); };
      h.counts().reset();
      writeFileSync(h.file, readFileSync(h.file, "utf8").replace(/"seal":"./, '"seal":"x')); // Off, so that it asks.
      const t = cliOf(h, { ...who, io: { ...who.io, readLine } });
      expect(await t.run("enable")).toBe(1);
      expect(t.err()).toContain(`process ${pid} was about to send`);
      expect(h.counts().status().consent.state).toBe("active");
    }, 20_000);

    it("all steps of one delete together wait for at most two seconds", async () => {
      const h = await enrolled((await receiver()).endpoint);
      const { pid } = await sender(h);
      const c = h.counts();
      let ms = 0;
      const pause = Atomics.wait;
      const pauses = vi.spyOn(Atomics, "wait").mockImplementation(((...args: Parameters<typeof pause>) => {
        const begun = performance.now();
        const answer = pause(...args);
        ms += performance.now() - begun;
        return answer;
      }) as typeof pause);
      await c.delete(() => undefined);
      pauses.mockRestore();
      expect(ms).toBeGreaterThan(1_000);
      expect(ms).toBeLessThan(2_100);
      expect(pids(c)).toEqual([pid]);
      // Another command has its own two seconds.
      expect(await waited(() => c.disable())).toBeGreaterThan(1_500);
      expect(pids(c)).toEqual([pid]);
    }, 20_000);

    it.each([204, 503])("delete says what is so at its end, also after a %i: one that ended meanwhile is not named", async (status) => {
      let s: Awaited<ReturnType<typeof sender>>;
      const r = await receiver((res) => void s.kill().then(() => res.writeHead(status).end()));
      const h = await enrolled(r.endpoint);
      s = await sender(h);
      const t = cliOf(h);
      expect(await t.run("delete")).toBe(status === 204 ? 0 : 1);
      expect(t.err()).not.toContain("was about to send");
      if (status !== 204) return;
      expect(t.out()).toContain("Nothing about usage counts is left on this machine");
      expect(h.files()).toEqual([]);
    }, 20_000);

    /** A process number that is in use, and one that is not any more. */
    const live = process.ppid;
    const ended = async () => { const child = spawn(process.execPath, ["-e", ""]); await once(child, "exit"); return child.pid!; };
    const cases: [string, "live" | "ended", () => string, string | undefined][] = [
      ["one whose number another process has now", "live", () => saying({ start: "another start" }), undefined],
      ["one from before this machine was started again", "live", () => saying({ boot: "earlier" }), identity(ample).machine === undefined ? "elsewhere" : undefined], // Not every container has a machine id.
      ["one of an earlier version that ended", "ended", () => "1", undefined],
      ["one of an earlier version whose number is in use", "live", () => "1", "unidentified"],
      ["one that could not tell when it started", "live", () => saying({ start: undefined }), "unidentified"],
      ["one on another machine", "ended", () => saying({ machine: "another", boot: "another" }), "elsewhere"],
      ["one on a machine that could not be told from others, in another boot", "ended", () => saying({ machine: undefined, boot: "another" }), "elsewhere"],
      ["one in another container of this machine", "ended", () => saying({ machine: "another", space: "another" }), "elsewhere"],
      ["one that could not tell its container", "ended", () => saying({ space: undefined }), "elsewhere"],
      ["one that says something else", "ended", () => '{"v":2}', "elsewhere"],
      ["one that says nothing that can be read", "ended", () => "{", "elsewhere"],
    ];
    it.each(cases)("%s", async (_what, which, written, why) => {
      const h = await enrolled();
      const pid = which === "live" ? live : await ended();
      const c = h.counts();
      marker(h.state, pid, written());
      if (why) Object.assign((c as unknown as { files: object }).files, { begin() { Object.assign(this, { until: performance.now() + 20 }); } }); // It is not the waiting that is tested.
      c.disable();
      expect(c.lingering.map((l) => [l.pid, l.why])).toEqual(why ? [[pid, why]] : []);
      const left = h.files().filter((f) => f.includes("sending-"));
      expect(left).toHaveLength(why ? 1 : 0);
      if (!why) return expect(h.files()).toEqual([]);
      // It says which file to remove once that process is known to have ended, and that settles it.
      const t = cliOf(h);
      expect(await t.run("disable")).toBe(1);
      const file = c.lingering[0]!.file;
      expect(t.err()).toContain(`remove ${file}`);
      rmSync(file);
      expect(await t.run("disable")).toBe(0);
      expect(h.files()).toEqual([]);
    }, 20_000);

    it("what cannot be looked at is not taken for nothing", async () => {
      const h = await enrolled();
      symlinkSync(join(h.dir, "nowhere"), join(h.state, "sending-1-0123456789abcdef"));
      const c = h.counts();
      c.disable();
      expect(c.lingering).toEqual([{ file: expect.stringMatching(/\/sending-1-0123456789abcdef$/), pid: 1, why: "hidden" }]);
      // The same for the whole directory behind a link.
      const g = await enrolled();
      renameSync(g.state, join(g.dir, "moved"));
      symlinkSync(join(g.dir, "moved"), g.state);
      const t = cliOf(g);
      expect(await t.run("disable")).toBe(1);
      expect(t.out()).toContain("nothing there was used or touched");
      expect(t.err()).toMatch(/cannot see whether a Pylot process is still about to send.*is a symbolic link/);
    });

    it("a sender writes nothing once its file is gone, or its identifier was started over", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const mine = () => readdirSync(h.state).filter((f) => f.startsWith("sending-")).map((f) => join(h.state, f));
      const between: [string, () => void, number, Reached["did"] & string][] = [
        ["nothing", () => undefined, 1, "ready"],
        ["its file is gone", () => mine().forEach((f) => rmSync(f)), 0, "cleanup"],
        ["another file has its name", () => mine().forEach((f) => { renameSync(f, `${f}-old`); writeFileSync(f, "1"); rmSync(`${f}-old`); }), 0, "artifact"],
        ["another reset, with the same secret", () => writeFileSync(h.file, JSON.stringify({ ...h.read(), resetAt: new Date(h.clock.t).toISOString() }), { mode: 0o600 }), 0, "create_attempted"],
      ];
      for (const [what, happens, sent, did] of between) {
        const c = h.counts();
        c.note(cli({ did }));
        const sending = c.flush(); // It has looked at the consent once, and looks again when it is connected.
        expect(mine(), what).toHaveLength(1);
        happens();
        await sending;
        expect(r.seen.splice(0), what).toHaveLength(sent);
        expect(mine(), what).toEqual([]);
      }
    });

    it("a sender clears what others left that ended, however new it is, and nothing else", async () => {
      const h = await enrolled((await receiver()).endpoint);
      const dead = [marker(h.state, await ended(), "1"), marker(h.state, await ended(), saying()), marker(h.state, await ended(), "")];
      const kept = [marker(h.state, live, "1"), marker(h.state, await ended(), saying({ space: "another" }))];
      for (const f of kept) utimesSync(f, 1, 1); // Since 1970.
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      await c.flush();
      expect(dead.filter((f) => existsSync(f))).toEqual([]);
      expect(kept.filter((f) => existsSync(f))).toEqual(kept);
    });

    it("a sender whose directory was moved away clears its file there when it gives up", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      const sending = c.flush();
      const key = basename(h.key());
      renameSync(h.state, `${h.state}.removed-0123456789ab`);
      rmSync(join(`${h.state}.removed-0123456789ab`, "state.json"));
      rmSync(join(`${h.state}.removed-0123456789ab`, key));
      await sending;
      expect(r.seen).toEqual([]);
      expect(h.files()).toEqual([]);
    });

    it("a 410 does not wait for others, and leaves what a disable needs to find them", async () => {
      const r = await receiver((res) => void res.writeHead(410).end());
      const h = await enrolled(r.endpoint);
      const { pid, kill } = await sender(h);
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      expect(await allowed(() => c.flush())).toBeLessThanOrEqual(1_400);
      expect(existsSync(h.file)).toBe(false);
      const off = h.counts();
      off.disable();
      expect(pids(off)).toEqual([pid]);
      await kill();
      expect(h.counts().disable()).toEqual({ removed: true, codes: [] });
      expect(h.files()).toEqual([]);
    });
  });

  describe("the two seconds on this machine, shared by everything a command does there", () => {
    const LIMIT = 2_000;
    /** The lock, taken by a process that does not give it back. */
    const hold = (h: { state: string }) => { writeFileSync(join(h.state, "lock"), "another process", { mode: 0o600 }); return () => rmSync(join(h.state, "lock"), { force: true }); };
    const timed = async <T>(f: () => T | Promise<T>) => { const begun = performance.now(); const result = await f(); return { result, ms: performance.now() - begun }; };
    /** performance.now() runs ahead by what `by` says. */
    function ahead() {
      const real = performance.now.bind(performance);
      const skew = { by: 0 };
      const spy = vi.spyOn(performance, "now").mockImplementation(() => real() + skew.by);
      cleanup.push(() => spy.mockRestore());
      return skew;
    }

    it("reset behind a taken lock changes nothing, says so and exits 1", async () => {
      const h = await enrolled();
      const before = readFileSync(h.file, "utf8");
      const release = hold(h);
      const { result, ms } = await timed(() => h.counts().reset());
      expect([result, ms <= LIMIT, readFileSync(h.file, "utf8") === before], String(ms)).toEqual([undefined, true, true]);
      const t = cliOf(h);
      expect(await t.run("reset")).toBe(1);
      expect(t.err()).toContain("nothing changed and the identifier is still the last one");
      expect(t.out()).toBe("");
      release();
      expect(await t.run("reset")).toBe(0);
    }, 20_000);

    it("reset does not say it is done when the lock was lost before it stored anything", async () => {
      const h = await enrolled();
      const before = readFileSync(h.file, "utf8");
      const { secret } = h.read();
      const lost = new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" }, home: h.dir, now: () => { writeFileSync(join(h.state, "lock"), "another process"); return new Date(h.clock.t); } });
      expect(lost.reset()).toEqual({ codes: [secret] });
      expect(readFileSync(h.file, "utf8")).toBe(before);
    });

    it("delete behind a taken lock turns counts off first, asks for nothing, keeps every code and exits 1", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const { secret } = h.read();
      const running = h.counts();
      running.note(cli({ did: "ready" }));
      const release = hold(h);
      const t = cliOf(h);
      const { result, ms } = await timed(() => t.run("delete", "--code", "e".repeat(64)));
      expect(result).toBe(1);
      expect(ms).toBeLessThanOrEqual(LIMIT);
      expect(t.err()).toMatch(/usage counts are off, but another Pylot process is using their file.*not kept here yet/);
      release();
      await running.flush();
      expect(r.seen).toEqual([]);
      expect(h.counts().status().consent.state).toBe("off");
      expect(await t.run("status")).toBe(0);
      expect(t.out()).toContain("turned off by a delete that could not finish");
      expect(await t.run("delete")).toBe(0);
      expect(r.seen.map((s) => [s.url, JSON.parse(s.body)])).toEqual([["/v1/delete", { secret }]]);
      expect(h.files()).toEqual([]);
    }, 20_000);

    it("whoever has the lock cannot turn counts on again, or an identifier back, with what it read before", async () => {
      const r = await receiver();
      const h = await enrolled(r.endpoint);
      const was = readFileSync(h.file, "utf8");
      const old = h.counts().status().enrolled!.id;
      h.counts().reset();
      writeFileSync(h.file, was, { mode: 0o600 });
      expect(h.counts().status().enrolled?.id).not.toBe(old);
      h.counts().note(cli({ did: "ready" }));
      await h.counts().delete(() => undefined);
      r.seen.splice(0);
      const g = await enrolled(r.endpoint);
      const then = readFileSync(g.file, "utf8");
      const release = hold(g);
      await expect(g.counts().delete(() => undefined)).rejects.toThrow("usage counts are off");
      writeFileSync(g.file, then, { mode: 0o600 });
      release();
      const c = g.counts();
      expect(c.status().consent.state).toBe("off");
      c.note(cli({ did: "ready" }));
      await c.flush();
      expect(r.seen).toEqual([]);
    }, 20_000);

    it("disable needs no lock, and enable behind one stays off", async () => {
      const h = await enrolled();
      hold(h);
      const { result, ms } = await timed(() => h.counts().disable());
      expect(result.removed).toBe(true);
      expect(ms).toBeLessThan(1_000);
      expect(h.files()).toEqual([]);
      const g = await enrolled();
      writeFileSync(g.file, readFileSync(g.file, "utf8").replace(/"seal":"./, '"seal":"x')); // Off.
      hold(g);
      const t = cliOf(g);
      const on = await timed(() => t.run("enable"));
      expect(on.result).toBe(1);
      expect(on.ms).toBeLessThanOrEqual(LIMIT);
      expect(t.err()).toContain("so they stay off");
      expect(g.counts().status().consent.state).toBe("off");
    }, 20_000);

    it("a confirmed deletion whose code cannot be forgotten in time is not reported as done", async () => {
      const r = await receiver((res) => { writeFileSync(join(h.state, "lock"), "another process", { mode: 0o600 }); res.writeHead(204).end(); });
      const h = await enrolled(r.endpoint);
      const t = cliOf(h);
      const { result, ms } = await timed(() => t.run("delete"));
      expect(result).toBe(1);
      expect(ms).toBeLessThan(LIMIT + 500); // The answer comes on top.
      expect(t.err()).toContain("confirmed 1 deletion(s)");
      expect(t.out()).not.toContain("confirmed the deletion");
      rmSync(join(h.state, "lock"));
      expect(await h.counts().disable()).toMatchObject({ removed: true, codes: [JSON.parse(r.seen[0]!.body).secret] });
    }, 20_000);

    it("a receiver that is slow and answers is waited for, and that is not time of this machine", async () => {
      const r = await receiver((res) => void setTimeout(() => res.writeHead(204).end(), 2_400));
      const h = await enrolled(r.endpoint);
      const t = cliOf(h);
      const { result, ms } = await timed(() => t.run("delete"));
      expect(ms).toBeGreaterThan(2_300);
      expect([result, t.err(), h.files()]).toEqual([0, "", []]);
    }, 20_000);

    it("delete waits for at most 10 seconds for one answer and 30 for all, and keeps the codes it did not get to", async () => {
      const skew = ahead();
      const r = await receiver((res) => { skew.by += 9_000; res.writeHead(204).end(); });
      const h = await enrolled(r.endpoint);
      for (let i = 0; i < 4; i++) {
        writeFileSync(h.file, JSON.stringify({ ...h.read(), sentDay: "2027-01-05" }), { mode: 0o600 }); // Only then a reset keeps its code.
        h.counts().reset();
      }
      const timers = vi.spyOn(globalThis, "setTimeout");
      const c = h.counts();
      let shown: string[] = [];
      const done = await c.delete((codes) => { shown = codes; });
      const limits = timers.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms > 1_000);
      timers.mockRestore();
      expect(shown).toHaveLength(5);
      expect(r.seen).toHaveLength(4);
      expect(limits).toHaveLength(4);
      expect(limits.slice(0, 3)).toEqual([10_000, 10_000, 10_000]);
      expect(limits[3]).toBeLessThanOrEqual(3_000);
      expect(done).toEqual({ left: 1, kept: true });
      expect(c.late).toBeUndefined();
      expect(JSON.parse(readFileSync(join(h.state, "deleting.json"), "utf8"))).toEqual([{ secret: shown[4], endpoint: r.endpoint }]);
      expect(await h.counts().delete(() => undefined)).toMatchObject({ left: 0 });
      // The page and the help say so.
      const t = cliOf(h);
      await t.run("delete", "--help");
      const page = readFileSync(new URL("../../../openwiki/reference/usage-counts.md", import.meta.url), "utf8");
      for (const text of [t.out() + t.err(), page]) for (const said of ["at most 2 seconds", "at most 10 seconds", "at most 30"]) expect(text).toContain(said);
    });

    it("a command that took longer here is not reported as done in time", async () => {
      const skew = ahead();
      for (const what of ["disable", "reset", "delete"]) {
        const h = await enrolled((await receiver()).endpoint);
        skew.by = 0;
        const c = h.counts();
        const files = (c as unknown as { files: { settled(): void } }).files;
        const real = files.settled.bind(files);
        files.settled = () => { real(); skew.by = 3_000; };
        const t = cliOf(h, person(), c);
        expect(await t.run(what), what).toBe(1);
        expect(t.err(), what).toMatch(/is done, but it took 3\.\d seconds on this machine and not at most 2/);
        expect(h.counts().status().consent.state, what).toBe(what === "reset" ? "active" : "off");
      }
    });

    it("a lock of a process that died does not stay for ever because the clock was set back since", async () => {
      const h = await enrolled();
      hold(h);
      const future = new Date(Date.now() + 3_600_000);
      utimesSync(join(h.state, "lock"), future, future);
      expect(h.counts().reset()?.id).toMatch(/^[0-9a-f]{32}$/);
    });
  });

  describe("once disable or delete has said that counts are off, nothing that was already running turns them on again", () => {
    const CALLS = ["chmodSync", "closeSync", "existsSync", "fstatSync", "ftruncateSync", "lstatSync", "mkdirSync", "openSync", "readFileSync", "readSync", "readdirSync", "renameSync", "rmSync", "rmdirSync", "writeFileSync", "writeSync"] as const;
    /** Waiting costs no real time: performance.now() goes on by what was waited for. */
    function quick() {
      const real = performance.now.bind(performance);
      const skew = { by: 0 };
      const spies = [vi.spyOn(performance, "now").mockImplementation(() => real() + skew.by), vi.spyOn(Atomics, "wait").mockImplementation(((...[, , , ms]: [unknown, unknown, unknown, number]) => { skew.by += ms; return "timed-out"; }) as typeof Atomics.wait)];
      cleanup.push(() => spies.forEach((spy) => spy.mockRestore()));
      return skew;
    }
    /** Calls `at(n)` just before the nth file system call from now on. Returns what ends that and says how many there were. */
    function eachCall(at: (n: number) => void): () => number {
      const were = CALLS.map((name) => [name, fs[name]] as const);
      let [n, inside] = [0, false];
      for (const [name, real] of were)
        Object.assign(fs, { [name]: (...args: unknown[]) => {
          if (!inside) { inside = true; try { at(++n); } finally { inside = false; } }
          return (real as (...a: unknown[]) => unknown)(...args);
        } });
      syncBuiltinESMExports();
      return () => { Object.assign(fs, Object.fromEntries(were)); syncBuiltinESMExports(); return n; };
    }
    type Home = Awaited<ReturnType<typeof enrolled>>;
    /** What can be under way. `arm` is called when it begins: for `enable`, when the person has typed the code. */
    const writers: [string, (h: Home, arm: () => void) => unknown, string?][] = [
      ["reset", (h, arm) => { arm(); return h.counts().reset(); }],
      ["enable with nothing there", (h, arm) => { h.counts().disable(); const who = person(); return h.counts().enroll({ ...who.io, readLine: async () => { const line = await who.io.readLine(); arm(); return line; } }, describeDisclosure); }],
      ["enable over a choice that no longer counts", (h, arm) => { writeFileSync(h.file, readFileSync(h.file, "utf8").replace(/"seal":"./, '"seal":"x')); const who = person(); return h.counts().enroll({ ...who.io, readLine: async () => { const line = await who.io.readLine(); arm(); return line; } }, describeDisclosure); }],
      ["recording", (h, arm) => { arm(); h.counts().note(cli({ did: "artifact" })); }],
      ["an identifier that has ended", (h, arm) => { h.clock.t += 20 * DAY; arm(); h.counts().note(cli({ did: "artifact" })); }],
      ["preview", (h, arm) => { arm(); h.counts().preview(); }],
      ["sending", async (h, arm) => { const c = h.counts(); c.note(cli({ did: "artifact" })); arm(); await c.flush(); }],
      ["a 410", async (h, arm) => { const c = h.counts(); c.note(cli({ did: "artifact" })); arm(); await c.flush(); }],
    ];
    /** What a person does meanwhile, and whether the lock is then old enough to be taken over. */
    const offs: [string, boolean, number, (c: Counts) => unknown][] = [
      ["disable", false, 204, (c) => c.disable()],
      ["delete behind the lock", false, 204, (c) => c.delete(() => undefined)],
      ["delete that takes the lock over", true, 204, (c) => c.delete(() => undefined)],
      ["delete that takes the lock over and is not confirmed", true, 503, (c) => c.delete(() => undefined)],
    ];

    it.each(writers.flatMap(([writer, run]) => offs.map(([off, old, status, turnOff]) => ({ writer, off, run, old, status, turnOff }))))("$off at every step of $writer", async ({ writer, run, old, status, turnOff }) => {
      const skew = quick();
      const r = await receiver((res, body) => void res.writeHead(body.includes('"v"') ? (writer === "a 410" ? 410 : 204) : status).end());
      const wrong: string[] = [];
      let steps = 1;
      for (let step = 0; step <= steps; step++) {
        const h = await enrolled(r.endpoint);
        const first = h.read().secret as string;
        const codes = new Set<string>();
        let others: Promise<unknown> = Promise.resolve();
        let end: (() => number) | undefined;
        let said = false;
        const arm = () => { end = eachCall((n) => {
          if (n !== step) return;
          const lock = join(h.state, "lock");
          if (old && existsSync(lock)) utimesSync(lock, 1, 1);
          skew.by += 1_000; // It was suspended for a while.
          const other = h.counts();
          said = true;
          const done = turnOff(other) as { codes: string[] } | Promise<unknown>;
          if ("codes" in done) done.codes.forEach((code) => codes.add(code));
          else others = done.catch((err: Error) => { if (!/usage counts are off/.test(err.message)) wrong.push(`${step}: ${err.message}`); });
        }); };
        let result: unknown;
        try {
          result = await run(h, arm);
        } catch (err) {
          result = err;
          if (!/usage counts were turned off|so they stay off|usage counts stay off/.test((err as Error).message)) wrong.push(`${step}: ${(err as Error).message}`);
        } finally {
          const n = end!();
          if (step === 0) steps = n;
        }
        await others;
        if (!said) { if (step > 0 && step < steps - 2) wrong.push(`${step}: not reached`); continue; }
        r.seen.splice(0);
        const c = h.counts();
        if (c.status().consent.state !== "off") wrong.push(`${step}: on`);
        c.note(cli({ did: "cleanup" }));
        Object.assign(c, { dirty: true });
        await c.flush();
        if (r.seen.length) wrong.push(`${step}: sent`);
        // No code is lost: it was shown, is still here or its deletion was confirmed.
        for (const code of (result as { codes?: string[] } | undefined)?.codes ?? []) codes.add(code);
        h.counts().disable().codes.forEach((code) => codes.add(code));
        if (writer === "reset" && status !== 204 && !codes.has(first)) wrong.push(`${step}: code lost`);
        if (h.files().length) wrong.push(`${step}: left ${h.files().join()}`);
        // And a new enable does turn them on.
        if (step % 7 === 1) {
          await h.counts().enroll(person().io, describeDisclosure);
          if (h.counts().status().consent.state !== "active") wrong.push(`${step}: a new enable does not count`);
        }
        rmSync(h.dir, { recursive: true });
      }
      expect(steps).toBeGreaterThan(5);
      expect(wrong).toEqual([]);
    }, 60_000);

    /** A person types the code now, and nothing else can happen in between. */
    const typeCode = (h: Home) => {
      const other = h.counts() as unknown as { files: { begin(): void; answer(untyped: Moment): string }; record(key: string): void };
      other.files.begin();
      other.record(other.files.answer(moment()));
    };

    it.each(offs)("a reset or an enable at every step of %s does not count after that said off", async (off, _old, status, turnOff) => {
      quick();
      const r = await receiver((res) => void res.writeHead(status).end());
      const wrong: string[] = [];
      for (const [what, comes] of [["reset", (h) => h.counts().reset()], ["enable", typeCode]] as [string, (h: Home) => unknown][]) {
        let steps = 1;
        for (let step = 0; step <= steps; step++) {
          const h = await enrolled(r.endpoint);
          const c = h.counts();
          let after: string | undefined;
          const end = eachCall((n) => { if (n === step) try { comes(h); } catch { /* It stays off. */ } });
          // What it says, and when: `disable` when it returns, `delete` when it shows the codes or gives up.
          const look = () => { after ??= h.counts().status().consent.state; };
          let n = 0;
          try {
            const done = off === "disable" ? turnOff(c) : c.delete(() => { n = end(); look(); }).catch(() => undefined);
            if (off === "disable") { n = end(); look(); }
            await done;
          } finally {
            n ||= end();
          }
          if (step === 0) steps = n;
          // With the last look at the files done, an enable that comes is a new one.
          if (after !== "off" && step < steps - 3) wrong.push(`${what} at ${step} of ${steps}: ${after}`);
          rmSync(h.dir, { recursive: true });
        }
        expect(steps).toBeGreaterThan(5);
      }
      expect(wrong).toEqual([]);
    }, 60_000);

    it.each(writers.flatMap(([writer, run]) => offs.filter(([off]) => off !== "delete behind the lock").map(([off, old, status, turnOff]) => ({ writer, off, run, old, status, turnOff }))))("a new enable after $off at every step of $writer stays on", async ({ writer, run, old, status, turnOff }) => {
      const skew = quick();
      const r = await receiver((res, body) => void res.writeHead(body.includes('"v"') ? 204 : status).end());
      const wrong: string[] = [];
      let steps = 1;
      for (let step = 0; step <= steps; step++) {
        const h = await enrolled(r.endpoint);
        let others: unknown;
        let now = "";
        let end: (() => number) | undefined;
        try {
          await run(h, () => { end = eachCall((n) => {
            if (n !== step) return;
            const lock = join(h.state, "lock");
            if (old && existsSync(lock)) utimesSync(lock, 1, 1);
            skew.by += 1_000;
            others = Promise.resolve(turnOff(h.counts())).catch(() => undefined);
            if (status === 204 && old) return; // That one is not done here: it still asks the receiver.
            typeCode(h);
            now = readFileSync(h.file, "utf8");
          }); });
        } catch { /* It was turned off. */ } finally {
          const n = end!();
          if (step === 0) steps = n;
        }
        await others;
        // A reset that had not looked yet resets the new choice, which stays on.
        if (now && (h.counts().status().consent.state !== "active" || (h.read().key !== JSON.parse(now).key && writer !== "reset"))) wrong.push(`${step}: ${h.counts().status().consent.state}`);
        rmSync(h.dir, { recursive: true });
      }
      expect(wrong).toEqual([]);
    }, 60_000);

    it("enable does not say that counts are on when they were turned off as it finished", async () => {
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" });
      const c = h.counts();
      const { files } = c as unknown as { files: { settled(): void } };
      const settled = files.settled.bind(files);
      files.settled = () => { settled(); if (existsSync(h.file)) h.counts().disable(); };
      const t = cliOf(h, person(), c);
      expect(await t.run("enable")).toBe(1);
      expect(t.out()).not.toContain("Usage counts are on");
      expect(t.err()).toContain("turned off by another command after you typed the code");
      expect(h.files()).toEqual([]);
    });

    it("an enable that comes while disable or delete still waits does not count after they said off", async () => {
      for (const [off, , status, turnOff] of offs) {
        const skew = quick();
        const r = await receiver((res) => void res.writeHead(status).end());
        const h = await enrolled(r.endpoint);
        const c = h.counts();
        const { files } = c as unknown as { files: { settled(): void } };
        const settled = files.settled.bind(files);
        let typed = 0;
        files.settled = () => {
          settled();
          if (typed++) return;
          typeCode(h);
          expect(h.counts().status().consent.state, off).toBe("active");
        };
        let state = "";
        await Promise.resolve(off === "disable" ? turnOff(c) : c.delete(() => { state = h.counts().status().consent.state; })).catch(() => undefined);
        expect(typed, off).toBeGreaterThan(0);
        expect([state || "off", h.counts().status().consent.state], off).toEqual(["off", "off"]);
        skew.by = 0;
        cleanup.splice(0).forEach((f) => f());
      }
    });

    it("an enable that has its key but waits for the lock does not count after a delete that gave up said off", async () => {
      quick();
      const h = await enrolled();
      const lock = join(h.state, "lock");
      writeFileSync(lock, "another process", { mode: 0o600 });
      const c = h.counts();
      const { files } = c as unknown as { files: { settled(): void } };
      const settled = files.settled.bind(files);
      const other = h.counts() as unknown as { files: { begin(): void; answer(untyped: Moment): string }; record(key: string): void };
      let key = "";
      files.settled = () => { settled(); other.files.begin(); key = other.files.answer(moment()); };
      await expect(c.delete(() => undefined)).rejects.toThrow("usage counts are off");
      rmSync(lock);
      expect(key).toMatch(/^[0-9a-f]{16}$/);
      expect(() => other.record(key)).toThrow("turned off by another command after you typed the code");
      expect(h.counts().status().consent.state).toBe("off");
    });

    it("reset says what happened and prints every code it had", async () => {
      for (const when of ["before it stored", "after it stored"]) for (const off of ["disable", "delete"] as const) {
        quick();
        const r = await receiver();
        const h = await enrolled(r.endpoint);
        writeFileSync(h.file, JSON.stringify({ ...h.read(), sentDay: "2027-01-05" }), { mode: 0o600 });
        h.counts().reset();
        const { secret, previous } = h.read();
        const other = h.counts();
        let did: unknown;
        const meanwhile = () => { did ??= off === "disable" ? other.disable() : other.delete(() => undefined).catch(() => undefined); };
        const c = new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint }, home: h.dir, now: () => { if (when === "before it stored" && existsSync(join(h.state, "lock"))) meanwhile(); return new Date(h.clock.t); } });
        const { files } = c as unknown as { files: { settled(): void } };
        const settled = files.settled.bind(files);
        files.settled = () => { settled(); if (when === "after it stored") meanwhile(); };
        const t = cliOf(h, person(), c);
        expect(await t.run("reset"), `${off} ${when}`).toBe(1);
        const [out, err] = [t.out(), t.err()];
        expect(err, `${off} ${when}`).toContain("usage counts were turned off meanwhile");
        expect(err).not.toMatch(/Cannot read|ENOENT/);
        expect(out).not.toContain("New identifier");
        for (const code of [secret, previous[0].secret]) expect(out, `${off} ${when}`).toContain(`delete --code ${code}`);
        await did;
        expect(h.counts().status().consent.state).toBe("off");
        cleanup.splice(0).forEach((f) => f());
      }
    });

    it("no command that changes the choice looks at other processes again once its time is over", async () => {
      const r = await receiver();
      for (const [what, on, code] of [["disable", false, 0], ["disable", true, 0], ["reset", true, 0], ["reset", false, 1], ["delete", true, 0], ["delete", false, 1], ["enable", false, 0], ["enable", true, 0]] as const) {
        const h = on ? await enrolled(r.endpoint) : home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
        const c = h.counts();
        const pending = vi.spyOn((c as unknown as { files: { pending(): unknown } }).files, "pending");
        expect(await cliOf(h, person(), c).run(what), what).toBe(code);
        expect(pending, `${what} ${on}`).not.toHaveBeenCalled();
      }
    });

    /** Like a terminal: what is typed waits in the system until this process gets to read it. `at` is called with the code when the prompt has been there for a while. */
    async function typing(at: (type: () => void) => Promise<void>) {
      const server = createServer().listen(0, "127.0.0.1");
      await once(server, "listening");
      const input = connect((server.address() as AddressInfo).port, "127.0.0.1");
      const [[far]] = (await Promise.all([once(server, "connection"), once(input, "connect")])) as [[ReturnType<typeof connect>], unknown];
      cleanup.push(() => { input.destroy(); far.destroy(); server.close(); });
      const who = person();
      const readLine = () => new Promise<string | undefined>((resolve) => {
        const lines = createInterface({ input });
        lines.once("line", (line) => { resolve(line); lines.close(); });
        void sleep(150).then(async () => at(((code) => () => void far.write(`${code}\n`))(await who.io.readLine())));
      });
      return { ...who.io, readLine };
    }
    /** Nothing in this process runs meanwhile, as while it is suspended. */
    const still = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const HELD_UP = /held up while you typed the code.*Nothing was recorded; to turn them on, run/;

    it.each(offs)("a code typed while enable stands still at its prompt does not count after %s said off", async (_off, _old, status, turnOff) => {
      const r = await receiver((res) => void res.writeHead(status).end());
      const h = await enrolled(r.endpoint);
      writeFileSync(h.file, readFileSync(h.file, "utf8").replace(/"seal":"./, '"seal":"x')); // Off, so that it asks.
      let said: Promise<unknown> | undefined;
      const io = await typing(async (type) => {
        type();
        said = Promise.resolve(turnOff(h.counts())).catch(() => undefined);
        still(400);
      });
      await expect(h.counts().enroll(io, describeDisclosure)).rejects.toThrow(HELD_UP);
      await said;
      expect(h.counts().status().consent.state).toBe("off");
      expect(existsSync(h.state) ? readdirSync(h.state).filter((f) => f.startsWith("enrollment.key")) : []).toHaveLength(0);
    });

    it.each<[string, (look: () => void) => void, () => unknown]>([
      ["is slow twice, but never still for as long as a quarter of a second", () => still(200), () => still(200)],
      ["gets the line from another thread, a little after it goes on", () => still(400), () => sleep(5)],
      ["goes on, and looks twice before it gets to read", (look) => { still(400); look(); look(); }, () => undefined],
    ])("nor one typed while enable %s", async (_what, meanwhile, then) => {
      const intervals = vi.spyOn(globalThis, "setInterval");
      cleanup.push(() => intervals.mockRestore());
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" });
      const io = await typing(async (type) => {
        type();
        h.counts().disable();
        meanwhile(intervals.mock.calls.at(-1)![0] as () => void);
      });
      const readLine = async () => { const line = await io.readLine(); await then(); return line; };
      await expect(h.counts().enroll({ ...io, readLine }, describeDisclosure)).rejects.toThrow(HELD_UP);
      expect(h.files()).toEqual([]);
    });

    it("nor one typed while enable stands still just after it showed the code", async () => {
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" });
      const who = person();
      const write = (text: string) => {
        who.io.write(text);
        if (!text.includes("and press Enter")) return;
        h.counts().disable(); // The person has typed it just before, and it waits in the terminal.
        still(400);
      };
      await expect(h.counts().enroll({ ...who.io, write }, describeDisclosure)).rejects.toThrow(HELD_UP);
      expect(h.files()).toEqual([]);
    });

    it("nor one typed before the machine slept, where the clock of the time limits stands still meanwhile", async () => {
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" });
      const real = Date.now.bind(Date);
      const io = await typing(async (type) => {
        type();
        const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + 60_000);
        cleanup.push(() => spy.mockRestore());
      });
      await expect(h.counts().enroll(io, describeDisclosure)).rejects.toThrow(HELD_UP);
      expect(h.files()).toEqual([]);
    });

    it("a code typed after that is a new choice, also where enable stood still before", async () => {
      for (const [, , status, turnOff] of offs.slice(0, 2)) {
        const r = await receiver((res) => void res.writeHead(status).end());
        const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
        const io = await typing(async (type) => {
          await Promise.resolve(turnOff(h.counts())).catch(() => undefined);
          still(400);
          await sleep(150);
          type();
        });
        await h.counts().enroll(io, describeDisclosure);
        expect(h.counts().status().consent.state).toBe("active");
      }
    });

    it("a code typed while delete waits for the receiver is a new choice under a new identifier", async () => {
      const h = await enrolled((await receiver()).endpoint);
      const first = h.read().secret;
      const r = await receiver(() => undefined);
      const other = new AtOnce({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint }, home: h.dir, now: () => new Date(h.clock.t) });
      writeFileSync(h.file, JSON.stringify({ ...h.read(), consent: { ...h.read().consent, endpoint: r.endpoint } }), { mode: 0o600 });
      let off = "";
      const done = other.delete(() => { off = other.status().consent.state; });
      await vi.waitFor(() => expect(r.seen).toHaveLength(1));
      await h.counts().enroll(person().io, describeDisclosure);
      cleanup.pop()!(); // The receiver goes away without an answer.
      expect(await done).toMatchObject({ left: 1, kept: true });
      expect([off, h.counts().status().consent.state]).toEqual(["off", "active"]);
      expect(h.read().secret).not.toBe(first);
    });

    it.each([["disable", 204], ["delete", 204], ["delete", 503], ["reset", 204]] as const)("status names every place where a secret is still on disk after %s was killed at any step (%i)", async (what, status) => {
      const r = await receiver((res) => void res.writeHead(status).end());
      const wrong: string[] = [];
      const snaps: string[] = [];
      const h = await enrolled(r.endpoint);
      const { secret } = h.read();
      const c = h.counts();
      // What is on disk just before each call is what a kill there leaves.
      const end = eachCall((n) => { const snap = join(h.dir, `../${basename(h.dir)}-${n}`); cpSync(h.dir, snap, { recursive: true }); snaps.push(realpathSync(snap)); });
      try {
        await (what === "delete" ? c.delete(() => undefined) : c[what]());
      } finally {
        end();
      }
      let aside = 0;
      for (const dir of snaps) {
        const at = { ...h, dir, state: analyticsDir(dir) };
        const t = cliOf(at, person(), new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint }, home: dir, now: () => new Date(T0) }));
        const has = (readdirSync(dir, { recursive: true }) as string[]).map((f) => join(dir, f)).filter((f) => statSync(f).isFile() && readFileSync(f, "utf8").includes(secret));
        await t.run("status");
        const said = t.out();
        const step = `${snaps.indexOf(dir)} of ${snaps.length}`;
        for (const f of has) if (!said.includes(dirname(f)) || said.includes("nothing")) wrong.push(`${step}: ${said}`);
        if (has.some((f) => f.includes(".removed-"))) aside++;
        await t.run("disable");
        if (has.length && !t.out().includes(secret)) wrong.push(`${step}: the code was not shown`);
        const left = readdirSync(dirname(at.state));
        if (left.length) wrong.push(`${step}: left ${left.join()}`);
        rmSync(dir, { recursive: true });
      }
      expect(snaps.length).toBeGreaterThan(5);
      if (what === "disable") expect(aside).toBeGreaterThan(1);
      expect(wrong).toEqual([]);
    }, 60_000);

    it("status, delete and disable with a directory that a killed disable had moved aside", async () => {
      for (const on of [false, true]) {
        const r = await receiver();
        const h = await enrolled(r.endpoint);
        const first = h.read().secret;
        const away = `${h.state}.removed-0123456789ab`;
        renameSync(h.state, away);
        if (on) await h.counts().enroll(person().io, describeDisclosure);
        const t = cliOf(h);
        expect(await t.run("status")).toBe(0);
        const said = t.out();
        expect(said).toMatch(on ? /^usage counts: on/ : /^usage counts: off\n/);
        expect(said).toContain(`was ended before it was done (${away}); to remove them and see any deletion code in them: pylot devbox analytics disable${on ? ", which also turns counts off" : ""}\n`);
        expect(said).not.toContain("nothing\n");
        expect(await t.run("delete")).toBe(1);
        expect(t.err()).toMatch(/has files in .*\.removed-0123456789ab, and nothing was asked about any deletion code in them: run pylot devbox analytics disable/);
        expect(t.out()).not.toContain("Nothing about usage counts is left");
        expect(existsSync(join(away, "state.json"))).toBe(true);
        expect(await t.run("disable")).toBe(0);
        expect(t.out()).toContain(`delete --code ${first}`);
        expect(h.files()).toEqual([]);
        expect(await t.run("status")).toBe(0);
        expect(t.out()).toContain("kept on this machine: nothing\n");
      }
    });

    it("status names what else can be left: an empty directory, the file of a killed sender, and codes it cannot read", async () => {
      const lay: [string, (h: ReturnType<typeof home>) => string][] = [
        ["an empty directory", (h) => `${h.state}.removed-0123456789ab`],
        ["a killed sender", (h) => { const away = `${h.state}.removed-0123456789ab`; mkdirSync(away, { recursive: true }); writeFileSync(join(away, "sending-999999999-0123456789abcdef"), mark(ample), { mode: 0o600 }); return away; }],
        ["unreadable codes", (h) => { mkdirSync(h.state, { recursive: true }); writeFileSync(join(h.state, "deleting.json"), "[{", { mode: 0o600 }); return h.state; }],
      ];
      for (const [what, put] of lay) {
        const h = home();
        const dir = put(h);
        mkdirSync(dir, { recursive: true });
        const t = cliOf(h);
        await t.run("status");
        expect(t.out(), what).toContain(`(${dir}); to remove them`);
        expect(await t.run("disable"), what).toBe(0);
        t.out();
        await t.run("status");
        expect(t.out(), what).toContain("kept on this machine: nothing\n");
      }
    });

    it("status does not call it nothing when a command was killed before it was done", async () => {
      const h = home();
      mkdirSync(h.state, { recursive: true });
      writeFileSync(join(h.state, "enrollment.key-0123456789abcdef"), "x", { mode: 0o600 });
      const t = cliOf(h);
      expect(await t.run("status")).toBe(0);
      expect(t.out()).toMatch(/^usage counts: off\n[^]*kept on this machine: files of a command that is at work or was ended/);
      expect(await t.run("disable")).toBe(0);
      expect(h.files()).toEqual([]);
      expect(await t.run("status")).toBe(0);
      expect(t.out()).toContain("kept on this machine: nothing");
    });
  });

  it("disable works whatever the file looks like, and clears what an interrupted removal left", async () => {
    const h = await enrolled();
    writeFileSync(h.file, "not json");
    mkdirSync(`${h.state}.removed-0123456789ab`);
    expect(h.counts().disable()).toEqual({ removed: true, codes: [] });
    expect(h.files()).toEqual([]);
  });

  it("disable prints the codes of a removal that was interrupted", async () => {
    const h = await enrolled();
    const first = h.read().secret;
    renameSync(h.state, `${h.state}.removed-0123456789ab`);
    await h.counts().enroll(person().io, describeDisclosure);
    const second = h.read().secret;
    expect(h.counts().disable()).toEqual({ removed: true, codes: [second, first] });
    expect(h.files()).toEqual([]);
  });

  it("delete leaves a removal that was interrupted for disable, which clears it with nothing else there", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const first = h.read().secret;
    renameSync(h.state, `${h.state}.removed-0123456789ab`);
    await h.counts().enroll(person().io, describeDisclosure);
    expect(await h.counts().delete(() => undefined)).toMatchObject({ left: 0 });
    expect(existsSync(h.state)).toBe(false);
    expect(h.counts().disable()).toEqual({ removed: true, codes: [first] });
    expect(h.files()).toEqual([]);
  });

  it("an old lock does not stop it, and a held one only skips the event", async () => {
    const h = await enrolled();
    const lock = join(h.state, "lock");
    writeFileSync(lock, "someone");
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    expect(h.read().today).toBeUndefined();
    const past = new Date(Date.now() - 60_000);
    utimesSync(lock, past, past);
    c.note(cli({ did: "ready" }));
    expect(h.read().today).toMatchObject({ ready: true });
    expect(existsSync(lock)).toBe(false);
  });

  it("reset changes the identifier and the secret, hands back the last code and keeps it only while rows can exist", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    const unsent = h.read().secret;
    expect(c.reset()?.codes[0]).toBe(unsent);
    expect(h.read().previous).toEqual([]); // Nothing was sent under it.
    c.note(cli({ did: "ready" }));
    await c.flush();
    const first = h.read().secret;
    expect(c.reset()?.codes[0]).toBe(first);
    const second = h.read().secret;
    expect(body(c)).toMatchObject({ id: analyticsId(second), start: "reset", ready: false });
    expect(analyticsId(second)).not.toBe(analyticsId(first));
    expect(h.read().previous).toEqual([{ secret: first, endpoint: r.endpoint, until: "2027-02-10" }]);
    expect(h.read().counted).toEqual([]);
    h.clock.t = Date.parse("2027-02-10T23:59:00Z");
    c.note(cli({ did: "ready" }));
    expect(h.read().previous).toHaveLength(1);
    h.clock.t = Date.parse("2027-02-11T00:01:00Z");
    c.note(cli({ did: "ready" }));
    expect(h.read().previous).toEqual([]);
  });

  it("an identifier has 14 days from its first useful day, that day included, or 16 from the day it was made, and never over 30", async () => {
    const day = (n: number) => T0 + n * DAY;
    const unused = await enrolled();
    const { secret } = unused.read();
    unused.clock.t = day(15);
    expect(body(unused.counts())).toMatchObject({ id: analyticsId(secret), start: "enrollment" });
    unused.clock.t = day(16);
    expect(body(unused.counts())).toMatchObject({ start: "rotation", day: "2027-01-21" });
    expect(body(unused.counts()).id).not.toBe(analyticsId(secret));
    for (const first of [0, 3, 15]) { // Day 15 is the latest first useful day.
      const h = await enrolled();
      const id = analyticsId(h.read().secret);
      const c = h.counts();
      h.clock.t = day(first);
      through(c, { did: "useful_command", key: "a" });
      h.clock.t = day(first + 5);
      through(c, { did: "useful_command", key: "b" }); // Later useful days do not extend it.
      h.clock.t = Date.parse("2027-01-05T23:59:59Z") + (first + 13) * DAY; // The 14th day, to its end.
      expect(body(c).id, String(first)).toBe(id);
      expect(h.counts().status().enrolled!.lastDay).toBe(new Date(h.clock.t).toISOString().slice(0, 10));
      h.clock.t += 2_000;
      expect(body(c), String(first)).toMatchObject({ start: "rotation" });
      expect(body(c).id).not.toBe(id);
    }
  });

  it("delete stops counting, shows every code, then asks for each by its secret and nothing else", async () => {
    const order: string[] = [];
    const h = { current: undefined as unknown as Awaited<ReturnType<typeof enrolled>> };
    const r = await receiver((res, sent) => {
      if (sent.includes("secret")) order.push(`asked, counting ${existsSync(h.current.file) ? "on" : "off"}`);
      res.writeHead(204).end();
    });
    h.current = await enrolled(r.endpoint);
    const c = h.current.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    const first = c.reset()!.codes[0]!;
    const second = h.current.read().secret;
    expect(await c.delete((codes) => void order.push(codes.join()))).toMatchObject({ left: 0 });
    expect(order).toEqual([[second, first].join(), "asked, counting off", "asked, counting off"]);
    expect(h.current.files()).toEqual([]);
    expect(r.seen.slice(1).map((s) => [s.method, s.url, s.body])).toEqual([second, first].map((secret) => ["POST", "/v1/delete", JSON.stringify({ secret })]));
  });

  it("an unconfirmed deletion keeps only the codes, counts nothing, and can be repeated", async () => {
    let status = 503;
    const r = await receiver((res) => void res.writeHead(status).end());
    const h = await enrolled(r.endpoint);
    const { secret } = h.read();
    expect(await h.counts().delete(() => undefined)).toEqual({ left: 1, kept: true, status: 503 });
    expect(existsSync(h.file)).toBe(false);
    expect(statSync(join(h.state, "deleting.json")).mode & 0o777).toBe(0o600);
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    expect(c.status()).toMatchObject({ consent: { state: "off" }, undeleted: 1 });
    expect(r.seen).toHaveLength(1);
    status = 204;
    const shown: string[][] = [];
    expect(await h.counts().delete((codes) => void shown.push(codes))).toEqual({ left: 0, kept: false });
    expect(shown).toEqual([[secret]]);
    expect(h.files()).toEqual([]);
    expect(r.seen.map((s) => s.body)).toEqual([JSON.stringify({ secret }), JSON.stringify({ secret })]);
  });

  it("codes that wait for deletion survive a new enable however long it lasts, and disable prints and removes them", async () => {
    const r = await receiver((res) => void res.writeHead(500).end());
    const h = await enrolled(r.endpoint);
    const { secret } = h.read();
    await h.counts().delete(() => undefined);
    await h.counts().enroll(person().io, describeDisclosure);
    expect(h.counts().status()).toMatchObject({ consent: { state: "active" }, undeleted: 1 });
    h.clock.t += 90 * DAY;
    h.counts().note(cli({ did: "ready" }));
    expect(h.counts().status().undeleted).toBe(1);
    expect(h.counts().disable().codes).toContain(secret);
    expect(h.files()).toEqual([]);
  });

  describe("delete by code with nothing on this machine", () => {
    const code = "a".repeat(64);
    const request = ["/v1/delete", JSON.stringify({ secret: code })];

    it("keeps the code before it asks, until its own 204, and nothing else", async () => {
      let status = 503;
      const during: string[][] = [];
      const h = home();
      const r = await receiver((res) => { during.push(h.files()); res.writeHead(status).end(); });
      const at = { env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint } };
      const kept = join(h.state, "deleting.json");
      expect(await h.counts(at).delete(() => void expect(existsSync(kept)).toBe(true), code)).toEqual({ left: 1, kept: true, status: 503 });
      expect(readdirSync(h.state)).toEqual(["deleting.json"]);
      expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual([{ secret: code, endpoint: r.endpoint }]);
      expect([statSync(kept).mode & 0o777, statSync(h.state).mode & 0o777]).toEqual([0o600, 0o700]);
      // It is no consent and no state: nothing is counted, and nothing goes out but the deletion, when asked for.
      const c = h.counts(at);
      through(c, { did: "useful_turn", key: "t1" });
      Object.assign(c, { dirty: true });
      await c.around(async () => undefined);
      await c.flush();
      expect(c.preview().example).toBe(true);
      expect(c.reset()).toBeUndefined();
      expect(c.status()).toMatchObject({ consent: { state: "off", send: false }, undeleted: 1 });
      expect(c.status().enrolled).toBeUndefined();
      expect(readdirSync(h.state)).toEqual(["deleting.json"]);
      expect(r.seen).toHaveLength(1);
      status = 204;
      expect(await h.counts(at).delete(() => undefined)).toEqual({ left: 0, kept: false });
      expect(r.seen.map((s) => [s.url, s.body])).toEqual([request, request]);
      expect(during).toEqual([expect.arrayContaining([expect.stringMatching(/deleting\.json$/)]), expect.arrayContaining([expect.stringMatching(/deleting\.json$/)])]);
      expect(h.files()).toEqual([]);
    });

    it("leaves nothing after a 204, and disable removes and prints an unconfirmed one", async () => {
      let status = 204;
      const r = await receiver((res) => void res.writeHead(status).end());
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
      expect(await h.counts().delete(() => undefined, code)).toEqual({ left: 0, kept: false });
      expect(h.files()).toEqual([]);
      status = 429;
      expect(await h.counts().delete(() => undefined, code)).toMatchObject({ left: 1, kept: true });
      expect(h.counts().disable()).toEqual({ removed: true, codes: [code] });
      expect(h.files()).toEqual([]);
      expect(r.seen).toHaveLength(2);
    });

    it("writes nothing for a code that is none, and still asks when it cannot keep one", async () => {
      const r = await receiver((res) => void res.writeHead(503).end());
      const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
      await expect(h.counts().delete(() => undefined, "nope")).rejects.toThrow(/64-character code/);
      expect(readdirSync(h.dir)).toEqual([]);
      symlinkSync(join(h.dir, "elsewhere"), join(h.dir, ".local"));
      expect(await h.counts().delete(() => undefined, code)).toEqual({ left: 1, kept: false, status: 503 });
      expect(r.seen.map((s) => [s.url, s.body])).toEqual([request]);
      expect(existsSync(join(h.dir, "elsewhere"))).toBe(false);
      const nowhere = join(h.dir, "no-such-home");
      const c = new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint }, home: nowhere });
      expect(await c.delete(() => undefined, code)).toMatchObject({ left: 1, kept: false });
      expect(existsSync(nowhere)).toBe(false);
    });
  });

  it("delete by code while counts are on turns them off first, shows and asks for every code, and keeps each until its own 204", async () => {
    const given = "b".repeat(64);
    const order: string[] = [];
    let on = () => true;
    let refuse: (sent: string) => number = () => 204;
    const r = await receiver((res, sent) => {
      if (sent.includes("secret")) order.push(`asked, counting ${on() ? "on" : "off"}`);
      res.writeHead(sent.includes("secret") ? refuse(sent) : 204).end();
    });
    const h = await enrolled(r.endpoint);
    on = () => existsSync(h.file);
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    const first = c.reset()!.codes[0]!;
    const second = h.read().secret;
    r.seen.length = 0;
    refuse = (sent) => (sent.includes(given) ? 204 : sent.includes(first) ? 429 : 503);
    expect(await c.delete((codes) => void order.push(codes.join()), given)).toMatchObject({ left: 2, kept: true });
    expect(order).toEqual([[second, first, given].join(), ...Array(3).fill("asked, counting off")]);
    const kept = () => (JSON.parse(readFileSync(join(h.state, "deleting.json"), "utf8")) as { secret: string }[]).map((k) => k.secret);
    expect(kept()).toEqual([second, first]);
    refuse = (sent) => (sent.includes(first) ? 204 : 400);
    expect(await h.counts().delete(() => undefined)).toMatchObject({ left: 1, kept: true, status: 400 });
    expect(kept()).toEqual([second]);
    refuse = () => 204;
    expect(await h.counts().delete(() => undefined)).toEqual({ left: 0, kept: false });
    expect(h.files()).toEqual([]);
  });

  it("a code that another receiver has goes to that receiver, and one that does not answer does not hold up the rest", async () => {
    const other = await receiver();
    const r = await receiver();
    const h = await enrolled("http://127.0.0.1:9/v1/day"); // Nobody answers there.
    const { secret } = h.read();
    const given = "c".repeat(64);
    expect(await h.counts({ env: { PYLOT_ANALYTICS_ENDPOINT: r.endpoint } }).delete(() => undefined, given)).toEqual({ left: 1, kept: true });
    expect(r.seen.map((x) => x.body)).toEqual([JSON.stringify({ secret: given })]);
    expect(other.seen).toEqual([]);
    expect(h.counts().disable().codes).toEqual([secret]);
  });

  it("delete turns counts off even when its code or the address is refused, and keeps the codes of this machine", async () => {
    const r = await receiver();
    for (const [env, code, why] of [[{}, "nope", /64-character code/], [{ PYLOT_ANALYTICS_ENDPOINT: ANALYTICS_DISCLOSURE.endpoint }, "d".repeat(64), /loopback addresses only/]] as const) {
      const h = await enrolled(r.endpoint);
      await expect(h.counts({ env }).delete(() => undefined, code)).rejects.toThrow(why);
      expect(h.counts().status()).toMatchObject({ consent: { state: "off" }, undeleted: 1 });
    }
    expect(r.seen).toEqual([]);
  });

  describe("a 410 that arrives late", () => {
    /** A summary whose answer is held back until `release`. Deletions get 503. */
    async function late() {
      let release = () => {};
      const r = await receiver((res, sent) => {
        if (sent.includes("secret")) return void res.writeHead(503).end();
        release = () => void res.writeHead(410).end();
      });
      const h = await enrolled(r.endpoint);
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      const sent = c.flush();
      while (!r.seen.length) await new Promise((done) => setTimeout(done, 5));
      return { h, secret: h.read().secret as string, finish: async () => { release(); await sent; } };
    }

    it("leaves the codes of an unconfirmed delete", async () => {
      const { h, secret, finish } = await late();
      expect(await h.counts().delete(() => undefined)).toMatchObject({ left: 1, kept: true });
      await finish();
      expect(h.counts().status().undeleted).toBe(1);
      expect(h.counts().disable().codes).toEqual([secret]);
    });

    it("leaves another identifier that is in use by then", async () => {
      const { h, finish } = await late();
      h.counts().reset();
      const now = h.read();
      await finish();
      expect(h.read()).toEqual(now);
      expect(h.counts().status().consent.state).toBe("active");
    });

    it("turns counts off for its own identifier, and leaves the codes of earlier ones", async () => {
      const r = await receiver((res, sent) => void res.writeHead(gone && !sent.includes("secret") ? 410 : 204).end());
      let gone = false;
      const h = await enrolled(r.endpoint);
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      await c.flush();
      const first = c.reset()!.codes[0]!;
      gone = true;
      c.note(cli({ did: "ready" }));
      await c.flush();
      expect(h.counts().status()).toMatchObject({ consent: { state: "off" }, undeleted: 1 });
      expect(h.counts().disable().codes).toEqual([first]);
    });
  });

  describe("a 410 while another process has the lock", () => {
    /** One process that gets a 410 for its summary, and what happens before that answer. */
    async function refused(before: (h: Awaited<ReturnType<typeof enrolled>>) => unknown) {
      const r = await receiver((res, body) => { if (body.includes('"v"') && !first) { first = true; void Promise.resolve(before(h)).then(() => res.writeHead(410).end()); } else res.writeHead(204).end(); });
      let first = false;
      const h = await enrolled(r.endpoint);
      const c = h.counts();
      c.note(cli({ did: "create_attempted" }));
      const id = c.status().enrolled!.id;
      const begun = performance.now();
      await c.flush();
      expect(performance.now() - begun).toBeLessThanOrEqual(1_500);
      expect(r.seen.splice(0)).toHaveLength(1);
      return { h, r, c, id };
    }
    const lock = (h: { state: string }) => join(h.state, "lock");
    const marks = (h: { files(): string[] }) => h.files().filter((f) => f.includes("deleted-"));

    it("stops the identifier for every process, before and after the lock is free", async () => {
      const { h, r, c } = await refused((x) => writeFileSync(lock(x), "another process", { mode: 0o600 }));
      for (const free of [false, true]) {
        if (free) rmSync(lock(h));
        for (const one of [c, h.counts()]) {
          expect(one.standing()).toBeUndefined();
          expect(one.status()).toMatchObject({ consent: { state: "off" }, deleted: true });
          one.note(cli({ did: "artifact" }));
          Object.assign(one, { dirty: true });
          await one.flush();
        }
        expect(r.seen).toEqual([]);
      }
      const t = cliOf(h);
      await t.run("status");
      expect(t.out()).toMatch(/^usage counts: off \(the receiver said that this identifier was deleted\)/);
      expect(await t.run("disable")).toBe(0);
      expect(h.files()).toEqual([]);
    });

    it("a new enable, or a delete, clears what is left of it", async () => {
      const { h, r } = await refused((x) => writeFileSync(lock(x), "another process", { mode: 0o600 }));
      rmSync(lock(h));
      expect(marks(h)).toHaveLength(1);
      await h.counts().enroll(person().io, describeDisclosure);
      expect(marks(h)).toEqual([]);
      const c = h.counts();
      c.note(cli({ did: "ready" }));
      await c.flush();
      expect(r.seen.splice(0)).toHaveLength(1);
      const other = await refused((x) => writeFileSync(lock(x), "another process", { mode: 0o600 }));
      rmSync(lock(other.h));
      expect(await other.h.counts().delete(() => undefined)).toMatchObject({ left: 0 });
      expect(other.h.files()).toEqual([]);
    });

    it("leaves a newer identifier alone, and nothing behind after disable", async () => {
      for (const [what, change] of [
        ["reset", (h) => { h.counts().reset(); writeFileSync(lock(h), "another process", { mode: 0o600 }); }],
        ["disable and enable", async (h) => { h.counts().disable(); await h.counts().enroll(person().io, describeDisclosure); writeFileSync(lock(h), "another process", { mode: 0o600 }); }],
      ] as [string, (h: Awaited<ReturnType<typeof enrolled>>) => unknown][]) {
        const { h, r, id } = await refused(change);
        rmSync(lock(h));
        expect(marks(h), what).toEqual([]);
        const c = h.counts();
        expect(c.status().enrolled!.id, what).not.toBe(id);
        h.clock.t += 1;
        c.note(cli({ did: "artifact" }));
        await c.flush();
        expect(r.seen, what).toHaveLength(1);
      }
      const { h } = await refused((x) => x.counts().disable());
      expect(h.files()).toEqual([]);
    });

    it("stops the process that was told even where nothing can be written", async () => {
      const away = (h: { state: string }) => `${h.state}-away`;
      const { h, r, c } = await refused((x) => renameSync(x.state, away(x)));
      renameSync(away(h), h.state);
      c.note(cli({ did: "artifact" }));
      await c.flush();
      expect(r.seen).toEqual([]);
    });
  });

  it("delete goes to the receiver that got the rows, even if another is in force now", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    expect(await new Counts({ env: {}, home: h.dir }).delete(() => undefined)).toMatchObject({ left: 0 });
    expect(r.seen).toHaveLength(1);
  });
});

describe("pylot devbox analytics", () => {
  it("help shows everything enable shows, and writes nothing", async () => {
    const h = home();
    const t = cliOf(h);
    expect(await t.run("--help")).toBe(0);
    const text = t.out() + t.err();
    const d = ANALYTICS_DISCLOSURE;
    for (const part of [d.recipient, d.infrastructure, d.endpoint, d.retention, ...d.purposes, ...d.fields, ...d.excludes, d.network, ...d.limits, "off unless you turn them on", "usage-counts.md"]) expect(text).toContain(part);
    expect(text.split("already running as your account")).toHaveLength(2); // Said once.
    expect(text).not.toMatch(/\bsend\b.*<|--accept|--yes/);
    expect(h.files()).toEqual([]);
  });

  it("delete --code while on, and its repeat, say what happened and what to do", async () => {
    let status = 503;
    const r = await receiver((res) => void res.writeHead(status).end());
    const h = await enrolled(r.endpoint);
    const t = cliOf(h);
    const { secret } = h.read();
    const given = "e".repeat(64);
    expect(await t.run("delete", "--code", given)).toBe(1);
    const shown = t.out();
    for (const code of [secret, given]) expect(shown).toContain(code);
    expect(t.err()).toMatch(/HTTP 503.*kept on this machine: run pylot devbox analytics delete again/);
    expect(await t.run("status")).toBe(0);
    expect(t.out()).toMatch(/^usage counts: off\n[^]*kept for deletion: 2 code/);
    status = 204;
    expect(await t.run("delete")).toBe(0);
    expect(t.out()).toContain("Nothing about usage counts is left on this machine");
    status = 503;
    expect(await t.run("delete", "--code", given)).toBe(1);
    expect(t.err()).toMatch(/kept on this machine: run pylot devbox analytics delete again/);
    t.out();
    expect(await t.run("status")).toBe(0);
    expect(t.out()).toMatch(/^usage counts: off\n[^]*kept for deletion: 1 code/);
    expect(await t.run("disable")).toBe(0);
    expect(t.out()).toContain(`analytics delete --code ${given}`);
    expect(h.files()).toEqual([]);
  });

  it("status says why a choice that is there does not count", async () => {
    const h = await enrolled();
    const t = cliOf(h);
    chmodSync(h.file, 0o644);
    await t.run("status");
    expect(t.out()).toMatch(/^usage counts: off \(the choice kept here was copied/);
    renameSync(h.state, join(h.dir, "moved"));
    symlinkSync(join(h.dir, "moved"), h.state);
    await t.run("status");
    const behind = t.out();
    expect(behind).toMatch(/^usage counts: off \(.*is a symbolic link/);
    expect(behind).toMatch(/kept on this machine: not known, because .*is a symbolic link/);
    expect(await t.run("disable")).toBe(1); // It could not look for processes that are about to send.
    expect(t.out()).toContain("is a symbolic link");
    expect(existsSync(join(h.dir, "moved", "state.json"))).toBe(true);
  });

  it("preview behind a lock that is not let go does not say that counts are off", async () => {
    const h = await enrolled();
    const { id } = body(h.counts());
    writeFileSync(join(h.state, "lock"), "another process", { mode: 0o600 });
    const t = cliOf(h);
    expect(await t.run("preview")).toBe(0);
    expect(JSON.parse(t.out()).id).toBe("0".repeat(32));
    const said = t.err();
    expect(said).toMatch(/^An example, and not today's body: the current state could not be read right now/);
    expect(said).not.toMatch(/counts are off|no identifier/);
    rmSync(join(h.state, "lock"));
    expect(await t.run("preview")).toBe(0);
    expect(JSON.parse(t.out()).id).toBe(id);
    expect(t.err()).not.toContain("example");
  });

  it("status, preview, enable, disable and delete by code, one after the other", async () => {
    const r = await receiver();
    const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
    const t = cliOf(h);
    expect(await t.run("status")).toBe(0);
    expect(t.out()).toMatch(/^usage counts: off\n/);
    expect(await t.run("preview")).toBe(0);
    expect(Object.keys(JSON.parse(t.out()))).toEqual(ANALYTICS_FIELDS.map((f) => f.key));
    expect(t.err()).toMatch(/example: usage counts are off/);
    expect(h.files()).toEqual([]);
    expect(await t.run("enable")).toBe(0);
    expect(await t.run("enable")).toBe(0);
    expect(t.out()).toMatch(/already on/);
    expect(await t.run("status")).toBe(0);
    expect(t.out()).toMatch(/^usage counts: on since 2027-01-05/);
    expect(await t.run("disable")).toBe(0);
    const code = /delete --code ([0-9a-f]{64})/.exec(t.out())![1]!;
    expect(h.files()).toEqual([]);
    expect(await t.run("delete")).toBe(1);
    expect(await t.run("delete", "--code", "nope")).toBe(2);
    expect(r.seen).toEqual([]);
    expect(await t.run("delete", "--code", code)).toBe(0);
    expect(r.seen.map((s) => s.body)).toEqual([JSON.stringify({ secret: code })]);
  });

  it("has no flag that accepts and no command that sends", async () => {
    const h = home();
    const t = cliOf(h, person({ stdinIsTTY: false }));
    for (const args of [["enable", "--accept"], ["enable", "--yes"], ["enable", "--code", "ABCDEF"], ["send"], ["enable"]]) expect(await t.run(...args), args.join(" ")).toBe(2);
    expect(h.files()).toEqual([]);
  });
});

describe("the public page", () => {
  it("lists every field and every value", () => {
    const page = readFileSync(new URL("../../../openwiki/reference/usage-counts.md", import.meta.url), "utf8");
    for (const f of ANALYTICS_FIELDS) {
      const row = page.split("\n").find((l) => l.startsWith(`| \`${f.key}\` |`));
      expect(row, f.key).toBeDefined();
      if (/^[a-z0-9_]+(, [a-z0-9_]+)+$/.test(f.values)) for (const value of f.values.split(", ")) expect(row).toContain(`\`${value}\``);
    }
    for (const text of [ANALYTICS_DISCLOSURE.recipient, ANALYTICS_DISCLOSURE.endpoint, "due for removal 35 days after that day", "until the next one that succeeds", "for up to 30 days after", "40 days", "Exact figures exist only in the receiver, where they expire with the rows", 'Every count is a range of five, for example "10 to 14", or, from 10,000 up, "10,000 or more"', "With fewer than 20 installations enrolled, nothing but the enrolled range is kept", "No breakdown that adds up to the total is kept", "These are kept indefinitely", "No exact count and no percentage is kept", "attempted a start, had a devbox ready, got a useful result, copied files out, stopped a devbox, used MCP operations, had their first useful day at least 14 days ago, and", "came back for a second one within 14 days, and of how many identifiers began with a reset or a rotation", "a stage or time only when at least five installations share it", "it is removed within about an hour", "write no identifier to their computer", "not seen on the UTC day it ended", "100 days after it was set", "A completion is not counted when its start was missed", "It is the one file that can be written without your consent", "it ends 13 days after that day", ...ANALYTICS_DISCLOSURE.limits]) expect(page).toContain(text);
    expect(page).not.toMatch(/fewer than 5|under 5|private copy|65 days|looks new/i);
  });
});

describe("what the public page says about a request and an identifier", () => {
  const page = readFileSync(new URL("../../../openwiki/reference/usage-counts.md", import.meta.url), "utf8");

  it("names every header that is sent, for a summary and for a deletion, and so does preview", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    const t = cliOf(h);
    expect(await t.run("preview")).toBe(0);
    const said = t.err();
    await c.delete(() => undefined);
    expect(r.seen.map((s) => s.url)).toEqual(["/v1/day", "/v1/delete"]);
    const sentence = page.split("\n").find((l) => l.startsWith("The request is a `POST`"))!;
    for (const { raw } of r.seen) {
      const names = raw.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase());
      expect(names.sort()).toEqual(["connection", "content-length", "content-type", "host", "user-agent"]);
      for (const name of names) {
        expect(sentence).toContain(`\`${name}`);
        expect(said).toContain(name);
      }
    }
  });

  it("gives a way to get the identifier from a deletion code that is the one in use", async () => {
    const h = await enrolled();
    const { secret } = h.read();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(page).toContain("the first 32 hex characters of the SHA-256 digest of the UTF-8 text `pylot-counts-id:` followed by the secret as 64 lowercase hex characters");
    expect(createHash("sha256").update(Buffer.from(`pylot-counts-id:${secret}`, "utf8")).digest("hex").slice(0, 32)).toBe(h.counts().status().enrolled!.id);
  });
});

// A port nothing listens on must be refused here, or the "not there" case above proves nothing.
it("port 9 is closed on this machine", async () => {
  await expect(new Promise((ok, no) => connect(9, "127.0.0.1").once("connect", ok).once("error", no))).rejects.toThrow(/ECONNREFUSED/);
});
