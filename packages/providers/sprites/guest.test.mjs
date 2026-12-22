import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { guestTurn } from "./guest.mjs";

export function fakeClaude() {
  const fs = require("node:fs");
  const args = process.argv.slice(2);
  if (args[0] === "auth") {
    console.log(JSON.stringify({ loggedIn: fs.existsSync("login"), authMethod: "claude.ai" }));
    return;
  }
  const session_id = "12345678-1234-4321-8123-123456789abc";
  if (args.includes("--resume") && args[args.indexOf("--resume") + 1] !== session_id) process.exit(2);
  fs.appendFileSync("calls", args.includes("--resume") ? "resume\n" : "start\n");
  for (let i = 0; !fs.existsSync("release") && i < 200; i++)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  const prompt = fs.readFileSync(0, "utf8");
  if (fs.existsSync("app.rb")) {
    const code = fs.readFileSync("app.rb", "utf8");
    fs.writeFileSync("app.rb", code.replace("name = params.require(:name)", "name = params.require(:name)." + prompt));
  }
  fs.writeFileSync("edit", prompt);
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id, result: "ok" }));
}

test("a separate guest process claims once, finishes detached, and resumes on the next request", async t => {
  const home = mkdtempSync(join(tmpdir(), "guest-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "workspace");
  mkdirSync(cwd);
  const box = { id: "fork-1" };
  mkdirSync(join(home, ".pylot-guest", box.id), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "claude"), "#!" + process.execPath + "\n(" + fakeClaude.toString() + ")()", { mode: 0o700 });
  const call = (action, ...args) => guestTurn(box, action, args, ([node, ...argv]) => {
    const run = spawnSync(node, argv, { cwd, env: { HOME: home, PATH: home + ":" + process.env.PATH }, encoding: "utf8" });
    if (run.status) throw new Error(run.stderr);
    return run.stdout;
  });
  const submit = (...args) => call("guest-submit", ...args);
  assert.throws(() => submit("one", "edit"), /login required/);
  writeFileSync(join(cwd, "login"), "");
  assert.equal(submit("one", "edit").status, "running");
  assert.equal(submit("one", "edit").status, "running");
  assert.throws(() => submit("one", "other"), /different prompt/);
  assert.throws(() => submit("two", "check"), /still pending/);
  const disconnected = Date.now();
  writeFileSync(join(cwd, "release"), "");
  for (let i = 0; !existsSync(join(cwd, "edit")) && i < 200; i++) await pause(50);
  assert.equal(readFileSync(join(cwd, "edit"), "utf8"), "edit");
  const completed = async id => {
    for (let i = 0; i < 50; i++) {
      const receipt = call("guest-turn", id);
      if (receipt.status !== "running") return receipt;
      await pause(50);
    }
    assert.fail("Guest still pending");
  };
  const first = await completed("one");
  assert.equal(first.status, "done");
  assert.ok(Date.parse(first.finishedAt) >= disconnected);
  assert.equal(first.usage, "unavailable");
  assert.deepEqual(submit("one", "edit"), first);
  submit("two", "check");
  const second = await completed("two");
  assert.equal(second.status, "done");
  assert.equal(first.session, second.session);
  assert.equal(readFileSync(join(cwd, "calls"), "utf8"), "start\nresume\n");
});

test("guest access is pinned in both policy and fork, never the template", t => {
  const cwd = mkdtempSync(join(tmpdir(), "guest-policy-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "config");
  const cfg = { org: "trial", prefix: "demo", image: "ruby:3.2.11", cpu: 1, ram: 2, cents: 200, slots: 2, budgetCents: 400 };
  const launch = (...args) => spawnSync(process.execPath, [new URL("./cli.mjs", import.meta.url).pathname, ...args], {
    cwd, env: { PYLOT_SPRITES_CONFIG: file, PATH: cwd }, encoding: "utf8",
  }).stderr;
  writeFileSync(file, JSON.stringify({ ...cfg, guestClaude: true }));
  assert.match(launch("build", "0"), /FLY_CONFIG_DIR/);
  assert.equal(JSON.parse(readFileSync(file + ".policy")).guestClaude, true);
  assert.match(launch("guest-submit", "0", "key", "prompt"), /non-template/);
  writeFileSync(file + ".slot-1", "{}");
  assert.match(launch("guest-submit", "1", "key", "prompt"), /non-template/);
  writeFileSync(file, JSON.stringify({ ...cfg, guestClaude: false }));
  assert.match(launch("checkpoint", "1"), /Trial settings/);
  writeFileSync(file + ".slot-1", JSON.stringify({ guestClaude: true }));
  assert.match(launch("checkpoint", "1"), /cannot be checkpointed/);
});
