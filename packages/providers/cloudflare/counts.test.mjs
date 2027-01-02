import test, { after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Counts } from "../../cli/dist/analytics.js";

// The real command, with pylot-cli's own recorder and a receiver on this
// machine. Only the Worker and the runtime client are scripted.
const id = "12345678-1234-4321-8123-123456789abc";
const turnId = "87654321-4321-4321-8123-987654321abc";
const home = realpathSync(mkdtempSync(join(tmpdir(), "pylot-cf-counts-")));
const file = name => join(home, name);
mkdirSync(file("dist"));
writeFileSync(file("profile.json"), JSON.stringify({ origin: "https://fixture.invalid", bindingsFile: file("operator.json"), pylotCliDir: home }));
writeFileSync(file("operator.json"), JSON.stringify({ DEVBOX_ACCESS: "a".repeat(64) }), { mode: 0o600 });
writeFileSync(file("package.json"), '{"type":"module"}');
writeFileSync(file("dist/analytics.js"), `process.stderr.write(process.env.SAY_LOADED ?? "");
export * from ${JSON.stringify(new URL("../../cli/dist/analytics.js", import.meta.url).href)};`);
writeFileSync(file("dist/bin.js"), `console.log("pylot " + process.argv.slice(2).join(" ")); process.exitCode = 2;`);
writeFileSync(file("dist/runtime-client.js"), `const { id = "one", kind = "exec", status = "done", exitCode = 0, createdAt = new Date().toISOString(), finishedAt = new Date().toISOString() } = JSON.parse(process.env.TURN ?? "{}");
export const httpRuntimeClient = () => ({
  exec: async () => ({ turnId: "one" }), prompt: async () => ({ turnId: "one" }), turns: async () => [{ turnId: "one" }],
  turn: async () => ({ id, status, createdAt, finishedAt, ...(kind === "exec" ? { kind, exec: { exitCode } } : {}) }),
  async *events() { yield { kind: "end", end: { status } }; } });`);
writeFileSync(file("control.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
// The state is in the account's home directory, which no variable moves. This test must not touch the real one.
const account = os.userInfo();
os.userInfo = () => ({ ...account, homedir: process.env.HOME });
syncBuiltinESMExports();
if (process.env.NOW) {
  const RealDate = Date, shift = RealDate.parse(process.env.NOW) - RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() + shift])); }
    static now() { return RealDate.now() + shift; }
  };
}
const { up = 202, down = 200, state = "ready", stranger, meanwhile, lost, older } = JSON.parse(process.env.SCRIPT);
// What a person does in another terminal while the Worker has this request.
let happened = false;
const happens = async route => {
  if (!meanwhile || meanwhile.at !== route || happened) return;
  happened = true;
  const { Counts } = await import(process.env.RECORDER);
  const counts = new Counts({ env: process.env, home: process.env.HOME });
  const pause = () => new Promise(done => setTimeout(done, 5));
  await pause();
  if (meanwhile.does === "reset") counts.reset();
  else {
    let screen = "";
    await counts.enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: text => { screen += text; }, readLine: async () => /type (\\w{6}) and/.exec(screen)[1] }, () => "");
  }
  await pause();
};
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { pathname, searchParams, hostname } = new URL(url);
  if (hostname !== "fixture.invalid") return real(url, init);
  if (stranger) return new Response(null, { status: 404 }); // An operator token the Worker does not know.
  const route = pathname.split("/").at(-1), payload = init.body && JSON.parse(init.body);
  await happens(route);
  const box = { id: searchParams.get("id") ?? "${id}", recipe: "web", profile: "claude", port: 8080, state, remainingSeconds: 600, expiresAt: new Date(Date.now() + 600000).toISOString() };
  if (route === "status") return Response.json(searchParams.has("id") ? { devbox: box } : { devboxes: [box] });
  if (route === "up") return up === 202 ? Response.json({ id: payload.id, running: true, label: payload.label }) : Response.json({ error: up === 409 ? "The configured concurrent devbox limit has been reached" : "private detail" }, { status: up });
  if (route === "submit") {
    // As the Worker does: one turn for each request id, and only the request that made it is told so.
    const known = process.env.HOME + "/submitted-" + payload.requestId, created = !existsSync(known);
    writeFileSync(known, "");
    if (lost) throw new TypeError("fetch failed");
    return Response.json({ turnId: "${turnId}", ...(created && !older ? { created } : {}) });
  }
  if (route === "down") return down === 200 ? Response.json({ id: payload.id, running: false }) : new Response(null, { status: down });
  return Response.json({ recipes: {} });
};`);

const bodies = [], arrivals = [];
let answer = res => res.writeHead(204).end();
const receiver = createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; }).on("end", () => { bodies.push(body); arrivals.push({ url: req.url, at: Date.now() }); answer(res); });
});
await new Promise(done => receiver.listen(0, "127.0.0.1", done));
after(() => { receiver.closeAllConnections(); receiver.close(); });
const endpoint = "http://127.0.0.1:" + receiver.address().port + "/v1/day";
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const baseEnv = { PATH: process.env.PATH, HOME: home, NODE_ENV: "test", PYLOT_CLOUDFLARE_CONFIG: file("profile.json"), PYLOT_ANALYTICS_ENDPOINT: endpoint, RECORDER: new URL("../../cli/dist/analytics.js", import.meta.url).href };

async function run(args, { script = {}, turn, env = {} } = {}) {
  const begun = Date.now();
  const child = spawn(process.execPath, ["--import", pathToFileURL(file("control.mjs")).href, cli, "devbox", ...args],
    { env: { ...baseEnv, SCRIPT: JSON.stringify(script), ...(turn && { TURN: JSON.stringify(turn) }), ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const status = await new Promise(done => child.once("close", done));
  return { status, stdout, stderr, ms: Date.now() - begun, sent: bodies.splice(0).map(body => JSON.parse(body)) };
}
const state = file(".local/state/pylot-devboxes/analytics/state.json");
const submitOnce = () => ["submit-once", id, randomUUID(), "private words"];
// What a person at a terminal does, with nothing left of an earlier choice.
async function enable() {
  let screen = "";
  const counts = new Counts({ env: baseEnv, home });
  counts.disable();
  await counts.enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: text => { screen += text; }, readLine: async () => /type (\w{6}) and/.exec(screen)[1] }, () => "");
}

test("until a person turns counts on, no command records, sends or even loads the recorder", async () => {
  for (const [args, options] of [[["up", "web", "--wait"]], [["exec", id, "--", "true"]], [["down", id]], [["up", "web"], { script: { up: 500 } }]]) {
    const result = await run(args, { ...options, env: { SAY_LOADED: "recorder loaded" } });
    assert.deepEqual(result.sent, []);
    assert.doesNotMatch(result.stderr, /recorder loaded/);
  }
  assert.equal(existsSync(file(".local")), false);
});

test("analytics is the command of pylot-cli, with its exit code", async () => {
  const result = await run(["analytics", "enable"]);
  assert.deepEqual([result.status, result.stdout], [2, "pylot devbox analytics enable\n"], result.stderr);
});

test("each command reports the step it reached, or the stage that failed", async () => {
  const steps = [
    [["up", "web", "--wait"], {}, { create_attempted: true, ready: true, route: "cloudflare", surface: "cli", fail_stage: "none" }],
    [["exec", id, "--", "true"], {}, { useful_command: true, ttfu: "none" }],
    [["exec", id, "--", "false"], { turn: { exitCode: 3 } }, { fail_stage: "command" }],
    [["prompt", id, "private words"], { turn: { kind: "prompt" } }, { useful_turn: true }],
    [["prompt", id, "private words"], { turn: { kind: "prompt", status: "failed" } }, { fail_stage: "turn" }],
    [["down", id], {}, { cleanup: true }],
    [["down", id], { script: { down: 500 } }, { fail_stage: "cleanup" }],
    [["up", "web", "--wait"], { script: { up: 500 } }, { fail_stage: "create" }],
    [["up", "web", "--no-wait-for-slot"], { script: { up: 409 } }, { fail_stage: "quota" }],
    [["up", "web"], { script: { stranger: true } }, { fail_stage: "auth" }],
  ];
  for (const [args, options, expected] of steps) {
    await enable();
    const result = await run(args, options);
    assert.equal(result.sent.length, 1, args.join(" ") + ": " + result.stderr);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(result.sent[0][key], value, args.join(" ") + " " + key + ": " + JSON.stringify(result.sent[0]));
    }
    assert.doesNotMatch(JSON.stringify(result.sent) + readFileSync(state, "utf8"), /private|12345678/);
  }
  await enable();
  await run(["up", "web", "--wait"]);
  const first = await run(["exec", id, "--", "true"]);
  assert.equal(first.sent[0].ttfu, "le2m");
});

test("a pylot-cli from before the counts changes nothing", async () => {
  await enable();
  const recorder = readFileSync(file("dist/analytics.js"));
  const plain = await run(["exec", id, "--", "true"], { env: { PYLOT_ANALYTICS: "off" } });
  writeFileSync(file("dist/analytics.js"), "export const sendAnalytics = () => {};");
  const older = await run(["exec", id, "--", "true"]);
  writeFileSync(file("dist/analytics.js"), recorder);
  assert.deepEqual([older.status, older.stdout, older.stderr, older.sent], [plain.status, plain.stdout, plain.stderr, []]);
});

test("several processes that record at the same moment neither wait for each other nor damage the state", async () => {
  await enable();
  const source = `const { Counts } = await import(process.argv[1]);
    const counts = new Counts({ env: process.env, home: process.argv[2] });
    for (let i = 0; i < 10; i++) counts.note({ surface: "mcp", route: "aws", op: process.argv[3] + ":" + i }, counts.standing());
    if (counts.spent > 1000) process.exitCode = 1;`;
  await Promise.all(["a", "b", "c"].map(name => new Promise((done, fail) => spawn(process.execPath,
    ["--input-type=module", "-e", source, new URL("../../cli/dist/analytics.js", import.meta.url).href, home, name], { env: baseEnv, stdio: "inherit" })
    .once("error", fail).once("exit", code => code ? fail(new Error("recording waited")) : done()))));
  const { ops, counted } = JSON.parse(readFileSync(state, "utf8"));
  assert.ok(ops >= 1 && ops <= 30, "counted " + ops); // One that finds the lock taken is lost.
  assert.equal(counted.length, ops);
  assert.equal(new Counts({ env: baseEnv, home }).status().consent.state, "active");
});

test("a command that is started and waited for later counts once, and one that was not started here never", async () => {
  await enable();
  assert.deepEqual((await run(["wait", id, "one"])).sent, []);
  assert.deepEqual((await run(["submit-exec", id, "60", "--", "true"])).sent, []);
  const first = await run(["wait", id, "one"]);
  assert.equal(first.sent[0]?.useful_command, true, first.stderr);
  assert.deepEqual((await run(["wait", id, "one"])).sent, []);
});

test("submit-once and wait, repeated after midnight with the same request, count on the first day only", async () => {
  await enable();
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  const turn = { id: turnId, kind: "prompt", createdAt: today + "T23:57:59.000Z", finishedAt: today + "T23:58:00.000Z" };
  const days = [], submit = submitOnce();
  for (const NOW of [today + "T23:58:00Z", tomorrow + "T00:00:05Z", tomorrow + "T00:10:00Z"]) {
    for (const args of [submit, ["wait", id, turnId]]) {
      const result = await run(args, { turn, env: { NOW } });
      assert.equal(result.status, 0, result.stderr);
      days.push(...result.sent.map(body => [body.day, body.useful_turn]));
    }
  }
  assert.deepEqual(days, [[today, true]]);
});

test("the same turn is one useful day, even after 2,048 newer results, a reset and a rotation", async () => {
  await enable();
  const today = new Date().toISOString().slice(0, 10);
  const dayAt = (days, time) => new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 11) + time;
  const turn = { id: turnId, kind: "prompt", createdAt: dayAt(0, "23:59:00.000Z"), finishedAt: dayAt(0, "23:59:30.000Z") };
  const useful = [], submit = submitOnce();
  const observe = async NOW => {
    for (let i = 0; i < 2; i++) {
      // The Worker answers a repeated submit-once with the same turn.
      for (const args of [submit, ["turns", id], ["wait", id, turnId]]) {
        const saved = JSON.parse(readFileSync(state, "utf8"));
        saved.counted = Array.from({ length: 2048 }, (_, n) => ["newer-" + n, today]);
        writeFileSync(state, JSON.stringify(saved));
        const result = await run(args, { turn, env: { NOW } });
        assert.equal(result.status, 0, result.stderr);
        useful.push(...result.sent.filter(body => body.useful_turn).map(body => body.day + " " + body.start));
      }
    }
  };
  const reset = NOW => new Counts({ env: baseEnv, home, now: () => new Date(NOW) }).reset();
  await observe(dayAt(0, "23:59:40.000Z"));
  await observe(dayAt(1, "00:00:05.000Z"));
  reset(dayAt(1, "00:01:00.000Z"));
  await observe(dayAt(1, "00:02:00.000Z"));
  await observe(dayAt(20, "00:00:05.000Z"));
  assert.deepEqual([...new Set(useful)], [today + " enrollment"]);
  const NOW = dayAt(20, "00:05:00.000Z");
  const next = { id: "one", kind: "prompt", finishedAt: dayAt(20, "00:04:59.000Z") };
  const result = await run(["prompt", id, "other words"], { turn: next, env: { NOW } });
  assert.deepEqual(result.sent.map(body => [body.day, body.useful_turn]), [[NOW.slice(0, 10), true]]);
});

test("an end time without a zone is no useful day, and one with a zone is the same day, whatever zone this machine is in", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  for (const [finishedAt, expected] of [[today + "T23:59:40", []], [today + "T20:59:40-03:00", [today]]]) {
    await enable();
    const days = new Set(), submit = submitOnce();
    for (const [TZ, NOW] of [["UTC", today + "T23:59:50Z"], ["America/Santiago", tomorrow + "T00:00:05Z"], ["America/Santiago", tomorrow + "T03:00:00Z"], ["Asia/Tokyo", today + "T23:59:50Z"]]) {
      for (const args of [submit, ["wait", id, turnId]]) {
        const saved = JSON.parse(readFileSync(state, "utf8"));
        writeFileSync(state, JSON.stringify({ ...saved, counted: [] })); // As after 2,048 newer results.
        const result = await run(args, { turn: { id: turnId, kind: "prompt", finishedAt }, env: { NOW, TZ } });
        assert.equal(result.status, 0, result.stderr);
        for (const body of result.sent) if (body.useful_turn) days.add(body.day);
      }
    }
    assert.deepEqual([...days], expected, finishedAt);
  }
});

test("a turn whose record has no end time, a bad one, or one of an earlier day or in the future, counts nothing", async () => {
  await enable();
  const now = new Date().toISOString();
  for (const finishedAt of [null, "", "2026-01-01T00:00:00.000Z", now.slice(0, 19), [now], Date.parse(now), new Date(Date.parse(now) + 600_000).toISOString()]) {
    const result = await run(["prompt", id, "private words"], { turn: { kind: "prompt", finishedAt } });
    assert.deepEqual([result.status, result.sent], [0, []], result.stderr);
  }
});

test("what was in force before a command's first request decides for all of it", async () => {
  const off = () => new Counts({ env: baseEnv, home }).disable();
  for (const [args, at, turn] of [
    [["up", "web", "--wait"], "up"], [["up", "web", "--wait"], "status"], [["down", id], "down"],
    [["exec", id, "--", "true"], "status"], [["prompt", id, "private words"], "status", { kind: "prompt" }],
    [submitOnce(), "submit", { id: turnId, kind: "prompt" }],
  ]) {
    for (const does of ["enable", "reset"]) {
      await enable();
      if (does === "enable") off();
      const result = await run(args[0] === "submit-once" ? submitOnce() : args, { turn, script: { meanwhile: { at, does } } });
      assert.equal(result.status, 0, result.stderr);
      // What it had recorded before the reset went with the reset.
      assert.deepEqual(result.sent, [], args.join(" ") + ": " + does + " during " + at);
      const { today, started } = JSON.parse(readFileSync(state, "utf8"));
      assert.deepEqual([today, started], [undefined, []], args.join(" ") + ": " + does + " during " + at);
    }
  }
});

test("a turn whose record does not say that it was made after counts were turned on counts nothing", async () => {
  const before = new Date().toISOString();
  await new Promise(done => setTimeout(done, 5));
  await enable();
  const { resetAt, consent } = JSON.parse(readFileSync(state, "utf8"));
  // The turn ends after that. Made before, made at that very instant, or not known when.
  for (const createdAt of [before, resetAt ?? consent.consentedAt, null, "", before.slice(0, 19)]) {
    for (const command of [submitOnce(), ["wait", id, turnId]]) {
      const result = await run(command, { turn: { id: turnId, kind: "prompt", createdAt } });
      assert.deepEqual([result.status, result.sent], [0, []], command[0] + ", " + createdAt + ": " + result.stderr);
    }
  }
  await run(submitOnce());
  assert.equal((await run(["wait", id, turnId], { turn: { id: turnId, kind: "prompt" } })).sent[0]?.useful_turn, true);
});

test("a submit-once first sent outside the consent in force never counts, however often and whenever it is repeated", async () => {
  const off = () => new Counts({ env: baseEnv, home }).disable();
  const reset = () => new Counts({ env: baseEnv, home }).reset();
  const paused = { env: { PYLOT_ANALYTICS: "off" } };
  for (const [name, before, first, after] of [
    ["counts were off", off, {}, enable], ["another identifier", enable, {}, reset], ["an earlier enable", enable, {}, enable], ["paused", enable, paused, () => {}],
    // Nothing here knows whether the one that got no answer was the first.
    ["no answer", enable, { script: { lost: true } }, () => {}], ["a Worker that does not say", enable, { script: { older: true } }, () => {}],
  ]) {
    await before();
    const submit = submitOnce(), sent = [];
    await run(submit, first);
    await after();
    // The turn is made only now, and ends under the consent in force: its times alone would count it.
    const turn = { id: turnId, kind: "prompt" };
    for (const args of [["wait", id, turnId], submit, ["wait", id, turnId], submit, ["turns", id], ["wait", id, turnId]]) {
      const result = await run(args, { turn, script: { older: first.script?.older } });
      assert.equal(result.status, 0, result.stderr);
      sent.push(...result.sent);
    }
    assert.deepEqual(sent, [], name);
    assert.deepEqual(JSON.parse(readFileSync(state, "utf8")).started, [], name);
    await run(submitOnce());
    assert.equal((await run(["wait", id, turnId], { turn })).sent[0]?.useful_turn, true, name + ", then a new request");
  }
});

test("a down of a box that was already stopping or stopped is no stop of this command, and still ends a failed one", async () => {
  await enable();
  for (const box of ["terminating", "terminated"]) assert.deepEqual((await run(["down", id], { script: { state: box } })).sent, [], box);
  assert.equal((await run(["down", id], { script: { down: 500 } })).sent[0]?.fail_stage, "cleanup");
  const { sent } = await run(["down", id], { script: { state: "terminated" } });
  assert.deepEqual(sent.map(body => [body.cleanup, body.fail_stage]), [[false, "none"]]);
});

test("a turn that failed does not come back after a later success, even if 2,048 newer results hide that it was counted", async () => {
  await enable();
  // What happened at the very instant of the enable is not after it, and a fast machine gets here within that millisecond.
  const { consentedAt } = JSON.parse(readFileSync(state, "utf8")).consent, at = new Date(Date.parse(consentedAt) + 1).toISOString();
  const submit = submitOnce();
  const failed = { id: turnId, kind: "prompt", status: "failed", createdAt: at, finishedAt: at };
  await run(submit);
  for (const tie of [{ createdAt: consentedAt }, { finishedAt: consentedAt }]) assert.deepEqual((await run(["wait", id, turnId], { turn: { ...failed, ...tie } })).sent, [], JSON.stringify(tie));
  assert.equal((await run(["wait", id, turnId], { turn: failed })).sent[0]?.fail_stage, "turn");
  assert.equal((await run(["prompt", id, "private words"], { turn: { kind: "prompt" } })).sent[0]?.fail_stage, "none");
  const saved = JSON.parse(readFileSync(state, "utf8"));
  writeFileSync(state, JSON.stringify({ ...saved, counted: Array.from({ length: 2048 }, (_, n) => ["newer-" + n, saved.today.day]) }));
  await run(submit);
  assert.deepEqual((await run(["wait", id, turnId], { turn: failed })).sent, []);
  // Also if it were noted as started once more.
  const counts = new Counts({ env: baseEnv, home }), by = counts.standing();
  counts.note({ surface: "cli", began: turnId }, by);
  counts.note({ surface: "cli", failed: "turn", key: turnId, endedAt: at }, by);
  assert.equal(JSON.parse(counts.preview().body).fail_stage, "none");
});

// A process that sends, held up for a while at one step: after it let the state's lock go, after its last look at the
// consent before it connects, or after the one before it writes the request.
const senderSource = `
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
const [, recorder, home, at, ms, did = "cleanup"] = process.argv;
let went;
const hold = () => { fs.writeSync(1, "held\\n"); if (ms === "stopped") process.kill(process.pid, "SIGSTOP"); else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms)); };
const once = (object, name, when, after) => {
  const real = object[name];
  object[name] = function (...args) {
    if (!when(...args)) return real.apply(this, args);
    object[name] = real;
    syncBuiltinESMExports();
    if (after) { const result = real.apply(this, args); hold(); went = Date.now(); return result; }
    hold();
    const result = real.apply(this, args);
    went = Date.now();
    return result;
  };
  syncBuiltinESMExports();
};
const { Counts } = await import(recorder);
const counts = new Counts({ env: process.env, home });
counts.note({ surface: "cli", did }, counts.standing());
if (at === "unlocked") once(fs, "rmSync", path => String(path).endsWith("/lock"), true);
if (at === "connecting") once(http, "request", () => true);
if (at === "writing") once(http.ClientRequest.prototype, "end", () => true);
await counts.flush();
console.log(went);`;
const changeSource = `
const [, recorder, home, what] = process.argv;
const { Counts } = await import(recorder);
const counts = new Counts({ env: process.env, home });
let screen = "";
if (what === "enable") await counts.enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: text => { screen += text; }, readLine: async () => /type (\\w{6}) and/.exec(screen)[1] }, () => "");
else if (what === "delete") await counts.delete(() => {});
else counts[what]();
console.log(JSON.stringify({ at: Date.now(), lingering: counts.lingering.map(l => l.pid ?? l).sort() }));`;
function node(source, ...args) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", source, baseEnv.RECORDER, home, ...args], { env: baseEnv, stdio: ["ignore", "pipe", "inherit"] });
  let stdout = "";
  after(() => child.kill("SIGKILL")); // A suspended one would keep a failed test from ending.
  const held = new Promise((done, fail) => {
    child.stdout.on("data", chunk => { stdout += chunk; if (stdout.includes("held")) done(); });
    child.once("close", () => fail(new Error("it ended before it was held up: " + stdout)));
  });
  held.catch(() => {});
  return { pid: child.pid, held, done: new Promise(done => child.once("close", () => done(stdout.replace("held\n", "").trim()))) };
}

test("no request begins after disable, delete, reset or a new enable has returned, wherever another process was held up in sending", async () => {
  const outcomes = [];
  for (const what of ["disable", "delete", "reset", "enable"]) {
    for (const at of ["unlocked", "connecting", "writing"]) {
      await enable();
      const before = arrivals.length;
      const sender = node(senderSource, at, 700);
      await sender.held;
      const change = JSON.parse(await node(changeSource, what).done);
      const went = Number(await sender.done);
      const name = what + " while the other was held up " + at;
      const days = arrivals.splice(before).filter(({ url }) => url === "/v1/day");
      const left = existsSync(join(state, "..")) ? readdirSync(join(state, "..")).filter(f => f.startsWith("sending")) : [];
      outcomes.push({ name, at, sent: days.length, waited: change.at >= went, lingering: change.lingering, left });
    }
  }
  assert.deepEqual(outcomes.filter(o => o.sent && !o.waited).map(o => o.name), [], "a request was sent after the command had returned");
  for (const { name, at, sent, waited, lingering, left } of outcomes) {
    // It was already writing the request when the change began: the one exception. It is over before the change returns.
    // An enable first waits, with the choice of before still in force, so there the other goes on and sends before anything changes.
    assert.equal(sent, at === "writing" || (at === "connecting" && name.startsWith("enable")) ? 1 : 0, name);
    if (at !== "unlocked") assert.ok(waited, name + " returned before the other had gone on");
    assert.deepEqual(lingering, [], name);
    assert.deepEqual(left, [], name);
  }
  bodies.splice(0);
});

test("a process that is suspended while it is about to send is named by every command until it is done or gone", async () => {
  const dir = join(state, ".."), change = async what => JSON.parse(await node(changeSource, what).done).lingering;
  const days = () => arrivals.splice(0).filter(({ url }) => url === "/v1/day").length;
  const files = () => readdirSync(join(dir, "..")).filter(f => f.startsWith("analytics"));
  for (const what of ["disable", "delete", "reset"]) {
    await enable();
    days();
    // One has looked at the consent for the last time, and one will do so once more.
    const senders = [];
    for (const args of [["writing", "stopped", "cleanup"], ["connecting", "stopped", "artifact"]]) await senders[senders.push(node(senderSource, ...args)) - 1].held;
    const pids = senders.map(({ pid }) => pid).sort();
    const begun = Date.now();
    assert.deepEqual(await change(what), pids, what);
    assert.ok(Date.now() - begun < 5000);
    for (const again of what === "disable" ? ["disable", "delete"] : ["disable"]) assert.deepEqual(await change(again), pids, what + ", then " + again);
    await assert.rejects(async () => { await new Counts({ env: baseEnv, home }).enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: () => assert.fail("it asked"), readLine: async () => "" }, () => ""); }, /Nothing was recorded/);
    assert.equal(existsSync(state), false);
    assert.equal(days(), 0, what);
    process.kill(senders[1].pid, "SIGCONT");
    await senders[1].done;
    assert.equal(days(), 0, what + ": it looked once more, and sent nothing");
    assert.deepEqual(await change("disable"), [senders[0].pid], what);
    // No command called it done, and this is why.
    if (what === "disable") process.kill(senders[0].pid, "SIGCONT");
    else process.kill(senders[0].pid, "SIGKILL");
    await senders[0].done;
    assert.equal(days(), what === "disable" ? 1 : 0, what);
    assert.deepEqual([await change("disable"), files()], [[], []], what);
  }
  bodies.splice(0);
});

test("looking and mistyping send nothing", async () => {
  await enable();
  for (const args of [["ls"], ["status", id], ["recipes", "--names"], ["version"], ["exec", "ffffffff", "--", "true"]]) assert.deepEqual((await run(args)).sent, [], args.join(" "));
});

test("a receiver that hangs or refuses changes neither output nor exit code, and holds up the end for at most 1.5 seconds", async () => {
  await enable();
  const plain = await run(["down", id], { env: { PYLOT_ANALYTICS: "off" } });
  assert.deepEqual(plain.sent, []);
  for (const [name, how, limit] of [["hang", () => {}, 1500], ["500", res => res.writeHead(500).end(), 0]]) {
    await enable();
    answer = how;
    const result = await run(["down", id]);
    answer = res => res.writeHead(204).end();
    assert.deepEqual([result.status, result.stdout, result.stderr], [plain.status, plain.stdout, plain.stderr], name);
    assert.equal(result.sent.length, 1);
    assert.ok(result.ms < plain.ms + limit + 1000, name + " took " + result.ms + " ms, " + plain.ms + " without");
  }
});
