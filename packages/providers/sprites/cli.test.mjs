import { fakeClaude as fakeGuestClaude } from "./guest.test.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./pylot", import.meta.url));

// Installed only in the test's temporary PATH. Every invocation reads the
// previous inventory so the real launcher and separate CLI processes interact.
function fakeFly() {
  const fs = require("node:fs");
  process.chdir(__dirname);
  const assert = require("node:assert/strict");
  const [group, action, ...args] = process.argv.slice(2);
  const state = JSON.parse(fs.readFileSync("state.json", "utf8"));
  const flag = key => args[args.indexOf(key) + 1];
  assert.ok(process.env.FLY_CONFIG_DIR);
  for (const key of ["FLY_API_TOKEN", "FLY_ACCESS_TOKEN", "SPRITE_TOKEN"])
    assert.equal(process.env[key], undefined);
  assert.equal(group, "sprites");
  assert.equal(flag("-o"), state.org.name);
  state.calls.push([action, ...args]);
  const target = state.sprites.find(s => s.name === flag("-s"));
  const json = value => console.log(JSON.stringify(value));
  switch (action) {
    case "list":
      json({ org: state.org, sprites: state.sprites });
      break;
    case "create":
    case "fork": {
      if (action === "create") assert.ok(args.includes("--no-start"));
      else {
        assert.equal(args[2], state.sprites[0].name);
        assert.match(flag("--checkpoint"), /^v[789]$/);
      }
      const name = action === "create" ? args[2] : flag("--name");
      state.sprites.push({ name, id: require("node:crypto").randomUUID(),
        organization: state.org.name, status: state.initialStatus ?? "cold" });
      if (state.lostResponse) process.exitCode = 19;
      break;
    }
    case "spend-limit":
      if (args[0] === "set" && state.limitError) { process.exitCode = 17; break; }
      if (args[0] === "set") {
        state.sprites.find(s => s.name === args[3]).limit = {
          amount_cents: Math.round(Number(args[4]) * 100), reached: false,
        };
      } else json({ spend_limit: target.limit });
      break;
    case "config":
      assert.ok(target);
      if (args[0] === "update") {
        assert.equal(target.status, "cold");
        assert.ok(target.limit && !target.limit.reached);
        target.resources = { max_cpus: Number(flag("--max-cpus")), max_ram_gb: Number(flag("--max-ram-gb")) };
      } else json({ resources: state.badConfig ? {} : target.resources });
      break;
    case "checkpoint":
      assert.equal(args[0], "create");
      json({ version: "v7" });
      break;
    case "suspend":
      target.status = state.warm ? "warm" : "suspended";
      break;
    case "start":
      target.status = "running";
      break;
    case "usage":
      json({ id: target.id, cpu: 12 });
      break;
    case "exec":
      assert.ok(target);
      assert.ok(args.includes("--no-port-forward"));
      assert.ok(args.includes("--timeout"));
      if (state.guestPair) {
        const [node, ...command] = args.slice(args.indexOf("--") + 1);
        const home = require("node:path").join(__dirname, target.id);
        const run = require("node:child_process").spawnSync(node, command, {
          env: { HOME: home, PATH: process.env.PATH }, encoding: "utf8",
        });
        assert.equal(run.status, 0, run.stderr);
        if (state.loseGuestAck === target.id) {
          delete state.loseGuestAck;
          process.exitCode = 19;
        } else process.stdout.write(run.stdout);
        break;
      }
      if (state.largeReceipt) {
        const request = JSON.parse(args.at(-1));
        json({ boxId: target.id, id: request.id, status: "done", result: "x".repeat(2 * 1024 * 1024) });
        break;
      }
      if (args.at(-1).includes("MemTotal")) {
        target.status = "running";
        console.log(target.resources.max_cpus, (state.guestRam ?? target.resources.max_ram_gb) * 1048576);
        break;
      }
      if (args.at(-1).startsWith("/ops/")) {
        const phase = args.at(-1).slice(5);
        if (phase === "inspect") console.log(state.drift ?? "a".repeat(64));
        if (phase === "database" && !state.persistDrift) delete state.drift;
        if (phase === state.failPhase) process.exitCode = 33;
        break;
      }
      json(args.slice(args.indexOf("--") + 1));
      process.exitCode = state.exit ?? 37;
      break;
    case "destroy":
      assert.ok(args.includes("--yes"));
      if (!state.keep) state.sprites = state.sprites.filter(s => s.name !== args[2]);
      break;
    default:
      throw new Error("Unexpected Fly operation " + action);
  }
  fs.writeFileSync("state.json", JSON.stringify(state));
}

function fixture(t, overrides = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "sprites-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const config = join(cwd, "recipe.json");
  const file = join(cwd, "state.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const save = state => writeFileSync(file, JSON.stringify(state));
  save({ org: { name: "trial" }, sprites: [], calls: [] });
  writeFileSync(config, JSON.stringify({
    org: "trial", prefix: "unit", image: "ruby:3.2.11", cpu: 1, ram: 2,
    cents: 200, slots: 3, budgetCents: 600, ...overrides,
  }));
  writeFileSync(join(cwd, "flyctl"), "#!" + process.execPath + "\n(" + fakeFly.toString() + ")();\n", { mode: 0o700 });
  const env = { FLY_CONFIG_DIR: cwd, FLY_API_TOKEN: "test", FLY_ACCESS_TOKEN: "test", SPRITE_TOKEN: "test",
    PATH: cwd + ":" + process.env.PATH, PYLOT_SPRITES_CONFIG: config, PYLOT_UPSTREAM: "/bin/echo" };
  function run(expected, ...args) {
    const result = spawnSync(launcher, ["devbox", "--provider", "sprites", ...args], { cwd, env, maxBuffer: 5 * 1024 * 1024, encoding: "utf8" });
    assert.equal(result.status, expected, result.error?.message ?? result.stderr);
    return result;
  }
  const data = (...args) => JSON.parse(run(0, ...args).stdout);
  return { read, save, run, data, env, config };
}

test("only explicit Sprites calls use the preview", t => {
  const { env, read } = fixture(t);
  for (const args of [["devbox", "ls"], ["devbox", "--provider", "cloudflare", "ls"]]) {
    assert.equal(spawnSync(launcher, args, { env, encoding: "utf8" }).stdout.trim(), args.join(" "));
  }
  assert.deepEqual(read().calls, []);
});

test("fork the named checkpoint, meter the child and propagate exec status", t => {
  const { data, run, read } = fixture(t);
  const parent = data("build", "0");
  const child = data("up", "1", "v7");
  assert.notEqual(parent.id, child.id);
  assert.deepEqual(child.limit, { amount_cents: 200, reached: false });
  assert.deepEqual(data("status", "1"), child);
  assert.deepEqual(data("usage", "1"), { id: child.id, cpu: 12 });
  const command = ["echo", "two words", "--flag"];
  assert.deepEqual(JSON.parse(run(37, "exec", "1", "--", ...command).stdout), command);
  run(1, "down", "1", parent.id);
  assert.equal(read().sprites.length, 2);
  run(0, "down", "1", child.id);
  assert.deepEqual(read().sprites.map(s => s.id), [parent.id]);
  run(1, "up", "1", "v7");
  assert.equal(read().calls.filter(([op]) => op === "fork").length, 1);
});

test("reject overspend and out-of-range slots before provider calls", t => {
  for (const [config, slot] of [[{budgetCents: 599}, "0"], [{}, "3"], [{}, "-1"]]) {
    const { run, read } = fixture(t, config);
    run(1, "build", slot);
    assert.deepEqual(read().calls, []);
  }
});

test("a lost creation response is reconciled, capped and never replayed", t => {
  const { read, save, run } = fixture(t);
  save({ ...read(), lostResponse: true });
  run(19, "build", "0");
  run(1, "build", "0");
  assert.equal(read().sprites[0].limit.amount_cents, 200);
  assert.equal(read().sprites.length, 1);
  assert.ok(!read().calls.some(([op]) => op === "exec"));
  run(0, "down", "0", read().sprites[0].id);
});

test("reject limit drift and replacement machines, verify destruction", t => {
  const { read, save, data, run } = fixture(t);
  const parent = data("build", "0");
  const state = read();
  for (const limit of [{ amount_cents: 200, reached: true }, { amount_cents: 201, reached: false }]) {
    state.sprites[0].limit = limit;
    save(state);
    run(1, "exec", "0", "--", "true");
    assert.ok(!read().calls.some(([op]) => op === "exec"));
  }
  save({ ...state, keep: true });
  assert.match(run(1, "down", "0", parent.id).stderr, /Termination unconfirmed/);
  state.sprites[0].id = "replacement";
  save(state);
  run(1, "down", "0", parent.id);
  assert.ok(!read().calls.some(([op]) => op === "destroy"));
});

test("freeze the allowance and require an intact parent limit before forking", t => {
  const { data, config, run, read, save } = fixture(t);
  const parent = data("build", "0");
  const policy = JSON.parse(readFileSync(config));
  writeFileSync(config, JSON.stringify({ ...policy, cents: 100, slots: 6 }));
  assert.match(run(1, "up", "1", "v7").stderr, /settings/);
  writeFileSync(config, JSON.stringify(policy));
  const state = read();
  state.sprites[0].limit.reached = true;
  save(state);
  run(1, "up", "1", "v7");
  assert.equal(read().sprites.length, 1);
  run(0, "down", "0", parent.id);
});

test("checkpoint and resume hooks run with argv, reject warm fallback", t => {
  const { data, run, read, save } = fixture(t, { hooks: { resume: ["bash", "check ready"] } });
  data("build", "0");
  assert.equal(data("checkpoint", "0").version, "v7");
  run(0, "suspend", "0");
  save({ ...read(), exit: 0, warm: true });
  assert.deepEqual(data("resume", "0"), ["bash", "check ready"]);
  assert.equal(read().sprites[0].status, "running");
  assert.match(run(1, "suspend", "0").stderr, /unconfirmed/);
});

test("a failed cap allows cleanup but prevents workload startup", t => {
  const { read, save, run } = fixture(t);
  save({ ...read(), limitError: true });
  run(17, "build", "0");
  run(1, "exec", "0", "--", "true");
  run(0, "down", "0", read().sprites[0].id);
  assert.equal(read().sprites.length, 0);
});

const telemetry = {
  account: "operator", namespace: "demo", recipe: "demo-web", probes: { ping: ["echo", "ping"] },
};

function fakeClaude() {
  const assert = require("node:assert/strict");
  const args = process.argv.slice(2);
  const flag = key => args[args.indexOf(key) + 1];
  assert.equal(flag("--tools"), "");
  assert.ok(args.includes("--restricted"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(process.env.FLY_API_TOKEN, undefined);
  assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
  const server = JSON.parse(flag("--mcp-config")).mcpServers.trial;
  const reply = require("node:child_process").spawnSync(server.command, server.args, {
    env: { ...process.env, ...server.env }, encoding: "utf8",
    input: ["unknown", "ping"].map((name, id) => JSON.stringify({
      jsonrpc: "2.0", id, method: "tools/call", params: { name: "probe", arguments: { name } },
    })).join("\n") + "\n",
  });
  assert.equal(reply.status, 0, reply.stderr);
  const [invalid, ok] = reply.stdout.trim().split("\n").map(s => JSON.parse(s));
  assert.ok(invalid.error || invalid.result.isError);
  assert.match(ok.result.content[0].text, /ping/);
  console.log(JSON.stringify({
    type: "result", is_error: false, subtype: "success", result: "private response",
    session_id: "private session", modelUsage: { "claude-test": {} },
    total_cost_usd: 0.012, usage: { input_tokens: 0, output_tokens: 3, cache_read_input_tokens: 9 },
  }));
}

test("record a scoped prompt and export content-free usage after teardown", async t => {
  const { usageExport } = await import("../../core/dist/usage-export.js");
  const { config, data, read, save, run, env } = fixture(t, telemetry);
  const box = data("build", "0");
  save({ ...read(), exit: 0 });
  const claude = join(config, "..", "claude");
  writeFileSync(claude, "#!" + process.execPath + "\n(" + fakeClaude.toString() + ")();\n", { mode: 0o700 });
  env.FLY_API_TOKEN = env.ANTHROPIC_API_KEY = "private";
  const args = ["usage", "--turns", "--account", "operator", "--json"];
  const initial = data(...args, "--since", "2020-01-01T00:00:00Z", "--until", new Date().toISOString());
  assert.equal(initial.complete, false);
  assert.equal(initial.gaps[0].reason, "unsupported");
  const { turn, result } = data("prompt", "0", "private question");
  assert.equal(result, "private response");
  assert.equal(turn.devboxId, box.id);
  assert.equal(turn.status, "done");
  assert.equal(turn.model, "claude-test");
  assert.equal(turn.costUsd, 0.012);
  assert.equal(turn.inputTokens, 0);
  assert.equal(turn.cacheWriteTokens, null);
  assert.equal(turn.cacheReadTokens, 9);
  assert.equal(read().calls.filter(([op]) => op === "exec").length, 1);
  writeFileSync(claude, "#!/bin/sh\nexit 1\n");
  run(1, "prompt", "0", "private failure");
  run(0, "down", "0", box.id);
  const window = ["--since", initial.retainedFrom, "--until", new Date().toISOString()];
  const exported = usageExport.parse(data(...args, ...window));
  assert.equal(exported.provider, "sprites");
  assert.equal(exported.namespace, "demo");
  assert.equal(exported.complete, true);
  assert.equal(exported.turns.length, 2);
  assert.deepEqual(exported.turns[0], turn);
  assert.equal(exported.turns[1].status, "failed");
  assert.equal(exported.turns[1].costUsd, null);
  assert.ok(!JSON.stringify(exported).includes("private"));
  assert.deepEqual(data(...args, ...window).turns, exported.turns);
  run(1, "usage", "--turns", "--account", "other", "--json", ...window);
});

test("interruption leaves an explicit ledger gap and source changes fail closed", async t => {
  const { recordPrompt } = await import("./usage.mjs");
  const { config, data, run } = fixture(t, telemetry);
  const profile = { ...JSON.parse(readFileSync(config)), file: config };
  const args = ["usage", "--turns", "--account", "operator", "--json"];
  const end = new Date().toISOString();
  const { retainedFrom } = data(...args, "--since", "2020-01-01T00:00:00Z", "--until", end);
  assert.throws(() => recordPrompt(profile, { id: "box" }, () => { throw new Error("interrupted"); }));
  const window = ["--since", retainedFrom, "--until", new Date(Date.now() + 1).toISOString()];
  const exported = data(...args, ...window);
  assert.equal(exported.complete, false);
  assert.deepEqual(exported.turns, []);
  assert.equal(exported.gaps.length, 1);
  assert.equal(exported.gaps[0].devboxId, "box");
  assert.equal(exported.gaps[0].reason, "missing");
  writeFileSync(config, JSON.stringify({ ...profile, namespace: "different" }));
  assert.match(run(1, ...args, ...window).stderr, /account changed/);
});

test("require isolated Fly credentials but keep exports offline", t => {
  const { env, run, read, data } = fixture(t, telemetry);
  delete env.FLY_CONFIG_DIR;
  assert.match(run(1, "build", "0").stderr, /FLY_CONFIG_DIR/);
  assert.deepEqual(read().calls, []);
  const args = ["usage", "--turns", "--account", "operator", "--json"];
  const valid = "2024-02-29T01:00:00-03:00";
  const bad = "2024-02-30T01:00:00-03:00";
  const end = "2024-03-02T01:00:00Z";
  assert.match(run(1, ...args, "--since", bad, "--until", end).stderr, /ISO timestamp/);
  assert.match(run(1, ...args, "--since", valid, "--until", bad).stderr, /ISO timestamp/);
  assert.equal(data(...args, "--since", valid, "--until", end).since, "2024-02-29T04:00:00.000Z");
  assert.deepEqual(read().calls, []);
});

const large = { cpu: 8, ram: 16 };
const sized = ["up", "1", "v7", "--size", "4x8"];
const staged = {
  ...large,
  startup: {
    fingerprint: "a".repeat(64),
    ...Object.fromEntries(["checkout", "inspect", "dependencies", "database", "start", "wake", "verify", "login", "browser"]
      .map(name => [name, ["/ops/" + name]])),
  },
};

test("size a capped cold fork and confirm guest resources before starting", t => {
  const { data, read, run } = fixture(t, large);
  data("build", "0");
  for (const size of ["8x32", "4x08", "16x32", "2x2", "0x0"])
    run(1, "up", "1", "v7", "--size", size);
  assert.equal(read().sprites.length, 1);
  const child = data(...sized);
  assert.deepEqual(child.guest, { cpu: 4, memoryKiB: 8 * 1048576 });
  assert.equal(child.status, "running");
  assert.ok(child.durationsMs.fork >= 0 && child.durationsMs.size >= 0 && child.durationsMs.guest >= 0);
  assert.equal(read().sprites[0].resources, undefined);
  assert.deepEqual(read().sprites[1].resources, { max_cpus: 4, max_ram_gb: 8 });
  run(1, ...sized);
  const template = read().sprites[0];
  run(0, "down", "1", child.id);
  const entries = run(0, "lifecycle").stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(entries.map(row => row.status), ["done", "failed", "done"]);
  assert.equal(new Set(entries.map(row => row.attemptId)).size, 3);
  assert.equal(entries[0].provider, "sprites");
  assert.equal(entries[0].buildId, template.id + ":v7");
  assert.equal(entries[0].boxId, child.id);
  assert.equal(entries[0].costUsd, null);
  assert.equal(entries[2].cleanup, true);
  assert.equal(entries[2].buildId, entries[0].buildId);
});

test("size failure stops before hooks and preserves exact cleanup", t => {
  for (const failure of [{ initialStatus: "running" }, { badConfig: true }, { guestRam: 4 }]) {
    const { data, read, save, run } = fixture(t, staged);
    data("build", "0");
    save({ ...read(), ...failure });
    run(1, ...sized);
    const state = read();
    assert.ok(!state.calls.some(a => a.at(-1).startsWith("/ops/")));
    if (failure.initialStatus) assert.ok(!state.calls.some(a => a[0] === "config"));
    run(0, "down", "1", state.sprites[1].id);
  }
});

test("only matching inputs skip preparation, and wake rechecks health and browser", t => {
  const { config, data, read, run, save } = fixture(t, staged);
  data("build", "0");
  const child = data(...sized);
  assert.equal(child.reused, true);
  assert.deepEqual(Object.keys(child.durationsMs), ["fork", "size", "guest", "checkout", "inspect", "start", "verify", "login", "browser"]);
  run(0, "suspend", "1");
  assert.deepEqual(Object.keys(data("resume", "1").durationsMs), ["resume", "wake", "verify", "login", "browser"]);
  save({ ...read(), drift: "b".repeat(64) });
  const second = data("up", "2", "v7", "--size", "2x4");
  assert.equal(second.reused, false);
  assert.deepEqual(Object.keys(second.durationsMs).slice(5, 8), ["dependencies", "database", "recheck"]);
  const cfg = JSON.parse(readFileSync(config));
  cfg.startup.browser = ["true"];
  writeFileSync(config, JSON.stringify(cfg));
  assert.match(run(1, "resume", "2").stderr, /settings/);
});

test("persistent drift or a failed mandatory check cannot report readiness", t => {
  for (const failure of [{ drift: "drift", persistDrift: true }, { failPhase: "verify" }, { failPhase: "browser" }]) {
    const { data, read, save, run } = fixture(t, staged);
    data("build", "0");
    save({ ...read(), ...failure });
    const result = run(failure.failPhase ? 33 : 1, ...sized);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, new RegExp(failure.failPhase ?? "recheck"));
  }
});

test("unrecognized inspection output stops before mutating dependencies or database", t => {
  for (const drift of ["", "pending", "warning\n" + "b".repeat(64)]) {
    const { data, read, save, run } = fixture(t, staged);
    data("build", "0");
    save({ ...read(), drift });
    assert.match(run(1, ...sized).stderr, /Invalid inspect result/);
    assert.ok(!read().calls.some(call => ["/ops/dependencies", "/ops/database"].includes(call.at(-1))));
  }
});

test("promotion counts distinct matching canaries and rollback fences delayed candidates", t => {
  const { data, run, read, save } = fixture(t, { ...staged, slots: 8, cents: 50 });
  data("build", "0");
  assert.equal(data("builds", "0").generation, 0);
  run(1, "up", "1", "active");
  assert.equal(read().sprites.length, 1);
  data("up", "1", "v7");
  run(1, "promote", "0", "v7", "--generation", "0");
  data("up", "2", "v7");
  const first = data("promote", "0", "v7", "--generation", "0");
  assert.equal(first.active, "v7");
  assert.equal(first.generation, 1);
  assert.equal(first.previous, null);
  run(1, "promote", "0", "v7", "--generation", "0");
  data("up", "3", "v8");
  data("up", "4", "v8");
  data("up", "5", "v9");
  data("up", "6", "v9");
  const second = data("promote", "0", "v8", "--generation", "1");
  assert.equal(second.previous, "v7");
  assert.equal(second.generation, 2);
  run(1, "rollback", "0", "v9", "--generation", "2");
  const reverted = data("rollback", "0", "v7", "--generation", "2");
  assert.equal(reverted.active, "v7");
  assert.equal(reverted.previous, "v8");
  assert.equal(reverted.generation, 3);
  run(1, "promote", "0", "v9", "--generation", "1");
  run(1, "promote", "0", "v9", "--generation", "3");
  assert.deepEqual(data("builds", "0"), reverted);
  const state = read();
  state.sprites[0].limit.reached = true;
  save(state);
  run(1, "up", "7", "active");
  assert.equal(read().sprites.length, 7);
  state.sprites[0].limit.reached = false;
  save(state);
  data("up", "7", "active");
  const fork = read().calls.filter(([op]) => op === "fork").at(-1);
  assert.equal(fork[fork.indexOf("--checkpoint") + 1], "v7");
});

test("a rebuilt workspace and duplicate telemetry cannot qualify a template", t => {
  const { data, run, read, save, config } = fixture(t, staged);
  data("build", "0");
  const first = data("up", "1", "v7");
  run(0, "down", "1", first.id);
  writeFileSync(config + ".lifecycle.jsonl", run(0, "lifecycle").stdout, { flag: "a" });
  save({ ...read(), drift: "drift" });
  assert.equal(data("up", "2", "v7").reused, false);
  assert.match(run(1, "promote", "0", "v7", "--generation", "0").stderr, /two distinct/i);
  assert.equal(data("builds", "0").active, null);
});

test("plain profiles reject active selection and never create a canary implicitly", t => {
  const { data, run, read } = fixture(t);
  data("build", "0");
  run(1, "up", "1", "active");
  run(1, "promote", "0", "v7", "--generation", "0");
  assert.equal(read().sprites.length, 1);
});

test("offline lifecycle reconciles attributed counters once and preserves contradictory zero", t => {
  const scope = { account: "operator", namespace: "test", recipe: "demo" };
  const { config, run, data, read } = fixture(t, scope);
  const row = { ...scope, provider: "sprites", boxId: "box", attemptId: "first", costUsd: null };
  writeFileSync(config + ".lifecycle.jsonl", JSON.stringify(row) + "\n");
  const file = config + ".meters";
  const args = ["lifecycle", "--meter", file];
  const write = (...samples) => writeFileSync(file, samples.map(s => JSON.stringify(s)).join("\n"));
  const zero = { ...row, cpuSeconds: 0, ramGBSeconds: 0, guestCpuSeconds: 0, partial: false, costUsd: 0 };
  write(zero);
  assert.equal(data(...args).costUsd, 0);
  const partial = { ...zero, partial: true, guestCpuSeconds: 13 };
  write(partial);
  assert.equal(data(...args).costUsd, null);
  write(partial, zero);
  assert.equal(data(...args).meterComplete, false);
  const late = { ...zero, cpuSeconds: 14, ramGBSeconds: 200, costUsd: 0.003 };
  write(partial, late, late);
  const result = data(...args);
  assert.equal(result.samples.length, 2);
  assert.equal(result.costUsd, 0.003);
  assert.equal(result.meterComplete, true);
  assert.deepEqual(data("lifecycle"), row);
  for (const change of [{ account: "other" }, { boxId: "other" }, { cpuSeconds: -1 }, { costUsd: 1 }]) {
    write(late, { ...late, ...change });
    run(1, ...args);
  }
  assert.deepEqual(read().calls, []);
});

test("read a completed guest receipt larger than the default process buffer", t => {
  const { data, save, read } = fixture(t, { guestClaude: true });
  data("build", "0");
  data("up", "1", "v7");
  save({ ...read(), largeReceipt: true });
  assert.equal(data("guest-turn", "1", "edit-1").result.length, 2 * 1024 * 1024);
});

test("fan out real Rails files to two owned guests, recover one lost ack and retain receipts", async t => {
  const { data, run, read, save, env, config } = fixture(t, { guestClaude: true });
  data("build", "0");
  const forks = ["1", "2"].map(slot => data("up", slot, "v7"));
  const cwd = env.FLY_CONFIG_DIR;
  const app = readFileSync(new URL("../cloudflare/fixture/app.rb", import.meta.url), "utf8");
  writeFileSync(join(cwd, "claude"), "#!" + process.execPath + "\n(" + fakeGuestClaude.toString() + ")()", { mode: 0o700 });
  const repos = forks.map(({ id }) => {
    const home = join(cwd, id);
    const repo = join(home, "workspace");
    mkdirSync(join(home, ".pylot-guest", id), { recursive: true, mode: 0o700 });
    mkdirSync(repo);
    writeFileSync(join(repo, "app.rb"), app);
    writeFileSync(join(repo, "login"), "");
    return repo;
  });
  const pair = ["guest-pair", "rename", "400", "1", "strip", "2", "squish"];
  run(1, ...pair.toSpliced(2, 1, "399"));
  run(1, ...pair.toSpliced(2, 1, "601"));
  run(1, ...pair.toSpliced(5, 1, "1"));
  run(1, ...pair.toSpliced(6, 1, " "));
  const state = read();
  state.guestPair = true;
  state.sprites[2].limit.reached = true;
  save(state);
  run(1, ...pair);
  assert.ok(!read().calls.some(([op]) => op === "exec"));
  state.sprites[2].limit.reached = false;
  state.loseGuestAck = forks[0].id;
  save(state);
  const first = JSON.parse(run(19, ...pair).stdout);
  assert.deepEqual(first.workers.map(w => w.status), ["unconfirmed", "running"]);
  assert.equal(first.combinedLimitCents, 400);
  assert.equal(first.actualCents, null);
  assert.equal(first.guestUsage, "unavailable");
  const waitFor = async file => {
    for (let i = 0; i < 150; i++) {
      if (repos.every(repo => existsSync(join(repo, file)))) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Both guests must reach " + file);
  };
  await waitFor("calls");
  assert.deepEqual(data(...pair).workers.map(w => w.status), ["running", "running"]);
  const requests = read().calls.filter(([op]) => op === "exec").map(call => JSON.parse(call.at(-1)));
  assert.equal(requests.filter(req => req.prompt).length, 2);
  run(1, ...pair.toSpliced(6, 1, "other"));
  for (const repo of repos) writeFileSync(join(repo, "release"), "");
  await waitFor("edit");
  const query = pair.slice(0, 2);
  const final = data(...query);
  assert.deepEqual(final.workers.map(w => w.status), ["done", "done"]);
  assert.deepEqual(final.workers.map(w => w.boxId), forks.map(f => f.id));
  assert.equal(new Set(final.workers.map(w => w.id)).size, 2);
  for (const [i, repo] of repos.entries()) {
    assert.equal(readFileSync(join(repo, "calls"), "utf8"), "start\n");
    assert.equal(readFileSync(join(repo, "app.rb"), "utf8"), app.replace("params.require(:name)", "params.require(:name)." + pair[4 + i * 2]));
    run(0, "down", String(i + 1), forks[i].id);
  }
  const count = read().calls.length;
  const policy = JSON.parse(readFileSync(config + ".policy"));
  writeFileSync(config + ".policy", JSON.stringify({ ...policy, month: "2000-01" }));
  assert.deepEqual(data(...query), final);
  assert.equal(read().calls.length, count);
  assert.equal(read().calls.filter(([op]) => op === "fork").length, 2);
});
