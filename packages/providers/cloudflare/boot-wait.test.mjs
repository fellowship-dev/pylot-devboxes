import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CloudflareProvider } from "./provider.mjs";

// The real command against a scripted Worker. Each status read takes the next
// entry of `states`, and the last one repeats until `down`.
const id = "12345678-1234-4321-8123-123456789abc";
const home = mkdtempSync(join(tmpdir(), "pylot-boot-wait-"));
const file = name => join(home, name);
mkdirSync(file("dist"));
writeFileSync(file("profile.json"), JSON.stringify({ origin: "https://fixture.invalid", bindingsFile: file("operator.json"), pylotCliDir: home }));
writeFileSync(file("operator.json"), JSON.stringify({ DEVBOX_ACCESS: "a".repeat(64) }), { mode: 0o600 });
// What reaches the guest is kept in the file "sent".
writeFileSync(file("dist/runtime-client.js"), `import { writeFileSync } from "node:fs";
const send = value => { writeFileSync(process.env.SENT, JSON.stringify(value)); return { turnId: "one" }; };
const missing = path => {
  if (process.env.MISSING_TURN !== path) return;
  throw Object.assign(new Error("runtime " + path + ": HTTP 404"), { status: 404, path });
};
export const httpRuntimeClient = () => ({
  exec: async ({ argv }) => send(argv), prompt: async ({ prompt }) => send(prompt), turns: async () => [{ turnId: "one" }],
  turn: async () => {
    missing("/v1/turns/one");
    return { kind: "exec", exec: { exitCode: 0 } };
  },
  async *events() {
    missing("/v1/turns/one/events");
    for (const event of JSON.parse(process.env.EVENTS ?? "[]")) yield { kind: "event", event };
    yield { kind: "end", end: { status: "done" } }; } });`);
writeFileSync(file("package.json"), '{"type":"module"}');
writeFileSync(file("control.mjs"), `
import { appendFileSync, writeFileSync } from "node:fs";
const { states, up = 202, down = 200, labels = true, unknownToken, version, recipes = {}, interrupt, signal = "SIGINT", skip } = JSON.parse(process.env.SCRIPT);
let { full = 0 } = JSON.parse(process.env.SCRIPT);
// "skip" moves the clock on: by that many seconds at a refused up, and by 61 at each status read.
let later = 0;
const clock = Date.now;
if (skip) Date.now = () => clock() + later;
const box = (id, state) => ({ id, recipe: "web", profile: "claude", port: 8080, remainingSeconds: 600,
  expiresAt: new Date(Date.now() + 600000).toISOString(), ...state });
globalThis.fetch = async (url, { body }) => {
  const { pathname, searchParams } = new URL(url);
  const route = pathname.split("/").at(-1), payload = body && JSON.parse(body);
  appendFileSync(process.env.CALLS, route + "\\n");
  if (unknownToken) return new Response(null, { status: 404 });
  if (route === "status" && states[0]?.faultStatus) return new Response(states[0].faultStatus, { status: states[0].code });
  if (route === "usage") return Response.json(states[0]);
  if (route === "stopped-turns" && states[0]?.fault) return new Response(states[0].fault, { status: states[0].code });
  if (route === "stopped-turns") return states[0]?.snapshot ? Response.json(states[0].snapshot) : new Response(null, { status: 404 });
  if (route === "recipes") return Response.json({ version, recipes });
  if (route === "status" && !searchParams.has("id"))
    return Response.json({ devboxes: states.map(state => box("${id}", state)) });
  if (route === "up" && interrupt === "asleep") setTimeout(() => process.kill(process.pid, signal), 300);
  if (route === "up" && interrupt === "asking") {
    process.kill(process.pid, signal);
    await new Promise(done => setTimeout(done, 100));
  }
  if (route === "up" && full > 0 && skip) later += skip * 1000;
  if (route === "up" && full-- > 0) return Response.json({ error: "The configured concurrent devbox limit has been reached" }, { status: 409 });
  if (route === "up") return Response.json(up === 202 ? { id: payload.id, running: true, ...(labels && { label: payload.label }) } : { error: "Refused" }, { status: up });
  if (route === "submit") {
    writeFileSync(process.env.SENT, JSON.stringify(payload.prompt));
    return Response.json({ turnId: "two" });
  }
  if (route === "down" && down !== 200) return new Response(null, { status: down });
  if (route === "down") { states.splice(0, states.length, { state: "terminated", endReason: "operator_stop" });
    return Response.json({ id: payload.id, running: false }); }
  if (interrupt === "booting") {
    process.kill(process.pid, signal);
    await new Promise(done => setTimeout(done, 100));
  }
  if (skip) later += 61_000;
  const next = states.length > 1 ? states.shift() : states[0];
  if (!next) return new Response(null, { status: 404 });
  if (next === "lost") throw new TypeError("fetch failed", { cause: Object.assign(new Error("private detail"), { code: "ECONNRESET" }) });
  if (next === "error") return new Response(null, { status: 500 });
  return Response.json({ devbox: box(searchParams.get("id"), next) });
};`);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const booting = { state: "booting" }, ready = { state: "ready" };
function run(script, args, env = {}) {
  writeFileSync(file("calls"), "");
  writeFileSync(file("sent"), "null");
  const begun = Date.now();
  const { status, signal, stdout, stderr } = spawnSync(process.execPath,
    ["--import", pathToFileURL(file("control.mjs")).href, cli,
      ...(args[0].startsWith("-") ? [] : ["devbox"]), ...args], { encoding: "utf8", env: {
      PATH: process.env.PATH, HOME: home, PYLOT_CLOUDFLARE_CONFIG: file("profile.json"),
      SCRIPT: JSON.stringify(script), CALLS: file("calls"), SENT: file("sent"), ...env } });
  return { status, signal, stdout, stderr, ms: Date.now() - begun, calls: readFileSync(file("calls"), "utf8").trim().split("\n"),
    sent: JSON.parse(readFileSync(file("sent"), "utf8")) };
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
    /connection to the Worker failed \(ECONNRESET\)\. This is not an answer from the Worker\. .*may still be running until its lease ends\. Stop it with: .* down \S{36}$/);
  assert.match(failedUp({ states: [], up: 409 }).error, /^Refused\. Devbox ID: \S{36}\. If it started.* devbox status \S{36}$/);
});

test("plain up waits for a slot and returns the ID before readiness", () => {
  const won = run({ states: [booting], full: 1 }, ["up", "web"]);
  assert.equal(won.status, 0, won.stderr);
  assert.match(won.stdout, /^\S{36}\n$/);
  assert.equal(won.stderr, "Starting " + won.stdout + "Every devbox slot is taken. Waiting up to 180 seconds for a free one.\nThe next lease ends in 600 seconds.\n");
  assert.deepEqual(won.calls, ["up", "status", "up"]);
  const free = run({ states: [booting] }, ["up", "web"]);
  assert.equal(free.status, 0, free.stderr);
  assert.match(free.stdout, /^\S{36}\n$/);
  assert.equal(free.stderr, "Starting " + free.stdout);
  assert.deepEqual(free.calls, ["up"]);
});

test("up --no-wait-for-slot refuses the first slot conflict", () => {
  for (const args of [[], ["--wait"]]) {
    const refused = run({ states: [ready], full: 1 }, ["up", "web", "--no-wait-for-slot", ...args]);
    assert.deepEqual([refused.status, refused.stdout, refused.calls], [1, "", ["up"]], refused.stderr);
    assert.match(refused.stderr, /\nerror: The configured concurrent devbox limit has been reached\. No devbox was started\. Remove --no-wait-for-slot to wait for a free slot\.\n$/);
  }
  const readyBox = run({ states: [ready] }, ["up", "web", "--no-wait-for-slot", "--wait"]);
  assert.equal(readyBox.status, 0, readyBox.stderr);
  assert.deepEqual(readyBox.calls, ["up", "status"]);
});

test("plain up with a zero slot wait checks once and reports how to proceed", () => {
  const refused = run({ states: [ready], full: 1 }, ["up", "web"], { PYLOT_CLOUDFLARE_WAIT_SECONDS: "0" });
  assert.deepEqual([refused.status, refused.stdout, refused.calls], [1, "", ["up"]]);
  assert.match(refused.stderr, /\nerror: No devbox slot became free in 0 seconds\. No devbox was started, so there is nothing to stop\. Try again when a slot is free\.\n$/);
});

test("up --wait waits for a slot and then waits for readiness", () => {
  const won = run({ states: [ready], full: 1 }, ["up", "web", "--wait"]);
  assert.equal(won.status, 0, won.stderr);
  assert.match(won.stdout, /^\S{36}\n$/);
  assert.equal(won.stderr, "Starting " + won.stdout + "Every devbox slot is taken. Waiting up to 180 seconds for a free one.\nThe next lease ends in 600 seconds.\n");
  assert.deepEqual(won.calls, ["up", "status", "up", "status"]);
  const never = run({ states: [ready], full: 99 }, ["up", "web", "--wait", "--down-on-failure"], { PYLOT_CLOUDFLARE_WAIT_SECONDS: "1" });
  assert.deepEqual([never.status, never.stdout, never.calls], [1, "", ["up", "status", "up"]]);
  // Won with 2 of 180 seconds left: the boot gets 60, not 180 more.
  const late = run({ states: [booting], full: 1, skip: 178 }, ["up", "web", "--wait"]);
  assert.match(late.stderr, /still booting after 6\d seconds/);
  assert.match(never.stderr, /\nerror: No devbox slot became free in 1 seconds\. No devbox was started, so there is nothing to stop\. Try again when a slot is free\.\n$/);
});

test("Ctrl-C ends the wait for a slot, and names a box that started meanwhile", () => {
  const asleep = run({ states: [ready], full: 99, interrupt: "asleep" }, ["up", "web", "--wait"]);
  assert.deepEqual([asleep.status, asleep.stdout, asleep.calls], [1, "", ["up", "status"]]);
  assert.match(asleep.stderr, /\nerror: Interrupted while waiting for a free devbox slot\. No devbox was started\.\n$/);
  assert.ok(asleep.ms < 4000, String(asleep.ms));
  const terminated = run({ states: [ready], full: 99, interrupt: "asleep", signal: "SIGTERM" }, ["up", "web", "--wait"]);
  assert.deepEqual([terminated.status, terminated.signal, terminated.stderr], [1, null, asleep.stderr.replace(/\S{36}/, terminated.stderr.match(/\S{36}/)[0])]);
  // No second question to the Worker once the user has ended the wait.
  const refused = run({ states: [ready], full: 99, interrupt: "asking" }, ["up", "web", "--wait"]);
  assert.deepEqual([refused.status, refused.calls], [1, ["up"]], refused.stderr);
  // Once the box has started, a signal ends the client as usual.
  const boot = run({ states: [booting], interrupt: "booting" }, ["up", "web", "--wait"]);
  assert.deepEqual([boot.signal, boot.calls], ["SIGINT", ["up", "status"]]);
  const asking = failedUp({ states: [ready], interrupt: "asking" });
  assert.match(asking.error, /^Interrupted, but the Cloudflare devbox \S{36} had just started\. .* Stop it with: pylot-cloudflare devbox down \S{36}$/);
  const stopped = failedUp({ states: [ready], interrupt: "asking" }, ["--down-on-failure"]);
  assert.match(stopped.error, /had just started\. .* It has now been stopped\.$/);
  assert.equal(stopped.calls.at(-1), "down");
});

test("one or two bad status reads do not end the wait or stop a healthy box", () => {
  for (const [bad, words] of [["lost", /failed \(ECONNRESET\)/], ["error", /^Cloudflare status\S* returned HTTP 500\. .*may still be running/]]) {
    const result = run({ states: [booting, bad, bad, booting, bad, ready] }, ["up", "web", "--wait", "--down-on-failure"]);
    assert.deepEqual([result.status, result.calls.includes("down")], [0, false], result.stderr);
    const gone = failedUp({ states: [bad] });
    assert.match(gone.error, words);
    assert.equal(gone.calls.filter(call => call === "status").length, 3);
  }
});

test("a lost connection repeats reads, up and down, and a 5xx answer repeats only reads", async t => {
  const outage = cause => new TypeError("fetch failed", { cause });
  const refusedTo = { code: "UND_ERR_CONNECT_TIMEOUT", message: "https://fixture.invalid" };
  let answers, pauses, sent;
  t.mock.method(globalThis, "fetch", async () => {
    sent++;
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const provider = new CloudflareProvider({ origin: "https://fixture.invalid", access: "a".repeat(64), pause: async () => { pauses++; } });
  const ask = async (call, ...script) => {
    [answers, pauses, sent] = [script, 0, 0];
    const result = await call().catch(error => error);
    return [result, sent, pauses];
  };
  const lost = outage(refusedTo), timeout = new DOMException("late", "TimeoutError");
  // The headers arrive and the rest does not.
  const cutOff = () => new Response(new ReadableStream({ start: body =>
    body.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } })) }));
  for (const [call, body] of [[() => provider.list(), { devboxes: [] }], [() => provider.recipes(), { recipes: {} }],
    [() => provider.get(id), { devbox: { id } }], [() => provider.lifecycle("web"), { attempts: [] }]]) {
    for (const bad of [[lost, timeout], [cutOff(), cutOff()], [new Response(null, { status: 500 }), new Response("busy", { status: 503 })], [lost, new Response(null, { status: 502 })]]) {
      const [result, ...counts] = await ask(call, ...bad, Response.json(body));
      assert.deepEqual([result, counts], [Object.values(body)[0], [3, 2]]);
    }
    const [error, ...failed] = await ask(call, lost);
    assert.deepEqual([error.message, failed], ["The connection to the Worker failed (UND_ERR_CONNECT_TIMEOUT). This is not an answer from the Worker.", [3, 2]]);
  }
  assert.match((await ask(() => provider.recipeSecrets("web"), lost))[0].message, /UND_ERR_CONNECT_TIMEOUT/);
  assert.match((await ask(() => provider.list(), timeout))[0].message, /\(TIMEOUT\)/);
  const [failed, ...tried] = await ask(() => provider.list(), new Response(null, { status: 500 }));
  assert.deepEqual([failed.message, tried], ["Cloudflare status returned HTTP 500", [3, 2]]);
  assert.deepEqual((await ask(() => provider.terminate(id), cutOff(), Response.json({ id, running: false }))), [{ verified: true, state: "terminated" }, 2, 1]);
  const [unread, ...single] = await ask(() => provider.submit(id, id, "task"), cutOff());
  assert.match(unread.message, /\(UND_ERR_SOCKET\).* Inspect the devbox before retrying\.$/);
  assert.deepEqual(single, [1, 0]);
  // A 4xx and a refused redirect are final at once.
  for (const status of [400, 404, 409, 429]) assert.deepEqual((await ask(() => provider.list(), new Response(null, { status }))).slice(1), [1, 0]);
  assert.deepEqual((await ask(() => provider.list(), outage(new Error("unexpected redirect")))).slice(1), [1, 0]);
  for (const [call, ...expected] of [[() => provider.create({ devboxId: id, recipe: "web" }), 3, 2], [() => provider.terminate(id), 3, 2],
    [() => provider.submit(id, id, "task"), 1, 0], [() => provider.revokeInference(id), 1, 0]]) {
    const [error, ...counts] = await ask(call, lost);
    assert.match(error.message, /\(UND_ERR_CONNECT_TIMEOUT\).* Inspect the devbox before retrying\.$/);
    assert.deepEqual(counts, expected);
    const [answered, ...posted] = await ask(call, new Response(null, { status: 500 }));
    assert.match(answered.message, /returned HTTP 500$/);
    assert.deepEqual(posted, [1, 0]);
  }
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

test("a refused start stopped by the flag still ends its error with a usable command or a full stop", () => {
  const lost = failedUp({ states: ["lost"], up: 500, down: 500 }, ["--down-on-failure"]);
  assert.match(lost.error, /HTTP 500\. Devbox ID: \S{36}\. Stopping it was not confirmed\. Check it with: .* devbox status \S{36}$/);
  const stopped = failedUp({ states: [booting], up: 500 }, ["--down-on-failure"]);
  assert.match(stopped.error, /Devbox ID: \S{36}\. It has now been stopped\.$/);
});

test("help is printed for every command without a profile or a request", () => {
  const nowhere = { PYLOT_CLOUDFLARE_CONFIG: file("absent.json") };
  const help = args => {
    const result = run({ states: [] }, args, nowhere);
    assert.deepEqual([result.status, result.stderr, result.calls], [0, "", [""]], JSON.stringify(args));
    assert.match(result.stdout, /^pylot-cloudflare devbox <command>\n/);
  };
  for (const command of ["build", "lifecycle", "verify", "builds", "promote", "rollback", "up", "ls", "list", "usage", "export", "recipes",
    "version", "status", "push", "forward", "prompt", "submit", "submit-once", "cancel", "turns", "submit-exec", "exec", "wait", "inference-receipt",
    "revoke-inference", "down"]) help([command, "--help"]);
  for (const args of [["--help"], ["-h"], ["up", "-h"], ["up", "web", "--help"], ["status", id, "-h"], ["exec", id, "--help"],
    ["prompt", "--help", "text"]]) help(args);
  const unknown = run({ states: [] }, ["suspend", "--help"], nowhere);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unsupported command/);
});

test("a help flag in a guest command or in prompt text is passed on", () => {
  const sent = (...args) => {
    const result = run({ states: [ready] }, args);
    assert.equal(result.status, 0, result.stderr);
    return result.sent;
  };
  assert.deepEqual(sent("exec", id, "--", "npm", "--help"), ["npm", "--help"]);
  assert.deepEqual(sent("submit-exec", id, "60", "--", "npm", "-h"), ["npm", "-h"]);
  assert.equal(sent("prompt", id, "--help"), "--help");
  assert.equal(sent("submit", id, "Add", "-h", "to the script"), "Add -h to the script");
  assert.equal(sent("submit-once", id, id, "--help", "is broken"), "--help is broken");
});

test("a source checkout prints that it has no release version", () => {
  const result = run({ states: [] }, ["--version"], { PYLOT_CLOUDFLARE_CONFIG: file("absent.json") });
  assert.deepEqual([result.status, result.stdout], [0, "source checkout, no release version\n"], result.stderr);
});

test("version prints both versions with one request, and unknown for a Worker that states none", () => {
  const client = "client source checkout, no release version\n";
  for (const [stated, shown] of [["9.8.7", "9.8.7"], ["9.8.7-rc.1", "9.8.7-rc.1"], [undefined, "unknown"], ["\u001b[31m9.8.7", "unknown"], [9, "unknown"]]) {
    const result = run({ states: [], version: stated }, ["version"]);
    assert.deepEqual([result.status, result.stdout, result.stderr, result.calls], [0, client + "worker " + shown + "\n", "", ["recipes"]]);
  }
  const refused = run({ states: [], unknownToken: true }, ["version"]);
  assert.deepEqual([refused.status, refused.stdout], [1, client]);
  assert.match(refused.stderr, /did not accept this operator token/);
});

test("recipes prints the Worker's JSON, and --names one line per recipe", () => {
  const recipes = { web: { kind: "runtime", port: 8080, profile: "claude", leaseSeconds: 2100 }, "short-1": { kind: "runtime", port: 8080, profile: "fixture", leaseSeconds: 170 },
    pages: { kind: "runtime", port: 8080, profile: "codex", previewPort: 3000, browser: "chromium", leaseSeconds: 1200 }, old: { kind: "pony", port: 8787, profile: "none" } };
  const printed = (...args) => {
    const { status, stdout, stderr, calls } = run({ states: [], recipes }, ["recipes", ...args]);
    assert.deepEqual([status, stderr, calls], [0, "", ["recipes"]]);
    return stdout;
  };
  assert.equal(printed(), JSON.stringify(recipes, null, 2) + "\n");
  assert.equal(printed("--names"), "web claude 35 min\nshort-1 fixture 2 min\npages codex 20 min browser\nold none ? min\n");
  assert.match(run({ states: [] }, ["recipes", "web", "--names"]).stderr, /Unsupported command or arguments/);
  assert.match(run({ states: [] }, ["--help"]).stdout, /\n  recipes --names  /);
});

test("ls and list print the label of a box that has one", () => {
  const states = [ready, { ...ready, label: "run-42" }, { state: "terminated", remainingSeconds: 0, label: "run-42", endReason: "operator_stop" }];
  for (const command of ["ls", "list"]) {
    const { status, stdout, stderr } = run({ states }, [command, "--all"]);
    assert.equal(status, 0, stderr);
    const lines = stdout.trimEnd().split("\n");
    assert.match(lines[0], /\(600s remaining\)$/);
    assert.match(lines[1], /\(600s remaining\) label run-42$/);
    assert.match(lines[2], / label run-42 ended operator_stop$/);
  }
  assert.equal(JSON.parse(run({ states }, ["list", "--json"]).stdout)[1].label, "run-42");
});

test("up --label reaches the Worker, and an older Worker that drops it is named", () => {
  const kept = run({ states: [ready] }, ["up", "web", "--label", "run-42"]);
  assert.match(kept.stderr, /^Starting \S{36}\n$/);
  const dropped = run({ states: [ready], labels: false }, ["up", "web", "--label", "run-42", "--wait"]);
  assert.equal(dropped.status, 0);
  assert.match(dropped.stdout, /^\S{36}\n$/);
  assert.match(dropped.stderr, /did not record the label/);
  assert.equal(run({ states: [ready], labels: false }, ["up", "web"]).stderr.trim().split("\n").length, 1);
  const refused = run({ states: [ready] }, ["up", "web", "--label", "two words"]);
  assert.match(refused.stderr, /^error: Invalid --label/);
  assert.deepEqual([refused.status, refused.calls], [1, [""]]);
});

test("ls, recipes and status name the token, and only a real unknown ID is called unknown", () => {
  for (const args of [["ls"], ["ls", "--all", "--json"], ["recipes"], ["status", id], ["status", id.slice(0, 8)], ["down", id]]) {
    const result = run({ states: [], unknownToken: true }, args);
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    assert.match(result.stderr, /did not accept this operator token, or the origin is wrong/);
    assert.ok(result.stderr.includes(file("operator.json")), result.stderr);
    assert.doesNotMatch(result.stderr, /No Cloudflare devbox matches|DEVBOX_ACCESS|a{64}/);
  }
  for (const input of [id, id.slice(0, 8)]) {
    const result = run({ states: [] }, ["status", input]);
    assert.deepEqual([result.status, result.stderr], [1, "error: No Cloudflare devbox matches that ID\n"]);
  }
});

test("up with a refused token says so and claims no box", () => {
  for (const args of [[], ["--wait"], ["--wait", "--down-on-failure"]]) {
    const { status, stdout, stderr, calls } = run({ states: [], unknownToken: true }, ["up", "web", ...args]);
    assert.deepEqual([status, stdout, calls], [1, "", ["up"]]);
    assert.match(stderr, /^Starting \S{36}\nerror: The Worker did not accept this operator token.* is bound on the Worker\.\n$/);
  }
});

test("wait explains unsupported timeouts before contacting a box", () => {
  for (const args of [[id, "one", "--timeout", "5"], [id, "--timeout=5"], ["--timeout", "5"]]) {
    const result = run({}, ["wait", ...args]);
    assert.deepEqual([result.status, result.stdout, result.calls], [1, "", [""]]);
    assert.match(result.stderr, /wait does not accept --timeout.*wait <id> <turn-id>.*turn ends or the lease expires/);
  }
});

test("turns on a stopped box says so and names the usage export", () => {
  for (const [state, words] of [[{ endReason: "lease_expired" }, / has stopped \(lease_expired\), .* devbox usage --turns /],
    [{}, / has stopped, .* devbox usage --turns /]]) {
    const result = run({ states: [{ state: "terminated", ...state }] }, ["turns", id]);
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    assert.match(result.stderr, words);
  }
  const running = run({ states: [ready] }, ["turns", id]);
  assert.deepEqual([running.status, running.stdout], [0, '[{"turnId":"one"}]\n'], running.stderr);
});

test("exec, prompt and wait give the same advice when an acknowledged turn returns 404", () => {
  for (const path of ["/v1/turns/one/events", "/v1/turns/one"]) {
    const wait = run({ states: [ready] }, ["wait", id, "one"], { MISSING_TURN: path });
    assert.equal(wait.status, 1, wait.stderr);
    assert.match(wait.stderr, /The turn may have run even if it is not listed/);
    assert.ok(wait.stderr.includes("pylot-cloudflare devbox status " + id), wait.stderr);
    assert.ok(wait.stderr.includes("pylot-cloudflare devbox turns " + id), wait.stderr);

    for (const [args, sent] of [[["exec", id, "--", "true"], ["true"]], [["prompt", id, "go"], "go"]]) {
      const result = run({ states: [ready] }, args, { MISSING_TURN: path });
      assert.deepEqual([result.status, result.stdout, result.sent], [1, "", sent], result.stderr);
      assert.equal(result.stderr, wait.stderr);
    }
  }
});

test("a command's output is passed on unchanged, and its stderr stays apart", () => {
  const events = [["stdout", "one\ntw"], ["stderr", "bad"], ["stdout", "o\n \n\n"], ["stderr", " news\n"], ["stdout", "end"]]
    .map(([name, output]) => ({ type: "tool_result", id: "one", name, output }));
  events.push({ type: "warning", message: "exec output truncated" });
  for (const args of [["exec", id, "--", "true"], ["wait", id, "one"]]) {
    const result = run({ states: [ready] }, args, { EVENTS: JSON.stringify(events) });
    assert.deepEqual([result.status, result.stdout], [0, "one\ntwo\n \n\nend"], result.stderr);
    assert.equal(result.stderr, "Turn one\nbad news\nwarning: exec output truncated\n");
  }
  // The result of an agent's tool still ends its own line.
  const tool = [{ type: "tool_result", id: "two", name: "Bash", output: "listed\n\n" }];
  assert.equal(run({ states: [ready] }, ["prompt", id, "go"], { EVENTS: JSON.stringify(tool) }).stdout, "listed\n");
});

test("a reader that closes a pipe early ends exec quietly, and only exec", () => {
  // More than a pipe holds, so a later write always finds the reader gone.
  const lines = name => Array.from({ length: 90 }, () => ({ type: "tool_result", id: "one", name, output: "x".repeat(999) + "\n" }));
  const piped = (script, events, args) => spawnSync("bash", ["-c", script, process.execPath,
    "--import", pathToFileURL(file("control.mjs")).href, cli, "devbox", ...args], { encoding: "utf8", env: {
    PATH: process.env.PATH, HOME: home, PYLOT_CLOUDFLARE_CONFIG: file("profile.json"),
    SCRIPT: JSON.stringify({ states: [ready] }), CALLS: file("calls"), SENT: file("sent"), EVENTS: JSON.stringify(events) } });
  const exec = ["exec", id, "--", "true"];
  const out = piped('"$0" "$@" | head -c 1; echo " ${PIPESTATUS[0]}"', lines("stdout"), exec);
  assert.deepEqual([out.stdout, out.stderr], ["x 141\n", "Turn one\n"]);
  // Losing the reader of stderr does not cost the command's stdout.
  const kept = piped('"$0" "$@" 2> >(head -c 1 >/dev/null)', [...lines("stderr"), { type: "tool_result", id: "one", name: "stdout", output: "kept" }], exec);
  assert.deepEqual([kept.status, kept.stdout], [0, "kept"]);
  // `up` did its work, so its exit code must not suggest otherwise.
  const up = piped('"$0" "$@" | true; echo "${PIPESTATUS[0]}"', [], ["up", "web"]);
  assert.equal(up.stdout, "0\n", up.stderr);
});

test("turns prints the marked snapshot after down", () => {
  const snapshot = { devboxId: id, contentFree: true, turns: [{ id, kind: "exec", status: "done", exitCode: 0,
    startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:01.000Z" }] };
  const result = run({ states: [{ state: "terminated", snapshot }] }, ["turns", id]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), snapshot);
  for (const bad of [{ ...snapshot, devboxId: crypto.randomUUID() }, { ...snapshot, contentFree: false },
    { ...snapshot, turns: [{ ...snapshot.turns[0], result: "private" }] }]) {
    const refused = run({ states: [{ state: "terminated", snapshot: bad }] }, ["turns", id]);
    assert.deepEqual([refused.status, refused.stdout], [1, ""]);
    assert.doesNotMatch(refused.stderr, /private/);
  }
});

test("stopped read refuses a foreign status ID or untrusted end reason before lookup", () => {
  for (const key of [id, id.slice(0, 8)]) {
    for (const fields of [{ id: crypto.randomUUID() }, { id: [id] }, { id: id.slice(0, 12) }, { endReason: "private" }]) {
      const state = { state: "terminated", ...fields, snapshot: { devboxId: fields.id ?? id, contentFree: true, turns: [] } };
      const result = run({ states: [state] }, ["turns", key]);
      assert.deepEqual([result.calls, result.status, result.stdout], [["status"], 1, ""]);
      assert.doesNotMatch(result.stderr, /private/);
    }
  }
});

test("stopped read never forwards control errors or parser diagnostics", () => {
  for (const [code, fault] of [[409, '{"error":"private"}'], [200, 'private']]) {
    const result = run({ states: [{ state: "terminated", code, fault }] }, ["turns", id]);
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    assert.doesNotMatch(result.stderr, /private/);
  }
});

test("usage readback rejects unexpected gap fields and causes before printing", () => {
  const since = "2026-01-01T00:00:00.000Z", until = "2026-01-02T00:00:00.000Z";
  const args = ["usage", "--turns", "--account", "sample", "--since", since, "--until", until, "--json"];
  const read = gap => run({ states: [{ schema: "pylot.usage.v1", provider: "cloudflare", account: "sample",
    namespace: "pylot-cloudflare", region: "global", since, until, observedAt: until, retainedFrom: since,
    turns: [], complete: false, gaps: [gap] }] }, args);
  const gap = { devboxId: id, turnId: null, reason: "interrupted" };
  for (const valid of [gap, { ...gap, endReason: "operator_stop" }]) {
    assert.deepEqual(JSON.parse(read(valid).stdout).gaps, [valid]);
  }
  for (const extra of [{ endReason: "private" }, { note: "private" }, { reason: "private" }, { turnId: ["private"] },
    { devboxId: null, endReason: "lease_expired" }, { reason: "missing", endReason: "operator_stop" }]) {
    const result = read({ ...gap, ...extra });
    assert.deepEqual([result.status, result.stdout], [1, ""]);
    assert.doesNotMatch(result.stderr, /private/);
  }
});

test("status errors before stopped reads keep response text private", () => {
  for (const key of [id, id.slice(0, 8)]) {
    for (const [code, faultStatus] of [[409, '{"error":"private"}'], [200, "private"]]) {
      const result = run({ states: [{ code, faultStatus }] }, ["turns", key]);
      assert.deepEqual([result.status, result.stdout], [1, ""]);
      assert.doesNotMatch(result.stderr, /private/);
    }
  }
});
