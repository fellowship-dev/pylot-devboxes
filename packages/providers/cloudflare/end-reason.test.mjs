import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { registerHooks } from "node:module";
import { CloudflareProvider } from "./provider.mjs";
import { defaultConfig } from "./recipes.mjs";

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
  },
});
const { default: worker, DevboxRegistry, PonyDevbox, runtimeBoot } = await import("./worker.mjs").finally(() => hooks.deregister());

const access = "a".repeat(64), origin = "https://worker.example";
const LEASE = 720000;
const now = () => new Date().toISOString();

// A real registry and real box objects over in-memory storage. The container
// stub reports `running` and answers the runtime status check with `phase`.
function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  const store = () => {
    const data = new Map();
    return { data, get: async key => structuredClone(data.get(key)),
      put: async (key, value) => { data.set(key, structuredClone(value)); },
      delete: async key => data.delete(key), setAlarm() {}, deleteAlarm() {}, transaction(fn) { return fn(this); } };
  };
  const objects = new Map();
  const registry = new DevboxRegistry();
  const env = { DEVBOX_ACCESS: access, REGISTRY: { getByName: () => registry }, PONY: { getByName(id) {
    if (!objects.has(id)) {
      const box = new PonyDevbox();
      box.env = env;
      box.ctx = { blockConcurrencyWhile: fn => fn(), storage: store(), container: {
        running: false, phase: "starting",
        start() { if (this.broken) throw new Error("no capacity"); this.running = true; },
        destroy() { this.running = false; }, setInactivityTimeout() {},
        getTcpPort() { return { fetch: async () => Response.json({ phase: this.phase, failure: this.failure, app: "verified", devboxId: id }) }; },
      } };
      objects.set(id, box);
    }
    return objects.get(id);
  } } };
  registry.env = env;
  registry.ctx = { storage: store() };
  const send = (url, init) => worker.fetch(new Request(url, init), env);
  const call = async (path, body, key = access) => {
    const response = await send(origin + "/__devbox/" + path, {
      method: body ? "POST" : "GET", headers: { "x-devbox-access": key }, body: body && JSON.stringify(body) });
    return { http: response.status, ...await response.json().catch(() => ({})) };
  };
  const up = async () => {
    const id = crypto.randomUUID();
    assert.equal((await call("up", { id, recipe: "runtime-probe" })).http, 202);
    return id;
  };
  return {
    env, registry, call, up, send, box: id => env.PONY.getByName(id), container: id => env.PONY.getByName(id).ctx.container,
    tick: ms => t.mock.timers.tick(ms),
    down: async id => assert.equal((await call("down", { id })).running, false),
    status: async id => (await call("status?id=" + id)).devbox,
    ls: async (all = true) => (await call("status" + (all ? "?all=1" : ""))).devboxes,
    row: async id => (await registry.list()).find(item => item.id === id),
  };
}

test("ls --all tells an operator stop, a lease expiry and a container exit apart", async t => {
  const { up, down, container, box, tick, ls } = fixture(t);
  const a = await up(), b = await up(), c = await up();
  tick(60000);
  await down(a);
  const stopped = now();
  tick(60000);
  container(c).running = false;
  tick(30000);
  // The exit is noticed at this listing, so that is the recorded time.
  const seen = (await ls(false)).find(item => item.id === c);
  assert.deepEqual([seen.state, seen.endReason, seen.stoppedAt, seen.remainingSeconds], ["terminated", "container_exited", now(), 0]);
  tick(LEASE);
  await box(b).alarm();
  const boxes = await ls();
  const by = id => boxes.find(item => item.id === id);
  assert.deepEqual([a, b, c].map(id => by(id).endReason), ["operator_stop", "lease_expired", "container_exited"]);
  assert.deepEqual([a, b, c].map(id => by(id).stoppedAt), [stopped, now(), seen.stoppedAt]);
  assert.ok(boxes.every(item => item.state === "terminated" && item.remainingSeconds === 0));
  assert.deepEqual(await ls(false), []);
});

test("the first cause and its time survive later stops, alarms and observations", async t => {
  const { up, down, container, box, tick, status, row, registry, call } = fixture(t);
  const unchanged = async (id, endReason, stoppedAt) => {
    tick(1000);
    await down(id);
    await box(id).alarm();
    assert.equal((await status(id)).state, "terminated");
    const { endReason: reason, stoppedAt: time } = await row(id);
    assert.deepEqual([reason, time], [endReason, stoppedAt]);
  };

  const operator = await up();
  await down(operator);
  await unchanged(operator, "operator_stop", now());

  // An exit seen by status is not replaced by the stop or the alarm that follow.
  const exited = await up();
  container(exited).running = false;
  assert.equal((await status(exited)).endReason, "container_exited");
  await unchanged(exited, "container_exited", now());

  // The operator is not blamed for a container that was already gone.
  const gone = await up();
  container(gone).running = false;
  tick(1000);
  await down(gone);
  await unchanged(gone, "container_exited", now());

  // A stop that failed halfway keeps its cause for the alarm that finishes it.
  const retried = await up();
  const stop = registry.stop;
  registry.stop = async () => { registry.stop = stop; throw new Error("interrupted"); };
  await assert.rejects(call("down", { id: retried }), /interrupted/);
  assert.equal((await row(retried)).stoppedAt, undefined);
  tick(LEASE);
  await box(retried).alarm();
  assert.deepEqual([(await row(retried)).endReason, (await row(retried)).stoppedAt], ["operator_stop", now()]);

  // A dead container first seen after its lease ended is a lease expiry.
  const late = await up();
  tick(LEASE);
  container(late).running = false;
  assert.equal((await status(late)).endReason, "lease_expired");
  await unchanged(late, "lease_expired", now());
});

test("a start that throws is recorded as failed and stays so after a stop", async t => {
  const { call, container, down, box, tick, status, row } = fixture(t);
  const id = crypto.randomUUID();
  container(id).broken = true;
  const started = now();
  assert.equal((await call("up", { id, recipe: "runtime-probe" })).http, 409);
  tick(5000);
  await down(id);
  await box(id).alarm();
  const { state, endReason, stoppedAt, failedAt, readyAt } = await status(id);
  assert.deepEqual({ state, endReason, stoppedAt, failedAt, readyAt },
    { state: "terminated", endReason: "start_failed", stoppedAt: started, failedAt: started, readyAt: undefined });
  assert.equal((await row(id)).endReason, "start_failed");
});

test("an ordinary recipe records its first ready or failed observation", async t => {
  const { up, down, container, tick, status, ls, row } = fixture(t);
  const id = await up();
  assert.equal((await row(id)).buildId, undefined);
  tick(5000);
  const booting = await status(id);
  assert.deepEqual([booting.state, "readyAt" in booting, "failedAt" in booting], ["booting", false, false]);
  container(id).phase = "ready";
  tick(5000);
  const ready = await status(id);
  assert.deepEqual([ready.state, ready.readyAt], ["ready", now()]);
  assert.ok(Date.parse(ready.readyAt) > Date.parse(ready.createdAt));
  tick(5000);
  assert.equal((await ls(false))[0].readyAt, ready.readyAt);
  await down(id);
  const ended = await status(id);
  assert.deepEqual([ended.readyAt, ended.endReason, "failedAt" in ended], [ready.readyAt, "operator_stop", false]);

  const unready = await up();
  await down(unready);
  assert.deepEqual(["readyAt" in await status(unready), (await status(unready)).endReason], [false, "operator_stop"]);

  // A boot the runtime reports as failed keeps running until it is stopped.
  const failed = await up();
  container(failed).phase = "failed";
  tick(5000);
  const report = await status(failed);
  assert.deepEqual([report.state, report.failedAt, "endReason" in report], ["failed", now(), false]);
  tick(5000);
  await status(failed);
  await down(failed);
  const after = await row(failed);
  assert.deepEqual([after.failedAt, after.readyAt, after.endReason], [report.failedAt, undefined, "operator_stop"]);
});

test("rows written before end reasons list and read unchanged", async t => {
  const { registry, box, call, ls, status, tick } = fixture(t);
  const legacy = (minutes, extra) => ({ id: crypto.randomUUID(), recipe: "runtime-probe",
    createdAt: new Date(Date.now() - minutes * 60000).toISOString(),
    expiresAt: new Date(Date.now() - minutes * 60000 + LEASE).toISOString(), ...extra });
  // One box whose object still holds its record, one whose object is empty.
  const kept = legacy(30, { stoppedAt: new Date(Date.now() - 25 * 60000).toISOString() });
  const bare = legacy(60, { stoppedAt: new Date(Date.now() - 50 * 60000).toISOString() });
  await registry.ctx.storage.put("boxes", [kept, bare]);
  const { storage } = box(kept.id).ctx;
  const { stoppedAt, ...record } = kept;
  await storage.put("record", { record, recipe: { kind: "runtime", profile: "fixture" } });
  await storage.put("stopped", true);
  const expected = row => ({ ...row, state: "terminated", remainingSeconds: 0 });
  assert.deepEqual(await ls(), [expected(kept), expected(bare)]);
  assert.deepEqual(await status(bare.id), expected(bare));
  const read = await status(kept.id);
  assert.deepEqual([read.state, read.stoppedAt, "endReason" in read], ["terminated", stoppedAt, false]);
  // Stopping it again does not invent a reason or move the time.
  tick(1000);
  assert.equal((await call("down", { id: kept.id })).running, false);
  assert.equal((await call("down", { id: bare.id })).running, false);
  await box(kept.id).alarm();
  assert.deepEqual(await registry.list(), [kept, bare]);
  assert.deepEqual(await ls(false), []);
});

test("the client reads the end of a stopped box from status and from ls --all", async t => {
  const { up, send, container, tick } = fixture(t);
  t.mock.method(globalThis, "fetch", send);
  const provider = new CloudflareProvider({ origin, access });
  const id = await up();
  container(id).phase = "ready";
  tick(20000);
  const { readyAt } = await provider.get(id);
  tick(20000);
  await provider.terminate(id);
  const stoppedAt = now();
  tick(20000);
  const box = await provider.get(id);
  assert.deepEqual({ state: box.state, readyAt: box.readyAt, stoppedAt: box.stoppedAt, endReason: box.endReason,
    remainingSeconds: box.remainingSeconds, profile: box.profile },
  { state: "terminated", readyAt, stoppedAt, endReason: "operator_stop", remainingSeconds: 0, profile: "fixture" });
  assert.ok(Date.parse(box.createdAt) < Date.parse(readyAt) && Date.parse(readyAt) < Date.parse(stoppedAt));
  const [listed] = await provider.list({ all: true });
  assert.deepEqual([listed.id, listed.readyAt, listed.stoppedAt, listed.endReason], [id, readyAt, stoppedAt, "operator_stop"]);
  assert.deepEqual(await provider.list(), []);
});

test("up and down whose replies are lost act once, on one box", async t => {
  const { env, send, tick, container, row, registry } = fixture(t);
  // One slot: a repeat counted as a new box would be refused.
  env.PYLOT_CONFIG = { ...defaultConfig, maxConcurrent: 1 };
  let lose = 0;
  const statuses = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const response = await send(url, init);
    statuses.push(response.status);
    if (lose-- > 0) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    return response;
  });
  const provider = new CloudflareProvider({ origin, access, pause: async ms => tick(ms) });
  const id = crypto.randomUUID(), stub = container(id), begun = now();
  const start = t.mock.method(stub, "start"), destroy = t.mock.method(stub, "destroy");
  const create = () => provider.create({ devboxId: id, recipe: "runtime-probe", label: "run-42" });

  lose = 2;
  const box = await create();
  assert.deepEqual([box.id, box.label, box.operator, box.createdAt], [id, "run-42", "default", begun]);
  assert.equal(Date.parse(box.expiresAt) - Date.parse(begun), LEASE);
  assert.deepEqual([statuses, start.mock.callCount(), (await registry.list()).length], [[202, 202, 202], 1, 1]);

  tick(60000);
  const stopped = now();
  lose = 2;
  assert.equal((await provider.terminate(id)).verified, true);
  assert.deepEqual([statuses.slice(3), destroy.mock.callCount()], [[200, 200, 200], 1]);
  const { stoppedAt, endReason } = await row(id);
  assert.deepEqual([stoppedAt, endReason], [stopped, "operator_stop"]);

  // An up that arrives after the stop does not bring the box back.
  await assert.rejects(create(), /rejected the start/);
  assert.deepEqual([stub.running, start.mock.callCount(), (await registry.list()).length], [false, 1, 1]);
  assert.deepEqual(await row(id), { ...await row(id), stoppedAt, endReason, label: "run-42", operator: "default" });
});

// A client whose wait moves the shared clock. `at` runs before each poll.
function waiting(t, at = () => {}, options = {}) {
  const box = fixture(t);
  t.mock.method(globalThis, "fetch", box.send);
  const begun = Date.now();
  const provider = new CloudflareProvider({ origin, access, ...options,
    pause: async ms => { box.tick(ms); await at((Date.now() - begun) / 1000, box); } });
  return { ...box, provider, elapsed: () => (Date.now() - begun) / 1000 };
}

// Every slot of a real Worker is taken by `others`. `start` asks for one more.
async function fullWorker(t, at = () => {}, options) {
  const said = [], stop = new AbortController();
  const all = waiting(t, (seconds, box) => at(seconds, box, stop), options);
  all.env.PYLOT_CONFIG = { ...defaultConfig, maxConcurrent: 2 };
  const others = [await all.up(), await all.up()], id = crypto.randomUUID();
  const start = () => all.provider.createInFreeSlot({ devboxId: id, recipe: "runtime-probe" }, { say: line => said.push(line), signal: stop.signal });
  const ids = async () => (await all.registry.list()).map(row => row.id);
  return { ...all, others, id, start, said, ids };
}

test("a start waits for a slot and gets the one that is freed", async t => {
  let full;
  full = await fullWorker(t, seconds => seconds === 90 && full.down(full.others[0]));
  const { provider, id, start, said, elapsed, ids } = full;
  // Without waiting, the refusal is final and leaves nothing on the Worker.
  await assert.rejects(provider.create({ devboxId: id, recipe: "runtime-probe" }), error => error.refused && /limit has been reached\. No devbox was started\.$/.test(error.message));
  assert.equal((await ids()).includes(id), false);
  const { box, bootSeconds } = await start();
  assert.deepEqual([box.id, elapsed(), bootSeconds, (await ids()).length], [id, 90, 90, 3]);
  assert.deepEqual(said, ["Every devbox slot is taken. Waiting up to 180 seconds for a free one.", "The next lease ends in 720 seconds.",
    "Still waiting for a free devbox slot after 60 of 180 seconds."]);
});

test("a slot freed at once keeps the whole wait for the boot, and one won late keeps 60 seconds", async t => {
  let full;
  full = await fullWorker(t, seconds => seconds === 175 && full.down(full.others[0]));
  assert.equal((await full.start()).bootSeconds, 60);
  await full.down(full.others[1]);
  assert.equal((await full.provider.createInFreeSlot({ devboxId: crypto.randomUUID(), recipe: "runtime-probe" }, {})).bootSeconds, 180);
});

test("when no slot is freed the error says that nothing was started, and it is true", async t => {
  for (const waitSeconds of [180, 7, 0]) await t.test(String(waitSeconds), async t => {
    const { start, id, ids, elapsed, said } = await fullWorker(t, undefined, { waitSeconds });
    await assert.rejects(start(), error => error.refused &&
      error.message === "No devbox slot became free in " + waitSeconds + " seconds. No devbox was started, so there is nothing to stop.");
    assert.deepEqual([elapsed(), (await ids()).includes(id), said.length > 0], [waitSeconds, false, waitSeconds > 0]);
  });
});

test("any other refusal ends the wait at once", async t => {
  const { env, start, elapsed } = await fullWorker(t, (seconds, { env }) => {
    if (seconds === 10) env.PYLOT_CONFIG = { ...defaultConfig, maxConcurrent: 2, recipes: { pony: defaultConfig.recipes.pony } };
  });
  await assert.rejects(start(), /up returned HTTP 400/);
  assert.equal(elapsed(), 10);
  env.PYLOT_CONFIG = defaultConfig;
  env.REGISTRY.getByName = () => ({ claim: async () => ({ conflict: "ID belongs to another recipe" }) });
  await assert.rejects(start(), error => !error.refused && error.message === "ID belongs to another recipe");
  assert.equal(elapsed(), 10);
});

test("a start whose answers are lost while waiting takes one slot, and is named when it stays unknown", async t => {
  for (const [lost, known] of [[2, true], [3, false]]) await t.test(lost + " lost", async t => {
    let full, lose = 0;
    full = await fullWorker(t, async seconds => {
      if (seconds !== 10) return;
      await full.down(full.others[0]);
      lose = lost;
    });
    const { id, start, send, ids, container } = full, begin = t.mock.method(container(id), "start");
    t.mock.method(globalThis, "fetch", async (url, init) => {
      const response = await send(url, init);
      if (url.endsWith("/up") && lose-- > 0) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return response;
    });
    // Unknown is never reported as "nothing was started".
    if (known) assert.equal((await start()).box.id, id);
    else await assert.rejects(start(), error => !error.refused && /\(ECONNRESET\).* Inspect the devbox before retrying\.$/.test(error.message));
    assert.deepEqual([begin.mock.callCount(), (await ids()).filter(row => row === id).length], [1, 1]);
  });
});

test("a command sent to a booting box proceeds once it is ready", async t => {
  let id;
  const { up, provider, elapsed } = waiting(t, (seconds, { container }) => { if (seconds >= 47) container(id).phase = "ready"; });
  id = await up();
  const endpoint = await provider.runtimeEndpoint(id);
  assert.equal(endpoint.headers["x-devbox-id"], id);
  assert.ok(elapsed() >= 47 && elapsed() < 50, String(elapsed()));
  // What the box can never serve is refused without waiting for it.
  id = await up();
  await assert.rejects(provider.endpointForPort(id, 4000), /does not expose port 4000/);
  assert.ok(elapsed() < 50);
});

test("the wait stops at its limit, and at the lease when that ends first", async t => {
  const slow = waiting(t);
  const id = await slow.up();
  await assert.rejects(slow.provider.runtimeEndpoint(id), error => {
    assert.match(error.message, /is not ready: still booting after 180 seconds \(runtime phase: starting\)/);
    assert.ok(error.message.includes("still running until its lease ends at 2026-01-01T00:12:00.000Z"));
    assert.ok(error.message.endsWith("devbox down " + id));
    return true;
  });
  assert.equal(slow.elapsed(), 180);

  t.mock.timers.reset();
  t.mock.restoreAll();
  const long = waiting(t, undefined, { waitSeconds: 3600 });
  const leased = await long.up();
  await assert.rejects(long.provider.runtimeEndpoint(leased), error =>
    error.message.includes(leased) && /still booting at the end of its lease/.test(error.message));
  assert.ok(long.elapsed() > LEASE / 1000 - 2 && long.elapsed() <= LEASE / 1000, String(long.elapsed()));

  t.mock.timers.reset();
  t.mock.restoreAll();
  const once = waiting(t, undefined, { waitSeconds: 0 });
  await assert.rejects(once.provider.runtimeEndpoint(await once.up()), /still booting after 0 seconds/);
  assert.equal(once.elapsed(), 0);
});

test("a failed, stopped or unknown box fails at once with its state and ID", async t => {
  const { up, down, container, provider, elapsed, status, tick } = waiting(t);
  const refused = async (id, ...parts) => {
    const before = elapsed();
    await assert.rejects(provider.runtimeEndpoint(id), error => {
      for (const part of [id, ...parts]) assert.ok(error.message.includes(part), error.message);
      return true;
    });
    assert.equal(elapsed(), before);
  };
  const failed = await up();
  Object.assign(container(failed), { phase: "failed", failure: { stage: "clone" } });
  await refused(failed, "failed to boot (stage: clone)", "still running", "devbox down " + failed);
  await down(failed);
  await refused(failed, "terminated (operator_stop)", "no longer running");

  // It was ready, so a later exit is not blamed on the boot.
  const exited = await up();
  container(exited).phase = "ready";
  assert.equal((await status(exited)).state, "ready");
  container(exited).running = false;
  await refused(exited, "terminated (container_exited)");
  await refused(crypto.randomUUID(), "No Cloudflare devbox matches");

  const expired = await up();
  tick(LEASE);
  await refused(expired, "terminating");
});

test("a container that exits during boot is reported with the stage its boot script named", async t => {
  let id, report;
  const { up, provider, container, send, ls, box, status } = waiting(t, async seconds => {
    if (seconds !== 3) return;
    await report("root-setup");
    container(id).running = false;
  });
  const post = async (stage, token) => {
    const broker = (await box(id).ctx.storage.get("record")).access.broker;
    return (await send(origin + "/__broker/" + id + "/v1/boot-exit", { method: "POST",
      headers: { authorization: "Bearer " + (token ?? broker) }, body: JSON.stringify({ stage }) })).status;
  };
  report = async stage => {
    assert.equal(await post(stage, "wrong"), 404);
    assert.equal(await post("anything else"), 400);
    assert.equal(await post(stage), 200);
  };
  id = await up();
  await assert.rejects(provider.waitUntilReady(id), error => {
    assert.equal(error.message, "The Cloudflare devbox " + id +
      " is terminated: its container exited during boot (stage: root-setup). It is no longer running.");
    return true;
  });
  const [listed] = await ls();
  assert.deepEqual([listed.endReason, listed.failure], ["container_exited", "root-setup"]);

  // The stage explains a boot. It is not kept for a box that had been ready.
  report = async () => {};
  id = await up();
  assert.equal(await post("root-setup"), 200);
  container(id).phase = "ready";
  await status(id);
  container(id).running = false;
  const ended = await status(id);
  assert.deepEqual([ended.endReason, "failure" in ended], ["container_exited", false]);
});

test("the boot script reports the stage it exited in and keeps its exit code", async t => {
  const reports = [];
  const server = createServer(async (req, res) => {
    reports.push([req.method, req.url, req.headers.authorization, JSON.parse(await text(req)).stage]);
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const env = { DEVBOX_BOOT_PAYLOAD: JSON.stringify({
    brokerUrl: "http://127.0.0.1:" + server.address().port + "/box", sessionToken: "session" }) };
  // Commands that would change the machine are stubs. One of them can fail.
  const boot = async (failing, rootSetup) => {
    const bin = mkdtempSync(join(tmpdir(), "pylot-boot-"));
    for (const name of ["useradd", "id", "apt-get", "mkdir", "npm"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit " + (name === failing ? 9 : name === "id" ? 1 : 0) + "\n", { mode: 0o700 });
    }
    const child = spawn("/bin/sh", ["-c", runtimeBoot(undefined, rootSetup)], { stdio: "ignore",
      env: { ...env, PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) } });
    return (await once(child, "exit"))[0];
  };
  assert.equal(await boot("useradd"), 9);
  assert.equal(await boot(undefined, "exit 1"), 1);
  assert.equal(await boot("npm", "exit 1"), 9); // The agent's CLI is waited for before root setup.
  assert.deepEqual(reports, ["system-packages", "root-setup", "runtime-install"]
    .map(stage => ["POST", "/box/v1/boot-exit", "Bearer session", stage]));
});

test("a box keeps the operator and label it was started with, and no token", async t => {
  const { env, call, registry } = fixture(t);
  const a = "1".repeat(64), b = "2".repeat(64);
  Object.assign(env, { DEVBOX_ACCESS_A: a, DEVBOX_ACCESS_B: b });
  const replies = [];
  const ask = async (...args) => { const reply = await call(...args); replies.push(reply); return reply; };
  const start = async (key, label) => {
    const id = crypto.randomUUID();
    assert.equal((await ask("up", { id, recipe: "runtime-probe", label }, key)).http, 202);
    return id;
  };
  // The last one is what a client from before labels sends.
  const ids = [await start(a, "run-42"), await start(b, "z".repeat(160)), await start(access)];
  const expected = [["A", "run-42"], ["B", "z".repeat(160)], ["default", undefined]];
  const recorded = async () => {
    const { devboxes } = await ask("status?all=1", undefined, b);
    const listed = ids.map(id => devboxes.find(box => box.id === id));
    const read = [];
    for (const id of ids) read.push((await ask("status?id=" + id)).devbox);
    for (const boxes of [listed, read]) assert.deepEqual(boxes.map(box => [box.operator, box.label]), expected);
    assert.equal("label" in read[2], false);
  };
  await recorded();
  // Attribution is not access: B can stop what A started.
  assert.equal((await ask("down", { id: ids[0] }, b)).running, false);
  await recorded();

  const before = (await registry.list()).length;
  for (const label of ["", "two words", "-x", "quote\"", "line\nbreak", "a".repeat(161), 5, null]) {
    assert.equal((await ask("up", { id: crypto.randomUUID(), recipe: "runtime-probe", label })).http, 400);
  }
  assert.equal((await registry.list()).length, before);
  for (const token of [a, b, access]) assert.ok(!JSON.stringify(replies).includes(token));
});

test("recipes lists the lease a box from each recipe gets", async t => {
  const { env, call, send } = fixture(t);
  t.mock.method(globalThis, "fetch", send);
  const provider = new CloudflareProvider({ origin, access });
  const probe = defaultConfig.recipes["runtime-probe"];
  const recipes = { long: { ...probe, leaseSeconds: 1200 }, plain: probe };
  for (const [config, plain] of [[{ recipes }, 720], [{ recipes, leaseSeconds: 900 }, 900]]) {
    env.PYLOT_CONFIG = config;
    const listed = await provider.recipes();
    assert.deepEqual([listed.long.leaseSeconds, listed.plain.leaseSeconds], [1200, plain]);
    for (const recipe of ["long", "plain"]) {
      const { createdAt, expiresAt } = await call("up", { id: crypto.randomUUID(), recipe });
      assert.equal(Date.parse(expiresAt) - Date.parse(createdAt), listed[recipe].leaseSeconds * 1000);
    }
  }
});

test("a token the Worker does not know is not reported as an unknown box", async t => {
  const { env, up, send } = fixture(t);
  t.mock.method(globalThis, "fetch", send);
  const id = await up(), unbound = "3".repeat(64);
  const provider = new CloudflareProvider({ origin, access: unbound, bindingsFile: "/home/me/operator.json" });
  for (const ask of [() => provider.list(), () => provider.list({ all: true }), () => provider.recipes(), () => provider.get(id),
    () => provider.create({ devboxId: crypto.randomUUID(), recipe: "runtime-probe" })]) {
    await assert.rejects(ask(), error => {
      assert.match(error.message, /did not accept this operator token, or the origin is wrong.* token in \/home\/me\/operator\.json is bound/);
      assert.doesNotMatch(error.message, /DEVBOX_ACCESS|[a-f0-9]{64}|matches/);
      return true;
    });
  }
  const accepted = new CloudflareProvider({ origin, access });
  assert.equal(await accepted.get(crypto.randomUUID()), undefined);
  // An unreadable recipe map does not hide that answer.
  env.PYLOT_CONFIG = "{";
  assert.equal(await accepted.get(crypto.randomUUID()), undefined);
});
