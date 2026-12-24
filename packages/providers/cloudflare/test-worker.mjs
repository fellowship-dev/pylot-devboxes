// The real Worker, registry and box objects over stand-in storage, for tests.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
  },
});
export const { default: worker, DevboxRegistry, PonyDevbox, runtimeBoot } = await import("./worker.mjs").finally(() => hooks.deregister());

export const access = "a".repeat(64), origin = "https://worker.example";
export const LEASE = 720000;
export const now = () => new Date().toISOString();

export function database(file = ":memory:") {
  const db = new DatabaseSync(file);
  return { exec: (query, ...args) => db.prepare(query).all(...args), get open() { return db.isOpen; }, close: () => db.close() };
}

// As in Cloudflare, stored values and SQL tables share one database. A callback
// that throws rolls both back, and one asynchronous transaction runs at a time.
export function registryStorage(file) {
  const sql = database(file);
  sql.exec("CREATE TABLE IF NOT EXISTS stand_in_kv (key TEXT PRIMARY KEY, value TEXT)");
  const get = key => {
    const [row] = sql.exec("SELECT value FROM stand_in_kv WHERE key=?", key);
    return row && JSON.parse(row.value);
  };
  const put = (key, value) => { sql.exec("INSERT OR REPLACE INTO stand_in_kv VALUES (?,?)", key, JSON.stringify(value)); };
  const begin = () => sql.exec("SAVEPOINT stand_in");
  const commit = () => sql.exec("RELEASE stand_in");
  const rollback = () => { if (sql.open) { sql.exec("ROLLBACK TO stand_in"); commit(); } };
  let tail = Promise.resolve();
  return {
    sql, kv: { get, put }, get: async key => get(key), put: async (key, value) => put(key, value),
    setAlarm() {}, deleteAlarm() {},
    transactionSync(fn) {
      begin();
      try {
        const result = fn();
        commit();
        return result;
      } catch (error) {
        rollback();
        throw error;
      }
    },
    transaction(fn) {
      const run = tail.then(async () => {
        begin();
        try {
          const result = await fn(this);
          commit();
          return result;
        } catch (error) {
          rollback();
          throw error;
        }
      });
      tail = run.catch(() => {});
      return run;
    },
  };
}

// A real registry and real box objects. The container stub reports `running`
// and answers the runtime status check with `phase`.
export function fixture(t, storage = registryStorage()) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00.000Z") });
  const store = () => {
    const data = new Map();
    return { data, get: async key => structuredClone(data.get(key)),
      put: async (key, value) => { data.set(key, structuredClone(value)); },
      delete: async key => data.delete(key), setAlarm() {}, deleteAlarm() {}, transaction(fn) { return fn(this); } };
  };
  const objects = new Map();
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
  let registry;
  // A new registry object over the same or reopened storage.
  const restart = (kept = storage) => {
    registry = new DevboxRegistry();
    registry.env = env;
    registry.ctx = { storage: kept };
    return registry;
  };
  restart();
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
    env, registry, restart, call, up, send, box: id => env.PONY.getByName(id), container: id => env.PONY.getByName(id).ctx.container,
    tick: ms => t.mock.timers.tick(ms),
    down: async id => assert.equal((await call("down", { id })).running, false),
    status: async id => (await call("status?id=" + id)).devbox,
    ls: async (all = true) => (await call("status" + (all ? "?all=1" : ""))).devboxes,
    row: async id => (await registry.list()).find(item => item.id === id),
  };
}

