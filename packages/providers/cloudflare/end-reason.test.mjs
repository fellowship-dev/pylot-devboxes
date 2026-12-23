import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { CloudflareProvider } from "./provider.mjs";

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
  },
});
const { default: worker, DevboxRegistry, PonyDevbox } = await import("./worker.mjs").finally(() => hooks.deregister());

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
        getTcpPort() { return { fetch: async () => Response.json({ phase: this.phase, app: "verified", devboxId: id }) }; },
      } };
      objects.set(id, box);
    }
    return objects.get(id);
  } } };
  registry.env = env;
  registry.ctx = { storage: store() };
  const send = (url, init) => worker.fetch(new Request(url, init), env);
  const call = async (path, body) => {
    const response = await send(origin + "/__devbox/" + path, {
      method: body ? "POST" : "GET", headers: { "x-devbox-access": access }, body: body && JSON.stringify(body) });
    return { http: response.status, ...await response.json().catch(() => ({})) };
  };
  const up = async () => {
    const id = crypto.randomUUID();
    assert.equal((await call("up", { id, recipe: "runtime-probe" })).http, 202);
    return id;
  };
  return {
    registry, call, up, send, box: id => env.PONY.getByName(id), container: id => env.PONY.getByName(id).ctx.container,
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
