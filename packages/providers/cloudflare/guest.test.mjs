import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, generateKeyPairSync } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { auditDisk, guestCommand, readiness } from "./guest.mjs";

const revision = "a".repeat(40);

test("image input is the flat fixture allowlist with a revision marker", () => {
  const dockerfile = fs.readFileSync(new URL("./Fixture.Dockerfile", import.meta.url), "utf8");
  assert.deepEqual(dockerfile.split("\n").filter(line => line.startsWith("COPY ")), [
    "COPY --chown=devbox:devbox Gemfile Gemfile.lock app.rb config.ru hook.sh seed.sql walk.cjs browser.json browser-lock.json ./",
  ]);
  assert.match(dockerfile, /ARG FIXTURE_REVISION/);
  assert.match(dockerfile, />\/opt\/revision/);
  assert.match(dockerfile, /bash hook.sh install/);
  assert.doesNotMatch(dockerfile, /DEVBOX_ACCESS|PYLOT_RUNTIME|CLAUDE_DEVBOX|DEVBOX_BOOT_PAYLOAD/);
  for (const role of ["operator", "consumer", "b;exit"]) assert.throws(() => guestCommand(role, revision));
  assert.throws(() => guestCommand("builder", revision + ";echo"));
});

test("disk audit covers caches, temporary files, logs, metadata and chunk boundaries", t => {
  const root = fs.mkdtempSync(join(tmpdir(), "pylot-audit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, "tmp"));
  fs.mkdirSync(join(root, "var/log"), { recursive: true });
  fs.mkdirSync(join(root, "home/devbox/.cache"), { recursive: true });
  fs.writeFileSync(join(root, "tmp/note"), "library marker -----BEGIN PRIVATE KEY-----");
  fs.symlinkSync(root, join(root, "tmp/loop"));
  auditDisk(fs, root);
  for (const [path, content] of [
    ["tmp/.npmrc", ""], ["tmp/.env.local", ""], ["tmp/postmaster.pid", "21"], ["home/devbox/.cache/.git", ""],
    ["var/log/build.log", "DEVBOX_ACCESS=" + "b".repeat(64)],
    ["var/log/operator.log", "DEVBOX_ACCESS_WORKSTATION=" + "c".repeat(64)],
    ["tmp/escaped", "-----BEGIN OPENSSH PRIVATE KEY-----\\n" + "Y".repeat(32)],
    ["tmp/access", "ASIA" + "H".repeat(16)],
    ["home/devbox/.cache/file", "x".repeat(262140) + "-----BEGIN PRIVATE KEY-----\n" + "X".repeat(16)],
  ]) {
    fs.writeFileSync(join(root, path), content);
    assert.throws(() => auditDisk(fs, root), /Capture rejected/);
    fs.unlinkSync(join(root, path));
  }
});

test("only a verified secondary procfs is excluded from capture", t => {
  const root = fs.mkdtempSync(join(tmpdir(), "pylot-proc-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mount = join(root, "run/cloudchamber/proc");
  fs.mkdirSync(mount, { recursive: true });
  const { privateKey } = generateKeyPairSync("ed25519");
  fs.writeFileSync(join(mount, "tls.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
  assert.throws(() => auditDisk(fs, root), /Capture rejected/);
  assert.throws(() => auditDisk({ ...fs, statfsSync() { throw new Error("no filesystem evidence"); } }, root),
    /no filesystem evidence/);
  auditDisk({ ...fs, statfsSync(path) {
    assert.equal(path, mount);
    return { type: 0x9fa0 };
  } }, root);
});

test("only the exact stock GnuTLS bytes at their original path are exempt", () => {
  let library = "-----BEGIN PRIVATE KEY-----\n" + "A".repeat(64);
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  const path = "/usr/lib/x86_64-linux-gnu/libgnutls.so.30.40.3";
  let pin = sha256(library) + "  " + path + "\n";
  const disk = {
    readFileSync: file => file === "/opt/gnutls.sha256" ? pin : library,
    readdirSync: dir => {
      const name = path.slice(dir === "/" ? 1 : dir.length + 1).split("/")[0];
      return [{ name, isDirectory: () => !name.startsWith("libgnutls"), isFile: () => true }];
    },
  };
  auditDisk(disk, "/", sha256);
  library = "changed";
  assert.throws(() => auditDisk(disk, "/", sha256), /Capture rejected/);
  pin = sha256(library) + "  " + path + ".other\n";
  assert.throws(() => auditDisk(disk, "/", sha256), /Capture rejected/);
});

function status(handler, method, url) {
  let result;
  handler({ method, url }, { writeHead(code) { result = code; }, end() {} });
  return result;
}

test("restore is single-flight with sticky success and sticky failure", async () => {
  for (const fail of [false, true]) {
    let count = 0;
    let finish;
    const handler = readiness("a", async () => {
      count++;
      await new Promise(resolve => { finish = resolve; });
      if (fail) throw new Error("stop failed");
    });
    assert.equal(status(handler, "GET", "/ready"), 200);
    assert.equal(status(handler, "GET", "/restore"), 404);
    assert.equal(status(handler, "POST", "/restore"), 202);
    await nextTick();
    assert.equal(status(handler, "POST", "/restore"), 202);
    finish();
    await nextTick();
    for (let i = 0; i < 2; i++) assert.equal(status(handler, "POST", "/restore"), fail ? 500 : 200);
    assert.equal(count, 1);
  }
});

// Execute the emitted Node source with in-memory OS adapters. No guest
// processes, Docker daemon or Worker binding are involved.
async function simulate(role, { diskRevision = revision, broken } = {}) {
  const events = [];
  let handler;
  const command = guestCommand(role, revision);
  const source = command.split("\n").slice(1, -1).join("\n");
  const adapters = {
    "node:fs": {
      readFileSync: () => diskRevision,
      readdirSync: dir => {
        assert.equal(dir, "/");
        events.push("audit");
        return broken === "audit" ? [{ name: ".env" }] : [];
      },
    },
    "node:child_process": {
      execFileSync(file, args) {
        if (file === "/bin/sync") return events.push("sync");
        assert.equal(file, "/usr/bin/setpriv");
        assert.ok(args.includes("--reuid=devbox") && args.includes("--no-new-privs"));
        events.push(args.at(-1));
      },
      async execFile(file, args, { env }) {
        assert.equal(file, "/bin/bash");
        assert.equal(env.HOME, "/home/devbox");
        assert.ok(events.includes("uid:devbox"));
        events.push(args.at(-1));
        if (args.at(-1) === broken) throw new Error("failed");
      },
    },
    "node:util": { promisify: fn => fn },
    "node:http": { createServer(fn) {
      handler = fn;
      return { listen: port => events.push("listen:" + port) };
    } },
  };
  await runInNewContext(source, {
    Buffer, require: name => adapters[name], console: { error() {} },
    process: {
      chdir: dir => assert.equal(dir, "/opt/fixture"),
      setgroups() {}, setgid() {}, setuid: name => events.push("uid:" + name),
      exit: code => events.push("exit:" + code),
    },
  });
  return { events, handler };
}

test("builder audits before signaling and verifier B stops independently", async () => {
  const builder = await simulate("builder");
  assert.deepEqual(builder.events, ["prepare", "audit", "sync", "uid:devbox", "listen:8081"]);
  const b = await simulate("b");
  assert.deepEqual(b.events, ["uid:devbox", "start", "ready", "walk", "isolated", "stop", "listen:8081"]);
  for (const { handler } of [builder, b]) {
    assert.equal(status(handler, "GET", "/ready"), 200);
    assert.equal(status(handler, "POST", "/restore"), 404);
  }
});

test("A leaves its mutation visible until the operator restores and stops", async () => {
  const { events, handler } = await simulate("a");
  assert.deepEqual(events, ["uid:devbox", "start", "ready", "walk", "mutate", "listen:8081"]);
  assert.equal(status(handler, "POST", "/restore"), 202);
  await nextTick();
  assert.equal(status(handler, "POST", "/restore"), 200);
  assert.deepEqual(events.slice(-2), ["restore", "stop"]);
});

test("revision, audit and hook failures cannot report readiness", async () => {
  for (const [role, opts] of [["builder", { diskRevision: "b".repeat(40) }], ["builder", { broken: "audit" }],
    ["a", { broken: "walk" }], ["b", { broken: "stop" }]]) {
    const { events, handler } = await simulate(role, opts);
    assert.equal(handler, undefined);
    assert.equal(events.at(-1), "exit:1");
  }
});
