import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, mock, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ADMIN_TOKEN, ORIGIN, READOUT_TOKEN, admin, call, makeEnv, post, readout, runSchedule } from "./test-env.mjs";
import { BOOLEANS, ENUMS } from "./payload.mjs";
import worker from "./worker.mjs";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const DAY = 86_400_000;
const START = Date.parse("2027-03-03T12:00:00Z"); // a Wednesday
let env;
beforeEach(() => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: START });
  env = makeEnv();
});
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = n => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const secret = n => createHash("sha256").update("test secret " + n).digest("hex");
const idOf = n => createHash("sha256").update("pylot-counts-id:" + secret(n)).digest("hex").slice(0, 32);
const USEFUL = ["useful_command", "useful_turn", "artifact"];
// Like the client, a report of a useful result also says that a devbox was ready.
const body = (n = 1, changes = {}) => ({
  v: 3, id: idOf(n), day: today(), start: "enrollment", install: "new_profile",
  route: "cloudflare", surface: "cli", create_attempted: true, ready: USEFUL.some(key => changes[key]), useful_command: false,
  useful_turn: false, artifact: false, cleanup: false, fail_stage: "none", mcp_ops: "0", ttfu: "none", ...changes,
});
const send = async (...args) => (await post(env, "/v1/day", body(...args))).status;
const rows = () => env.DB.query("SELECT * FROM days ORDER BY id, day");
/** What a database restore does: every table goes back to an earlier `snapshot()`. */
const TABLES = ["days", "deleted", "labels", "counters"];
const snapshot = () => TABLES.map(table => env.DB.query("SELECT * FROM " + table));
const restore = saved => TABLES.forEach((table, i) => {
  env.DB.query("DELETE FROM " + table);
  for (const row of saved[i]) env.DB.query(`INSERT INTO ${table} VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
});
const setGate = open => admin(env, "/v1/admin/gate", { open });
const readoutStatus = async () => (await call(env, "/v1/readout?cohort=all", { headers: { authorization: "Bearer " + READOUT_TOKEN } })).status;
/** Sends a report `n` days before START, as that day's client would. */
const sendAgo = async (ago, n, changes) => {
  const now = Date.now();
  mock.timers.setTime(now - ago * DAY);
  assert.equal(await send(n, changes), 204);
  mock.timers.setTime(now);
};

test("a valid report is stored without anything from the request around it", async () => {
  const response = await post(env, "/v1/day", body(), { "user-agent": "canary-agent", "cf-connecting-ip": "203.0.113.9", "x-canary": "canary-header" });
  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.deepEqual(rows(), [{
    id: idOf(1), day: "2027-03-03", start: "enrollment", install: "new_profile", route: 1, surface: 1,
    create_attempted: 1, ready: 0, useful_command: 0, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 0, ttfu: 0, first_useful: null,
  }]);
  const everything = JSON.stringify([rows(), ...["deleted", "labels", "counters"].map(t => env.DB.query("SELECT * FROM " + t)), [...env.DELETED.entries]]);
  assert.doesNotMatch(everything, /canary|203\.0\.113/);
  assert.deepEqual([...env.LIMIT_ROUTE.keys, ...env.LIMIT_ID.keys], ["day", idOf(1)]);
});

test("the source reads only the headers it documents and never logs", () => {
  const source = ["worker.mjs", "store.mjs", "payload.mjs", "gate.mjs"].map(read).join("\n");
  const headers = [...source.matchAll(/headers\.(?:get|has)\("([^"]+)"\)/g)].map(match => match[1]);
  assert.deepEqual([...new Set(headers)].sort(), ["authorization", "content-length", "content-type", "cookie"]);
  assert.equal(source.match(/\.headers\b/g).length, headers.length);
  assert.doesNotMatch(source, /console\.|request\.cf|waitUntil/);
});

test("anything outside the schema is refused and stored nowhere", async () => {
  const without = key => { const { [key]: _, ...rest } = body(); return rest; };
  const cases = {
    "extra key": body(1, { note: "free text" }),
    "every key in turn missing": null,
    "old schema": body(1, { v: 2 }), "schema as text": body(1, { v: "3" }),
    "short id": body(1, { id: "abc" }), "uppercase id": body(1, { id: idOf(1).toUpperCase() }), "id in a list": body(1, { id: [idOf(1)] }),
    "id with a newline": body(1, { id: idOf(1) + "\n" }),
    "wrong route": body(1, { route: "gcp" }), "wrong surface": body(1, { surface: "web" }), "wrong stage": body(1, { fail_stage: "disk full at /home/x" }),
    "wrong start": body(1, { start: "upgrade" }), "wrong install": body(1, { install: "ci" }),
    "count instead of bucket": body(1, { mcp_ops: 3 }), "unknown bucket": body(1, { mcp_ops: "3" }), "wrong time bucket": body(1, { ttfu: "le3m" }),
    "inherited property name": body(1, { route: "constructor" }),
    "number for a boolean": body(1, { ready: 1 }), "null boolean": body(1, { ready: null }),
    "client version": body(1, { cli: "2.27" }), "old install value": body(1, { install: "new_install" }),
    "day before yesterday": body(1, { day: daysAgo(2) }), "tomorrow": body(1, { day: daysAgo(-1) }), "time of day": body(1, { day: today() + "T12:00" }), "not a day": body(1, { day: "2027-13-40" }),
    "a list": [body()], "null": "null", "text": '"x"', "broken JSON": "{", "empty": "", "padding": JSON.stringify(body()) + " ".repeat(1024),
    "invalid UTF-8": new Uint8Array([0x7b, 0xff, 0x7d]),
  };
  delete cases["every key in turn missing"];
  for (const key of Object.keys(body())) cases["missing " + key] = without(key);
  for (const [name, value] of Object.entries(cases)) {
    const sent = value instanceof Uint8Array
      ? await call(env, "/v1/day", { method: "POST", headers: { "content-type": "application/json" }, body: value })
      : await post(env, "/v1/day", value);
    assert.equal(sent.status, 400, name);
    assert.equal(await sent.text(), '{"error":"invalid"}', name);
  }
  for (const type of ["text/plain", "application/json; charset=utf-8", ""]) {
    assert.equal((await post(env, "/v1/day", body(), { "content-type": type })).status, 400, type);
  }
  for (const extra of [{ cookie: "a=b" }, { authorization: "Bearer x" }]) {
    assert.equal((await post(env, "/v1/day", body(), extra)).status, 400);
  }
  assert.equal((await post(env, "/v1/day?x=1", body())).status, 400);
  assert.equal((await post(env, "/v1/day?", body())).status, 400);
  assert.deepEqual(rows(), []);
  assert.deepEqual(env.DB.query("SELECT * FROM counters"), []);
});

test("a report that contradicts itself is refused and stored nowhere", async () => {
  const contradictions = [
    ...USEFUL.map(key => ({ [key]: true, ready: false })),
    { useful_command: true, useful_turn: true, artifact: true, ready: false, ttfu: "le5m" },
    { ttfu: "le2m" }, { ttfu: "gt1d", ready: true }, { ttfu: "le1h", ready: true, cleanup: true, mcp_ops: "1" },
  ];
  const refused = async () => {
    for (const changes of contradictions) {
      const response = await post(env, "/v1/day", body(1, changes));
      assert.deepEqual([response.status, await response.text()], [400, '{"error":"invalid"}'], JSON.stringify(changes));
    }
  };
  await refused();
  assert.deepEqual([rows(), env.DB.query("SELECT * FROM counters"), env.LIMIT_ID.keys], [[], [], []]);
  // Nor does a day that already says the missing part excuse it: the client always sends the whole day.
  await send(1, { useful_turn: true, ttfu: "le5m" });
  const before = snapshot();
  await refused();
  assert.deepEqual(snapshot(), before);
});

test("every kind of day that Pylot can report is accepted", async () => {
  const days = [
    { create_attempted: true }, { create_attempted: true, ready: true }, { create_attempted: false, fail_stage: "setup", route: "unknown" },
    { create_attempted: false, ready: true }, // a box of an earlier day, or one that was resumed
    { create_attempted: false, cleanup: true }, { create_attempted: false, surface: "mcp", mcp_ops: "1" },
    ...USEFUL.flatMap(key => ["none", "le2m", "gt1d"].map(ttfu => ({ [key]: true, ready: true, ttfu }))), // with a time only the first time
    ...USEFUL.map(key => ({ [key]: true, ready: true, create_attempted: false, route: "local", surface: "mcp", mcp_ops: "1", fail_stage: "boot" })),
  ];
  for (const [n, changes] of days.entries()) assert.equal(await send(n, changes), 204, JSON.stringify(changes));
  assert.equal(rows().length, days.length);
});

test("a body is refused by size before it is parsed or read to its end", async () => {
  let pulled = 0;
  const endless = new ReadableStream({ pull(controller) { pulled++; controller.enqueue(new Uint8Array(512).fill(32)); } });
  const response = await call(env, "/v1/day", { method: "POST", headers: { "content-type": "application/json" }, body: endless, duplex: "half" });
  assert.equal(response.status, 400);
  assert.ok(pulled < 8, `read ${pulled} chunks`);
  const parse = mock.method(JSON, "parse");
  assert.equal((await post(env, "/v1/day", "[" + "0,".repeat(600) + "0]")).status, 400);
  assert.equal(parse.mock.callCount(), 0);
  parse.mock.restore();
  const padded = JSON.stringify(body()); // exactly at the limit is accepted
  assert.equal((await post(env, "/v1/day", padded + " ".repeat(1024 - padded.length))).status, 204);
});

test("other paths and methods get fixed answers that repeat nothing back", async () => {
  for (const path of ["/", "/v1", "/v1/day/", "/v1/day/secret-path", "/V1/day", "/constructor", "/v1/admin", "/favicon.ico?secret-path"]) {
    const response = await call(env, path);
    assert.equal(response.status, 404, path);
    assert.equal(await response.text(), '{"error":"not found"}');
  }
  for (const [method, path] of [["GET", "/v1/day"], ["PUT", "/v1/day"], ["OPTIONS", "/v1/day"], ["GET", "/v1/delete"], ["POST", "/v1/readout"], ["GET", "/v1/admin/purge"]]) {
    const response = await call(env, path, { method });
    assert.equal(response.status, 405, method + path);
    assert.equal(await response.text(), '{"error":"method not allowed"}');
  }
  assert.equal((await call(env, "/v1/day", { method: "HEAD" })).status, 405);
});

test("yesterday's report is accepted and the day before's is not", async () => {
  assert.equal(await send(1, { day: daysAgo(1) }), 204);
  assert.equal(await send(1, { day: daysAgo(2) }), 400);
  assert.deepEqual(rows().map(row => row.day), [daysAgo(1)]);
});

test("the same report again changes nothing", async () => {
  await send(1, { ready: true, mcp_ops: "2_5" });
  const before = rows();
  assert.equal(await send(1, { ready: true, mcp_ops: "2_5" }), 204);
  assert.deepEqual(rows(), before);
});

test("a later report only adds to the day", async () => {
  await send(1, { ready: true, useful_turn: true, mcp_ops: "6_20", ttfu: "le5m", route: "cloudflare", surface: "cli", fail_stage: "boot" });
  // An older state that arrives late removes nothing, except that the failure stage is the last one sent.
  await send(1, { create_attempted: false, mcp_ops: "1", ttfu: "none", route: "unknown", surface: "cli", fail_stage: "command", start: "reset", install: "unknown" });
  let [row] = rows();
  assert.deepEqual([row.create_attempted, row.ready, row.useful_turn, row.mcp_ops, row.ttfu, row.route, row.surface], [1, 1, 1, 3, 2, 1, 1]);
  assert.deepEqual([row.fail_stage, row.start, row.install], ["command", "enrollment", "new_profile"]);
  await send(1, { route: "aws", surface: "mcp", fail_stage: "none", mcp_ops: "21_plus", artifact: true, ttfu: "gt1d" });
  const { route, surface, fail_stage, mcp, ttfu } = await readout(env);
  assert.deepEqual([route.mixed, surface.both, fail_stage.none, mcp.ops_buckets["21_plus"], ttfu.gt1d], [1, 1, 1, 1, 1]);
  assert.equal(rows().length, 1);
});

test("an identifier is the hash of its secret's 64 characters, not of the bytes they spell", async () => {
  const known = "0".repeat(64), id = "14d12777b4be4f1fd3ebb85d958ba3e3";
  await send(1, { id });
  assert.equal((await post(env, "/v1/delete", { secret: known })).status, 204);
  assert.deepEqual(rows(), []);
});

test("a deletion removes every row, and the identifier is refused afterwards", async () => {
  await sendAgo(1, 1); await send(1); await send(2);
  await admin(env, "/v1/admin/label", { id: idOf(1), label: "synthetic" });
  const response = await post(env, "/v1/delete", { secret: secret(1) });
  assert.equal(response.status, 204);
  assert.deepEqual(rows().map(row => row.id), [idOf(2)]);
  assert.deepEqual(env.DB.query("SELECT id FROM labels"), []);
  assert.deepEqual([...env.DELETED.entries.keys()], ["deleted:" + idOf(1)]);
  const refused = await post(env, "/v1/day", body(1));
  assert.equal(refused.status, 410);
  assert.equal(await refused.text(), '{"error":"deleted"}');
  assert.equal(await send(2), 204);
  assert.deepEqual(rows().map(row => row.id), [idOf(2)]);
  assert.doesNotMatch(JSON.stringify([...env.DELETED.entries, env.DB.query("SELECT * FROM deleted")]), new RegExp(secret(1)));
});

test("a deletion answers the same without rows, and refuses anything but a secret", async () => {
  assert.equal((await post(env, "/v1/delete", { secret: secret(9) })).status, 204);
  assert.equal(await send(9), 410);
  assert.equal((await post(env, "/v1/delete", { secret: secret(9) })).status, 204);
  await send(1);
  for (const bad of [{ id: idOf(1) }, { secret: idOf(1) }, { secret: secret(1), id: idOf(1) }, { secret: [secret(1)] }, {}, "x"]) {
    assert.equal((await post(env, "/v1/delete", bad)).status, 400);
  }
  assert.equal((await post(env, "/v1/delete?x", { secret: secret(1) })).status, 400);
  assert.equal(rows().length, 1);
});

test("a deletion that cannot be kept outside the database is not reported as done", async () => {
  await send(1);
  env.DELETED.failing = true;
  const response = await post(env, "/v1/delete", { secret: secret(1) });
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"error":"unavailable"}');
  env.DELETED.failing = false;
  assert.equal((await post(env, "/v1/delete", { secret: secret(1) })).status, 204);
  assert.deepEqual(rows(), []);
});

test("reapplying deletions after a restore removes the rows it brought back", async () => {
  for (const n of [1, 2, 3, 4]) await send(n);
  await admin(env, "/v1/admin/label", { id: idOf(4), label: "internal" });
  const restored = rows(), saved = snapshot();
  await admin(env, "/v1/admin/label", { id: idOf(4), label: "synthetic" });
  for (const n of [1, 2, 3]) await post(env, "/v1/delete", { secret: secret(n) });
  restore(saved);
  const response = await admin(env, "/v1/admin/reapply-deletions");
  assert.deepEqual(await response.json(), { deletions: 3, labels: 1 });
  assert.deepEqual(rows(), restored.filter(row => row.id === idOf(4)));
  for (const n of [1, 2, 3]) assert.equal(await send(n), 410);
  assert.equal((await readout(env)).installs.observed, 0); // the label came back too
  assert.equal((await readout(env, "synthetic")).installs.observed, 1);
});

test("while the gate is closed, no report, deletion or readout is answered", async () => {
  await send(1, { useful_command: true });
  const before = snapshot();
  const closed = await setGate(false);
  assert.deepEqual([closed.status, await closed.json()], [200, { open: false, changes: 1 }]);
  const refused = [
    await post(env, "/v1/day", body(1, { ready: true })), await post(env, "/v1/day", body(2)),
    await post(env, "/v1/delete", { secret: secret(1) }),
    await call(env, "/v1/readout?cohort=all", { headers: { authorization: "Bearer " + READOUT_TOKEN } }),
  ];
  for (const response of refused) {
    // Not 410: that would make a client forget a person's consent.
    assert.deepEqual([response.status, await response.text()], [503, '{"error":"unavailable"}']);
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(env.DELETED.entries.size, 0);
  assert.equal((await admin(env, "/v1/admin/reapply-deletions")).status, 200); // the operator's repair still works
  assert.deepEqual(await (await admin(env, "/v1/admin/gate")).json(), { open: false, changes: 1 });
  await setGate(true);
  assert.deepEqual([await send(2), await readoutStatus()], [204, 200]);
  assert.equal((await post(env, "/v1/delete", { secret: secret(1) })).status, 204);
});

test("a deletion that KV lists late is never counted, because the gate stays closed until it is back", async () => {
  await send(1); await send(2);
  const saved = snapshot();
  await post(env, "/v1/delete", { secret: secret(1) });
  const [marker] = env.DB.query("SELECT * FROM deleted"); // what the operator copies before the restore
  await setGate(false);
  const list = env.DELETED.list;
  env.DELETED.list = async () => ({ keys: [], list_complete: true }); // the deletion is too recent for KV's list
  restore(saved);
  await admin(env, "/v1/admin/reapply-deletions");
  assert.deepEqual(rows().map(row => row.id).sort(), [idOf(1), idOf(2)].sort()); // the hazard is real
  assert.deepEqual([await readoutStatus(), await send(1)], [503, 503]);
  env.DB.query("INSERT INTO deleted VALUES (?, ?)", marker.id, marker.until);
  env.DB.query("DELETE FROM days WHERE id = ?", marker.id);
  await setGate(true);
  assert.equal((await readout(env, "all")).installs.observed, 1);
  assert.equal(await send(1), 410);
  env.DELETED.list = list;
});

test("an answer that was under way when the gate closed is not given, even if it is open again", async () => {
  await send(1);
  for (const reopen of [false, true]) {
    await setGate(true);
    const list = env.DELETED.list;
    env.DELETED.list = async function (...args) {
      env.DELETED.list = list;
      await setGate(false);
      if (reopen) await setGate(true);
      return list.apply(this, args);
    };
    assert.equal(await readoutStatus(), 503, `reopened: ${reopen}`);
  }
});

const gateAnswer = async change => { const r = await admin(env, "/v1/admin/gate", change); return r.status === 200 ? r.json() : r.status; };
/** What the operator does before a restore: waits for earlier work to end, and then copies. */
const copyAll = generation => { mock.timers.setTime(Date.now() + 60_000); return gateAnswer({ copy: "complete", generation }); };

test("a restore holds the gate: nobody else can open it, close it or start another restore", async () => {
  await send(1);
  const held = { open: false, changes: 1, hold: { for: "restore", ready: false, since: START / 1000, since_ms: START } };
  assert.deepEqual(await gateAnswer({ hold: "restore" }), held);
  const refused = [
    { open: true }, { open: false }, { hold: "restore" }, { hold: "migration" }, // another operator
    { open: true, generation: 0 }, { ready: true, generation: 0 }, { hold: "restore", generation: 0 }, // one from before
    { open: true, generation: 1 }, // the owner, before the database confirmed the restore
    { hold: "restore", generation: 1 }, // nothing says that the restore is over or abandoned
  ];
  for (const change of refused) assert.equal(await gateAnswer(change), 409, JSON.stringify(change));
  assert.deepEqual(await gateAnswer({}), held);
  assert.deepEqual([await send(1), await readoutStatus()], [503, 503]);

  assert.equal((await copyAll(1)).hold.copied, 0);
  assert.deepEqual(await gateAnswer({ ready: true, generation: 1 }), { ...held, hold: { ...held.hold, ready: true, copied: 0, copy_complete: true } });
  for (const change of refused.slice(0, 7)) assert.equal(await gateAnswer(change), 409, JSON.stringify(change));
  assert.deepEqual([await send(1), await readoutStatus()], [503, 503]);
  assert.deepEqual(await gateAnswer({ open: true, generation: 1 }), { open: true, changes: 2 });
  assert.deepEqual([await send(1), await readoutStatus()], [204, 200]);
});

test("of several restores that start at once, exactly one gets the gate", async () => {
  const answers = await Promise.all(Array.from({ length: 5 }, () => gateAnswer({ hold: "restore" })));
  assert.deepEqual(answers.map(a => a.changes ?? a).sort(), [1, 409, 409, 409, 409]);
});

test("whoever looked at the gate before a restore cannot open it during or after", async () => {
  const { changes: seen } = await gateAnswer({ open: false }); // an operator begins to verify
  const { changes: generation } = await gateAnswer({ hold: "restore" });
  assert.equal(await gateAnswer({ open: true, generation: seen }), 409);
  await copyAll(generation);
  await gateAnswer({ ready: true, generation });
  assert.equal(await gateAnswer({ open: true, generation: seen }), 409);
  await gateAnswer({ open: true, generation });
  const { changes: closed } = await gateAnswer({ open: false });
  for (const stale of [seen, generation]) assert.equal(await gateAnswer({ open: true, generation: stale }), 409);
  assert.deepEqual(await gateAnswer({ open: true, generation: closed }), { open: true, changes: closed + 1 });
  // And without a restore, closing and opening need no number.
  assert.deepEqual([await gateAnswer({ open: false }), await gateAnswer({ open: true })].map(s => s.open), [false, true]);
});

test("an abandoned restore can be taken over by its number after ten minutes, by one operator", async () => {
  assert.equal(await gateAnswer({ hold: "restore", generation: 0 }), 409); // nothing to take over
  assert.deepEqual(await gateAnswer({}), { open: true, changes: 0 });
  await gateAnswer({ hold: "restore" });
  await copyAll(1);
  mock.timers.setTime(START + 599_000);
  assert.equal(await gateAnswer({ hold: "restore", generation: 1 }), 409);
  mock.timers.setTime(START + 600_000);
  assert.equal(await gateAnswer({ hold: "restore" }), 409); // not without the number
  assert.equal(await gateAnswer({ open: true, generation: 1 }), 409); // and time alone opens nothing
  const taken = { open: false, changes: 2, hold: { for: "restore", ready: false, since: START / 1000 + 600, since_ms: START + 600_000, copied: 0, copy_complete: true } };
  assert.deepEqual(await gateAnswer({ hold: "restore", generation: 1 }), taken);
  assert.equal(await gateAnswer({ hold: "restore", generation: 1 }), 409);
  for (const change of [{ ready: true, generation: 1 }, { open: true, generation: 1 }, { open: true, generation: 2 }]) {
    assert.equal(await gateAnswer(change), 409, JSON.stringify(change)); // the first owner is out; the new one is not done
  }
  await gateAnswer({ ready: true, generation: 2 });
  assert.deepEqual(await gateAnswer({ hold: "restore", generation: 2 }), { ...taken, changes: 3 }); // confirmed: no wait
});

/** Everything in the copy, read page by page as the operator does, or the status of a refusal. */
const copyOf = async generation => {
  const found = {};
  for (let after = null, page = 0; ; page++) {
    assert.ok(page < 100, "the copy has no end");
    const r = await admin(env, "/v1/admin/gate/copy", { generation, ...(after ? { after } : {}) });
    if (r.status !== 200) return r.status;
    const answer = await r.json();
    Object.assign(found, answer.records);
    if (!(after = answer.after)) return found;
  }
};

const forward = { sending: true, ready: true, open: true };
const refuses = async (generation, changes = Object.keys(forward)) => {
  for (const key of changes) assert.equal(await gateAnswer({ [key]: true, generation }), 409, key);
};

test("no restore is sent, and no restore's gate opens, without the deletion records from before it", async () => {
  await gateAnswer({ hold: "restore" });
  const closed = async () => { assert.equal(await copyOf(1), 409); await refuses(1); };
  await closed();
  mock.timers.setTime(START + 60_000);
  for (const copy of [true, "complete"]) {
    env.DELETED.failing = true; // the records cannot all be listed, so there is no copy
    assert.equal(await gateAnswer({ copy, generation: 1 }), 503);
    env.DELETED.failing = false;
    env.DB.query("INSERT INTO deleted VALUES ('a', '2027-04-10')"); // nor with one whose end is not known
    assert.equal(await gateAnswer({ copy, generation: 1 }), 503);
    env.DB.query("DELETE FROM deleted");
  }
  await closed();
  mock.timers.setTime(START + 600_000);
  await gateAnswer({ hold: "restore", generation: 1 }); // a take-over makes none either
  await refuses(2);
  assert.equal(await gateAnswer({ copy: true, generation: 1 }), 409);
  assert.equal((await copyAll(2)).hold.copied, 0);
  for (const change of Object.keys(forward)) assert.notEqual(await gateAnswer({ [change]: true, generation: 2 }), 409, change);
});

test("a copy made before the wait for earlier work is not enough, whoever holds the gate", async () => {
  await send(1); await send(2);
  const saved = snapshot(), until = START / 1000 + 40 * 86_400;
  await post(env, "/v1/delete", { secret: secret(1) });
  await gateAnswer({ hold: "restore" });
  assert.deepEqual((await gateAnswer({ copy: true, generation: 1 })).hold, { for: "restore", ready: false, since: START / 1000, since_ms: START, copied: 1 });
  await refuses(1);
  mock.timers.setTime(START + 59_999);
  assert.equal(await gateAnswer({ copy: "complete", generation: 1 }), 409); // the object itself knows that it is too early
  // A deletion that had passed the gate is written now. KV does not list it yet, and the first operator is never seen again.
  env.DB.query("DELETE FROM days WHERE id = ?", idOf(2));
  env.DB.query("INSERT INTO deleted VALUES (?, ?)", idOf(2), until);
  mock.timers.setTime(START + 600_000);
  const taken = (await gateAnswer({ hold: "restore", generation: 1 })).hold;
  assert.deepEqual([taken.copied, "copy_complete" in taken], [1, false]);
  await refuses(2);
  assert.equal(await gateAnswer({ copy: "complete", generation: 2 }), 409); // the next operator waits too
  assert.deepEqual((await copyAll(2)).hold.copied, 2);
  mock.timers.setTime(START + 1_300_000);
  assert.equal((await gateAnswer({ hold: "restore", generation: 2 })).hold.copy_complete, true); // and this stays known
  assert.notEqual(await gateAnswer({ sending: true, generation: 3 }), 409);
  restore(saved);
  env.DELETED.entries.clear();
  assert.deepEqual(await copyOf(3), { [idOf(1)]: until, [idOf(2)]: until });
});

test("the wait for earlier work is 60 whole seconds, whatever part of a second the gate closed in", async () => {
  mock.timers.setTime(START + 999);
  await gateAnswer({ hold: "restore" });
  for (const ms of [59_001, 59_999]) { // 59.001 s is 60 when both ends are cut to seconds
    mock.timers.setTime(START + 999 + ms);
    assert.equal(await gateAnswer({ copy: "complete", generation: 1 }), 409, ms);
  }
  mock.timers.setTime(START + 999 + 60_000);
  assert.equal((await gateAnswer({ copy: "complete", generation: 1 })).hold.copy_complete, true);
  mock.timers.setTime(START + 999 + 599_001); // and so are the ten minutes
  assert.equal(await gateAnswer({ hold: "restore", generation: 1 }), 409);
  mock.timers.setTime(START + 999 + 600_000);
  assert.equal((await gateAnswer({ hold: "restore", generation: 1 })).changes, 2);
});

/** `n` deletion records written straight into a table, as many days of deletions would leave them. */
const markMany = (n, from = 0, db = env.DB, table = "deleted") => db.query(`WITH RECURSIVE k(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
  INSERT INTO ${table} SELECT printf('%032x', i), ?3 + i FROM k`, from, from + n - 1, START / 1000 + 86_400);

test("a restore works with every deletion record that the daily limits allow", async () => {
  const many = 120_000; // 40 days of 1,000 without rows, and of every identifier that could have had some
  markMany(many);
  env.DELETED.page = 1_000;
  for (let i = many - 500; i < many + 2_500; i++) env.DELETED.entries.set("deleted:" + i.toString(16).padStart(32, "0"), { value: "", expiration: START / 1000 + 86_400 + i });
  await gateAnswer({ hold: "restore" });
  assert.equal((await gateAnswer({ copy: true, generation: 1 })).hold.copied, many + 2_500);
  const { hold } = await copyAll(1);
  assert.deepEqual([hold.copied, hold.copy_complete], [many + 2_500, true]);
  await gateAnswer({ sending: true, generation: 1 });
  env.DB.query("DELETE FROM deleted");
  env.DELETED.entries.clear();
  const records = Object.entries(await copyOf(1));
  assert.equal(records.length, many + 2_500);
  assert.ok(records.every(([id, until]) => until === START / 1000 + 86_400 + parseInt(id, 16)));
  await gateAnswer({ ready: true, generation: 1 });
  assert.equal((await gateAnswer({ open: true, generation: 1 })).open, true);
});

test("a copy that would be too large says so, and the hold can be let go without opening anything", async () => {
  await gateAnswer({ hold: "restore" });
  await gateAnswer({ copy: true, generation: 1 });
  markMany(249_000, 0, env.GATE, "copy");
  markMany(1_500, 248_500); // 500 of them are in the copy already
  assert.equal((await gateAnswer({ copy: true, generation: 1 })).hold.copied, 250_000);
  markMany(1, 250_000);
  mock.timers.setTime(START + 60_000);
  for (const copy of [true, "complete"]) {
    const answer = await admin(env, "/v1/admin/gate", { copy, generation: 1 });
    assert.deepEqual([answer.status, await answer.text()], [413, '{"error":"too many deletions"}']);
  }
  assert.equal(env.GATE.query("SELECT COUNT(*) AS n FROM copy")[0].n, 250_000);
  await refuses(1); // what there is of it is not enough for anything
  for (const generation of [0, 2]) assert.equal(await gateAnswer({ release: true, generation }), 409);
  assert.deepEqual(await gateAnswer({ release: true, generation: 1 }), { open: false, changes: 2 });
  assert.ok(env.GATE.copy() === undefined);
  assert.deepEqual([await send(1), await readoutStatus()], [503, 503]); // still closed, and now nobody holds it
  await refuses(1);
  assert.equal(await gateAnswer({ copy: true, generation: 1 }), 409);
  assert.deepEqual(await gateAnswer({ open: true, generation: 2 }), { open: true, changes: 3 });
});

test("a hold is not let go once its restore could have been sent, and never a migration's", async () => {
  assert.equal(await gateAnswer({ release: true, generation: 0 }), 409); // nothing to let go
  await gateAnswer({ hold: "restore" });
  await copyAll(1);
  assert.equal(await gateAnswer({ release: true, generation: 1 }), 409);
  await gateAnswer({ sending: true, generation: 1 });
  mock.timers.setTime(START + 700_000);
  await gateAnswer({ hold: "restore", generation: 1 });
  assert.equal(await gateAnswer({ release: true, generation: 2 }), 409);
  await gateAnswer({ ready: true, generation: 2 });
  assert.equal(await gateAnswer({ release: true, generation: 2 }), 409);
  await gateAnswer({ open: true, generation: 2 });
  const { changes: generation } = await gateAnswer({ hold: "migration" });
  assert.equal(await gateAnswer({ release: true, generation }), 409);
});

test("a look that began before the wait was over, or after a restore was sent, does not complete the copy", async () => {
  await gateAnswer({ hold: "restore" });
  mock.timers.setTime(START + 59_000);
  const list = env.DELETED.list;
  let listed = 0;
  env.DELETED.list = function (...args) { listed++; mock.timers.setTime(START + 90_000); return list.apply(this, args); }; // it takes long
  assert.deepEqual([await gateAnswer({ copy: "complete", generation: 1 }), listed], [409, 0]); // refused before it looks
  env.DELETED.list = list;
  mock.timers.setTime(START + 90_000);
  env.DELETED.list = async function (...args) { // somebody sends the restore while this one is looking
    env.DELETED.list = list;
    await gateAnswer({ sending: true, generation: 1 });
    return list.apply(this, args);
  };
  assert.equal((await gateAnswer({ copy: "complete", generation: 1 })).hold.copy_complete, true); // without a complete copy it was not sent
  env.DELETED.list = async function (...args) {
    env.DELETED.list = list;
    await gateAnswer({ sending: true, generation: 1 });
    return list.apply(this, args);
  };
  assert.equal(await gateAnswer({ copy: "complete", generation: 1 }), 409); // now it was, and what is found after it cannot stand for before
  assert.equal(await gateAnswer({ copy: "complete", generation: 1 }), 409);
  assert.equal((await gateAnswer({ copy: true, generation: 1 })).hold.copy_complete, true); // adding to it is allowed
});

test("the state never speaks of a copy that could not be stored, and nothing goes on without the copy itself", async () => {
  await send(1);
  await post(env, "/v1/delete", { secret: secret(1) });
  await gateAnswer({ hold: "restore" });
  const before = await gateAnswer({});
  env.GATE.full = true;
  for (const copy of [() => gateAnswer({ copy: true, generation: 1 }), () => copyAll(1)]) assert.equal(await copy(), 503);
  assert.deepEqual(await gateAnswer({}), before);
  await refuses(1);
  env.GATE.full = false;
  await copyAll(1);
  await gateAnswer({ ready: true, generation: 1 });
  env.GATE.query("ALTER TABLE copy RENAME TO elsewhere");
  assert.equal(await copyOf(1), 409);
  await refuses(1);
  env.GATE.query("ALTER TABLE elsewhere RENAME TO copy");
  assert.equal((await gateAnswer({ open: true, generation: 1 })).open, true);
});

test("a migration needs a copy only once somebody began to restore in it", async () => {
  await gateAnswer({ hold: "migration" });
  await refuses(1, ["sending"]);
  await gateAnswer({ ready: true, generation: 1 });
  await gateAnswer({ copy: true, generation: 1 }); // a restore under the migration's hold began, and stopped
  await refuses(1);
  await copyAll(1);
  await gateAnswer({ ready: true, generation: 1 });
  assert.equal((await gateAnswer({ open: true, generation: 1 })).open, true);
  await gateAnswer({ hold: "migration" });
  await gateAnswer({ ready: true, generation: 3 });
  assert.equal((await gateAnswer({ open: true, generation: 3 })).open, true);
});

test("the deletion records from before a restore survive it and the operator who made them", async () => {
  await send(1); await send(2); await send(3);
  const saved = snapshot();
  for (const n of [1, 2]) await post(env, "/v1/delete", { secret: secret(n) });
  env.DB.query("UPDATE deleted SET until = until + 7 WHERE id = ?", idOf(1)); // the later expiry counts, in either store
  env.DB.query("UPDATE deleted SET until = until - 7 WHERE id = ?", idOf(2));
  env.DB.query("INSERT INTO deleted VALUES ('over', ?)", START / 1000);
  const until = START / 1000 + 40 * 86_400, records = { [idOf(1)]: until + 7, [idOf(2)]: until + 3 };
  await gateAnswer({ hold: "restore" });
  const state = await gateAnswer({ copy: true, generation: 1 });
  assert.equal(state.hold.copied, 2);
  assert.doesNotMatch(JSON.stringify(await gateAnswer({})), /[0-9a-f]{32}/); // the state of the gate names nobody
  env.DB.query("UPDATE deleted SET until = ? WHERE id = ?", until + 3, idOf(2)); // what was under way ends later
  await copyAll(1);
  await gateAnswer({ sending: true, generation: 1 });
  restore(saved);
  assert.equal((await gateAnswer({ copy: true, generation: 1 })).hold.copied, 2); // KV has the earlier expiry, and a look only adds
  env.DELETED.entries.clear(); // and nothing of them is left anywhere else
  assert.equal((await gateAnswer({ copy: true, generation: 1 })).hold.copied, 2);

  mock.timers.setTime(START + 600_000); // that operator never comes back
  assert.equal((await gateAnswer({ hold: "restore", generation: 1 })).hold.copied, 2);
  assert.deepEqual(await copyOf(2), records);
  assert.deepEqual([await copyOf(1), await copyOf(3)], [409, 409]);
  await gateAnswer({ ready: true, generation: 2 });
  assert.deepEqual(await copyOf(2), records);
  await gateAnswer({ open: true, generation: 2 });
  assert.deepEqual([await copyOf(2), await copyOf(3)], [409, 409]);
  assert.equal(env.GATE.copy(), undefined); // it goes when the gate opens
  await gateAnswer({ hold: "restore" });
  assert.equal(await copyOf(4), 409); // and does not pass for the next restore's
});

test("a restore that was sent stays on record until it is confirmed, whoever holds the gate", async () => {
  await gateAnswer({ hold: "migration" });
  await copyAll(1);
  const sent = { generation: 1, at: START / 1000 + 60 };
  assert.deepEqual((await gateAnswer({ sending: true, generation: 1 })).hold.sent, sent);
  mock.timers.setTime(START + 600_000);
  assert.deepEqual((await gateAnswer({ hold: "restore", generation: 1 })).hold.sent, sent);
  assert.equal(await gateAnswer({ sending: true, generation: 1 }), 409); // the first operator wakes up too late to send
  mock.timers.setTime(START + 1_200_000);
  assert.deepEqual((await gateAnswer({ hold: "restore", generation: 2 })).hold.sent, sent);
  const confirmed = await gateAnswer({ ready: true, generation: 3 });
  assert.deepEqual([confirmed.hold.ready, "sent" in confirmed.hold], [true, false]);
  const again = await gateAnswer({ sending: true, generation: 3 }); // another restore has to be confirmed anew
  assert.deepEqual([again.hold.ready, again.hold.sent.generation, await gateAnswer({ open: true, generation: 3 })], [false, 3, 409]);
});

test("the gate's object removes each record when it expires, by itself, also while KV and D1 fail", async () => {
  const held = () => Object.keys(env.GATE.copy());
  await post(env, "/v1/delete", { secret: secret(1) });
  mock.timers.setTime(START + DAY);
  await post(env, "/v1/delete", { secret: secret(2) });
  await gateAnswer({ hold: "restore" });
  assert.equal(env.GATE.alarm, null);
  await copyAll(1);
  env.DELETED.failing = true;
  const { DB } = env;
  env.DB = { prepare() { throw new Error("D1 is down"); } };
  const reach = async time => { mock.timers.setTime(time); await env.GATE.ring(); };
  await reach(START + 40 * DAY - 1);
  assert.deepEqual([held(), env.GATE.alarm], [[idOf(1), idOf(2)].sort(), START + 40 * DAY]);
  mock.timers.setTime(START + 40 * DAY);
  assert.deepEqual(Object.keys(await copyOf(1)), [idOf(2)]); // not given from its very second
  await reach(START + 40 * DAY);
  assert.deepEqual([held(), env.GATE.alarm], [[idOf(2)], START + 41 * DAY]); // and gone in it
  await reach(START + 41 * DAY);
  assert.deepEqual([held(), env.GATE.alarm], [[], null]); // nothing is left to come back for
  assert.deepEqual((await gateAnswer({})).hold.copied, 2); // the count is not about anyone
  env.DB = DB;
  env.DELETED.failing = false;
  await gateAnswer({ ready: true, generation: 1 }); // all expired is still a copy
  assert.equal((await gateAnswer({ open: true, generation: 1 })).open, true);
});

test("the daily schedule also removes expired records from the gate's copy, and starts a lost alarm again", async () => {
  await post(env, "/v1/delete", { secret: secret(1) });
  await gateAnswer({ hold: "restore" });
  await runSchedule(env);
  assert.deepEqual([env.GATE.copy(), env.GATE.alarm], [undefined, null]); // it makes no copy
  await copyAll(1);
  env.GATE.alarm = null;
  env.DELETED.failing = true;
  mock.timers.setTime(START + 39 * DAY);
  await assert.rejects(runSchedule(env));
  assert.equal(env.GATE.alarm, START + 40 * DAY);
  mock.timers.setTime(START + 40 * DAY);
  await assert.rejects(runSchedule(env));
  assert.deepEqual(env.GATE.copy(), {});
});

test("an alarm that rings after the gate opened does nothing", async () => {
  await post(env, "/v1/delete", { secret: secret(1) });
  await gateAnswer({ hold: "restore" });
  await copyAll(1);
  await gateAnswer({ ready: true, generation: 1 });
  await gateAnswer({ open: true, generation: 1 });
  assert.notEqual(env.GATE.alarm, null);
  mock.timers.setTime(START + 41 * DAY);
  await env.GATE.ring();
  assert.deepEqual([env.GATE.copy(), env.GATE.alarm], [undefined, null]);
});

test("no copy moves the alarm past the next expiry, and a refused one does not move it at all", async () => {
  const mark = (id, until) => env.DB.query("INSERT INTO deleted VALUES (?, ?)", id.repeat(32), until);
  mark("a", START / 1000 + 900);
  await gateAnswer({ hold: "restore" });
  await copyAll(1);
  const first = START + 900_000;
  assert.equal(env.GATE.alarm, first);
  mark("b", START / 1000 + 9_000);
  for (let minute = 2; minute < 15; minute++) { // somebody keeps asking, and most of it is refused
    mock.timers.setTime(START + minute * 60_000);
    await gateAnswer({ copy: true, generation: 1 });
    assert.deepEqual([await gateAnswer({ copy: true, generation: 0 }), await gateAnswer({ copy: "complete", generation: 7 }), env.GATE.alarm], [409, 409, first]);
  }
  env.GATE.alarm = null;
  const object = env.GATE.get("gate"), put = change => object.fetch("https://gate/", { method: "PUT", body: JSON.stringify(change) });
  assert.equal((await put({ generation: 0, records: [{ id: "c", until: START / 1000 + 1_000 }] })).status, 409);
  assert.equal(env.GATE.alarm, null);
  await gateAnswer({ copy: true, generation: 1 }); // and a lost one is set again
  assert.equal(env.GATE.alarm, first);
  // A part that has only later ones leaves it where the records from before need it.
  assert.equal((await put({ generation: 1, records: [{ id: "b".repeat(32), until: START / 1000 + 9_000 }] })).status, 200);
  assert.equal(env.GATE.alarm, first);
  mock.timers.setTime(first);
  await env.GATE.ring();
  assert.deepEqual([Object.keys(env.GATE.copy()), env.GATE.alarm], [["b".repeat(32)], START + 9_000_000]);
  mark("c", START / 1000 + 2_000); // one that ends sooner brings it forward
  await gateAnswer({ copy: true, generation: 1 });
  assert.equal(env.GATE.alarm, START + 2_000_000);
});

test("rows of the earlier tables move into the present ones, and nothing ends earlier than it did", () => {
  const columns = "id TEXT NOT NULL, day TEXT NOT NULL, start TEXT NOT NULL, install TEXT NOT NULL, route INTEGER NOT NULL, surface INTEGER NOT NULL, create_attempted INTEGER NOT NULL, ready INTEGER NOT NULL, useful_command INTEGER NOT NULL, useful_turn INTEGER NOT NULL, artifact INTEGER NOT NULL, cleanup INTEGER NOT NULL, fail_stage TEXT NOT NULL, mcp_ops INTEGER NOT NULL, ttfu INTEGER NOT NULL, PRIMARY KEY (id, day)";
  const db = new DatabaseSync(":memory:"), fresh = new DatabaseSync(":memory:");
  const all = (from, sql) => from.prepare(sql).all().map(row => ({ ...row }));
  db.exec(`CREATE TABLE days (${columns}) WITHOUT ROWID; CREATE INDEX days_by_day ON days (day);
    CREATE TABLE deleted (id TEXT PRIMARY KEY, until TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE labels (id TEXT PRIMARY KEY, label TEXT NOT NULL, until TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE counters (day TEXT NOT NULL, name TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, name)) WITHOUT ROWID;
    INSERT INTO days VALUES ('a','2027-03-01','enrollment','unknown',1,1,1,0,0,0,0,0,'boot',0,0), ('a','2027-03-02','enrollment','unknown',1,1,1,1,1,0,0,0,'none',0,2),
      ('a','2027-03-03','enrollment','unknown',1,1,0,0,0,0,1,0,'none',3,0), ('b','2027-03-03','reset','unknown',2,2,0,0,0,0,0,1,'none',0,0);
    INSERT INTO deleted VALUES ('c','2027-04-10'), ('d','1807358399');
    INSERT INTO labels VALUES ('b','internal','2027-06-09');
    INSERT INTO counters VALUES ('2027-03-03','writes',4);`);
  const before = all(db, "SELECT * FROM days");
  db.exec(read("schema.sql")); // over earlier tables it changes nothing, which is why a migration exists
  assert.equal(all(db, "SELECT typeof(until) AS t FROM deleted")[0].t, "text");
  assert.equal(all(db, "PRAGMA table_info(days)").some(column => column.name === "first_useful"), false);

  db.exec("DROP INDEX days_by_day;" + TABLES.map(t => `ALTER TABLE ${t} RENAME TO before_${t};`).join(""));
  db.exec(read("schema.sql") + read("migrate.sql") + TABLES.map(t => `DROP TABLE before_${t};`).join(""));
  fresh.exec(read("schema.sql"));
  const made = "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name";
  assert.deepEqual(all(db, made), all(fresh, made));
  const first = { a: "2027-03-02", b: null };
  assert.deepEqual(all(db, "SELECT * FROM days"), before.map(row => ({ ...row, first_useful: first[row.id] })));
  const endOf = day => Date.parse(day) / 1000 + 86_400;
  assert.deepEqual(all(db, "SELECT * FROM deleted"), [{ id: "c", until: endOf("2027-04-10") }, { id: "d", until: 1807358399 }]);
  assert.deepEqual(all(db, "SELECT * FROM labels"), [{ id: "b", label: "internal", until: endOf("2027-06-09") }]);
  assert.deepEqual(all(db, "SELECT * FROM counters"), [{ day: "2027-03-03", name: "writes", n: 4 }]);
});

test("nothing is stored or counted when the gate does not answer", async () => {
  env.GATE.failing = true;
  assert.deepEqual([await send(1), await readoutStatus()], [503, 503]);
  assert.deepEqual(rows(), []);
});

test("a readout after a restore counts nothing that was deleted or has expired", async () => {
  await sendAgo(20, 1, { useful_command: true }); await sendAgo(20, 2, { useful_command: true });
  await sendAgo(36, 3); await sendAgo(33, 4);
  await admin(env, "/v1/admin/label", { id: idOf(2), label: "synthetic" });
  const saved = snapshot();
  await post(env, "/v1/delete", { secret: secret(1) });
  restore(saved);
  env.DB.query("DELETE FROM labels");
  const { installs, labels } = await readout(env, "all"); // no reapply first
  assert.deepEqual([installs.observed, labels], [1, { unlabelled: 0, internal: 0, synthetic: 1 }]);
  assert.deepEqual(rows().map(row => row.id).sort(), [idOf(2), idOf(4)].sort());
  assert.equal(await send(1), 410);
});

test("nothing about an install outlives its rows, which last 35 days", async () => {
  await send(1, { ready: true, fail_stage: "boot" });
  mock.timers.setTime(START + 6 * DAY);
  await send(1, { useful_command: true });
  mock.timers.setTime(START + 34 * DAY);
  await runSchedule(env);
  assert.equal(rows().length, 2);
  mock.timers.setTime(START + 35 * DAY);
  await runSchedule(env);
  assert.deepEqual(rows().map(row => row.day), ["2027-03-09"]);
  mock.timers.setTime(START + 41 * DAY);
  await runSchedule(env);
  const tables = env.DB.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(table => table.name);
  assert.deepEqual(tables, ["counters", "days", "deleted", "labels"]);
  assert.deepEqual([...rows(), ...env.DB.query("SELECT * FROM deleted"), ...env.DB.query("SELECT * FROM labels")], []);
  // The day totals went with the rows. What is left is the schedule's own mark.
  assert.deepEqual([...new Set(env.DB.query("SELECT name FROM counters").map(mark => mark.name))], ["maintenance"]);
  assert.equal(env.DELETED.entries.size, 0);
});

test("a label lasts past the rows a restore could bring back", async () => {
  await admin(env, "/v1/admin/label", { id: idOf(1), label: "synthetic" });
  mock.timers.setTime(START + 99 * DAY);
  await runSchedule(env);
  assert.equal(env.DB.query("SELECT * FROM labels").length, 1);
  mock.timers.setTime(START + 100 * DAY);
  await runSchedule(env);
  assert.deepEqual(env.DB.query("SELECT * FROM labels"), []);
});

test("rows expire even when KV does not answer, and the failure shows", async () => {
  await sendAgo(35, 1); await send(2);
  env.DELETED.failing = true;
  await assert.rejects(runSchedule(env));
  assert.deepEqual(rows().map(row => row.id), [idOf(2)]);
  assert.deepEqual(await readout(env), { error: "unavailable" }); // it could count a deleted install
  env.DELETED.failing = false;
  assert.match((await readout(env)).coverage_gaps.at(-1), /daily schedule last finished on no recorded day/);
  await admin(env, "/v1/admin/reapply-deletions"); // by hand, which says nothing about the schedule
  assert.match((await readout(env)).coverage_gaps.at(-1), /daily schedule/);
  await runSchedule(env);
  assert.doesNotMatch((await readout(env)).coverage_gaps.join(), /daily schedule/);
});

test("a deletion record lasts 40 days, past the 30 a restore can reach back", async () => {
  await post(env, "/v1/delete", { secret: secret(1) });
  mock.timers.setTime(START + 39 * DAY);
  await runSchedule(env);
  assert.equal(await send(1), 410);
  mock.timers.setTime(START + 41 * DAY);
  await runSchedule(env);
  assert.deepEqual(env.DB.query("SELECT * FROM deleted"), []);
});

test("a deletion record lasts 40 full days in both stores, also after it is put back", async () => {
  const late = Date.parse("2027-03-03T23:59:30Z"), until = Math.floor(late / 1000) + 40 * 86_400;
  const kept = () => [env.DB.query("SELECT until FROM deleted")[0]?.until, env.DELETED.entries.get("deleted:" + idOf(1)).expiration];
  mock.timers.setTime(late);
  const empty = snapshot();
  await post(env, "/v1/delete", { secret: secret(1) });
  assert.deepEqual(kept(), [until, until]);
  restore(empty);
  await runSchedule(env);
  assert.deepEqual(kept(), [until, until]); // KV's second, not the start of its day
  // A restore to before a second deletion of the same identifier keeps the later expiry.
  env.DB.query("UPDATE deleted SET until = until - 86400");
  await runSchedule(env);
  assert.deepEqual(kept(), [until, until]);
  mock.timers.setTime(until * 1000 - 1);
  env.DELETED.entries.clear(); // D1 alone
  await runSchedule(env);
  assert.equal(await send(1), 410);
  mock.timers.setTime(until * 1000);
  await runSchedule(env);
  assert.deepEqual(env.DB.query("SELECT * FROM deleted"), []);
});

test("the readout of known installs is the one worked out by hand", async () => {
  const fixture = JSON.parse(read("readout.fixture.json"));
  for (const [n, install] of fixture.installs.entries()) {
    if (install.label) await admin(env, "/v1/admin/label", { id: idOf(n), label: install.label }); // before its first report
    for (const { ago, ...changes } of install.days) await sendAgo(ago, n, changes);
  }
  await runSchedule(env);
  const { generated_at, coverage_gaps, ...result } = await readout(env);
  assert.deepEqual(result, fixture.unlabelled);
  assert.equal(generated_at, new Date().toISOString());
  for (const gap of [/^Lost sends/, /^Dropped observations: .*local lock.*time limit.*lower bound/, /^Failures before enrollment/, /^Same-day recovered failures/, /^Re-enrollment after disable/]) {
    assert.equal(coverage_gaps.filter(text => gap.test(text)).length, 1, gap);
  }
  assert.ok(coverage_gaps.every(text => text.length <= 400));
  assert.doesNotMatch(JSON.stringify(await readout(env, "all")), /[0-9a-f]{32}/);
});

test("no figure changes because an old row expired", async () => {
  const { reports, keys, steps, last_day } = JSON.parse(read("expiry.fixture.json"));
  let step, previousRows = 0, expired = 0;
  for (let day = 0; day <= last_day; day++) {
    mock.timers.setTime(START + day * DAY);
    const sent = reports.filter(report => report.day === day);
    for (const { install: n, install_kind: install = "new_profile", day: _, ...changes } of sent) {
      assert.equal(await send(n, { install, ...changes }), 204);
    }
    await runSchedule(env);
    step = steps.findLast(({ from }) => from <= day);
    const { installs, funnel, ttfu, return: back, continuations } = await readout(env);
    const seen = [installs.observed, installs.by_start.enrollment, installs.by_install.new_profile, installs.by_install.existing_profile,
      continuations.rotation.ids, funnel.create_attempted, funnel.useful, ttfu.none, ttfu.le5m,
      back.not_yet_mature, back.mature_with_useful, back.second_useful_day_within_14d];
    const named = values => Object.fromEntries(keys.map((key, i) => [key, values[i]]));
    assert.deepEqual(named(seen), named(step.readout), `day ${day}: ${step.why}`);
    expired += previousRows + sent.length - rows().length;
    previousRows = rows().length;
  }
  assert.deepEqual([rows().length, expired], [0, reports.length]); // each row was stored, and each one expired on the way
});

test("a first useful day outlasts its own row, and an earlier one that arrives late replaces it", async () => {
  const anchors = () => rows().map(row => [row.day, row.first_useful]);
  await sendAgo(20, 1, { create_attempted: true });
  await sendAgo(10, 1, { useful_turn: true });
  assert.deepEqual(anchors(), [[daysAgo(20), daysAgo(10)], [daysAgo(10), daysAgo(10)]]);
  await send(1, { useful_command: true });
  await send(2, { useful_command: true });
  await send(2, { day: daysAgo(1), artifact: true }); // yesterday's report, after today's
  assert.deepEqual(rows().filter(row => row.id === idOf(2)).map(row => row.first_useful), [daysAgo(1), daysAgo(1)]);
  assert.deepEqual(rows().filter(row => row.id === idOf(1)).map(row => row.first_useful), Array(3).fill(daysAgo(10)));
  mock.timers.setTime(START + 25 * DAY); // both older rows of the first install are gone
  await runSchedule(env);
  assert.deepEqual(rows().filter(row => row.id === idOf(1)).map(row => [row.day, row.first_useful]), [["2027-03-03", "2027-02-21"]]);
  await send(1, { useful_command: true }); // a report after the first useful row is gone does not start over
  assert.deepEqual(rows().filter(row => row.id === idOf(1)).map(row => [row.day, row.first_useful]), [["2027-03-03", "2027-02-21"], ["2027-03-28", "2027-02-21"]]);
  assert.equal((await readout(env)).return.not_yet_mature, 0); // it is not a new one
  mock.timers.setTime(START + 60 * DAY);
  await runSchedule(env);
  assert.deepEqual(rows(), []);
});

test("how an identifier began is what its earliest day said, also after that day expires", async () => {
  await sendAgo(20, 1, { start: "rotation", install: "existing_profile" });
  await send(1, { start: "enrollment", install: "new_profile" });
  assert.equal((await readout(env)).installs.by_start.rotation, 1);
  mock.timers.setTime(START + 20 * DAY);
  await runSchedule(env);
  assert.deepEqual(rows().map(row => [row.day, row.start, row.install]), [["2027-03-03", "rotation", "existing_profile"]]);
  assert.deepEqual((await readout(env)).installs.by_start, { enrollment: 0, reset: 0, rotation: 1 });
});

const shapes = () => ({
  "installs.by_start": ENUMS.start, "installs.by_install": ENUMS.install, fail_stage: ENUMS.fail_stage, ttfu: ENUMS.ttfu,
  "mcp.ops_buckets": ENUMS.mcp_ops, route: ENUMS.route, surface: ENUMS.surface, funnel: ["create_attempted", "ready", "useful", "artifact", "cleanup"],
  return: ["mature_with_useful", "second_useful_day_within_14d", "not_yet_mature"], labels: ["unlabelled", "internal", "synthetic"],
});

/** Everything that holds between the figures of any readout. The maintainers' reading refuses one where it does not. */
function assertAgrees(result, where) {
  const { installs, continuations, funnel, mcp, labels, return: back } = result;
  const sum = counts => Object.values(counts).reduce((a, b) => a + b, 0);
  const holds = (test, what) => assert.ok(test, `${where}: ${what} in ${JSON.stringify(result)}`);
  for (const [part, keys] of Object.entries(shapes())) {
    const counts = part.split(".").reduce((value, key) => value[key], result);
    holds(Object.keys(counts).sort().join() === [...keys].sort().join(), `${part} has its keys and no other`);
    holds(Object.values(counts).every(n => Number.isSafeInteger(n) && n >= 0), `${part} has whole counts`);
  }
  const enrolled = installs.by_start.enrollment;
  holds(labels[result.cohort] === installs.observed, "the label's count is what was observed");
  holds(sum(installs.by_start) === installs.observed, "the starts add up");
  for (const [name, counts] of Object.entries({ by_install: installs.by_install, fail_stage: result.fail_stage, ttfu: result.ttfu, ops_buckets: mcp.ops_buckets, route: result.route, surface: result.surface })) {
    holds(sum(counts) === enrolled, `${name} adds up`);
  }
  holds(mcp.installs_with_ops === enrolled - mcp.ops_buckets["0"], "installs with operations");
  holds(Object.values(funnel).every(n => n <= enrolled), "no step has more than enrolled");
  holds(funnel.artifact <= funnel.useful, "artifact <= useful");
  holds(enrolled - result.ttfu.none <= funnel.useful, "with a time <= useful");
  holds(funnel.useful <= funnel.ready, "useful <= ready");
  holds(back.second_useful_day_within_14d <= back.mature_with_useful, "returned <= mature");
  holds(back.mature_with_useful + back.not_yet_mature <= funnel.useful, "first useful in the window <= useful");
  for (const start of ["reset", "rotation"]) {
    holds(continuations[start].ids === installs.by_start[start] && continuations[start].with_useful <= continuations[start].ids, start);
  }
}

/** Random choices that are the same on every run (mulberry32). */
function chooser(seed) {
  const random = () => {
    let t = seed = seed + 0x6D2B79F5 | 0;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4_294_967_296;
  };
  return { random, pick: list => list[Math.floor(random() * list.length)], often: chance => random() < chance };
}

/** Writes a row straight into the database, past every check of a report. */
const noBytes = value => value instanceof Uint8Array && !value.length; // some versions of Node bind this as NULL
const storeRow = row => env.DB.query(`INSERT OR REPLACE INTO days (${Object.keys(row)}) VALUES (${Object.values(row).map(value => noBytes(value) ? "x''" : "?")})`, ...Object.values(row).filter(value => !noBytes(value)));

test("a row from before a rule for reports neither breaks the readout nor is changed", async () => {
  const plain = { day: today(), start: "enrollment", install: "new_profile", route: 1, surface: 1, create_attempted: 1, ready: 0, useful_command: 0, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 0, ttfu: 0, first_useful: null };
  storeRow({ ...plain, id: idOf(1), useful_command: 1, ttfu: 2, first_useful: today() }); // useful without ready
  storeRow({ ...plain, id: idOf(2), ttfu: 3 }); // a time without a useful result
  storeRow({ ...plain, id: idOf(3), install: "new_install" }); // a value the first version took
  storeRow({ ...plain, id: idOf(4), first_useful: today() }); // a first useful day without one
  const before = rows(), result = await readout(env);
  assertAgrees(result, "rows from before the rules");
  assert.deepEqual(result.funnel, { create_attempted: 4, ready: 1, useful: 1, artifact: 0, cleanup: 0 });
  assert.deepEqual([result.ttfu.none, result.ttfu.le5m, result.return.not_yet_mature], [3, 1, 1]);
  assert.deepEqual(result.installs.by_install, { new_profile: 3, existing_profile: 0, unknown: 1 });
  assert.deepEqual(rows(), before);
});

test("whatever rows are stored, the figures of a readout agree", async () => {
  const { random, pick, often } = chooser(20_270_102);
  const seen = { useful_not_ready: 0, time_not_useful: 0, unlisted: 0, first_not_useful: 0, returned: 0, continued: 0 };
  for (let round = 0; round < 400; round++) {
    env = makeEnv();
    await admin(env, "/v1/admin/label", { id: idOf(0), label: "synthetic" });
    for (let i = Math.floor(random() * 14); i >= 0; i--) {
      const bit = chance => Number(often(chance));
      const row = {
        id: idOf(Math.floor(random() * 7)), day: daysAgo(Math.floor(random() * 37) - 1),
        start: often(0.7) ? "enrollment" : pick([...ENUMS.start, "upgrade", ""]), install: pick([...ENUMS.install, "new_install", "existing_install"]),
        route: Math.floor(random() * 10), surface: Math.floor(random() * 6),
        ...Object.fromEntries(BOOLEANS.map(key => [key, bit(0.3)])),
        fail_stage: pick([...ENUMS.fail_stage, "disk"]), mcp_ops: pick([-1, 0, 0, 1, 2, 3, 4, 5, 99]), ttfu: pick([-1, 0, 0, 1, 3, 6, 7, 99]),
        first_useful: often(0.4) ? null : daysAgo(Math.floor(random() * 50) - 2),
      };
      storeRow(row);
      const useful = USEFUL.some(key => row[key]);
      seen.useful_not_ready += useful && !row.ready;
      seen.time_not_useful += !useful && row.ttfu > 0;
      seen.unlisted += !ENUMS.install.includes(row.install) || row.surface % 4 === 0 || row.ttfu > 6;
      seen.first_not_useful += !useful && row.first_useful !== null;
    }
    for (const cohort of ["unlabelled", "synthetic"]) {
      const result = await readout(env, cohort);
      assertAgrees(result, `round ${round}`);
      seen.returned += result.return.second_useful_day_within_14d > 0;
      seen.continued += result.continuations.rotation.with_useful > 0;
    }
  }
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 30, `${what}: ${n}`);
});

test("whatever SQLite can hold in a column, the readout has its keys and its figures agree", async () => {
  const { random, pick, often } = chooser(20_270_103);
  // SQLite keeps a value that does not convert to the column's type as it is.
  const odd = [0.5, -0.5, 1.5, 4.5, -1, 2, 7, 99, 2 ** 31, 2n ** 60n, -(2n ** 60n), 1e300, -1e300, Infinity, -Infinity, "", "abc", "1x", "2027-03-01", "__proto__", "undefined", Buffer.from([1, 2]), Buffer.alloc(0)];
  const loose = read("schema.sql").match(/CREATE TABLE IF NOT EXISTS days[^;]*;/)[0].replaceAll(" NOT NULL", "");
  const seen = { odd_ordinal: 0, odd_boolean: 0, odd_bits: 0, odd_day: 0, odd_first_useful: 0, null: 0, label: 0, counter: 0, useful: 0, mature: 0 };
  const ordinary = { start: ENUMS.start, install: ENUMS.install, fail_stage: ENUMS.fail_stage, route: [0, 1, 2, 4, 7], surface: [1, 2, 3], mcp_ops: [0, 1, 2, 3, 4], ttfu: [0, 1, 2, 3, 4, 5, 6], ...Object.fromEntries(BOOLEANS.map(key => [key, [0, 1]])) };
  for (let round = 0; round < 400; round++) {
    env = makeEnv();
    const nulls = round % 4 === 0; // the tables refuse NULL, but the readout does not rely on that
    if (nulls) { env.DB.query("DROP TABLE days"); env.DB.query(loose); }
    const value = (key, good) => {
      if (often(0.75)) return pick(good);
      const bad = nulls && often(0.3) ? null : pick(odd);
      seen.null += bad === null;
      seen.odd_ordinal += key === "mcp_ops" || key === "ttfu";
      seen.odd_boolean += BOOLEANS.includes(key);
      seen.odd_bits += key === "route" || key === "surface";
      return bad;
    };
    for (let i = Math.floor(random() * 14); i >= 0; i--) {
      const near = daysAgo(Math.floor(random() * 30)), oddDay = often(0.1), oddFirst = often(0.3);
      seen.odd_day += oddDay;
      seen.odd_first_useful += oddFirst;
      storeRow({
        id: idOf(Math.floor(random() * 6)), day: oddDay ? pick([near + "x", near + " 10:00", near.slice(0, 7), "zzz", "", "now", 5, Buffer.from(near)]) : near,
        ...Object.fromEntries(Object.entries(ordinary).map(([key, good]) => [key, value(key, good)])),
        first_useful: oddFirst ? pick([...odd, "now", "2027-02-30", "9999-99-99", near + "x"]) : often(0.4) ? null : daysAgo(Math.floor(random() * 34)),
      });
    }
    for (const n of [0, 1, 2]) {
      if (often(0.5)) continue;
      const label = pick(["synthetic", "internal", "friend", "", "all", "__proto__", Buffer.from("internal")]);
      seen.label += !["synthetic", "internal"].includes(label);
      env.DB.query("INSERT INTO labels VALUES (?, ?, ?)", idOf(n), label, START);
    }
    if (often(0.5)) {
      seen.counter++;
      env.DB.query("INSERT INTO counters VALUES (?, ?, ?)", pick(["zzz", "9".repeat(900), "now", today()]), pick(["writes", "maintenance", "new_ids"]), pick(odd.filter(value => !noBytes(value))));
    }
    for (const cohort of ["unlabelled", "internal", "synthetic"]) {
      const result = await readout(env, cohort);
      assertAgrees(result, `round ${round}, ${cohort}`);
      assert.ok(result.coverage_gaps.every(text => typeof text === "string" && text.length <= 400));
      seen.useful += result.funnel.useful > 0;
      seen.mature += result.return.mature_with_useful > 0;
    }
    const all = await readout(env, "all");
    assert.equal(all.installs.observed, Object.values(all.labels).reduce((a, b) => a + b, 0)); // each one is in exactly one cohort
  }
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 30, `${what}: ${n}`);
});

test("a stored value of another kind counts as what it is not known to be", async () => {
  const plain = { day: today(), start: "enrollment", install: "new_profile", route: 1, surface: 1, create_attempted: 1, ready: 1, useful_command: 1, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 1, ttfu: 1, first_useful: today() };
  storeRow({ ...plain, id: idOf(1), mcp_ops: 0.5, ttfu: 0.5 });
  storeRow({ ...plain, id: idOf(2), mcp_ops: 2n ** 60n, ttfu: "abc", first_useful: "zzz" });
  storeRow({ ...plain, id: idOf(3), useful_command: 0.5, artifact: "yes", cleanup: 2, mcp_ops: 99 });
  storeRow({ ...plain, id: idOf(4), day: daysAgo(3) + "x" }); // no day, so in no window
  storeRow({ ...plain, id: idOf(5) });
  env.DB.query("INSERT INTO labels VALUES (?, 'friend', ?)", idOf(5), START); // somebody marked it, so it is no outsider
  const result = await readout(env);
  assertAgrees(result, "values of another kind");
  assert.deepEqual(result.mcp.ops_buckets, { "0": 1, "1": 0, "2_5": 0, "6_20": 0, "21_plus": 2 });
  assert.deepEqual([result.ttfu.none, result.ttfu.le2m], [3, 0]);
  assert.deepEqual(result.funnel, { create_attempted: 3, ready: 3, useful: 2, artifact: 0, cleanup: 0 });
  assert.deepEqual([result.return.not_yet_mature, result.labels], [1, { unlabelled: 3, internal: 1, synthetic: 0 }]);
});

test("a stored value that is not known never decides over one that is", async () => {
  const plain = { start: "enrollment", install: "new_profile", route: 1, surface: 1, create_attempted: 1, ready: 1, useful_command: 1, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 0, ttfu: 0 };
  // Useful 20 and 3 days ago, so it did not come back within 14 days, whatever the later row says was first.
  const odd = [null, daysAgo(5), daysAgo(5) + " 00:00:00", daysAgo(5) + "T00:00", daysAgo(5) + " ", "now", "2461468", 2_461_468.5, "2027-02-30", "", Buffer.from(daysAgo(5))];
  for (const first_useful of odd) {
    env = makeEnv();
    storeRow({ ...plain, id: idOf(1), day: daysAgo(20), first_useful: daysAgo(20) });
    storeRow({ ...plain, id: idOf(1), day: daysAgo(3), first_useful });
    assert.deepEqual((await readout(env)).return, { mature_with_useful: 1, second_useful_day_within_14d: 0, not_yet_mature: 0 }, String(first_useful));
  }
  // With no real first day at all it is in none of the three, and one that is not real hides no other.
  for (const first_useful of odd.filter(value => value !== daysAgo(5))) {
    env = makeEnv();
    storeRow({ ...plain, id: idOf(1), day: daysAgo(20), first_useful });
    storeRow({ ...plain, id: idOf(1), day: daysAgo(10), first_useful });
    storeRow({ ...plain, id: idOf(2), day: daysAgo(20), first_useful });
    storeRow({ ...plain, id: idOf(2), day: daysAgo(10), first_useful: daysAgo(20) });
    assert.deepEqual((await readout(env)).return, { mature_with_useful: 1, second_useful_day_within_14d: 1, not_yet_mature: 0 }, String(first_useful));
    await send(1, { useful_command: true }); // and it is not handed on to the identifier's other rows
    assert.deepEqual(rows().filter(row => row.id === idOf(1)).map(row => row.first_useful), Array(3).fill(daysAgo(20)));
  }
  env = makeEnv();
  storeRow({ ...plain, id: idOf(1), day: "", start: "reset", install: "unknown", first_useful: null }); // no day, so not the earliest
  await send(1);
  assert.deepEqual(rows().map(row => [row.day, row.start, row.install, row.first_useful]), [["", "enrollment", "new_profile", null], [today(), "enrollment", "new_profile", null]]);
  env = makeEnv();
  storeRow({ ...plain, id: idOf(1), day: daysAgo(4), useful_command: 0, useful_turn: 7, first_useful: null }); // 7 is not yes, so that day was not useful
  await send(1, { useful_command: true });
  assert.deepEqual(rows().map(row => row.first_useful), [today(), today()]);
  env = makeEnv();
  storeRow({ ...plain, id: idOf(1), day: daysAgo(4), mcp_ops: 3, ttfu: 2, first_useful: daysAgo(4) });
  storeRow({ ...plain, id: idOf(1), day: daysAgo(3), mcp_ops: "many", ttfu: 9.5, first_useful: daysAgo(4) });
  storeRow({ ...plain, id: idOf(2), day: daysAgo(4), start: "upgrade", install: "ci", first_useful: daysAgo(4) }); // how it began is what its first day says
  storeRow({ ...plain, id: idOf(2), day: daysAgo(3), first_useful: daysAgo(4) });
  env.DB.query("INSERT INTO labels VALUES (?, 'unlabelled', ?)", idOf(3), START); // any record of a label is somebody's word that it is ours
  storeRow({ ...plain, id: idOf(3), day: daysAgo(3), first_useful: null });
  const { installs, mcp, ttfu, labels } = await readout(env);
  assert.deepEqual([mcp.ops_buckets["6_20"], ttfu.le5m, installs.by_start, labels], [1, 1, { enrollment: 1, reset: 0, rotation: 1 }, { unlabelled: 2, internal: 1, synthetic: 0 }]);
});

test("no sequence of accepted reports makes the figures of a readout disagree", async () => {
  const { random, pick, often } = chooser(20_270_101);
  const seen = { accepted: 0, refused: 0, expired: 0, timed: 0, tight: 0, returned: 0 };
  for (let round = 0; round < 8; round++) {
    env = makeEnv();
    await admin(env, "/v1/admin/label", { id: idOf(0), label: "synthetic" });
    for (let day = 0; day < 80; day++) {
      mock.timers.setTime(START + day * DAY);
      const before = rows().length;
      await runSchedule(env);
      seen.expired += before - rows().length;
      // Any values the schema has, made by hand: most are not what Pylot would send. Nothing new after day 40.
      for (let i = day < 40 ? Math.floor(random() * 5) : 0; i > 0; i--) {
        const report = {
          v: 3, id: idOf(Math.floor(random() * 6)), day: daysAgo(often(0.2) ? 1 : 0),
          ...Object.fromEntries(Object.entries(ENUMS).map(([key, values]) => [key, pick(values)])),
          ...Object.fromEntries(BOOLEANS.map(key => [key, often(key === "ready" ? 0.5 : 0.2)])),
          ...(often(0.7) ? { start: "enrollment" } : {}), ...(often(0.5) ? { ttfu: "none" } : {}),
        };
        const useful = USEFUL.some(key => report[key]);
        const allowed = (!useful || report.ready) && (report.ttfu === "none" || useful);
        assert.equal((await post(env, "/v1/day", report)).status, allowed ? 204 : 400, JSON.stringify(report));
        seen[allowed ? "accepted" : "refused"]++;
      }
      for (const cohort of ["unlabelled", "synthetic"]) {
        const result = await readout(env, cohort);
        assertAgrees(result, `round ${round}, day ${day}`);
        const timed = result.installs.by_start.enrollment - result.ttfu.none;
        seen.timed += timed > 0;
        seen.tight += timed > 0 && timed === result.funnel.ready; // one wrong report would show
        seen.returned += result.return.second_useful_day_within_14d > 0;
      }
    }
    assert.deepEqual(rows(), []);
  }
  for (const [what, n] of Object.entries(seen)) assert.ok(n > 50, `${what}: ${n}`);
});

test("an empty readout has every key", async () => {
  const shape = value => typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, shape(inner)])) : typeof value;
  const { generated_at, coverage_gaps, ...result } = await readout(env);
  assert.deepEqual(shape(result), shape(JSON.parse(read("readout.fixture.json")).unlabelled));
  assert.equal(result.installs.observed, 0);
});

test("internal and synthetic installs never appear in the default cohort", async () => {
  const useful = { useful_command: true };
  for (const n of [1, 2, 3]) { await sendAgo(20, n, useful); await sendAgo(10, n, useful); }
  await admin(env, "/v1/admin/label", { id: idOf(1), label: "internal" });
  await admin(env, "/v1/admin/label", { id: idOf(2), label: "synthetic" });
  for (const cohort of ["unlabelled", "internal", "synthetic"]) {
    const result = await readout(env, cohort);
    assert.deepEqual([result.installs.observed, result.return.mature_with_useful, result.return.second_useful_day_within_14d], [1, 1, 1], cohort);
    assert.deepEqual(result.labels, { unlabelled: 1, internal: 1, synthetic: 1 });
  }
  assert.equal((await readout(env, "all")).installs.observed, 3);
  await admin(env, "/v1/admin/label", { id: idOf(1), label: "unlabelled" });
  assert.equal((await readout(env)).installs.observed, 2);
});

test("a purge removes one label's rows, and a client that keeps sending stays labelled", async () => {
  await admin(env, "/v1/admin/label", { id: idOf(1), label: "synthetic" }); // before its first report
  await send(1); await send(2);
  assert.equal((await readout(env)).installs.observed, 1);
  const response = await admin(env, "/v1/admin/purge", { label: "synthetic" });
  assert.deepEqual(await response.json(), { day_rows: 1 });
  assert.deepEqual(env.DB.query("SELECT id, label FROM labels"), [{ id: idOf(1), label: "synthetic" }]);
  assert.deepEqual(rows().map(row => row.id), [idOf(2)]);
  await send(1);
  assert.equal((await readout(env)).installs.observed, 1);
  for (const label of ["unlabelled", "all", "", null]) assert.equal((await admin(env, "/v1/admin/purge", { label })).status, 400);
});

test("private operations need their own token", async () => {
  const privates = [["GET", "/v1/readout?cohort=all", READOUT_TOKEN], ["POST", "/v1/admin/label", ADMIN_TOKEN], ["POST", "/v1/admin/purge", ADMIN_TOKEN], ["POST", "/v1/admin/reapply-deletions", ADMIN_TOKEN], ["POST", "/v1/admin/gate", ADMIN_TOKEN], ["POST", "/v1/admin/gate/copy", ADMIN_TOKEN]];
  for (const [method, path, right] of privates) {
    const other = right === ADMIN_TOKEN ? READOUT_TOKEN : ADMIN_TOKEN;
    for (const authorization of [undefined, "", right, "Bearer", "Bearer ", "Bearer undefined", "bearer " + right, "Bearer " + right + "x", "Bearer " + right.slice(1), "Bearer " + other]) {
      const response = await call(env, path, { method, headers: authorization === undefined ? {} : { authorization } });
      assert.equal(response.status, 401, `${path} ${authorization}`);
      assert.equal(await response.text(), '{"error":"unauthorized"}');
    }
  }
  const unset = { ...env, READOUT_TOKEN: undefined };
  assert.equal((await call(unset, "/v1/readout?cohort=all", { headers: { authorization: "Bearer undefined" } })).status, 401);
  const headers = { authorization: "Bearer " + READOUT_TOKEN };
  for (const query of ["", "?cohort=", "?cohort=outside", "?cohort=all&cohort=all", "?cohort=all&x=1"]) {
    assert.equal((await call(env, "/v1/readout" + query, { headers })).status, 400, query);
  }
  for (const bad of [{ id: [idOf(1)], label: "internal" }, { id: idOf(1), label: "friend" }, { id: idOf(1) }]) {
    assert.equal((await admin(env, "/v1/admin/label", bad)).status, 400);
  }
  for (const bad of [{ open: "false" }, { open: null }, { open: 0 }, { open: true, id: idOf(1) }, { closed: true }, [], "x", null,
    { generation: 0 }, { open: true, generation: "0" }, { open: true, generation: null }, { open: false, generation: 0 }, { ready: true },
    { ready: false, generation: 0 }, { hold: "other" }, { hold: true }, { hold: "restore", generation: 0.5 }, { hold: "restore", open: true },
    { copy: true }, { copy: false, generation: 0 }, { copy: "complete" }, { copy: "other", generation: 0 }, { sending: "complete", generation: 0 }, { complete: 0, generation: 0 }, { copy_complete: true, generation: 0 }, { copy: { a: 1 }, generation: 0 }, { sending: true }, { release: true }, { release: false, generation: 0 }, { looked: true, generation: 0 }, { look: true, generation: 0 }, { records: [], generation: 0 }, { copied: 0, generation: 0 }, { read: true, generation: 0 }, { expire: true }]) {
    assert.equal((await admin(env, "/v1/admin/gate", bad)).status, 400, JSON.stringify(bad));
  }
  for (const bad of [{}, { generation: "0" }, { generation: null }, { generation: 0, read: true }, { generation: 0, after: null }, { generation: 0, after: "a" }, { after: idOf(1) }, []]) assert.equal((await admin(env, "/v1/admin/gate/copy", bad)).status, 400);
  assert.deepEqual(await (await admin(env, "/v1/admin/gate")).json(), { open: true, changes: 0 });
});

test("tokens are compared by the platform, as digests of one size", async () => {
  const compare = mock.method(crypto.subtle, "timingSafeEqual");
  for (const authorization of ["Bearer x", "Bearer " + READOUT_TOKEN.slice(1), "Bearer " + READOUT_TOKEN]) {
    await call(env, "/v1/readout?cohort=all", { headers: { authorization } });
  }
  assert.deepEqual(compare.mock.calls.map(({ arguments: [a, b], result }) => [a.byteLength, b.byteLength, result]), [[32, 32, false], [32, 32, false], [32, 32, true]]);
  compare.mock.restore();
});

test("requests are limited by route and by identifier", async () => {
  env.LIMIT_ID.max = 2;
  assert.deepEqual([await send(1), await send(1), await send(1), await send(2)], [204, 204, 429, 204]);
  env.LIMIT_ROUTE.max = 4;
  assert.equal(await send(3), 429);
  assert.equal((await post(env, "/v1/delete", { secret: secret(1) })).status, 204); // reports cannot block deletions
  assert.equal(rows().length, 1);
});

test("daily limits stop storage, and say so in the readout", async () => {
  const set = (name, n) => env.DB.query("INSERT OR REPLACE INTO counters VALUES (?, ?, ?)", today(), name, n);
  const counter = name => env.DB.query("SELECT n FROM counters WHERE name = ?", name)[0]?.n;
  await send(1);
  assert.deepEqual([counter("new_ids"), counter("writes")], [1, 1]);
  set("new_ids", 999);
  assert.deepEqual([await send(2), await send(3), await send(4)], [204, 429, 429]);
  assert.equal(await send(1, { ready: true }), 204); // known installs are still counted
  assert.deepEqual([counter("new_ids"), counter("writes")], [1_001, 3]);
  set("writes", 19_999);
  assert.deepEqual([await send(1, { cleanup: true }), await send(1, { artifact: true }), await send(2)], [204, 429, 429]);
  assert.equal(counter("writes"), 20_001);
  assert.equal(rows().find(row => row.id === idOf(1)).artifact, 0);
  assert.equal(rows().length, 2);
  assert.match((await readout(env)).coverage_gaps.join(), /\(new_ids\) was reached on 1 of the last 35 days, most recently 2027-03-03.*\(writes\) was reached/);
  mock.timers.setTime(START + DAY);
  assert.equal(await send(3), 204);
});

test("the daily limit refuses only a deletion for an identifier with no rows, no label and no deletion record", async () => {
  const remove = async n => (await post(env, "/v1/delete", { secret: secret(n) })).status;
  const counter = () => env.DB.query("SELECT n FROM counters WHERE name = 'deletions'")[0]?.n;
  for (const n of [1, 2, 3]) await send(n);
  assert.deepEqual([await remove(1), counter()], [204, 1]);
  assert.deepEqual([await remove(1), counter()], [204, 1]); // a repeat stores nothing
  env.DB.query("UPDATE counters SET n = 998 WHERE name = 'deletions'");
  assert.deepEqual([await remove(50), await remove(2), counter()], [204, 204, 1_000]); // with rows or without
  assert.deepEqual([await remove(51), await remove(52)], [429, 429]);
  assert.equal(await remove(3), 204); // the 1,001st and later, with rows: done, and not refused
  assert.deepEqual(rows(), []);
  assert.equal(await send(3), 410);
  assert.equal(await remove(50), 204); // deleted already: nothing is left to do
  await admin(env, "/v1/admin/label", { id: idOf(53), label: "synthetic" });
  assert.equal(await remove(53), 204); // a label is stored about it too
  assert.deepEqual([env.DB.query("SELECT * FROM labels"), counter()], [[], 1_001]);
  assert.equal(env.DELETED.entries.has("deleted:" + idOf(51)), false);
  mock.timers.setTime(START + DAY);
  assert.equal(await remove(51), 204);
});

test("the configuration turns every Cloudflare log off by name", () => {
  const { observability, logpush, tail_consumers, preview_urls } = JSON.parse(read("wrangler.json"));
  assert.deepEqual(observability, { enabled: false, logs: { enabled: false, invocation_logs: false }, traces: { enabled: false }, issues: { enabled: false } });
  assert.deepEqual([logpush, tail_consumers, preview_urls], [false, [], false]);
});

test("a failure inside the Worker gives a fixed answer", async () => {
  const response = await worker.fetch(new Request(ORIGIN + "/v1/day", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) }), { ...env, DB: undefined });
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"error":"unavailable"}');
});
