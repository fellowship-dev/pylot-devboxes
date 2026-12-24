import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudflareProvider } from "./provider.mjs";
import { defaultConfig } from "./recipes.mjs";
import { LEASE, access, fixture, now, origin, registryStorage } from "./test-worker.mjs";

const DAY = 86400000;
const ids = rows => rows.map(row => row.id);

// The list an earlier Worker stored, newest first. Box 0 is still live.
const earlier = count => Array.from({ length: count }, (_, i) => {
  const created = Date.now() - i * 60000;
  return { id: crypto.randomUUID(), recipe: "runtime-probe", operator: "default", label: "box-" + i,
    createdAt: new Date(created).toISOString(), expiresAt: new Date(created + LEASE).toISOString(),
    ...(i ? { readyAt: new Date(created + 20000).toISOString(), stoppedAt: new Date(created + 40000).toISOString(),
      endReason: "operator_stop" } : {}) };
});

test("after 250 boxes, ls --all still returns the first one", async t => {
  const { registry, up, down, tick, send } = fixture(t);
  t.mock.method(globalThis, "fetch", send);
  const started = [];
  for (let i = 0; i < 250; i++) {
    started.unshift(await up());
    tick(20000);
    await down(started[0]);
  }
  const provider = new CloudflareProvider({ origin, access });
  const read = t.mock.method(registry, "list");
  const listed = await provider.list({ all: true });
  assert.deepEqual(ids(listed), started);
  assert.deepEqual([listed.at(-1).createdAt, listed.at(-1).stoppedAt, listed.at(-1).endReason],
    ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:20.000Z", "operator_stop"]);
  assert.deepEqual(await provider.list(), []);
  // Without --all the registry does not even read the stopped ones.
  assert.deepEqual(await Promise.all(read.mock.calls.map(async call => (await call.result).length)), [250, 0]);
});

test("the earlier list moves on first use, once, and stays for a rollback", async t => {
  const storage = registryStorage();
  const { call, restart, up, down } = fixture(t, storage);
  const old = earlier(230);
  storage.kv.put("boxes", old);
  let registry = restart();
  assert.deepEqual(await registry.list(), old);
  const id = await up();
  await down(id);
  // A stop recorded late does not move the box up the list.
  await registry.stop(old[0].id, "lease_expired");
  // Another object sees the changes since the move, not the earlier list again.
  registry = restart();
  const moved = await registry.list();
  assert.deepEqual(ids(moved), [id, ...ids(old)]);
  assert.deepEqual(moved[1], { ...old[0], stoppedAt: now(), endReason: "lease_expired" });
  assert.deepEqual(moved.slice(2), old.slice(1));
  assert.deepEqual(storage.kv.get("boxes"), old);
  assert.equal((await call("status?id=" + old[229].id)).devbox.label, "box-229");
});

test("a restart in the middle of the move leaves nothing half moved", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pylot-boxes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "registry.db");
  const storage = registryStorage(file);
  const { restart } = fixture(t, storage);
  const old = earlier(200);
  storage.kv.put("boxes", old);
  const { exec } = storage.sql;
  let inserts = 0;
  storage.sql.exec = (query, ...values) => {
    if (query.startsWith("INSERT INTO boxes(") && ++inserts === 100) {
      storage.sql.close();
      throw new Error("object restarted");
    }
    return exec(query, ...values);
  };
  await assert.rejects(restart().list(), /object restarted/);
  const reopened = registryStorage(file);
  t.after(() => reopened.sql.close());
  assert.deepEqual(reopened.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'boxes%'"), []);
  assert.deepEqual(await restart(reopened).list(), old);
  assert.deepEqual(reopened.kv.get("boxes"), old);
});

test("a first launch that fails keeps the moved boxes and the registry usable", async t => {
  const storage = registryStorage();
  const { call, restart, up } = fixture(t, storage);
  const old = earlier(3);
  storage.kv.put("boxes", old);
  const registry = restart();
  const { get } = storage;
  storage.get = async () => { storage.get = get; throw new Error("storage unavailable"); };
  await assert.rejects(call("up", { id: crypto.randomUUID(), recipe: "runtime-probe" }), /storage unavailable/);
  const id = await up();
  assert.deepEqual(ids(await registry.list()), [id, ...ids(old)]);
});

test("a box is dropped 90 days after it stopped, and a live box never", async t => {
  const { registry, up, down, tick, ls } = fixture(t);
  const stopped = await up();
  tick(60000);
  await down(stopped);
  // A lease no recipe allows: started before the retention, and still live.
  const { row: live } = await registry.claim(crypto.randomUUID(), "runtime-probe", 4, 200 * DAY / 1000);
  // Its stop was never recorded, so its lease end counts.
  const { row: silent } = await registry.claim(crypto.randomUUID(), "runtime-probe", 4, 60);
  tick(90 * DAY);
  const second = await up();
  assert.deepEqual(ids(await registry.list()), [second, silent.id, live.id, stopped]);
  tick(1);
  await down(second);
  const third = await up();
  assert.deepEqual(ids(await registry.list()), [third, second, silent.id, live.id]);
  tick(60000);
  const fourth = await up();
  assert.deepEqual(ids(await registry.list()), [fourth, third, second, live.id]);
  tick(60 * DAY);
  await up();
  assert.ok(ids(await ls(false)).includes(live.id));
});

test("moved and new boxes share the unchanged concurrency limit", async t => {
  const storage = registryStorage();
  const { call, restart, up, tick } = fixture(t, storage);
  const old = earlier(230);
  storage.kv.put("boxes", old);
  const registry = restart();
  const another = () => call("up", { id: crypto.randomUUID(), recipe: "runtime-probe" });
  for (let i = 1; i < defaultConfig.maxConcurrent; i++) await up();
  const refused = { http: 409, error: "The configured concurrent devbox limit has been reached" };
  assert.deepEqual(await another(), refused);
  await registry.stop(old[0].id, "operator_stop");
  await up();
  assert.deepEqual(await another(), refused);
  // An expired lease frees its slot even when no stop was recorded.
  tick(LEASE);
  await up();
});
