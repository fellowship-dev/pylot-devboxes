import assert from "node:assert/strict";
import test from "node:test";
import { inputs, occupied, operation, reserved, resolveBuild, tick } from "./bakes.mjs";
import { BoxTable } from "./boxes.mjs";
import { savepoints, sqlFacade } from "./fake-storage.mjs";
import { DatabaseSync } from "node:sqlite";
import { defaultConfig, parseConfig } from "./recipes.mjs";

const recipe = "runtime-probe";
const bake = {
  application: "app", namespace: "ns",
  image: "registry.cloudflare.com/" + "a".repeat(32) + "/fixture@sha256:" + "a".repeat(64),
  revision: "b".repeat(40),
};
const spec = { ...defaultConfig.recipes[recipe], bake };
const config = parseConfig({ ...defaultConfig, recipes: { [recipe]: spec } });
const env = { PYLOT_USAGE_ACCOUNT: "trial", PYLOT_RUNTIME_SHA256: "c".repeat(64) };
const input = await inputs(env, config, recipe);
const changed = overrides => inputs(env, { ...config, recipes: {
  [recipe]: { ...spec, bake: { ...bake, ...overrides } },
} }, recipe);

// Each read returns its own copy. A rejected transaction exposes no partial
// writes, including the lost-handle case after capture already happened.
function registry() {
  let data = new Map();
  let tail = Promise.resolve();
  const db = new DatabaseSync(":memory:");
  const marks = savepoints(db);
  const storage = {
    sql: sqlFacade(db),
    kv: { get: key => structuredClone(data.get(key)) },
    transactionSync: marks.sync,
    get: key => structuredClone(data.get(key)),
    setAlarm: when => data.set("alarm", when),
    transaction(fn) {
      const run = tail.then(async () => {
        const staged = structuredClone(data);
        const result = await fn({
          get: key => structuredClone(staged.get(key)),
          put(key, value) {
            if (storage.rejectHandle && key.startsWith("snapshot:")) throw new Error("storage unavailable");
            staged.set(key, structuredClone(value));
          },
          setAlarm: when => staged.set("alarm", when),
        });
        data = staged;
        return result;
      });
      tail = run.catch(() => {});
      return run;
    },
  };
  return storage;
}

function fixture() {
  const storage = registry();
  const calls = [];
  const faults = {};
  const PONY = {
    getByName(name) {
      const [, id, role] = name.split(":");
      return {
        prepareBake(row, handle) {
          calls.push({ operation: "prepare", role, id, rowId: row.buildId, handle });
          if (faults.reject === role) throw new Error("unsafe workspace detail");
          return faults.wait !== role;
        },
        captureBake(buildId) {
          calls.push({ operation: "capture", role, id, buildId, intent: storage.get("bakes").find(b => b.buildId === id).state });
          if (faults.lost) throw new Error("lost reply");
          return { id: "private-" + id };
        },
        probeBake(restore) {
          calls.push({ operation: "restore", role, id, restore });
          if (faults.reject === "restore") throw new Error("bad seed");
          return true;
        },
        stop() {
          calls.push({ operation: "stop", role, id });
          return faults.stop !== role;
        },
      };
    },
  };
  const op = (action, payload = {}, source = input) => operation(storage, action, payload, source, config);
  const build = (source = input, requestId = crypto.randomUUID()) => op("build", { requestId }, source);
  const list = async (source = input) => (await op("builds", {}, source)).builds;
  const select = (buildId, source = input) => op("promote", { buildId }, source);
  const resolve = (requested, previous, source = input, now = Date.now()) =>
    resolveBuild(key => storage.get(key), source, requested, previous, now);
  const alarm = current => tick(storage, { ...env, PONY }, current);
  async function finish() {
    for (let i = 0; i < 12 && reserved(storage.get("bakes")); i++) await alarm();
    assert.equal(reserved(storage.get("bakes")), 0);
  }
  async function release(source = input) {
    const { build: { buildId } } = await build(source);
    await finish();
    const { build: row } = await select(buildId, source);
    assert.equal(row.active, true);
    return buildId;
  }
  return { storage, calls, faults, op, build, list, select, resolve, alarm, finish, release };
}

test("only explicitly configured recipes with a bound account and runtime produce stable inputs", async () => {
  assert.deepEqual(input, await inputs(env, structuredClone(config), recipe));
  assert.match(input.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(await inputs(env, defaultConfig, recipe), undefined);
  assert.equal(await inputs(env, config, "constructor"), undefined);
  assert.equal(await inputs({ ...env, PYLOT_USAGE_ACCOUNT: "" }, config, recipe), undefined);
  assert.equal(await inputs({ ...env, PYLOT_RUNTIME_SHA256: "latest" }, config, recipe), undefined);
  for (const other of [
    await changed({ image: bake.image.replace("a".repeat(64), "d".repeat(64)) }),
    await changed({ revision: "e".repeat(40) }),
    await changed({ application: "other" }),
    await changed({ namespace: "other" }),
    await inputs({ ...env, PYLOT_USAGE_ACCOUNT: "other" }, config, recipe),
    await inputs({ ...env, PYLOT_RUNTIME_SHA256: "d".repeat(64) }, config, recipe),
    await inputs(env, { ...config, leaseSeconds: 330 }, recipe),
    await inputs(env, { ...config, recipes: { [recipe]: { ...spec, instanceType: "standard-4" } } }, recipe),
  ]) assert.notEqual(input.fingerprint, other.fingerprint);
});

test("check is read-only, identical work joins and a request cannot change inputs", async () => {
  const { storage, op, build, list, finish, calls } = fixture();
  assert.deepEqual(await op("build", { check: true }), { needed: true, build: null });
  assert.equal(storage.get("alarm"), undefined);
  const request = crypto.randomUUID();
  const [a, b, c] = await Promise.all([build(input, request), build(), build(input, request)]);
  assert.equal(a.build.state, "builder");
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
  assert.ok(storage.get("alarm") > 0);
  assert.ok((await build(await changed({ revision: "0".repeat(40) }), request)).error);
  assert.equal(reserved(storage.get("bakes")), 2);
  await finish();
  assert.equal((await list()).length, 1);
  assert.equal((await build(input, request)).build.buildId, a.build.buildId);
  assert.equal((await build()).build.buildId, a.build.buildId);
  assert.equal(calls.filter(c => c.operation === "capture").length, 1);
});

test("persist capture intent, stop builder, isolate restores and await cleanup before promotion", async () => {
  const { build, list, select, calls, storage, alarm, finish, faults, resolve, op } = fixture();
  const { build: { buildId } } = await build();
  assert.ok((await select(buildId)).error);
  assert.ok((await resolve(buildId)).conflict);
  faults.wait = "builder";
  await alarm();
  assert.equal((await list())[0].state, "builder");
  delete faults.wait;
  for (let i = 0; i < 5; i++) await alarm();
  assert.equal((await list())[0].state, "passed");
  assert.ok((await select(buildId)).error);
  faults.stop = "b";
  await alarm();
  assert.equal(reserved(storage.get("bakes")), 2);
  delete faults.stop;
  await finish();
  const [row] = await list();
  assert.equal(row.state, "verified");
  assert.equal(row.validation, true);
  const capture = calls.find(c => c.operation === "capture");
  assert.deepEqual(capture, { operation: "capture", role: "builder", id: buildId, buildId, intent: "capturing" });
  const prepared = calls.filter(c => c.operation === "prepare");
  assert.deepEqual(prepared.map(c => c.role), ["builder", "builder", "a", "b"]);
  assert.ok(prepared.every(c => c.id === buildId && c.rowId === buildId));
  assert.equal(prepared[0].handle, undefined);
  for (const c of prepared.slice(2)) assert.equal(c.handle.id, "private-" + buildId);
  assert.ok(calls.findIndex(c => c.operation === "stop" && c.role === "builder") < calls.indexOf(prepared[2]));
  assert.ok(calls.some(c => c.operation === "restore" && c.role === "a" && c.restore === true));
  assert.deepEqual(calls.slice(-3).map(c => c.role), ["builder", "a", "b"]);
  assert.ok((await op("unknown", { buildId })).error);
  assert.equal((await select(buildId)).build.generation, 1);
  assert.equal((await op("build", { check: true })).needed, false);
  assert.equal((await build()).build.buildId, buildId);
  assert.equal((await list())[0].cleanupCandidate, false);
  assert.ok(!JSON.stringify(await list()).includes("private-"));
});

for (const mode of ["lost response", "lost persistence"]) {
  test(mode + " quarantines capture without retry or cleanup eligibility", async () => {
    const { storage, build, list, alarm, finish, calls, faults, resolve, select } = fixture();
    const { build: { buildId } } = await build();
    faults.lost = mode === "lost response";
    storage.rejectHandle = !faults.lost;
    await alarm();
    assert.equal((await list())[0].state, "capturing");
    assert.equal(storage.get("snapshot:" + buildId), undefined);
    await finish();
    const [row] = await list();
    assert.equal(row.state, "quarantined");
    assert.equal(row.cleanupCandidate, false);
    assert.equal((await build()).build.buildId, buildId);
    await alarm();
    assert.equal(calls.filter(c => c.operation === "capture").length, 1);
    assert.ok((await select(buildId)).error);
    assert.ok((await resolve(buildId)).conflict);
  });
}

test("only the pinned fixture may select a fully qualified immutable registry image", () => {
  for (const override of [
    { profile: "claude" }, { repo: "another/project" }, { ref: "0".repeat(40) },
    { bake: { ...bake, image: "fixture:latest" } }, { bake: { ...bake, namespace: "" } },
    { bake: { ...bake, handle: "caller-supplied" } }, { bake: { ...bake, revision: "main" } },
  ]) assert.throws(() => parseConfig({ recipes: { [recipe]: { ...spec, ...override } } }));
});

test("builders and consumers share capacity across scopes, excluding expired and stopped boxes", async () => {
  const { build, storage, finish } = fixture();
  const now = Date.now();
  const live = { expiresAt: new Date(now + 60000).toISOString() };
  const entries = [live, { ...live, stoppedAt: now }, { expiresAt: new Date(now).toISOString() }]
    .map((entry, index) => ({ id: "box-" + index, ...entry }));
  assert.equal(occupied(entries, now), 1);
  await storage.transaction(txn => txn.put("boxes", entries));
  const other = await changed({ namespace: "elsewhere" });
  assert.ok((await build()).build);
  assert.ok((await build(other)).error);
  await finish();
  assert.ok((await build(other)).build);
  await storage.transaction(txn => txn.put("bakes", Array.from({ length: 32 },
    (_, i) => ({ buildId: String(i), scope: "other", cleanedAt: now }))));
  assert.ok((await build()).error);
});

test("configuration drift and lease expiry stop launch without touching guest state", async () => {
  for (const fault of ["configuration", "lease"]) {
    const { build, calls, storage, alarm, finish, list } = fixture();
    await build();
    if (fault === "lease") {
      await storage.transaction(async txn => {
        const rows = await txn.get("bakes");
        rows[0].deadline = Date.now() - 1;
        await txn.put("bakes", rows);
      });
    }
    await alarm(fault === "configuration" ? defaultConfig : config);
    await finish();
    const [row] = await list();
    assert.equal(row.state, "failed");
    assert.equal(row.failure, fault);
    assert.ok(calls.every(c => c.operation === "stop"));
  }
});

const withLease = leaseSeconds => inputs(env, { ...config, leaseSeconds }, recipe);

test("failed capture prerequisites or canaries cannot displace the active build", async () => {
  for (const stage of ["builder", "a", "b", "restore"]) {
    const { build, release, resolve, select, finish, calls, faults, list } = fixture();
    const baseline = await release();
    const next = await withLease(600);
    faults.reject = stage;
    const { build: { buildId } } = await build(next);
    await finish();
    assert.equal((await list())[0].state, "failed");
    assert.equal((await list())[0].validation, false);
    assert.ok(!JSON.stringify(await list()).includes("unsafe workspace detail"));
    if (stage === "builder") assert.ok(!calls.some(c => c.id === buildId && c.operation === "capture"));
    assert.ok((await select(buildId, next)).error);
    assert.ok((await resolve(buildId)).conflict);
    assert.equal((await resolve()).binding.buildId, baseline);
  }
});

test("rollback rejects two delayed promotions and active retries retain their original binding", async () => {
  const { build, list, op, select, resolve, release, finish } = fixture();
  const a = await release();
  const pinned = (await resolve()).binding;
  const second = await withLease(600);
  const b = await release(second);
  assert.equal((await resolve()).binding.buildId, b);
  assert.deepEqual((await resolve(undefined, pinned)).binding, pinned);
  assert.ok((await resolve(b, pinned)).conflict);
  assert.ok((await resolve(a, { ...pinned, fingerprint: "0".repeat(64) })).conflict);
  assert.ok((await op("rollback", { buildId: b })).error);
  const sources = await Promise.all([withLease(900), withLease(1200)]);
  const pending = await Promise.all(sources.map(source => build(source)));
  assert.notEqual(pending[0].build.buildId, pending[1].build.buildId);
  const reverted = await op("rollback", { buildId: a });
  assert.equal(reverted.build.generation, 3);
  await finish();
  for (const [index, { build: { buildId } }] of pending.entries()) {
    assert.equal((await list()).find(row => row.buildId === buildId).state, "verified");
    assert.match((await select(buildId, sources[index])).error, /Stale/);
  }
  assert.equal((await resolve()).binding.buildId, a);
  assert.equal((await list()).find(row => row.buildId === b).previous, true);
});

test("a missing handle cannot be joined or used, even for an otherwise verified candidate", async () => {
  const { build, finish, resolve, storage, select } = fixture();
  const { build: { buildId } } = await build();
  await finish();
  await storage.transaction(txn => txn.put("snapshot:" + buildId, null));
  assert.ok((await resolve(buildId)).conflict);
  assert.ok((await select(buildId)).error);
  assert.notEqual((await build()).build.buildId, buildId);
});

test("tenant, artifact, runtime and expiry checks apply to explicit and implicit resolution", async () => {
  const { release, resolve, op, list, storage } = fixture();
  assert.deepEqual(resolveBuild(key => storage.get(key), undefined, undefined, undefined, Date.now()), {});
  assert.ok(resolveBuild(key => storage.get(key), undefined, "id", undefined, Date.now()).conflict);
  const id = await release();
  const [row] = await list();
  const other = await inputs({ ...env, PYLOT_USAGE_ACCOUNT: "foreign" }, config, recipe);
  assert.deepEqual(await list(other), []);
  for (const source of [
    other, await changed({ namespace: "different" }), await changed({ application: "other" }),
    await changed({ image: bake.image.replace(/a{64}$/, "f".repeat(64)) }),
    await changed({ revision: "0".repeat(40) }),
    await inputs({ ...env, PYLOT_RUNTIME_SHA256: "0".repeat(64) }, config, recipe),
    await inputs(env, { ...config, recipes: { [recipe]: { ...spec, instanceType: "standard-4" } } }, recipe),
  ]) {
    assert.ok((await resolve(id, undefined, source)).conflict);
    assert.ok((await resolve(undefined, undefined, source)).conflict);
    assert.equal((await op("build", { check: true }, source)).needed, true);
  }
  assert.ok((await resolve(id, undefined, input, row.expiresAt)).conflict);
  assert.equal((await resolve(undefined, undefined, input, row.expiresAt - 1)).binding.buildId, id);
  await storage.transaction(async txn => {
    const rows = await txn.get("bakes");
    rows[0].expiresAt = Date.now() + 3600000;
    await txn.put("bakes", rows);
  });
  assert.equal((await op("build", { check: true })).needed, true);
  assert.equal((await resolve()).binding.buildId, id);
});

test("cleanup preview protects active, previous and in-use builds", async () => {
  const { storage, release, list } = fixture();
  const oldest = await release();
  await release(await withLease(500));
  await release(await withLease(400));
  const previous = async () => (await list()).find(row => row.previous);
  assert.equal((await previous()).cleanupCandidate, false);
  const find = async () => (await list()).find(row => row.buildId === oldest);
  assert.equal((await find()).cleanupCandidate, true);
  BoxTable.open(storage).insert({ id: "pinning", buildId: oldest, expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.equal((await find()).pinned, true);
  assert.equal((await find()).cleanupCandidate, false);
});

test("manual refresh replaces a missing provider snapshot without losing the previous pointer", async () => {
  const { release, op, finish, select, resolve } = fixture();
  const original = await release();
  const refresh = () => op("build", { refresh: true, requestId: crypto.randomUUID() });
  const { build: { buildId } } = await refresh();
  assert.notEqual(buildId, original);
  assert.equal((await refresh()).build.buildId, buildId);
  assert.equal((await resolve()).binding.buildId, original);
  await finish();
  assert.equal((await select(buildId)).build.active, true);
  assert.equal((await op("rollback", { buildId: original })).build.active, true);
  assert.equal((await resolve()).binding.buildId, original);
});
