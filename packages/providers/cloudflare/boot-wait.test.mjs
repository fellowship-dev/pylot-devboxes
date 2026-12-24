import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

// The real command against a scripted Worker. Each status read takes the next
// entry of `states`, and the last one repeats until `down`.
const home = mkdtempSync(join(tmpdir(), "pylot-boot-wait-"));
const file = name => join(home, name);
mkdirSync(file("dist"));
writeFileSync(file("profile.json"), JSON.stringify({ origin: "https://fixture.invalid", bindingsFile: file("operator.json"), pylotCliDir: home }));
writeFileSync(file("operator.json"), JSON.stringify({ DEVBOX_ACCESS: "a".repeat(64) }), { mode: 0o600 });
writeFileSync(file("dist/runtime-client.js"), `export const httpRuntimeClient = () => ({
  exec: async () => ({ turnId: "one" }), turn: async () => ({ kind: "exec", exec: { exitCode: 0 } }),
  async *events() { yield { kind: "end", end: { status: "done" } }; } });`);
writeFileSync(file("package.json"), '{"type":"module"}');
writeFileSync(file("control.mjs"), `
import { appendFileSync } from "node:fs";
const { states, up = 202, down = 200 } = JSON.parse(process.env.SCRIPT);
globalThis.fetch = async (url, { body }) => {
  const { pathname, searchParams } = new URL(url);
  const route = pathname.split("/").at(-1), payload = body && JSON.parse(body);
  appendFileSync(process.env.CALLS, route + "\\n");
  if (route === "up") return Response.json(up === 202 ? { id: payload.id, running: true } : { error: "Refused" }, { status: up });
  if (route === "submit") return Response.json({ turnId: "two" });
  if (route === "down" && down !== 200) return new Response(null, { status: down });
  if (route === "down") { states.splice(0, states.length, { state: "terminated", endReason: "operator_stop" });
    return Response.json({ id: payload.id, running: false }); }
  const next = states.length > 1 ? states.shift() : states[0];
  if (!next) return new Response(null, { status: 404 });
  if (next === "lost") throw new Error("connection reset");
  return Response.json({ devbox: { id: searchParams.get("id"), recipe: "web", profile: "claude", port: 8080, remainingSeconds: 600,
    expiresAt: new Date(Date.now() + 600000).toISOString(), ...next } });
};`);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const id = "12345678-1234-4321-8123-123456789abc";
const booting = { state: "booting" }, ready = { state: "ready" };
function run(script, args, env = {}) {
  writeFileSync(file("calls"), "");
  const begun = Date.now();
  const { status, stdout, stderr } = spawnSync(process.execPath,
    ["--import", pathToFileURL(file("control.mjs")).href, cli, "devbox", ...args], { encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: home, PYLOT_CLOUDFLARE_CONFIG: file("profile.json"),
      SCRIPT: JSON.stringify(script), CALLS: file("calls"), ...env } });
  return { status, stdout, stderr, ms: Date.now() - begun, calls: readFileSync(file("calls"), "utf8").trim().split("\n") };
}
// The full ID of a new box is on stderr first and must be in the error too.
function failedUp(script, args = [], env) {
  const result = run(script, ["up", "web", "--wait", ...args], env);
  assert.deepEqual([result.status, result.stdout], [1, ""], result.stderr);
  const [, started, error] = /^Starting (\S{36})\nerror: (.*)\n$/.exec(result.stderr);
  assert.ok(error.includes(started), error);
  return { ...result, id: started, error };
}

test("exec and submit-once wait for a booting box without a caller retry", () => {
  const done = run({ states: [booting, booting, ready] }, ["exec", id, "--", "true"]);
  assert.deepEqual([done.status, done.stdout], [0, ""], done.stderr);
  assert.equal(done.stderr, "Waiting for " + id + " to finish booting\nTurn one\n");
  // Sending the prompt early would burn its request ID.
  const sent = run({ states: [booting, booting, ready] }, ["submit-once", id, id, "task"]);
  assert.deepEqual([sent.status, sent.stdout], [0, "two\n"], sent.stderr);
  assert.deepEqual(sent.calls, ["status", "status", "status", "submit"]);
});

test("exec on a stopped or failed box fails quickly and names the state", () => {
  for (const [box, words] of [
    [{ state: "terminated", endReason: "operator_stop" }, /is terminated \(operator_stop\)/],
    [{ state: "terminated", endReason: "container_exited", readyAt: "2026-01-01T00:00:00.000Z" }, /is terminated \(container_exited\)/],
    [{ state: "terminated" }, /is terminated\. It is no longer running/],
    [{ state: "failed", failure: "clone" }, /failed to boot \(stage: clone\)\. It is still running/],
    [{ state: "terminating" }, /is terminating/],
  ]) {
    const result = run({ states: [box] }, ["exec", id, "--", "true"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, words);
    assert.ok(result.stderr.includes(id) && result.calls.length === 2, result.stderr);
  }
});

test("a request the box can never serve is refused while it boots", () => {
  const states = [{ ...booting, profile: "fixture" }];
  const prompt = run({ states }, ["prompt", id, "task"]);
  assert.match(prompt.stderr, /Model turns require/);
  const long = run({ states }, ["submit-exec", id, "601", "--", "true"]);
  assert.match(long.stderr, /remaining lease/);
  assert.equal(prompt.calls.length + long.calls.length, 4);
});

test("the wait limit can be set and is checked before anything starts", () => {
  const result = run({ states: [booting] }, ["exec", id, "--", "true"], { PYLOT_CLOUDFLARE_WAIT_SECONDS: "1" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /still booting after 1 seconds/);
  for (const value of ["-1", "1.5", "3601", "soon"]) {
    const refused = run({ states: [ready] }, ["up", "web"], { PYLOT_CLOUDFLARE_WAIT_SECONDS: value });
    assert.match(refused.stderr, /whole number of seconds from 0 to 3600/);
    assert.deepEqual(refused.calls, [""]);
  }
});

test("a failed up --wait says which case it was and whether the box still runs", () => {
  const boot = failedUp({ states: [booting, { state: "failed", failure: "clone" }] });
  assert.match(boot.error, /failed to boot \(stage: clone\)\. It is still running until .* Stop it with: pylot-cloudflare devbox down \S{36}$/);
  assert.ok(!boot.calls.includes("down"));
  const exited = failedUp({ states: [{ state: "terminated", endReason: "container_exited" }] });
  assert.match(exited.error, /its container exited during boot\. It is no longer running/);
  const older = failedUp({ states: [{ state: "terminated" }] });
  assert.match(older.error, /it stopped during boot/);
  const slow = failedUp({ states: [booting] }, [], { PYLOT_CLOUDFLARE_WAIT_SECONDS: "1" });
  assert.match(slow.error, /still booting after 1 seconds\. It is still running/);
  // The ID is there even when the reason is not about the box itself.
  assert.match(failedUp({ states: ["lost"] }).error,
    /control request failed.*may still be running until its lease ends\. Stop it with: .* down \S{36}$/);
  assert.match(failedUp({ states: [], up: 409 }).error, /^Refused\. Devbox ID: \S{36}\. If it started/);
});

test("a dropped status read does not end the wait or stop a healthy box", () => {
  const result = run({ states: [booting, "lost", "lost", booting, "lost", ready] }, ["up", "web", "--wait", "--down-on-failure"]);
  assert.deepEqual([result.status, result.calls.includes("down")], [0, false], result.stderr);
  const gone = failedUp({ states: ["lost"] });
  assert.equal(gone.calls.filter(call => call === "status").length, 3);
});

test("--down-on-failure stops only a box that is left, and needs --wait", () => {
  const stopped = failedUp({ states: [{ state: "failed", failure: "clone" }] }, ["--down-on-failure"]);
  assert.match(stopped.error, /stage: clone.*It has now been stopped\.$/);
  assert.doesNotMatch(stopped.error, /Stop it with/);
  assert.equal(stopped.calls.at(-1), "down");
  const unread = failedUp({ states: ["lost"] }, ["--down-on-failure"]);
  assert.match(unread.error, /It has now been stopped\.$/);
  assert.equal(unread.calls.at(-1), "down");
  const unconfirmed = failedUp({ states: ["lost"], down: 500 }, ["--down-on-failure"]);
  assert.match(unconfirmed.error, /Stopping it was not confirmed\. Check it with: pylot-cloudflare devbox status \S{36}$/);
  for (const script of [{ states: [], up: 409 }, { states: [{ state: "terminated", endReason: "container_exited" }] }]) {
    assert.ok(!failedUp(script, ["--down-on-failure"]).calls.includes("down"));
  }
  const ok = run({ states: [ready] }, ["up", "web", "--wait", "--down-on-failure"]);
  assert.match(ok.stdout, /^\S{36}\n$/);
  assert.ok(!ok.calls.includes("down"));
  assert.match(run({ states: [ready] }, ["up", "web", "--down-on-failure"]).stderr, /Invalid up arguments/);
});
