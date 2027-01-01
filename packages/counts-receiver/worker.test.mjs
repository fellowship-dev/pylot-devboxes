import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, mock, test } from "node:test";
import { ADMIN_TOKEN, ORIGIN, READOUT_TOKEN, admin, call, makeEnv, post, readout, runSchedule } from "./test-env.mjs";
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
const body = (n = 1, changes = {}) => ({
  v: 3, id: idOf(n), day: today(), start: "enrollment", install: "new_profile",
  route: "cloudflare", surface: "cli", create_attempted: true, ready: false, useful_command: false,
  useful_turn: false, artifact: false, cleanup: false, fail_stage: "none", mcp_ops: "0", ttfu: "none", ...changes,
});
const send = async (...args) => (await post(env, "/v1/day", body(...args))).status;
const rows = () => env.DB.query("SELECT * FROM days ORDER BY id, day");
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
    create_attempted: 1, ready: 0, useful_command: 0, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 0, ttfu: 0,
  }]);
  const everything = JSON.stringify([rows(), ...["deleted", "labels", "counters"].map(t => env.DB.query("SELECT * FROM " + t)), [...env.DELETED.entries]]);
  assert.doesNotMatch(everything, /canary|203\.0\.113/);
  assert.deepEqual([...env.LIMIT_ROUTE.keys, ...env.LIMIT_ID.keys], ["day", idOf(1)]);
});

test("the source reads only the headers it documents and never logs", () => {
  const source = ["worker.mjs", "store.mjs", "payload.mjs"].map(read).join("\n");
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
  await send(1, { route: "aws", surface: "mcp", fail_stage: "none", mcp_ops: "21_plus", ttfu: "gt1d" });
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
  const restored = rows();
  for (const n of [1, 2, 3]) await post(env, "/v1/delete", { secret: secret(n) });
  // A restore to before the deletions: old rows back, later rows gone.
  env.DB.query("DELETE FROM deleted"); env.DB.query("DELETE FROM labels"); env.DB.query("DELETE FROM days");
  for (const row of restored) env.DB.query(`INSERT INTO days VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
  const response = await admin(env, "/v1/admin/reapply-deletions");
  assert.deepEqual(await response.json(), { deletions: 3, labels: 1 });
  assert.deepEqual(rows(), restored.filter(row => row.id === idOf(4)));
  for (const n of [1, 2, 3]) assert.equal(await send(n), 410);
  assert.equal((await readout(env)).installs.observed, 0); // the label came back too
  assert.equal((await readout(env, "internal")).installs.observed, 1);
});

test("a readout after a restore counts nothing that was deleted or has expired", async () => {
  await sendAgo(20, 1, { useful_command: true }); await sendAgo(20, 2, { useful_command: true });
  await sendAgo(36, 3); await sendAgo(33, 4);
  await admin(env, "/v1/admin/label", { id: idOf(2), label: "synthetic" });
  const before = rows();
  await post(env, "/v1/delete", { secret: secret(1) });
  env.DB.query("DELETE FROM deleted"); env.DB.query("DELETE FROM labels"); env.DB.query("DELETE FROM days");
  for (const row of before) env.DB.query(`INSERT INTO days VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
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
  for (const gap of [/^Lost sends/, /^Failures before enrollment/, /^Same-day recovered failures/, /^Re-enrollment after disable/]) {
    assert.equal(coverage_gaps.filter(text => gap.test(text)).length, 1, gap);
  }
  assert.ok(coverage_gaps.every(text => text.length <= 400));
  assert.doesNotMatch(JSON.stringify(await readout(env, "all")), /[0-9a-f]{32}/);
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
  const privates = [["GET", "/v1/readout?cohort=all", READOUT_TOKEN], ["POST", "/v1/admin/label", ADMIN_TOKEN], ["POST", "/v1/admin/purge", ADMIN_TOKEN], ["POST", "/v1/admin/reapply-deletions", ADMIN_TOKEN]];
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

test("the daily limit on deletions never refuses an install that has rows", async () => {
  const remove = async n => (await post(env, "/v1/delete", { secret: secret(n) })).status;
  const counter = () => env.DB.query("SELECT n FROM counters WHERE name = 'deletions'")[0]?.n;
  for (const n of [1, 2, 3]) await send(n);
  assert.deepEqual([await remove(1), counter()], [204, 1]);
  assert.deepEqual([await remove(1), counter()], [204, 1]); // a repeat stores nothing
  env.DB.query("UPDATE counters SET n = 998 WHERE name = 'deletions'");
  assert.deepEqual([await remove(50), await remove(2), counter()], [204, 204, 1_000]); // with rows or without
  assert.deepEqual([await remove(51), await remove(52)], [429, 429]);
  assert.equal(await remove(3), 204);
  assert.deepEqual(rows(), []);
  assert.equal(await send(3), 410);
  assert.equal(await remove(50), 204);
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
