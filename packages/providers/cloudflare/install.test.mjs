import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

test("installed selector runs the operator flow from a clean profile against simulated control responses", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-fixture-"));
  const upstream = fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url));
  const env = { PATH: process.env.PATH, HOME: home, PYLOT_UPSTREAM: upstream };
  const mock = join(home, "control.mjs");
  const id = "12345678-1234-4321-8123-123456789abc";
  // The upstream is built by CI. Use an executable copy in an isolated home.
  const bin = join(home, "dist/bin.js");
  mkdirSync(join(home, "dist"));
  copyFileSync(upstream, bin);
  chmodSync(bin, 0o700);
  symlinkSync(fileURLToPath(new URL("../../cli/dist/runtime-client.js", import.meta.url)), join(home, "dist/runtime-client.js"));
  env.PYLOT_UPSTREAM = bin;
  const build = { recipe: "rails", buildId: id, state: "verified", active: false };
  writeFileSync(mock, `
    import assert from "node:assert/strict";
    globalThis.fetch = async (url, options) => {
      const route = new URL(url).pathname.split("/").at(-1);
      const body = options.body && JSON.parse(options.body);
      assert.equal(new URL(url).origin, "https://fixture.invalid");
      if (route === "status") return Response.json({ devbox: {
        id: "${id}", state: "ready", profile: "claude", port: 8080, remainingSeconds: 1000, expiresAt: new Date(Date.now() + 1500000).toISOString(),
      } });
      if (route === "submit") {
        assert.deepEqual(body, { id: "${id}", requestId: "${id}", prompt: "try once" });
        return Response.json({ turnId: "one" });
      }
      if (route === "exec") {
        assert.deepEqual(body, { argv: ["make", "long target"], timeoutSeconds: 850 });
        return Response.json({ turnId: "build" });
      }
      if (route === "abort") {
        assert.equal(new URL(url).pathname, "/v1/turns/one/abort");
        assert.equal(options.method, "POST");
        return Response.json({ turnId: "one", status: "aborted" });
      }
      if (route === "recipes") {
        assert.equal(options.method, "GET");
        assert.equal(options.headers["x-bake-access"], undefined);
        const recipe = new URL(url).searchParams.get("secrets");
        if (recipe === "legacy") return Response.json({ recipes: {} });
        if (recipe === "conflict") return Response.json({ error: "unexpected-value" }, { status: 409 });
        if (recipe === "invalid") return new Response("unexpected-value");
        if (recipe === "bad") return Response.json({ recipe, bindings: { RECIPE_SITE: "unexpected-value" } });
        return Response.json({ recipe, bindings: { RECIPE_SITE: recipe === "site" }, extra: "never-print" });
      }
      assert.equal(options.headers["x-bake-access"], route === "up" ? undefined : "b".repeat(64));
      const build = ${JSON.stringify(build)};
      if (route === "builds") return Response.json({ builds: [build] });
      if (route === "build") return Response.json(body.check ? { build: null, needed: true } : { build });
      if (route === "up" && body.recipe === "budget")
        return Response.json({ error: "Model budgets require durable usage" }, { status: 412 });
      assert.equal(body.buildId, build.buildId);
      if (route === "up") return Response.json({ ...body, running: true });
      return Response.json({ build: { ...build, active: true, state: "active" } });
    };`);
  execFileSync(process.execPath, [fileURLToPath(new URL("./install.mjs", import.meta.url)),
    "--origin", "https://fixture.invalid"], { env });
  const run = (...args) => execFileSync(join(home, ".local/bin/pylot"),
    ["devbox", "--provider", "cloudflare", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, NODE_OPTIONS: "--import=" + mock, PYLOT_CLOUDFLARE_BAKE_ACCESS: "b".repeat(64) } }).trim();
  assert.equal(run("submit-exec", id, "850", "--", "make", "long target"), "build");
  for (const seconds of ["0", "1.5", "1001", "bad"]) {
    assert.throws(() => run("submit-exec", id, seconds, "--", "true"), error => /remaining lease/.test(error.stderr));
  }
  assert.equal(run("submit-once", id, id, "try once"), "one");
  assert.equal(JSON.parse(run("cancel", id, "one")).status, "aborted");
  const inspect = name => run("recipes", "--secrets", name);
  assert.deepEqual(JSON.parse(inspect("site")), { recipe: "site", bindings: { RECIPE_SITE: true }, ready: true });
  assert.throws(() => inspect("absent"), err => {
    assert.equal(err.status, 1);
    assert.deepEqual(JSON.parse(err.stdout), { recipe: "absent", bindings: { RECIPE_SITE: false }, ready: false });
    return true;
  });
  for (const recipe of ["legacy", "bad", "conflict", "invalid"]) {
    assert.throws(() => inspect(recipe), err => {
      assert.match(err.stderr, /Expected binding readiness/);
      assert.doesNotMatch(err.stdout + err.stderr, /unexpected-value/);
      return true;
    });
  }
  assert.equal(JSON.parse(run("build", "rails", "--check")).needed, true);
  assert.equal(JSON.parse(run("build", "rails", "--wait")).build.buildId, id);
  assert.equal(JSON.parse(run("builds", "rails")).builds.length, 1);
  for (const action of ["promote", "rollback"]) assert.equal(JSON.parse(run(action, "rails", id)).build.active, true);
  assert.throws(() => run("up", "budget"), err => {
    assert.equal(err.status, 1);
    assert.match(err.stderr, /Model budgets require durable usage/);
    assert.doesNotMatch(err.stderr, /CLAUDE_DEVBOX_OAUTH/);
    return true;
  });
  assert.match(run("up", "rails", "--build", id), /^[a-f0-9-]{36}$/);
  assert.match(run("--help"), /\n  push <id> SOURCE DEST /);
});

test("interruption before profile publication is retryable and cannot redirect an existing operator", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-interrupted-"));
  const upstream = join(home, "dist/bin.js");
  mkdirSync(join(home, "dist"));
  writeFileSync(upstream, "", { mode: 0o700 });
  const directory = join(home, ".config/pylot-cloudflare");
  const env = { PATH: process.env.PATH, HOME: home, PYLOT_UPSTREAM: upstream };
  const installer = fileURLToPath(new URL("./install.mjs", import.meta.url));
  const run = (origin, options = []) => execFileSync(process.execPath,
    [...options, installer, "--origin", origin], { env, stdio: "pipe", encoding: "utf8" });
  const hook = join(home, "interrupt.mjs");
  writeFileSync(hook, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.rename;
    fs.rename = (from, to) => {
      if (to === ${JSON.stringify(directory)}) process.exit(73);
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  const origin = "https://fixture.invalid";
  assert.throws(() => run(origin, ["--import", hook]), error => error.status === 73);
  assert.equal(existsSync(directory), false);
  run(origin);
  const profile = join(directory, "profile.json");
  const binding = join(directory, "operator.json");
  const original = readFileSync(profile);
  const secret = readFileSync(binding);
  assert.equal(statSync(binding).mode & 0o077, 0);
  assert.throws(() => run("https://other.invalid"), error => /another origin/.test(error.stderr));
  assert.ok(original.equals(readFileSync(profile)) && secret.equals(readFileSync(binding)));
  renameSync(binding, binding + ".held");
  assert.throws(() => run(origin), error => /Restore the profile/.test(error.stderr));
  assert.equal(existsSync(binding), false);
  renameSync(binding + ".held", binding);
  renameSync(profile, profile + ".held");
  assert.throws(() => run(origin), error => /without profile/.test(error.stderr));
  assert.ok(secret.equals(readFileSync(binding)));
});

test("a named operator install writes only that host's token", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-operator-"));
  mkdirSync(join(home, "dist"));
  const bin = join(home, "dist/bin.js");
  copyFileSync(fileURLToPath(new URL("../../cli/dist/bin.js", import.meta.url)), bin);
  chmodSync(bin, 0o700);
  const env = { PATH: process.env.PATH, HOME: home, PYLOT_UPSTREAM: bin };
  const install = (...args) => execFileSync(process.execPath,
    [fileURLToPath(new URL("./install.mjs", import.meta.url)), ...args], { env, stdio: "pipe" });
  for (const flag of ["--help", "-h"]) assert.match(String(install(flag)), /^Usage: node install\.mjs .*\n$/);
  assert.ok(!existsSync(join(home, ".config")) && !existsSync(join(home, ".local")));
  for (const name of ["workstation", "WORK-STATION", ""])
    assert.throws(() => install("--origin", "https://fixture.invalid", "--operator", name));
  install("--origin", "https://fixture.invalid", "--operator", "WORKSTATION");
  const file = join(home, ".config/pylot-cloudflare/operator.json");
  const bindings = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(bindings), ["DEVBOX_ACCESS_WORKSTATION"]);
  assert.match(bindings.DEVBOX_ACCESS_WORKSTATION, /^[a-f0-9]{64}$/);
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.throws(() => install("--operator", "LAPTOP"), err => /fresh profile only/.test(err.stderr));
});

test("an installed client states the version of the package it came from, never an earlier one", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-version-"));
  mkdirSync(join(home, "dist"));
  const upstream = join(home, "dist/bin.js");
  writeFileSync(upstream, "", { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, PYLOT_UPSTREAM: upstream };
  const source = fileURLToPath(new URL(".", import.meta.url)), packed = join(home, "package/cloudflare");
  cpSync(source, packed, { recursive: true });
  writeFileSync(join(home, "package/package.json"), JSON.stringify({ version: "9.8.7" }));
  const version = file => execFileSync(process.execPath, [file, "--version"], { env, encoding: "utf8" });
  const install = from => {
    execFileSync(process.execPath, [join(from, "install.mjs"), "--origin", "https://fixture.invalid"], { env, stdio: "pipe" });
    return version(join(home, ".local/bin/pylot-cloudflare"));
  };
  assert.equal(version(join(packed, "cli.mjs")), "9.8.7\n");
  assert.equal(install(packed), "9.8.7\n");
  assert.match(install(source), /no release version/);
  // A copy that fails halfway must not leave a new client with the old number.
  assert.equal(install(packed), "9.8.7\n");
  rmSync(join(packed, "usage.mjs"));
  assert.throws(() => install(packed), /ENOENT/);
  assert.match(version(join(home, ".local/bin/pylot-cloudflare")), /no release version/);
});

test("installing from a newer package in another directory moves the link and the profile to it", () => {
  const home = mkdtempSync(join(tmpdir(), "pylot-upgrade-"));
  const source = fileURLToPath(new URL(".", import.meta.url));
  const pack = version => {
    const root = join(realpathSync(home), "pylot-cli-" + version);
    cpSync(source, join(root, "cloudflare"), { recursive: true });
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/bin.js"), "", { mode: 0o700 });
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    return root;
  };
  const older = pack("1.0.0"), newer = pack("2.0.0");
  const env = { PATH: process.env.PATH, HOME: home };
  const install = (root, extra = {}, ...args) => execFileSync(process.execPath,
    [join(root, "cloudflare/install.mjs"), ...args], { env: { ...env, ...extra }, encoding: "utf8", stdio: "pipe" });
  const file = join(home, ".config/pylot-cloudflare/profile.json");
  const state = () => ({ profile: JSON.parse(readFileSync(file, "utf8")),
    link: realpathSync(join(home, ".local/share/pylot-cloudflare/upstream-pylot")) });
  assert.match(install(older, {}, "--origin", "https://fixture.invalid"), /Using pylot-cli 1\.0\.0 from .*pylot-cli-1\.0\.0\.\n/);
  const binding = readFileSync(join(home, ".config/pylot-cloudflare/operator.json"));
  const before = state();
  assert.equal(before.profile.pylotCliDir, older);
  writeFileSync(file, JSON.stringify({ ...before.profile, kept: true }), { mode: 0o600 });

  assert.match(install(newer), /Using pylot-cli 2\.0\.0 from .*pylot-cli-2\.0\.0, was .*pylot-cli-1\.0\.0\.\n/);
  assert.deepEqual(state(), { profile: { ...before.profile, kept: true, pylotCliDir: newer }, link: join(newer, "dist/bin.js") });
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.ok(binding.equals(readFileSync(join(home, ".config/pylot-cloudflare/operator.json"))));

  // A repeated install changes nothing, and PYLOT_UPSTREAM still decides when set.
  assert.doesNotMatch(install(newer), /was /);
  writeFileSync(join(older, "package.json"), JSON.stringify({ version: "0.1.0", pylotPublish: { version: "1.0.0" } }));
  assert.match(install(newer, { PYLOT_UPSTREAM: join(older, "dist/bin.js") }), /Using pylot-cli 1\.0\.0 from /);
  assert.deepEqual(state(), { profile: { ...before.profile, kept: true }, link: join(older, "dist/bin.js") });
});
