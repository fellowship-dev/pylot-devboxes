import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANALYTICS_DISCLOSURE, ANALYTICS_FIELDS, analyticsId, type AnalyticsDay, type AnalyticsDisclosure } from "@pylot-devboxes/core";
import { analyticsDir, Counts, disclosureFor, endpointProblem, enrollmentRefusal, turnReached, type EnrollIo, type Reached } from "./analytics.js";
import { describeDisclosure } from "./analytics-command.js";
import { run, type Deps } from "./app.js";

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

function home(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pylot-counts-"));
  const clock = { t: T0 };
  const files = () => (existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.includes("analytics")).sort() : []);
  const counts = (over: { env?: Record<string, string>; disclosure?: AnalyticsDisclosure; timeoutMs?: number } = {}) =>
    new Counts({ env: { ...env, ...over.env }, home: dir, now: () => new Date(clock.t), ...(over.disclosure ? { disclosure: over.disclosure } : {}), ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}) });
  const state = analyticsDir(dir);
  return { dir, clock, files, counts, state, file: join(state, "state.json"), read: () => JSON.parse(readFileSync(join(state, "state.json"), "utf8")) };
}

async function enrolled(endpoint = "http://127.0.0.1:9/v1/day") {
  const h = home({ PYLOT_ANALYTICS_ENDPOINT: endpoint });
  await h.counts().enroll(person().io, describeDisclosure);
  return h;
}
const body = (c: Counts) => JSON.parse(c.preview().body) as AnalyticsDay;
const cli = (e: Partial<Reached>): Reached => ({ surface: "cli", route: "aws", ...e });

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
    expect(h.files().filter((f) => !f.endsWith("analytics"))).toEqual([expect.stringMatching(/state\.json$/)]);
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
    c.note(cli({ did: "useful_command", key: "t1" }));
    c.note(cli({ did: "cleanup" }));
    expect(body(c)).toMatchObject({ ready: true, useful_command: true, useful_turn: false, artifact: false, cleanup: true, ttfu: "le5m" });
  });

  it("gives the time to a first result once, on the day it happens", async () => {
    const h = await enrolled();
    const c = h.counts();
    c.note(cli({ did: "create_attempted" }));
    h.clock.t += 2 * DAY;
    c.note(cli({ did: "useful_turn", key: "t1" }));
    expect(body(c)).toMatchObject({ day: "2027-01-07", ttfu: "gt1d" });
    h.clock.t += DAY;
    c.note(cli({ did: "create_attempted" }));
    c.note(cli({ did: "useful_turn", key: "t2" }));
    expect(body(c).ttfu).toBe("none");
  });

  it("names the last failure that no success at the same stage followed", async () => {
    const h = await enrolled();
    const c = h.counts();
    const stage = (e: Partial<Reached>) => { c.note(cli(e)); return body(c).fail_stage; };
    expect(stage({ failed: "quota" })).toBe("quota");
    expect(stage({ failed: "command", key: "a" })).toBe("command");
    expect(stage({ failed: "turn", key: "b" })).toBe("turn");
    expect(stage({ did: "useful_turn", key: "c" })).toBe("command");
    expect(stage({ did: "useful_command", key: "d" })).toBe("quota");
    expect(stage({ did: "created" })).toBe("none");
    expect(stage({ failed: "ready_timeout" })).toBe("ready_timeout");
    expect(stage({ did: "ready" })).toBe("none");
  });

  it("counts a turn or an operation once, whichever process sees it again, and a new day starts empty", async () => {
    const h = await enrolled();
    const [first, second] = [h.counts(), h.counts()];
    first.note({ surface: "mcp", route: "aws", did: "useful_command", key: "t1", op: "ended:t1" });
    second.note({ surface: "mcp", route: "aws", did: "useful_command", key: "t1", op: "ended:t1" });
    second.note({ surface: "mcp", route: "aws", op: "suspend:b" });
    expect(body(first)).toMatchObject({ surface: "mcp", mcp_ops: "2_5" });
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
    h.counts().note({ surface: "mcp", route: "aws", did: "useful_turn", key: "turn-secret-1", op: "down:box-secret-1" });
    expect(readFileSync(h.file, "utf8")).not.toMatch(/turn-secret|box-secret/);
  });

  it("reads a turn's end: useful only when it succeeded, nothing when aborted or still running", () => {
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
    ];
    for (const [name, answer] of answers) {
      const r = await receiver(answer);
      const h = await enrolled(r.endpoint);
      const c = h.counts({ timeoutMs: 300 });
      c.note(cli({ did: "ready" }));
      const begun = performance.now();
      await c.flush();
      expect(performance.now() - begun, name).toBeLessThan(900);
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

  it("takes no other address than the published one, except on this machine", () => {
    for (const good of [ANALYTICS_DISCLOSURE.endpoint, "http://127.0.0.1:8787/v1/day", "http://localhost:1/v1/day", "http://[::1]:1/v1/day"]) expect(endpointProblem(good), good).toBeUndefined();
    for (const bad of ["https://x.example.test/v1/day", "http://u:p@127.0.0.1/v1/day", "http://127.0.0.1/v1/day?a=b", "http://127.0.0.1/", "ftp://127.0.0.1/v1/day", "https://pylot-counts.fellowshipdev.workers.dev/v1/day?x=1", "http://127.0.0.1.example.test/v1/day", "nope"]) expect(endpointProblem(bad), bad).toBeTypeOf("string");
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

  it("disable works whatever the file looks like, and clears what an interrupted removal left", async () => {
    const h = await enrolled();
    writeFileSync(h.file, "not json");
    mkdirSync(`${h.state}.removed-0123456789ab`);
    expect(h.counts().disable()).toEqual({ removed: true, codes: [] });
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
    expect(c.reset()).toBe(unsent);
    expect(h.read().previous).toEqual([]); // Nothing was sent under it.
    c.note(cli({ did: "ready" }));
    await c.flush();
    const first = h.read().secret;
    expect(c.reset()).toBe(first);
    const second = h.read().secret;
    expect(body(c)).toMatchObject({ id: analyticsId(second), start: "reset", ready: false });
    expect(analyticsId(second)).not.toBe(analyticsId(first));
    expect(h.read().previous).toEqual([{ secret: first, endpoint: r.endpoint, until: "2027-02-10" }]);
    h.clock.t = Date.parse("2027-02-10T23:59:00Z");
    c.note(cli({ did: "ready" }));
    expect(h.read().previous).toHaveLength(1);
    h.clock.t = Date.parse("2027-02-11T00:01:00Z");
    c.note(cli({ did: "ready" }));
    expect(h.read().previous).toEqual([]);
  });

  it("an identifier ends 14 days after its first useful day, or after 16 days without one, and never lasts over 30", async () => {
    const day = (n: number) => T0 + n * DAY;
    const unused = await enrolled();
    const { secret } = unused.read();
    unused.clock.t = day(15);
    expect(body(unused.counts())).toMatchObject({ id: analyticsId(secret), start: "enrollment" });
    unused.clock.t = day(16);
    expect(body(unused.counts())).toMatchObject({ start: "rotation", day: "2027-01-21" });
    expect(body(unused.counts()).id).not.toBe(analyticsId(secret));
    for (const first of [0, 3, 15]) { // Day 15 is the latest first useful day: days 0 to 29 are 30 days.
      const h = await enrolled();
      const id = analyticsId(h.read().secret);
      const c = h.counts();
      h.clock.t = day(first);
      c.note(cli({ did: "useful_command", key: "a" }));
      h.clock.t = day(first + 5);
      c.note(cli({ did: "useful_command", key: "b" })); // Later useful days do not extend it.
      h.clock.t = day(first + 14);
      expect(body(c).id, String(first)).toBe(id);
      h.clock.t = day(first + 15);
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
    const first = c.reset()!;
    const second = h.current.read().secret;
    expect(await c.delete((codes) => void order.push(codes.join()))).toEqual({ left: 0 });
    expect(order).toEqual([[second, first].join(), "asked, counting off", "asked, counting off"]);
    expect(h.current.files()).toEqual([]);
    expect(r.seen.slice(1).map((s) => [s.method, s.url, s.body])).toEqual([second, first].map((secret) => ["POST", "/v1/delete", JSON.stringify({ secret })]));
  });

  it("an unconfirmed deletion keeps only the codes, counts nothing, and can be repeated", async () => {
    let status = 503;
    const r = await receiver((res) => void res.writeHead(status).end());
    const h = await enrolled(r.endpoint);
    const { secret } = h.read();
    expect(await h.counts().delete(() => undefined)).toEqual({ left: 1, status: 503 });
    expect(existsSync(h.file)).toBe(false);
    expect(statSync(join(h.state, "deleting.json")).mode & 0o777).toBe(0o600);
    const c = h.counts();
    c.note(cli({ did: "ready" }));
    await c.flush();
    expect(c.status()).toMatchObject({ consent: { state: "off" }, undeleted: 1 });
    expect(r.seen).toHaveLength(1);
    status = 204;
    const shown: string[][] = [];
    expect(await h.counts().delete((codes) => void shown.push(codes))).toEqual({ left: 0 });
    expect(shown).toEqual([[secret]]);
    expect(h.files()).toEqual([]);
    expect(r.seen.map((s) => s.body)).toEqual([JSON.stringify({ secret }), JSON.stringify({ secret })]);
  });

  it("codes that wait for deletion survive a new enable, and disable prints and removes them", async () => {
    const r = await receiver((res) => void res.writeHead(500).end());
    const h = await enrolled(r.endpoint);
    const { secret } = h.read();
    await h.counts().delete(() => undefined);
    await h.counts().enroll(person().io, describeDisclosure);
    expect(h.read().previous).toMatchObject([{ secret }]);
    expect(h.counts().disable().codes).toContain(secret);
    expect(h.files()).toEqual([]);
  });

  it("delete by code works with nothing on this machine", async () => {
    const r = await receiver();
    const h = home({ PYLOT_ANALYTICS_ENDPOINT: r.endpoint });
    expect(await h.counts().delete(() => undefined, "a".repeat(64))).toEqual({ left: 0 });
    expect(r.seen.map((s) => [s.url, s.body])).toEqual([["/v1/delete", JSON.stringify({ secret: "a".repeat(64) })]]);
    expect(h.files()).toEqual([]);
  });

  it("delete goes to the receiver that got the rows, even if another is in force now", async () => {
    const r = await receiver();
    const h = await enrolled(r.endpoint);
    expect(await new Counts({ env: {}, home: h.dir }).delete(() => undefined)).toEqual({ left: 0 });
    expect(r.seen).toHaveLength(1);
  });
});

describe("pylot devbox analytics", () => {
  function cliOf(h: ReturnType<typeof home>, who = person()) {
    const [out, err] = [[] as string[], [] as string[]];
    const deps = {
      config: { config: { provider: "lambda-microvm", recipesDir: "/r" }, sources: {}, file: "/c", fileFound: false },
      provider: async () => { throw new Error("unused"); }, broker: async () => { throw new Error("unused"); },
      bundler: {}, resolveSha: async () => undefined, runtimeClient: () => { throw new Error("unused"); }, recipes: {},
      clock: { now: () => new Date(h.clock.t), sleep: async () => {} },
      out: { write: (s: string) => void out.push(s), error: (s: string) => void err.push(s), color: false },
      analytics: { counts: h.counts(), io: () => who.io },
      version: "2.27.0",
    } as unknown as Deps;
    return { run: (...args: string[]) => run(deps, ["devbox", "analytics", ...args]), out: () => out.splice(0).join(""), err: () => err.splice(0).join("") };
  }

  it("help says it is off, what leaves, to whom, and where the rest is", async () => {
    const t = cliOf(home());
    expect(await t.run("--help")).toBe(0);
    const text = t.out() + t.err();
    for (const part of ["Off by default", "Fellowship (the Pylot maintainers)", "Cloudflare", "random identifier that lasts at most 30 days", "Never prompts", "usage-counts.md"]) expect(text).toContain(part);
    expect(text).not.toMatch(/\bsend\b.*<|--accept|--yes/);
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
    for (const text of [ANALYTICS_DISCLOSURE.recipient, ANALYTICS_DISCLOSURE.endpoint, "35 days", "30 more days", "65 days", "40 days", "fewer than 5", ...ANALYTICS_DISCLOSURE.limits]) expect(page).toContain(text);
  });
});

// A port nothing listens on must be refused here, or the "not there" case above proves nothing.
it("port 9 is closed on this machine", async () => {
  await expect(new Promise((ok, no) => connect(9, "127.0.0.1").once("connect", ok).once("error", no))).rejects.toThrow(/ECONNREFUSED/);
});
