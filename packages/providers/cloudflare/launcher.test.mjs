import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

// Both executables are stubs that print their name and each argument with its
// length, so an argument that was split, joined, expanded or dropped shows.
const launcher = fileURLToPath(new URL("./pylot", import.meta.url));
function stubHome(prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  for (const [name, path] of Object.entries({
    cloudflare: join(home, ".local/bin/pylot-cloudflare"),
    upstream: join(home, ".local/share/pylot-cloudflare/upstream-pylot"),
  })) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `#!/bin/sh
printf %s ${name}
for a do printf ' %s:%s,' "\${#a}" "$a"; done
exit "\${STUB_EXIT:-0}"
`, { mode: 0o700 });
  }
  return home;
}
const home = stubHome("pylot-launcher-");
const received = (name, args) => name + args.map(arg => ` ${arg.length}:${arg},`).join("");
const launch = (args, extra = {}) => spawnSync("/bin/sh", [launcher, ...args],
  { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ...extra } });
const variable = { PYLOT_DEFAULT_PROVIDER: "cloudflare" };
const notice = /^pylot: using Cloudflare because PYLOT_DEFAULT_PROVIDER=cloudflare\. For AWS, pass --region or unset the variable\.\n$/;
// The Cloudflare client always receives "devbox" first, the upstream CLI the words as typed.
function routes(args, name, expected, env) {
  const result = launch(args, env);
  assert.equal(result.stdout, received(name, expected), JSON.stringify(args));
  assert.equal(result.status, 0);
  return result;
}
const odd = ["it's a \"test\"  with spaces", "*", "", "$HOME `id`", "two\nlines", "a\\b", "a\tb"];

test("the provider flag selects Cloudflare anywhere before --", () => {
  for (const [args, expected] of [
    [["devbox", "--provider", "cloudflare", "ls"], ["devbox", "ls"]],
    [["devboxes", "--provider", "cloudflare", "ls"], ["devbox", "ls"]],
    [["devbox", "--provider", "cloudflare"], ["devbox"]],
    [["devbox", "ls", "--provider", "cloudflare"], ["devbox", "ls"]],
    [["devboxes", "ls", "--all", "--provider", "cloudflare"], ["devbox", "ls", "--all"]],
    [["devbox", "ls", "--provider=cloudflare", "--all"], ["devbox", "ls", "--all"]],
    [["devbox", "--provider", "cloudflare", "ls", "--provider", "cloudflare"], ["devbox", "ls", "--provider", "cloudflare"]],
    [["devbox", "--provider", "cloudflare", "ls", "--provider"], ["devbox", "ls", "--provider"]],
    [["devbox", "ls", "--provider", "cloudflare", "--provider"], ["devbox", "ls", "--provider"]],
    [["devbox", "--provider=cloudflare", "ls", "--provider", "cloudflare"], ["devbox", "ls"]],
    [["devbox", "ls", "--region", "us-east-1", "--provider", "cloudflare"], ["devbox", "ls", "--region", "us-east-1"]],
    [["devbox", "ls", "--provider", "aws", "--provider", "cloudflare"], ["devbox", "ls", "--provider", "aws"]],
    [["devbox", "exec", "id", "--provider", "cloudflare", "--", "echo", "--provider", "cloudflare", "--", "--region"],
      ["devbox", "exec", "id", "--", "echo", "--provider", "cloudflare", "--", "--region"]],
  ]) {
    assert.equal(routes(args, "cloudflare", expected).stderr, "");
    assert.equal(routes(args, "cloudflare", expected, variable).stderr, "");
  }
});

test("the released form passes every later word on unread", () => {
  const words = "prompt abc123 remove --provider cloudflare from the README --region x --provider aws -- --provider".split(" ");
  for (const first of ["devbox", "devboxes"]) {
    for (const env of [{}, variable]) {
      assert.equal(routes([first, "--provider", "cloudflare", ...words], "cloudflare", ["devbox", ...words], env).stderr, "");
    }
  }
});

test("every other command reaches the upstream CLI with its arguments untouched", () => {
  for (const args of [
    [],
    ["--version"],
    ["recipe", "sync", "--provider", "cloudflare"],
    ["recipe", ...odd, "--", ...odd],
    ["devbox", "ls", "--provider", "aws"],
    ["devbox", "ls", "--provider=aws"],
    ["devbox", "ls", "--provider=cloudflare2"],
    ["devbox", "ls", "--provider="],
    ["devbox", "ls", "--provider", ""],
    ["devbox", "ls", "--provider"],
    ["devbox", "--provider"],
    ["devbox", "exec", "id", "--provider", "--", "cloudflare"],
    ["devbox", "ls", "--region", "us-east-1"],
    ["devboxes", "ls", "--region=us-east-1"],
    ["devbox", "exec", "id", "--region", "us-east-1", "--", "echo", "--provider", "cloudflare"],
  ]) {
    assert.equal(routes(args, "upstream", args).stderr, "");
    assert.equal(routes(args, "upstream", args, variable).stderr, "");
  }
});

test("a devbox command without a provider or region follows PYLOT_DEFAULT_PROVIDER", () => {
  for (const args of [
    ["devbox"],
    ["devboxes", "ls"],
    ["devbox", "up", "", "web"],
    ["devbox", "--", "--provider", "cloudflare"],
    ["devbox", "ls", "--providers", "cloudflare"],
    ["devbox", "exec", "id", "--", "sh", "-c", "echo --provider cloudflare"],
    ["devbox", "exec", "id", "--", "echo", "--provider", "aws", "--region", "us-east-1"],
  ]) {
    assert.equal(routes(args, "upstream", args).stderr, "");
    for (const value of ["", "aws", "Cloudflare"]) {
      assert.equal(routes(args, "upstream", args, { PYLOT_DEFAULT_PROVIDER: value }).stderr, "");
    }
    assert.match(routes(args, "cloudflare", ["devbox", ...args.slice(1)], variable).stderr, notice);
  }
});

test("arguments with spaces, quotes, globs, newlines and empty strings survive on both sides of --", () => {
  const rest = [...odd, "--", ...odd, "--provider", "cloudflare"];
  routes(["devbox", "--provider", "cloudflare", "prompt", ...rest], "cloudflare", ["devbox", "prompt", ...rest]);
  routes(["devbox", "prompt", ...odd, "--provider", "cloudflare", "--", ...odd], "cloudflare", ["devbox", "prompt", ...odd, "--", ...odd]);
  routes(["devbox", "prompt", ...rest], "cloudflare", ["devbox", "prompt", ...rest], variable);
  routes(["devbox", "prompt", ...rest], "upstream", ["devbox", "prompt", ...rest]);
  routes(["devbox", "--provider", "aws", "prompt", ...rest], "upstream", ["devbox", "--provider", "aws", "prompt", ...rest], variable);
});

test("a home directory with a space in its name works", () => {
  const env = { HOME: stubHome("pylot launcher ") };
  routes(["devbox", "--provider", "cloudflare", "ls"], "cloudflare", ["devbox", "ls"], env);
  routes(["devbox", "ls", "--provider", "cloudflare"], "cloudflare", ["devbox", "ls"], env);
  routes(["devbox", "ls"], "upstream", ["devbox", "ls"], env);
  routes(["--version"], "upstream", ["--version"], env);
});

test("the exit status is the chosen executable's", () => {
  for (const args of [["devbox", "ls", "--provider", "cloudflare"], ["devbox", "ls"], ["--version"]]) {
    assert.equal(launch(args, { STUB_EXIT: "7" }).status, 7);
    assert.equal(launch(args, { ...variable, STUB_EXIT: "7" }).status, 7);
  }
});
