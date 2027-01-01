import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, mock, test } from "node:test";
import { ADMIN_TOKEN, ORIGIN, READOUT_TOKEN, admin, call, makeEnv, post, readout, runSchedule } from "./test-env.mjs";
import worker from "./worker.mjs";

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
  v: 3, id: idOf(n), day: today(), cli: "2.27", start: "enrollment", install: "new_install",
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
    id: idOf(1), day: "2027-03-03", cli: "2.27", start: "enrollment", install: "new_install", route: 1, surface: 1,
    create_attempted: 1, ready: 0, useful_command: 0, useful_turn: 0, artifact: 0, cleanup: 0, fail_stage: "none", mcp_ops: 0, ttfu: 0,
  }]);
  const everything = JSON.stringify([rows(), ...["deleted", "labels", "weekly", "counters"].map(t => env.DB.query("SELECT * FROM " + t)), [...env.DELETED.entries]]);
  assert.doesNotMatch(everything, /canary|203\.0\.113/);
  assert.deepEqual([...env.LIMIT_ROUTE.keys, ...env.LIMIT_ID.keys], ["day", idOf(1)]);
});

test("the source reads only the headers it documents and never logs", () => {
  const source = ["worker.mjs", "store.mjs", "payload.mjs"].map(f => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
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
    "patch version": body(1, { cli: "2.27.0" }), "version text": body(1, { cli: "2.x" }), "padded version": body(1, { cli: "02.27" }), "version number": body(1, { cli: 2.27 }),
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
  await send(1, { create_attempted: false, mcp_ops: "1", ttfu: "none", route: "unknown", surface: "cli", fail_stage: "command", start: "reset", install: "unknown", cli: "2.28" });
  let [row] = rows();
  assert.deepEqual([row.create_attempted, row.ready, row.useful_turn, row.mcp_ops, row.ttfu, row.route, row.surface], [1, 1, 1, 3, 2, 1, 1]);
  assert.deepEqual([row.fail_stage, row.start, row.install, row.cli], ["command", "enrollment", "new_install", "2.28"]);
  await send(1, { route: "aws", surface: "mcp", fail_stage: "none", mcp_ops: "21_plus", ttfu: "gt1d" });
  const { route, surface, fail_stage, mcp, ttfu } = await readout(env);
  assert.deepEqual([route.mixed, surface.both, fail_stage.none, mcp.ops_buckets["21_plus"], ttfu.gt1d], [1, 1, 1, 1, 1]);
  assert.equal(rows().length, 1);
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
  assert.deepEqual(await response.json(), { deletions: 3, labels: 1, weeks_added: 0 });
  assert.deepEqual(rows(), restored.filter(row => row.id === idOf(4)));
  for (const n of [1, 2, 3]) assert.equal(await send(n), 410);
  assert.equal((await readout(env)).installs.observed, 0); // the label came back too
  assert.equal((await readout(env, "internal")).installs.observed, 1);
});

test("the schedule keeps rows for 35 days and weekly aggregates for 400", async () => {
  const monday = Date.parse("2027-03-01T12:00:00Z");
  mock.timers.setTime(monday);
  await send(1, { ready: true, fail_stage: "boot" });
  await send(2);
  await admin(env, "/v1/admin/label", { id: idOf(2), label: "synthetic" });
  mock.timers.setTime(monday + 6 * DAY);
  // On its own this last row would count as an existing install.
  await send(1, { useful_command: true, ttfu: "gt1d", install: "existing_install" });
  mock.timers.setTime(monday + 34 * DAY);
  await runSchedule(env);
  assert.equal(rows().length, 3);
  assert.deepEqual(env.DB.query("SELECT * FROM weekly"), []);
  mock.timers.setTime(monday + 35 * DAY);
  await runSchedule(env);
  assert.deepEqual(rows().map(row => row.day), ["2027-03-07"]);
  const weekly = env.DB.query("SELECT * FROM weekly");
  const total = (cohort, metric, value) => weekly.find(w => w.cohort === cohort && w.metric === metric && w.value === value)?.installs;
  assert.deepEqual([...new Set(weekly.map(w => w.week))], ["2027-03-01"]);
  assert.deepEqual([total("unlabelled", "observed", "all"), total("unlabelled", "funnel", "useful"), total("unlabelled", "fail_stage", "none"), total("synthetic", "observed", "all")], [1, 1, 1, 1]);
  assert.doesNotMatch(JSON.stringify(weekly), new RegExp(`${idOf(1)}|${idOf(2)}`));
  mock.timers.setTime(monday + 41 * DAY);
  await runSchedule(env); // the week is not added a second time from its last rows
  assert.deepEqual(rows(), []);
  assert.deepEqual(env.DB.query("SELECT * FROM weekly"), weekly);
  mock.timers.setTime(monday + 399 * DAY);
  await runSchedule(env);
  assert.equal(env.DB.query("SELECT * FROM weekly").length, weekly.length);
  mock.timers.setTime(monday + 400 * DAY);
  await runSchedule(env);
  assert.deepEqual(env.DB.query("SELECT * FROM weekly"), []);
  assert.deepEqual(env.DB.query("SELECT * FROM labels"), []);
});

test("rows expire even when KV does not answer, and the failure shows", async () => {
  await sendAgo(35, 1);
  env.DELETED.failing = true;
  await assert.rejects(runSchedule(env));
  assert.deepEqual(rows(), []);
  assert.match((await readout(env)).coverage_gaps.at(-1), /no recorded day/);
  env.DELETED.failing = false;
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

test("the readout counts installs, returns and sample sizes", async () => {
  const useful = { ready: true, useful_command: true };
  await sendAgo(20, 1, { ...useful, ttfu: "le5m" }); await sendAgo(6, 1, useful);   // returned on day 14
  await sendAgo(20, 2, useful); await sendAgo(5, 2, useful);                        // came back on day 15
  await sendAgo(14, 3, { ready: true, useful_turn: true });                         // mature today, never back
  await sendAgo(13, 4, { ready: true, artifact: true }); await sendAgo(1, 4, useful); // returned, but not yet mature
  await sendAgo(20, 5, { ready: true }); await sendAgo(2, 5, { mcp_ops: "1", surface: "mcp", fail_stage: "auth" }); // never useful
  await sendAgo(33, 6, useful); await sendAgo(25, 6, useful);                       // first useful day is before the window
  await sendAgo(29, 7, { start: "rotation", install: "unknown", cleanup: true, route: "aws" });
  await sendAgo(30, 8);                                                             // outside the window
  const result = await readout(env);
  assert.deepEqual(result.installs, {
    observed: 7, by_start: { enrollment: 6, reset: 0, rotation: 1 }, by_install: { new_install: 6, existing_install: 0, unknown: 1 },
  });
  assert.deepEqual(result.return, { mature_with_useful: 3, second_useful_day_within_14d: 1, not_yet_mature: 1 });
  assert.deepEqual(result.funnel, { create_attempted: 7, ready: 6, useful: 5, artifact: 1, cleanup: 1 });
  assert.deepEqual([result.fail_stage.auth, result.fail_stage.none], [1, 6]);
  assert.deepEqual([result.ttfu.le5m, result.ttfu.none], [1, 6]);
  assert.deepEqual([result.mcp.installs_with_ops, result.mcp.ops_buckets["1"], result.mcp.ops_buckets["0"]], [1, 1, 6]);
  assert.deepEqual([result.route.cloudflare, result.route.aws, result.surface.both, result.surface.cli], [6, 1, 1, 6]);
  for (const list of [result.installs.by_start, result.installs.by_install, result.fail_stage, result.ttfu, result.mcp.ops_buckets, result.route, result.surface]) {
    assert.equal(Object.values(list).reduce((a, b) => a + b), result.installs.observed);
  }
  assert.deepEqual(Object.keys(result), ["generated_at", "schema", "cohort", "window_days", "installs", "funnel", "fail_stage", "ttfu", "mcp", "route", "surface", "return", "labels", "coverage_gaps", "retention"]);
  assert.deepEqual([result.schema, result.cohort, result.window_days], [3, "unlabelled", 30]);
  assert.deepEqual(result.retention, { day_rows_days: 35, weekly_aggregates_days: 400, deletion_records_days: 40, database_recovery_days: 30 });
  assert.doesNotMatch(JSON.stringify(result), /[0-9a-f]{32}/);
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
  env.DB.query("INSERT INTO weekly VALUES ('2027-01-04', 'synthetic', 'observed', 'all', 1), ('2027-01-04', 'unlabelled', 'observed', 'all', 1)");
  const response = await admin(env, "/v1/admin/purge", { label: "synthetic" });
  assert.deepEqual(await response.json(), { day_rows: 1, weekly_aggregates: 1 });
  assert.deepEqual(rows().map(row => row.id), [idOf(2)]);
  assert.deepEqual(env.DB.query("SELECT cohort FROM weekly"), [{ cohort: "unlabelled" }]);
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
  set("new_ids", 499);
  assert.deepEqual([await send(2), await send(3), await send(4)], [204, 429, 429]);
  assert.equal(await send(1, { ready: true }), 204); // known installs are still counted
  assert.deepEqual([counter("new_ids"), counter("writes")], [501, 3]);
  set("writes", 19_999);
  assert.deepEqual([await send(1, { cleanup: true }), await send(1, { artifact: true }), await send(2)], [204, 429, 429]);
  assert.equal(counter("writes"), 20_001);
  assert.equal(rows().find(row => row.id === idOf(1)).artifact, 0);
  assert.equal(rows().length, 2);
  assert.match((await readout(env)).coverage_gaps.join(), /\(new_ids\) was reached on 1 of the last 35 days, most recently 2027-03-03.*\(writes\) was reached/);
  // Invented secrets run out, and real ones do not.
  set("unknown_deletes", 500);
  assert.equal((await post(env, "/v1/delete", { secret: secret(50) })).status, 429);
  assert.equal(env.DELETED.entries.size, 0);
  assert.equal((await post(env, "/v1/delete", { secret: secret(1) })).status, 204);
  assert.equal((await post(env, "/v1/delete", { secret: secret(1) })).status, 204);
  mock.timers.setTime(START + DAY);
  assert.equal(await send(3), 204);
});

test("a failure inside the Worker gives a fixed answer", async () => {
  const response = await worker.fetch(new Request(ORIGIN + "/v1/day", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body()) }), { ...env, DB: undefined });
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '{"error":"unavailable"}');
});
