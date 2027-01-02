// The Worker's bindings over stand-in storage, for tests: SQLite for D1, a Map
// for KV and for the gate's object, and a counter for the rate limiter.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { Gate } from "./worker.mjs";

// Workers have this; Node has it only outside Web Crypto. Both throw when the sizes differ.
crypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

const schema = readFileSync(new URL("schema.sql", import.meta.url), "utf8");

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const statement = (sql, values = []) => {
    const run = () => {
      const before = db.prepare("SELECT total_changes() AS n").get().n;
      const results = db.prepare(sql).all(...values).map(row => ({ ...row }));
      return { success: true, results, meta: { changes: db.prepare("SELECT total_changes() AS n").get().n - before } };
    };
    return { sql, values, execute: run, bind: (...next) => statement(sql, next), run: async () => run(), all: async () => run(), first: async () => run().results[0] ?? null };
  };
  return {
    prepare: sql => statement(sql),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map(s => s.execute());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    query: (sql, ...values) => db.prepare(sql).all(...values).map(row => ({ ...row })),
  };
}

function kv() {
  const entries = new Map();
  const live = () => [...entries].filter(([, entry]) => entry.expiration > Date.now() / 1000).sort();
  return {
    entries, failing: false,
    async put(name, value, { expiration, metadata }) {
      if (this.failing) throw new Error("KV is down");
      entries.set(name, { value, metadata, expiration });
    },
    async delete(name) { entries.delete(name); },
    // Pages of two, so that every listing in a test also exercises the cursor.
    async list({ prefix, cursor = "0" }) {
      if (this.failing) throw new Error("KV is down");
      const keys = live().filter(([name]) => name.startsWith(prefix)).map(([name, { expiration, metadata }]) => ({ name, expiration, metadata }));
      const end = Number(cursor) + 2;
      return { keys: keys.slice(Number(cursor), end), list_complete: end >= keys.length, cursor: String(end) };
    },
  };
}

function gates() {
  const objects = new Map(), stored = new Map();
  const create = () => {
    return new Gate({ storage: { kv: { get: key => stored.get(key), put: (key, value) => { stored.set(key, structuredClone(value)); }, delete: key => stored.delete(key) } } });
  };
  return {
    failing: false, stored,
    idFromName: name => name,
    get(id) {
      if (!objects.has(id)) objects.set(id, create());
      return { fetch: async (url, init) => {
        if (this.failing) throw new Error("The object is down");
        return objects.get(id).fetch(new Request(url, init));
      } };
    },
  };
}

function limiter() {
  return { limit: async function ({ key }) { this.keys.push(key); return { success: this.keys.filter(k => k === key).length <= this.max }; }, keys: [], max: Infinity };
}

export const READOUT_TOKEN = "r".repeat(64), ADMIN_TOKEN = "a".repeat(64);
export const makeEnv = () => ({ DB: d1(), DELETED: kv(), GATE: gates(), LIMIT_ROUTE: limiter(), LIMIT_ID: limiter(), READOUT_TOKEN, ADMIN_TOKEN });

export const ORIGIN = "https://counts.example";
export const call = (env, path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env);
export const post = (env, path, body, headers = {}) => call(env, path, {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
export const admin = (env, path, body = {}) => post(env, path, body, { authorization: "Bearer " + ADMIN_TOKEN });
export const readout = async (env, cohort = "unlabelled") =>
  (await call(env, "/v1/readout?cohort=" + cohort, { headers: { authorization: "Bearer " + READOUT_TOKEN } })).json();
export const runSchedule = env => worker.scheduled({}, env);
