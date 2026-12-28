import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { unpack } from "./pull.mjs";

// The real command, HTTP client, runtime server and exec registry. Only the
// Worker is scripted, and the devbox is a temporary directory, so every step
// really runs with the limits of the runtime and of this system.
const id = "12345678-1234-4321-8123-123456789abc";
const home = realpathSync(mkdtempSync(join(tmpdir(), "pylot-push-")));
const file = name => join(home, name);
const dist = name => new URL("../../" + name, import.meta.url);
writeFileSync(file("profile.json"), JSON.stringify({ origin: "https://fixture.invalid", bindingsFile: file("operator.json"),
  pylotCliDir: fileURLToPath(dist("cli")) }));
writeFileSync(file("operator.json"), JSON.stringify({ DEVBOX_ACCESS: "a".repeat(64) }), { mode: 0o600 });
writeFileSync(file("control.mjs"), `
import fs, { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { ExecRegistry } from "${dist("runtime/dist/exec.js")}";
import { createRuntimeServer } from "${dist("runtime/dist/server.js")}";
const { states = [{ state: "ready" }], fail, down, damage, interrupt, lost, holdClose, twice, cut = {}, hang = {}, limits = {}, appear, retake, vanish, installFails, cleanupFails, seed, seeded, moved, full, unstopped, signal, again, after = 3, slow = 0, unpacking, between, gone, unread = 0, blind, bodiless } = JSON.parse(process.env.SCRIPT);
let { drop = 0, refuse = 0 } = JSON.parse(process.env.SCRIPT), running, unreadable = unread;
// Sends the scripted signal, and a second one if the script has \`again\`.
function interruptIn(ms) {
  if (!signal) return;
  setTimeout(() => process.kill(process.pid, signal), ms);
  if (again) setTimeout(() => process.kill(process.pid, signal), ms + 700);
}
// The client is busy unpacking and cannot see the signal yet.
if (unpacking) {
  const { mkdtempSync } = fs;
  fs.mkdtempSync = (...args) => (process.kill(process.pid, signal ?? "SIGINT"), mkdtempSync(...args));
  syncBuiltinESMExports();
}
const env = { PATH: process.env.PATH, HOME: process.env.GUEST };
const log = line => appendFileSync(process.env.CALLS, line + "\\n");
const execs = new ExecRegistry(seeded ? { newId: () => seeded } : {});
const start = (argv, timeoutMs = 50000) => execs.start({ argv, cwd: process.env.GUEST, timeoutMs, env });
let parts = 0, interrupted = false, copied = false;
function interruptOnce() {
  if (!interrupted) process.kill(process.pid, "SIGINT");
  interrupted = true;
}
const runtime = {
  exec({ argv, timeoutSeconds = 50 }) {
    const step = argv[4] ?? ""; // Only the commands of push name a step.
    log(step);
    if ((argv[3] === "run" && !drop && !unpacking) || argv[3] === "alone") interruptIn(500);
    if (argv[3] === "run" && gone) states.splice(0, states.length, { state: "terminated", endReason: "container_exited" });
    if (step === "drop") {
      copied = true;
      if (cleanupFails) throw new Error("Scripted drop failure");
    }
    // In use, a copy that a signal ended leaves this file, which ends with the box.
    if (step === "open" && unpacking && signal) process.on("exit", () => rmSync(argv[6], { force: true }));
    if (step === "part") parts++;
    if ((step === "part" && parts === fail) || (down && parts >= down)) throw new Error("scripted failure");
    if (step === "part" && damage) argv[7] = "A".repeat(argv[7].length);
    if (step === "part" && moved) argv[6] = "0"; // A pull gets other bytes of the same length.
    if (step === interrupt) interruptOnce();
    if (step === "close" && appear) writeFileSync(join(process.env.GUEST, appear), "theirs\\n");
    if (step === "close" && retake) {
      const dest = join(process.env.GUEST, retake);
      renameSync(dest, dest + "-moved");
      fs.mkdirSync(dest);
      writeFileSync(join(dest, "other"), "theirs");
    }
    if (step === "close" && installFails) {
      argv[2] = 'const fs = require("node:fs"), rename = fs.renameSync; fs.renameSync = (from, to) => {' +
        'if (from.endsWith("-work/tree")) throw Error("Scripted install failure"); return rename(from, to); }; ' + argv[2];
    }
    if (step === "close" && cleanupFails) {
      argv[2] = 'const fs = require("node:fs"), rm = fs.rmSync; fs.rmSync = (path, options) => {' +
        'if (path.endsWith("-work")) throw Error("Scripted cleanup failure"); return rm(path, options); }; ' + argv[2];
    }
    if (step === "close" && vanish) rmSync(argv[5], { recursive: true });
    if (step === "close" && holdClose) {
      // The remote close took ownership of staging and has yet to publish DEST.
      renameSync(argv[5], argv[5] + "-work");
      throw new Error("The answer is lost before publication");
    }
    if (step === twice) start(argv);
    const { id: turnId, status } = start(argv, timeoutSeconds * 1000);
    if (argv[3] === "run") running = turnId;
    if (step === lost) throw new Error("the answer is lost");
    return { turnId, status };
  },
  abort: (id, reason) => (log("abort"), execs.abort(id, reason)), turn: id => bodiless ? { ...execs.get(id), abortReason: bodiless.reason, abortPhase: bodiless.phase } : execs.get(id), turns: () => execs.list(), subscribe: (id, listener) => execs.subscribe(id, listener),
};
// A test that needs the turn of \`seed\` names it \`seeded\`.
const first = seed && start(seed).id;
// How that turn stood when the command ended. Then it is stopped.
if (first) process.on("exit", () => { writeFileSync(process.env.CALLS + "-ended", JSON.stringify(execs.get(first))); execs.abort(first); });
async function listen(server) {
  server.on("connection", socket => socket.unref());
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  server.unref();
  return "http://127.0.0.1:" + server.address().port;
}
const local = await listen(createRuntimeServer({ runtime, apiToken: "fixture" })), real = globalThis.fetch;
const { missingStream, missingRecord } = JSON.parse(process.env.SCRIPT);
// Accepts every request and answers none. \`limits\` shortens a limit of the client.
const silent = await listen(createServer(() => {}));
const later = globalThis.setTimeout, limit = AbortSignal.timeout;
globalThis.setTimeout = (done, ms, ...rest) => later(done, limits[ms] ?? ms, ...rest);
AbortSignal.timeout = ms => limit.call(AbortSignal, limits[ms] ?? ms);
globalThis.fetch = async (url, init) => {
  const pathname = new URL(url).pathname.replace(seeded, first);
  if (bodiless?.foreign && pathname.endsWith("/abort")) return Response.json({ turnId: crypto.randomUUID(), status: "aborted" });
  if (bodiless && pathname.endsWith("/abort")) init = { ...init, body: undefined };
  if (!pathname.startsWith("/__devbox/")) {
    const kind = init.body ? JSON.parse(init.body).argv?.[4] : "events";
    if (missingStream && pathname.endsWith("/events")) {
      log("missing stream");
      return new Response(null, { status: 404 });
    }
    if (missingRecord && pathname.startsWith("/v1/turns/") && !pathname.endsWith("/events")) return Response.json({ error: "turn not found" }, { status: 404 });
    if (hang[kind]-- > 0) {
      if (interrupt === "silence") setTimeout(interruptOnce, 200);
      return real(silent + pathname, init);
    }
    // The state of a turn cannot be read.
    if (blind && !init.body && pathname.endsWith("/" + first)) {
      if (blind === "silence") return real(silent + pathname, init);
      throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
    }
    const answer = await real(local + pathname, { ...init, headers: { ...init.headers, authorization: "Bearer fixture" } });
    if (kind === "events" && running && pathname.includes(running) && refuse-- > 0) return new Response("busy", { status: 503 });
    if (kind === "events" && running && pathname.includes(running) && drop-- > 0) {
      const reader = answer.body.getReader();
      let sent = 0;
      return new Response(new ReadableStream({ async pull(to) {
        const { value } = await reader.read();
        if (++sent <= after) return to.enqueue(value);
        log("dropped");
        interruptIn(300); // While the client waits to open the stream again.
        await reader.cancel();
        to.error(Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error(), { code: "UND_ERR_SOCKET" }) }));
      } }), { status: answer.status, headers: answer.headers });
    }
    // The request was carried out and its answer is lost.
    if (cut[kind]-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
    return answer;
  }
  const route = pathname.split("/").at(-1);
  if (route === "up") {
    log("up " + JSON.parse(init.body).label);
    if (full) interruptIn(300);
    if (full) return Response.json({ error: "The configured concurrent devbox limit has been reached" }, { status: 409 });
    return Response.json({ id: JSON.parse(init.body).id, running: true, label: JSON.parse(init.body).label }, { status: 202 });
  }
  if (route === "down") {
    log("down");
    await new Promise(done => setTimeout(done, slow));
    if (unstopped) return new Response(null, { status: 500 });
    states.splice(0, states.length, { state: "terminated", endReason: "operator_stop" });
    return Response.json({ id: JSON.parse(init.body).id, running: false });
  }
  log("status");
  if (copied && unreadable-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
  // Between two copies, while the client asks for the state of the box.
  if (between && copied) {
    copied = false;
    process.kill(process.pid, between);
    await new Promise(done => later(done, 100));
  }
  if (full) return Response.json({ devboxes: [] });
  const state = states.length > 1 ? states.shift() : states[0];
  return Response.json({ devbox: { id: new URL(url).searchParams.get("id") ?? "${id}", recipe: "web", profile: "fixture", port: 8080, remainingSeconds: 600,
    expiresAt: new Date(Date.now() + 600000).toISOString(), ...state } });
};`);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const fresh = name => realpathSync(mkdtempSync(file(name + "-")));
function run(args, { guest = fresh("guest"), stdio, reader, ...script } = {}) {
  writeFileSync(file("calls"), "");
  const { status, signal, stdout, stderr } = spawnSync(...pipe(reader, [process.execPath, "--import", pathToFileURL(file("control.mjs")).href, cli, "devbox", ...args]),
    { encoding: "utf8", timeout: 60_000, stdio, env: { PATH: process.env.PATH, HOME: home, PYLOT_CLOUDFLARE_CONFIG: file("profile.json"),
      SCRIPT: JSON.stringify(script), CALLS: file("calls"), GUEST: guest } });
  return { status, signal, stdout, stderr, guest, calls: readFileSync(file("calls"), "utf8").split("\n").filter(Boolean),
    ended: script.seed && JSON.parse(readFileSync(file("calls-ended"), "utf8")) };
}
// A command line, or one followed by `reader`, a pipe in the words of a shell.
const pipe = (reader, [command, ...args]) => reader ? ["sh", ["-c", '"$@" ' + reader, "sh", command, ...args]] : [command, args];
const push = (source, dest, { flags = [], ...script } = {}) => run(["push", id, source, dest, ...flags], script);
function sentNothing(result) {
  assert.ok(!result.calls.includes("open"), result.calls.join());
  return result;
}
function refused(result, words) {
  assert.deepEqual([result.status, result.stdout], [1, ""], result.stderr);
  assert.match(result.stderr, words);
  return result;
}

const git = (directory, ...args) => execFileSync("git", ["-C", directory, "-c", "user.name=test", "-c", "user.email=test@localhost",
  "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
function write(root, files) {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}
// Every path with its kind, executable bit and content. Repositories' own data is left out.
function snapshot(root, below = "") {
  return Object.fromEntries(readdirSync(join(root, below)).filter(name => name !== ".git").flatMap(name => {
    const path = join(below, name), info = lstatSync(join(root, path));
    if (info.isDirectory()) return [[path, "directory"], ...Object.entries(snapshot(root, path))];
    if (info.isSymbolicLink()) return [[path, "link " + readlinkSync(join(root, path))]];
    return [[path, (info.mode & 0o111 ? "executable " : "file ") + createHash("sha256").update(readFileSync(join(root, path))).digest("hex")]];
  }));
}

test("a worktree arrives identical, without what git ignores", () => {
  const source = write(fresh("source"), {
    ".gitignore": ".env\ndist/\n", ".env": "SECRET=1\n", "dist/out.js": "built\n", "deleted.txt": "gone\n", "moved/old.txt": "old\n",
    "vendor/a.txt": "tracked\n", "was a file": "old\n",
    "run me.sh": "#!/bin/sh\n", "it's \"quoted\" $(id) `id` \\n.txt": "quotes\n", "two\nlines": "newline\n", "-n": "dash\n",
    "ñandú/日本語.txt": "名前\n", "empty": "", "deep/er/file": "deep\n",
  });
  git(source, "init", "-q");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "first");
  chmodSync(join(source, "run me.sh"), 0o755);
  symlinkSync("run me.sh", join(source, "link"));
  symlinkSync("run me.sh", join(source, "was a link"));
  git(source, "add", "was a link");
  symlinkSync("/nowhere/at all", join(source, "dangling"));
  // Uncommitted work: a deletion, a directory that became a link, and a file
  // that needs several requests. Random bytes do not compress.
  rmSync(join(source, "deleted.txt"));
  rmSync(join(source, "moved"), { recursive: true });
  symlinkSync("deep", join(source, "moved"));
  // Tracked names that are now directories, and a tracked directory that is now
  // an ignored link to files outside SOURCE.
  for (const name of ["was a file", "was a link"]) {
    rmSync(join(source, name));
    write(source, { [name + "/new.txt"]: "new\n", [name + "/deep/er.txt"]: "new\n" });
  }
  rmSync(join(source, "vendor"), { recursive: true });
  symlinkSync(write(fresh("outside"), { "a.txt": "private\n" }), join(source, "vendor"));
  write(source, { ".gitignore": ".env\ndist/\n/vendor\n" });
  writeFileSync(join(source, "untracked.bin"), randomBytes(1_600_000));
  // A nested repository has its own rules.
  git(write(join(source, "nested"), { "inner.txt": "nested\n", ".gitignore": "secret\n", "secret": "private\n" }), "init", "-q");
  git(join(source, "nested"), "add", "-A");
  git(join(source, "nested"), "commit", "-qm", "nested");

  const { status, stdout, stderr, calls, guest } = push(source, "new parent/copy");
  assert.deepEqual([status, stderr], [0, ""]);
  const expected = snapshot(source);
  for (const path of [".env", "dist", "dist/out.js", "vendor", "nested/secret"]) delete expected[path];
  assert.deepEqual(snapshot(join(guest, "new parent/copy")), expected);
  const files = Object.values(expected).filter(kind => kind !== "directory").length;
  assert.match(stdout, new RegExp("^Sent " + files + " files, 1600\\d{3} bytes in [\\d.]+ s to "));
  assert.ok(stdout.endsWith(" s to " + join(guest, "new parent/copy") + "\n"), stdout);
  assert.deepEqual(calls, ["status", "status", "open", "part", "part", "part", "close"]);
  assert.deepEqual([readdirSync(guest), readdirSync(join(guest, "new parent"))], [["new parent"], ["copy"]]);
  assert.ok(!existsSync(join(guest, "new parent/copy/.git")));

  // An ignored directory has nothing to send. An ignored file named as SOURCE is sent.
  sentNothing(refused(push(join(source, "dist"), "copy"), /has no files to send.*ignored files are left out/));
  assert.equal(push(join(source, ".env"), "copy").status, 0);
});

test("--ref sends the files of a commit below SOURCE, and --commit makes DEST a repository", () => {
  const root = write(fresh("source"), { "app/kept.txt": "committed\n", "app/tool": "#!/bin/sh\n", "app/.gitignore": "*.log\n",
    "app/forced.log": "tracked\n", "other/out.txt": "outside\n" });
  chmodSync(join(root, "app/tool"), 0o755);
  symlinkSync("kept.txt", join(root, "app/link"));
  git(root, "init", "-q");
  git(root, "add", "-A", "-f");
  git(root, "commit", "-qm", "first");
  const expected = snapshot(join(root, "app"));
  write(root, { "app/kept.txt": "changed\n", "app/untracked.txt": "new\n" });

  const result = push(join(root, "app"), "copy", { flags: ["--ref", "HEAD", "--commit"] });
  const copy = join(result.guest, "copy");
  assert.deepEqual([result.status, result.stderr], [0, ""]);
  assert.ok(result.stdout.endsWith(" to " + copy + " from commit " + git(root, "rev-parse", "HEAD") + "\n"), result.stdout);
  assert.deepEqual(snapshot(copy), expected);
  assert.deepEqual([git(copy, "rev-list", "--count", "HEAD"), git(copy, "status", "--porcelain")], ["1", ""]);
  assert.match(git(copy, "ls-files"), /forced\.log/);

  sentNothing(refused(push(root, "copy", { flags: ["--ref", "absent"] }), /git rev-parse: /));
  sentNothing(refused(push(join(root, "app/tool"), "copy", { flags: ["--ref", "HEAD"] }), /--ref needs a directory/));
  sentNothing(refused(push(join(root, "app/tool"), "copy", { flags: ["--commit"] }), /--commit needs a directory/));
});

test("the command in the skill brings back everything since the push, amended commits included", () => {
  const root = fresh("source"), source = write(join(root, "app"), { "kept.txt": "one\n", "gone.txt": "gone\n", "photo.bin": randomBytes(3000), ".gitignore": "*.log\n" });
  git(root, "init", "-q");
  const { status, stderr, guest } = push(source, "mine", { flags: ["--commit"] });
  assert.equal(status, 0, stderr);
  const work = join(guest, "mine");
  write(work, { "kept.txt": "two\n" });
  git(work, "commit", "-q", "--amend", "-am", "rewritten");
  git(work, "rm", "-q", "gone.txt");
  git(work, "commit", "-qm", "second");
  // Not committed: text that is not UTF-8, spaces at the end of a line, and binary files.
  write(work, { "new/latin.txt": Buffer.from("caf\xe9  \r\n\n", "latin1"), "photo.bin": randomBytes(3000), "new.bin": randomBytes(200_000), "debug.log": "ignored\n" });

  const skill = readFileSync(new URL("../../../skills/pylot-cli/SKILL.md", import.meta.url), "utf8");
  const command = /exec "\$id" -- bash -c '([^']*git reflog[^']*)' \| base64 --decode \| gunzip/.exec(skill)[1];
  const read = run(["exec", id, "--", "bash", "-c", command.replace("/workspace/mine", "mine")], { guest });
  assert.equal(read.status, 0, read.stdout + read.stderr);
  assert.match(read.stderr, /^Turn \S+\n$/);
  writeFileSync(file("changes.patch"), gunzipSync(Buffer.from(read.stdout, "base64")));
  assert.match(skill, /git apply --directory="\$\(git rev-parse --show-prefix\)" /);
  git(source, "apply", "--directory=" + git(source, "rev-parse", "--show-prefix"), file("changes.patch"));
  const expected = snapshot(work);
  delete expected["debug.log"];
  assert.deepEqual(snapshot(source), expected);
});

test("a directory outside git is sent whole, and refused when it holds private names", () => {
  const source = write(fresh("source"), { "a.txt": "a\n", ".env.example": "KEY=\n", "sub/b.txt": "b\n" });
  mkdirSync(join(source, "hollow"));
  const { status, stderr, guest } = push(source, "copy");
  assert.equal(status, 0, stderr);
  assert.deepEqual(snapshot(join(guest, "copy")), snapshot(source));
  for (const name of [".env", ".env.local", ".env.enc", ".env.production", ".env.example.local", ".ssh/key", ".git/config", ".aws/config", ".netrc"]) {
    const holder = write(fresh("source"), { "a.txt": "a\n", ["sub/" + name]: "private\n" });
    const { stderr } = sentNothing(refused(push(holder, "copy"), /not in a git repository and holds "sub\/\.\w+.*may be private/));
    assert.ok(stderr.includes(JSON.stringify("sub/" + name.split("/")[0]) + ", which may be private. Use a directory without it"), stderr);
  }
  // A worktree whose repository is gone still has ignored files, so it is not
  // a directory outside git. The words of git's error depend on its version.
  const broken = write(fresh("source"), { ".git": "gitdir: /nowhere/at all\n", "sub/a.txt": "a\n" });
  sentNothing(refused(push(join(broken, "sub"), "copy"), /^error: git ls-files: fatal: .*(?:gitfile|not a git repository: )/));
});

test("one refusal outside git names every private file, up to a limit", () => {
  const holder = write(fresh("source"), { "a.txt": "a\n", "back/.env.enc": "private\n", "front/deep/.env.local": "private\n", "front/.env.local.example": "KEY=\n" });
  const two = sentNothing(refused(push(holder, "copy"), /may be private/));
  assert.ok(two.stderr.includes('holds "back/.env.enc", "front/deep/.env.local", which may be private. Use a directory without them'), two.stderr);
  // Too large as well: the names still come first.
  writeFileSync(join(holder, "0.bin"), "");
  truncateSync(join(holder, "0.bin"), 101 * 1024 * 1024);
  sentNothing(refused(push(holder, "copy"), /"back\/\.env\.enc", "front\/deep\/\.env\.local", which may be private/));
  const many = write(fresh("source"), Object.fromEntries(Array.from({ length: 23 }, (_, at) => ["app" + String(at).padStart(2, "0") + "/.env", "private\n"])));
  const { stderr } = sentNothing(refused(push(many, "copy"), /"app19\/\.env" and 3 more, which may be private/));
  assert.equal(stderr.match(/\/\.env"/g).length, 20);
});

test("a directory outside git is sent with the examples of its private files", () => {
  const source = write(fresh("source"), { ".env.sample": "KEY=\n", ".env.template": "KEY=\n", "sub/.env.local.example": "KEY=\n",
    "sub/.env.production.sample": "KEY=\n", "sub/.env.a.b.template": "KEY=\n" });
  const { status, stderr, guest } = push(source, "copy");
  assert.equal(status, 0, stderr);
  assert.deepEqual(snapshot(join(guest, "copy")), snapshot(source));
});

test("a name that is not UTF-8 is refused and shown", { skip: process.platform !== "linux" && "the file system refuses such names" }, () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  writeFileSync(Buffer.concat([Buffer.from(source + "/caf"), Buffer.from([0xe9]), Buffer.from(".txt")]), "name\n");
  const words = /Cannot send "caf\ufffd\.txt": its name is not UTF-8/;
  sentNothing(refused(push(source, "copy"), words));
  git(source, "init", "-q");
  sentNothing(refused(push(source, "copy"), words));
  git(source, "add", "-A");
  git(source, "commit", "-qm", "first");
  sentNothing(refused(push(source, "copy", { flags: ["--ref", "HEAD"] }), words));
});

test("one file is sent under the name DEST, and nothing that exists is replaced", () => {
  const source = write(fresh("source"), { "tool": "#!/bin/sh\n" });
  chmodSync(join(source, "tool"), 0o755);
  const guest = write(fresh("guest"), { "taken": "mine\n", "full/file": "mine\n" });
  const before = snapshot(guest);
  for (const dest of ["taken", "full", ".", join(guest, "taken")]) {
    const result = refused(push(join(source, "tool"), dest, { guest }), /already exists\. Choose a new DEST\. (Use push ID SOURCE DEST --replace to replace this file\. )?DEST was not changed\./);
    assert.deepEqual(result.calls, ["status", "status", "open"]);
    refused(push(source, dest, { guest }), /already exists\. Choose a new DEST/);
  }
  assert.deepEqual(snapshot(guest), before);
  const sent = push(join(source, "tool"), "renamed", { guest });
  assert.match(sent.stdout, /^Sent 1 file, 10 bytes in /);
  assert.equal(snapshot(guest).renamed, snapshot(source).tool);
});

test("--replace updates one file in place, whole or not at all, and nothing else", () => {
  const source = write(fresh("source"), { "tool": "#!/bin/sh\n", "big.bin": randomBytes(2_000_000) });
  chmodSync(join(source, "tool"), 0o755);
  const flags = ["--replace"];
  const guest = write(fresh("guest"), { "app/tool": "old\n", "app/kept": "mine\n" });
  symlinkSync("kept", join(guest, "app/link"));
  const before = snapshot(guest);
  // Refused as a new file, with the way to do it.
  refused(push(join(source, "tool"), "app/tool", { guest }), /app\/tool already exists\. Choose a new DEST\. Use push ID SOURCE DEST --replace to replace this file\. DEST was not changed\.\n$/);
  for (const dest of ["app", "app/link", "."])
    refused(push(join(source, "tool"), dest, { guest, flags }), /is not a regular file, so --replace leaves it alone\. Choose a new DEST\. DEST was not changed\.\n$/);
  refused(push(source, "app/tool", { guest, flags }), /is not a directory, so --replace leaves it alone/);
  for (const script of [{ fail: 2 }, { damage: true }, { interrupt: "part" }])
    refused(push(join(source, "big.bin"), "app/tool", { guest, flags, ...script }), /DEST was not changed\.\n$/);
  // Something else removed the parts, for example "git clean". An old DEST is not a success.
  refused(push(join(source, "tool"), "app/tool", { guest, flags, vanish: true }), /The copy was not completed\. DEST was not changed\.\n$/);
  assert.deepEqual(snapshot(guest), before);
  for (const script of [{}, { twice: "close" }, { cut: { open: 1, close: 1 } }]) {
    writeFileSync(join(guest, "app/tool"), "old\n");
    const { ino } = lstatSync(join(guest, "app/tool"));
    const { status, stderr } = push(join(source, "tool"), "app/tool", { guest, flags, ...script });
    assert.deepEqual([status, stderr], [0, ""], JSON.stringify(script));
    assert.deepEqual(snapshot(guest), { ...before, "app/tool": snapshot(source).tool });
    // Another file took its place. A copy into the old one could stop halfway.
    assert.notEqual(lstatSync(join(guest, "app/tool")).ino, ino);
  }
  const unsure = refused(push(join(source, "tool"), "app/tool", { guest, flags, cut: { close: 9 } }), /not confirmed: DEST is the old file or the new one\. Push it again\. Temporary files may remain in .*?-work or .*?-failed until the devbox stops\.\n$/);
  assert.equal(readFileSync(join(unsure.guest, "app/tool"), "utf8"), "#!/bin/sh\n");
  // A DEST that does not exist yet is created.
  assert.equal(push(join(source, "tool"), "app/new", { guest, flags }).status, 0);
});

test("push --replace installs a complete directory and keeps the previous tree", () => {
  const source = write(fresh("source"), { "tool": "new\n", "sub/new.txt": "contents\n" });
  const flags = ["--replace"];
  for (const script of [{}, { twice: "close" }, { cut: { close: 1 } }]) {
    const guest = write(fresh("guest"), { "app/tool": "old\n", "app/old.txt": "keep in backup\n", "sibling": "untouched\n" });
    symlinkSync("../sibling", join(guest, "app/link"));
    const previous = snapshot(join(guest, "app"));
    refused(push(source, "app", { guest }), /already exists.*Use push ID SOURCE DEST --replace to replace this directory/);
    const result = push(source, "app", { guest, flags, ...script });
    assert.equal(result.status, 0, result.stderr);
    const saved = /^Previous directory saved at (.+)\n$/.exec(result.stderr)?.[1];
    assert.ok(saved, result.stderr);
    assert.equal(dirname(dirname(saved)), guest);
    assert.deepEqual(snapshot(saved), previous);
    assert.deepEqual(snapshot(join(guest, "app")), snapshot(source));
    assert.equal(readFileSync(join(guest, "sibling"), "utf8"), "untouched\n");
    assert.deepEqual(readdirSync(guest).sort(), [dirname(saved).slice(guest.length + 1), "app", "sibling"].sort());
  }
});

test("push --replace protects directories on failures and when DEST changes", () => {
  const source = write(fresh("source"), { "tool": "new\n" });
  const guest = write(fresh("guest"), { "app/old.txt": "old\n", "sibling/keep": "untouched\n" });
  symlinkSync("sibling", join(guest, "link"));
  const flags = ["--replace"], before = snapshot(guest);
  refused(push(source, ".", { guest }), /already exists\. Choose a new DEST\. DEST was not changed/);
  refused(push(source, ".", { guest, flags }), /Cannot replace the checkout or one of its parents/);
  refused(push(source, "link", { guest, flags }), /is not a directory/);
  refused(push(source, "app", { guest, flags, vanish: true }), /The copy was not completed/);
  refused(push(source, "app", { guest, flags, damage: true }), /not the ones sent\. DEST was not changed\.\n$/);
  refused(push(source, "app", { guest, flags, installFails: true }), /Scripted install failure\. DEST was not changed\.\n$/);
  assert.deepEqual(snapshot(guest), before);
  refused(push(source, "app", { guest, flags, retake: "app" }), /changed during the transfer/);
  assert.equal(readFileSync(join(guest, "app/other"), "utf8"), "theirs");
  assert.equal(readFileSync(join(guest, "app-moved/old.txt"), "utf8"), "old\n");
  assert.equal(push(source, "new", { guest, flags }).status, 0);
  assert.deepEqual(snapshot(join(guest, "new")), snapshot(source));
});

test("an interrupted directory replacement names its backup and remaining transfer paths", () => {
  const source = write(fresh("source"), { "tool": "new\n" });
  const flags = ["--replace"];
  for (const script of [{ holdClose: true }, { cleanupFails: true }]) {
    const guest = write(fresh("guest"), { "app/tool": "old\n" });
    const { stderr, calls } = refused(push(source, "app", { guest, flags, ...script }),
      script.cleanupFails ? /Scripted cleanup failure/ : /HTTP 500/);
    assert.ok(calls.includes("drop"), calls.join());
    const work = join(guest, readdirSync(guest).find(name => name.endsWith("-work")));
    const staging = work.slice(0, -"-work".length);
    const saved = join(staging + "-previous", "tree");
    assert.ok(stderr.includes("Check DEST before pushing again. If the previous directory was moved, look in " + saved + "."),
      stderr);
    const remaining = script.cleanupFails ? [staging, work, staging + "-failed"] : [work, staging + "-failed"];
    assert.ok(stderr.endsWith(" Temporary files may remain in " + remaining.join(" or ") + " until the devbox stops.\n"), stderr);
    assert.equal(readFileSync(join(script.cleanupFails ? saved : join(guest, "app"), "tool"), "utf8"), "old\n");
    if (script.cleanupFails) assert.deepEqual(snapshot(join(guest, "app")), snapshot(source));
  }
});

test("a failed cleanup after the copy is installed says DEST has the new copy", () => {
  const source = write(fresh("source"), { "tool": "new\n" });
  for (const [from, before, flags] of [[source, {}, []], [join(source, "tool"), {}, []], [join(source, "tool"), { "app": "old\n" }, ["--replace"]]]) {
    const guest = write(fresh("guest"), before);
    refused(push(from, "app", { guest, flags, cleanupFails: true }), /Scripted cleanup failure\. DEST has the new copy\. Temporary files may remain in /);
    assert.equal(readFileSync(join(guest, "app", from === source ? "tool" : ""), "utf8").trim(), "new");
  }
});

test("git in the checkout neither commits nor cleans away a directory that push replaced", () => {
  const source = write(fresh("source"), { "tool": "new\n" });
  const guest = write(fresh("guest"), { ".gitignore": "/app/secret\n", "app/tool": "old\n", "app/secret": "private\n" });
  git(guest, "init", "-q");
  git(guest, "add", "-A");
  git(guest, "commit", "-qm", "first");
  const result = push(source, "app", { guest, flags: ["--replace"] });
  assert.equal(result.status, 0, result.stderr);
  const saved = /^Previous directory saved at (.+)\n$/.exec(result.stderr)?.[1];
  assert.ok(saved, result.stderr);
  git(guest, "clean", "-fdq");
  assert.equal(readFileSync(join(saved, "secret"), "utf8"), "private\n");
  git(guest, "add", "-A");
  assert.equal(git(guest, "diff", "--cached", "--name-only"), "app/tool");
});

test("a push that fails halfway leaves no DEST and no temporary files", () => {
  const source = write(fresh("source"), { "big.bin": randomBytes(2_000_000) });
  for (const [script, words] of [
    [{ fail: 2 }, /HTTP 500.*DEST was not changed\.\n$/],
    [{ damage: true }, /not the ones sent\. DEST was not changed\.\n$/],
    [{ interrupt: "part" }, /^error: Interrupted\. DEST was not changed\.\n$/],
  ]) {
    const { guest, calls } = refused(push(source, "copy", script), words);
    assert.deepEqual(readdirSync(guest), [], JSON.stringify(script));
    // A part that was cancelled can still arrive after this. It finds no directory.
    assert.ok(calls.includes("drop"), calls.join());
  }
  const gone = refused(push(source, "copy", { down: 2 }), /DEST was not changed\. Temporary files may remain in \S+\.pylot-push-\S+ until the devbox stops/);
  assert.ok(!existsSync(join(gone.guest, "copy")));
  // A close without an acknowledgement can still hold staging. Only the
  // final rename publishes DEST, and any published tree must be complete.
  for (const script of [{ holdClose: true }, { lost: "close" }, { interrupt: "close" }, { cut: { close: 9 } }]) {
    const { guest, stderr } = refused(push(source, "copy", script), /last step was not confirmed: check whether DEST exists/);
    const entries = readdirSync(guest);
    const published = entries.includes("copy");
    const staging = entries.filter(name => name !== "copy");
    assert.ok(staging.every(name => /^\.pylot-push-[a-f0-9-]{36}-(?:work|failed)$/.test(name)), entries.join(", "));
    if (script.holdClose) {
      assert.deepEqual([published, staging.length], [false, 1]);
      const work = join(guest, staging[0]);
      assert.ok(stderr.endsWith(" Temporary files may remain in " + work + " or " +
        work.replace(/-work$/, "-failed") + " until the devbox stops.\n"), stderr);
    }
    if (published) assert.deepEqual(snapshot(join(guest, "copy")), snapshot(source), JSON.stringify(script));
  }
});

test("a step whose answer is lost is sent again without harm", () => {
  const source = write(fresh("source"), { "big.bin": randomBytes(2_000_000), "a.txt": "a\n" });
  for (const script of [{ cut: { open: 2, part: 2, close: 2 } }, { cut: { events: 2 } }, { twice: "part" }, { twice: "close" }]) {
    const { status, stderr, guest } = push(source, "copy", script);
    assert.deepEqual([status, stderr], [0, ""], JSON.stringify(script));
    assert.deepEqual([readdirSync(guest), snapshot(join(guest, "copy"))], [["copy"], snapshot(source)], JSON.stringify(script));
  }
  // Somebody else makes DEST before the last step, whose first answer is lost.
  const taken = refused(push(source, "copy", { appear: "copy", cut: { close: 1 } }), /copy already exists\. Choose a new DEST\. DEST was not changed\.\n$/);
  assert.deepEqual([readdirSync(taken.guest), readFileSync(join(taken.guest, "copy"), "utf8")], [["copy"], "theirs\n"]);
  assert.equal(taken.calls.filter(step => step === "close").length, 2);
  const { guest, calls } = refused(push(source, "copy", { cut: { part: 99 } }), /failed \(ECONNRESET\)\. This is not an answer from the Worker\. DEST was not changed\.\n$/);
  assert.deepEqual(readdirSync(guest), []);
  assert.ok(calls.filter(step => step === "part").length <= 9);
  assert.match(refused(push(source, "copy", { cut: { open: 3 } }), /DEST was not changed\. An empty directory \.pylot-push-\S+ may remain near DEST/).calls.join(), /open,open,open$/);
});

test("a request that is never answered is sent again, and an interrupt ends it at once", () => {
  const source = write(fresh("source"), { "big.bin": randomBytes(2_000_000) });
  const timed = (script, check) => {
    const begun = Date.now(), result = check(push(source, "copy", script));
    assert.ok(Date.now() - begun < 20_000, "took " + (Date.now() - begun) + " ms");
    return result;
  };
  const sent = timed({ hang: { open: 1, close: 1 }, limits: { 60000: 1000 } }, result => result);
  assert.deepEqual([sent.status, sent.stderr, readdirSync(sent.guest)], [0, "", ["copy"]]);
  const stopped = timed({ hang: { part: 9 }, interrupt: "silence" }, result => refused(result, /^error: Interrupted\. DEST was not changed\.\n$/));
  assert.deepEqual([readdirSync(stopped.guest), stopped.calls.at(-1)], [[], "drop"]);
  timed({ hang: { open: 9 }, interrupt: "silence" }, result =>
    refused(result, /^error: Interrupted\. DEST was not changed\. An empty directory \.pylot-push-\S+ may remain near DEST\.\n$/));
  // The removal of temporary files has a limit of its own.
  timed({ hang: { part: 9, drop: 9 }, limits: { 20000: 1000 }, interrupt: "silence" }, result =>
    refused(result, /^error: Interrupted\. DEST was not changed\. Temporary files may remain in \S+ until the devbox stops\.\n$/));
});

test("a source over a limit or too long for the lease is refused before anything is sent", () => {
  const source = fresh("source");
  writeFileSync(join(source, "sparse"), "");
  truncateSync(join(source, "sparse"), 101 * 1024 * 1024);
  sentNothing(refused(push(source, "copy"), /more than 100 MiB of files.*smaller sources.*separate destinations/));
  writeFileSync(join(source, "sparse"), "small");
  sentNothing(refused(push(source, "copy", { states: [{ state: "ready", remainingSeconds: 5 }] }), /Nothing was sent.* 12 seconds of lease and 5 remain/));
  assert.deepEqual(refused(run(["push", id, source]), /Use push <id> SOURCE DEST/).calls, []);
  // The Worker counts the seconds. A clock that is wrong here changes nothing.
  const late = push(source, "copy", { states: [{ state: "ready", remainingSeconds: 600, expiresAt: "2020-01-01T00:00:00.000Z" }] });
  assert.deepEqual([late.status, late.stderr], [0, ""]);
});

const largeBytes = 57 * 512 * 1024;
const largeTree = root => write(root, { "sub/random.bin": randomBytes(largeBytes), "readme": "contents\n" });
const partCount = result => result.calls.filter(step => step === "part").length;

test("push sends a directory over 20 MiB compressed in bounded parts", () => {
  const source = largeTree(fresh("source"));
  const sent = push(source, "copy");
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal(partCount(sent), 41);
  assert.deepEqual(snapshot(join(sent.guest, "copy")), snapshot(source));
});

// In a guest whose checkout is a repository of its own, as in a real box.
function runInBox(source, argv, { flags = [], checkout = "checkout", preexisting = {}, ...script } = {}) {
  const guest = join(fresh("box"), checkout);
  mkdirSync(guest);
  write(dirname(guest), preexisting);
  return run(["run", "web", source, ...flags, "--", ...argv], { guest, ...script });
}

test("run sends a project, runs a command there, passes on its output and exit code, and stops the box", () => {
  const source = write(fresh("source"), { "a.txt": "a\n", ".gitignore": "secret\n", "secret": "s\n" });
  git(source, "init", "-q");
  const done = runInBox(source, ["sh", "-c", 'pwd; ls -A; echo "$1" >&2; exit 7', "x", "two words"], { flags: ["--label", "mine", "--seconds", "500"] });
  assert.deepEqual([done.status, done.stdout], [7, join(done.guest, "../project") + "\n.gitignore\na.txt\n"], done.stderr);
  assert.match(done.stderr, /^Starting \S{36}\nSent 2 files, .*\nTurn \S+\ntwo words\n$/);
  assert.deepEqual([done.calls[0], done.calls.at(-1)], ["up mine", "down"]);
  assert.equal(runInBox(source, ["true"]).status, 0);
  assert.equal(runInBox(source, ["no-such-command"]).status, 127);
  const late = runInBox(source, ["sleep", "20"], { flags: ["--seconds", "1"] });
  assert.deepEqual([late.status, late.calls.at(-1)], [124, "down"], late.stderr);
});

test("run starts with a directory over 20 MiB compressed and stops after the command", () => {
  const source = largeTree(fresh("source"));
  const result = runInBox(source, ["wc", "-c", "sub/random.bin"], { flags: ["--label", "transfer"] });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\s*29884416 sub\/random\.bin\n$/);
  assert.equal(partCount(result), 41);
  assert.deepEqual([result.calls[0], result.calls.at(-1)], ["up transfer", "down"]);
  assert.deepEqual(snapshot(join(result.guest, "../project")), snapshot(source));
});

test("run works beside a checkout called project, and ends a command before the lease does", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  const beside = runInBox(source, ["sh", "-c", "pwd; ls"], { checkout: "project" });
  assert.deepEqual([beside.status, beside.stdout], [0, join(beside.guest, "../local-project") + "\na.txt\n"], beside.stderr);
  const bothTaken = runInBox(source, ["pwd"], {
    checkout: "project", preexisting: { "project/checkout-file": "checkout", "local-project/keep": "existing" },
  });
  assert.equal(bothTaken.status, 0, bothTaken.stderr);
  assert.match(bothTaken.stdout, /\/local-project-[a-f0-9-]{36}\n$/);
  assert.equal(readFileSync(join(bothTaken.guest, "checkout-file"), "utf8"), "checkout");
  assert.equal(readFileSync(join(bothTaken.guest, "../local-project/keep"), "utf8"), "existing");
  // Not after the copy was sent: somebody else made that one.
  const raced = refused(runInBox(source, ["true"], { appear: "../project" }), /already exists.*It has now been stopped\.\n$/);
  assert.equal(raced.calls.filter(call => call === "open").length, 1);
  const late = runInBox(source, ["sleep", "8"], { states: [{ state: "ready", remainingSeconds: 17 }], flags: ["--seconds", "600"] });
  assert.deepEqual([late.status, late.calls.at(-1)], [124, "down"], late.stderr);
  assert.match(late.stderr, /\nThe lease leaves 2 seconds for the command, not 600\n/);
  assert.match(refused(run(["run", "web", "-d", "--", "true"]), /Unknown option '-d'/).stderr, /'-d'\. Write a DIR that starts with - as \.\/-name\.\n$/);
});

test("run --keep leaves the box running only when the command itself failed or reached its limit", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  const keep = (argv, { flags = [], ...script } = {}) => runInBox(source, argv, { flags: ["--keep", ...flags], ...script });
  for (const [result, status] of [[keep(["sh", "-c", "echo out; exit 7"]), 7], [keep(["sh", "-c", "echo out; sleep 20"], { flags: ["--seconds", "2"] }), 124]]) {
    assert.deepEqual([result.status, result.stdout, result.calls.includes("down")], [status, "out\n", false], result.stderr);
    const [, box, left, dest] = /\nKept (\S{36}), which runs for (\d+) more seconds\. Look into it: pylot-cloudflare devbox exec \1 -- ls (\S+)\nStop it: pylot-cloudflare devbox down \1\n$/.exec(result.stderr);
    assert.ok(result.stderr.startsWith("Starting " + box + "\n"), result.stderr);
    assert.ok(left > 500 && left < 600, left);
    assert.deepEqual(readdirSync(dest), ["a.txt"]);
  }
  for (const [argv, script, status] of [
    [["true"], {}, 0],
    [["sleep", "20"], { signal: "SIGINT" }, 130],
    [["sh", "-c", "head -c 900000 /dev/zero; exit 7"], { reader: "| (sleep 2.5; wc -c)", signal: "SIGTERM" }],
    [["sh", "-c", "head -c 900000 /dev/zero >&2; exit 7"], { reader: "2>&1 >/dev/null | (sleep 2.5; wc -c)", signal: "SIGTERM" }],
    [["sh", "-c", "sleep 1; exit 7"], { reader: "2>&1 | head -1" }],
    [["sh", "-c", "head -c 300000 /dev/zero; exit 7"], { reader: "| (sleep 2; head -c 1)" }],
    [["false"], { fail: 1 }, 1],
    [["false"], { states: [{ state: "failed", failure: "clone" }] }, 1],
    [["false"], { drop: 4, after: 0 }, 1], // Nobody knows how the command ended.
  ]) {
    const result = keep(argv, script);
    if (status !== undefined) assert.equal(result.status, status, result.stderr);
    assert.equal(result.calls.at(-1), "down", result.stderr);
    assert.doesNotMatch(result.stderr, /Kept/);
  }
});

test("run --pull brings files home before the box stops, whatever the command's exit code", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" }), home = fresh("home");
  const pulled = (argv, pulls, { flags = [], ...script } = {}) => runInBox(source, argv, { ...script,
    flags: [...flags, ...pulls.flatMap(([from, to]) => ["--pull", from + ":" + join(home, to)])] });
  const failed = pulled(["sh", "-c", "mkdir -p out/deep; echo shot > out/deep/b; echo log > run.log; exit 7"], [["out", "one/out"], ["run.log", "one.log"]]);
  assert.deepEqual([failed.status, failed.stdout, failed.calls.at(-1)], [7, "", "down"], failed.stderr);
  assert.match(failed.stderr, /\nReceived 1 file, 5 bytes in \S+ s to \S+\/one\/out\nReceived 1 file, 4 bytes in \S+ s to \S+\/one\.log\n$/);
  assert.deepEqual([snapshot(join(home, "one/out")), readFileSync(join(home, "one.log"), "utf8")], [snapshot(write(fresh("same"), { "deep/b": "shot\n" })), "log\n"]);
  assert.equal(pulled(["sh", "-c", "echo x > x; sleep 20"], [["x", "late"]], { flags: ["--seconds", "2"] }).status, 124);
  assert.equal(readFileSync(join(home, "late"), "utf8"), "x\n");

  // One that is not there costs neither the others nor the command's own exit code.
  for (const [argv, status] of [[["sh", "-c", "echo y > y"], 1], [["sh", "-c", "echo y > y; exit 9"], 9]]) {
    const result = pulled(argv, [["none", "none"], ["y", "y" + status]]);
    assert.deepEqual([result.status, result.calls.at(-1)], [status, "down"], result.stderr);
    assert.match(result.stderr, /\nerror: none was not copied: .*DEST was not changed\.\nReceived 1 file/);
    assert.equal(readFileSync(join(home, "y" + status), "utf8"), "y\n");
  }
  const kept = pulled(["true"], [["none", "none"]], { flags: ["--keep"] });
  assert.deepEqual([kept.status, kept.calls.includes("down")], [1, false], kept.stderr);
  assert.match(kept.stderr, /\nKept /);
  const gone = pulled(["true"], [["none", "none"]], { flags: ["--keep"], gone: true });
  assert.equal(gone.status, 1, gone.stderr);
  assert.doesNotMatch(gone.stderr, /Kept/);
  const unread = pulled(["sh", "-c", "exit 7"], [["none", "none"]], { flags: ["--keep"], unread: 3 });
  assert.deepEqual([unread.status, unread.calls.includes("down")], [7, false], unread.stderr);
  assert.match(unread.stderr, /\nwarning: the state of the box could not be read, so it may have ended\nKept \S{36}, which runs for 5\d\d more seconds/);
  const late = pulled(["sleep", "8"], [["a.txt", "a"]], { states: [{ state: "ready", remainingSeconds: 62 }] });
  assert.match(late.stderr, /\nThe lease leaves 2 seconds for the command, not 600\n/);

  const stopped = pulled(["sh", "-c", "echo z > z; sleep 20"], [["z", "z"]], { signal: "SIGINT" });
  assert.deepEqual([stopped.status, stopped.calls.at(-1)], [130, "down"], stopped.stderr);
  const copying = pulled(["sh", "-c", "echo z > z; exit 7"], [["z", "z"], ["z", "z2"]], { unpacking: true, signal: "SIGHUP", flags: ["--keep"] });
  assert.deepEqual([copying.status, copying.calls.at(-1)], [129, "down"], copying.stderr);
  assert.ok(!copying.calls.includes("drop"), copying.calls.join());
  assert.match(copying.stderr, /\nerror: Interrupted\. .* It has now been stopped\.\n$/);
  assert.doesNotMatch(copying.stderr, /not copied|Kept/);
  for (const between of ["SIGINT", "SIGHUP"]) {
    const result = pulled(["sh", "-c", "echo z > z"], [["z", between], ["z", "z"]], { between, slow: 1500 });
    assert.equal(result.status, between === "SIGINT" ? 130 : 129, result.stderr);
    assert.equal(result.stderr.match(/Received/g).length, 1, result.stderr);
  }
  assert.deepEqual(readdirSync(home).sort(), ["SIGHUP", "SIGINT", "a", "late", "one", "one.log", "y1", "y9"]);

  // What can be refused here costs no box.
  symlinkSync("nowhere", join(home, "dangling"));
  chmodSync(join(home, "late"), 0o755);
  for (const [pulls, words] of [[["a.txt:" + join(home, "late")], /already exists\n/], [["a.txt"], /must be SOURCE:DEST/], [["a:~/n"], /Write \$HOME/],
    [["a:" + join(home, "n"), "b:" + join(home, "n")], /outside the others/], [["a:" + join(home, "n/m"), "b:" + join(home, "n")], /outside the others/],
    [["a:" + join(home, "dangling/n")], /dangling is not a directory/], [["a:" + join(home, "late/n")], /late is not a directory/]]) {
    const result = refused(run(["run", "web", source, ...pulls.flatMap(pull => ["--pull", pull]), "--", "true"]), words);
    assert.doesNotMatch(result.stderr, /Starting/);
  }
});

test("run stops its box after every kind of failure, and says so", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  for (const [script, status, words] of [
    [{ signal: "SIGINT" }, 130, /\nerror: Interrupted\. Devbox ID: \S{36}\. It has now been stopped\.\n$/],
    [{ signal: "SIGTERM" }, 143, /\nerror: Interrupted\. .* It has now been stopped\.\n$/],
    [{ signal: "SIGHUP" }, 129, /\nStopping \S{36}\. If you interrupt again, .*\nerror: Interrupted\. .* It has now been stopped\.\n$/],
    [{ signal: "SIGINT", drop: 1, after: 0, slow: 2500 }, 130, /\nerror: Interrupted\. .* It has now been stopped\.\n$/],
    [{ interrupt: "part" }, 130, /\nerror: Interrupted\. .* It has now been stopped\.\n$/],
    [{ fail: 1 }, 1, /\nerror: .*HTTP 500.* DEST was not changed\. .*It has now been stopped\.\n$/],
    [{ states: [{ state: "failed", failure: "clone" }] }, 1, /\nerror: .*failed to boot \(stage: clone\).* It has now been stopped\.\n$/],
  ]) {
    const result = runInBox(source, ["sleep", "20"], script);
    assert.deepEqual([result.status, result.stdout, result.calls.filter(call => call === "down").length], [status, "", 1], result.stderr);
    assert.match(result.stderr, words);
  }
  // A command that worked keeps its exit code. The box that may still run is not hidden.
  const left = runInBox(source, ["true"], { unstopped: true });
  assert.equal(left.status, 0);
  assert.match(left.stderr, /\nwarning: Stopping it was not confirmed\. Check it with: pylot-cloudflare devbox status \S{36}\n$/);
  // What has arrived still reaches a reader that is slow.
  const slow = runInBox(source, ["sh", "-c", "head -c 900000 /dev/zero; sleep 20"], { signal: "SIGTERM", reader: "| (sleep 2.5; wc -c)" });
  assert.ok(Number(slow.stdout) > 200_000, slow.stdout + slow.stderr); // Under load the signal may come before all of it arrived.
  const errors = runInBox(source, ["sh", "-c", "head -c 900000 /dev/zero >&2; sleep 20"], { signal: "SIGTERM", reader: "2>&1 >/dev/null | (sleep 2.5; cat)" });
  assert.ok(errors.stdout.split("\0").length > 200_000);
  assert.match(errors.stdout, /It has now been stopped\.\n$/);
  // One that takes nothing for longer does not hold the client.
  const stalled = runInBox(source, ["sh", "-c", "head -c 900000 /dev/zero; sleep 20"], { signal: "SIGTERM", reader: "| (sleep 7; wc -c)" });
  assert.ok(Number(stalled.stdout) < 900000, stalled.stdout);
  // A second signal ends the client at once. The first one said what that means.
  const twice = runInBox(source, ["sleep", "20"], { signal: "SIGINT", again: true, slow: 5000 });
  assert.deepEqual([twice.signal, twice.calls.at(-1)], ["SIGINT", "down"], twice.stderr);
  assert.match(twice.stderr, /\nStopping \S{36}\. If you interrupt again, it may run until its lease ends\.\n$/);
  // A terminal that closes sends SIGHUP more than once.
  const closed = runInBox(source, ["sleep", "20"], { signal: "SIGHUP", again: true, slow: 2500 });
  assert.deepEqual([closed.status, closed.calls.at(-1)], [129, "down"], closed.stderr);
  assert.match(closed.stderr, /\nerror: Interrupted\. .* It has now been stopped\.\n$/);
  // No slot became free, so there is no box to stop.
  for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    const waiting = runInBox(source, ["true"], { full: true, signal });
    assert.deepEqual([waiting.status, waiting.calls.includes("down")], [status, false], waiting.stderr);
    assert.match(waiting.stderr, /No devbox was started\.\n$/);
  }
  // Nothing starts for a request that cannot work.
  for (const args of [["run", "web", join(source, "a.txt"), "--", "true"], ["run", "web", join(source, "none"), "--", "true"], ["run", "web", fresh("empty"), "--", "true"],
    ["run", "web", source], ["run", "web", source, "--"], ["run", "web", source, "--seconds", "0", "--", "true"], ["run", "web", source, "--label", "a b", "--", "true"]])
    assert.deepEqual(refused(run(args), /^error: /).calls, [], args.join(" "));
});

test("run stops its box when its output cannot be written", { skip: !existsSync("/dev/full") && "needs /dev/full" }, () => {
  const source = write(fresh("source"), { "a.txt": "a\n" }), full = openSync("/dev/full", "w");
  const output = runInBox(source, ["sh", "-c", "echo a; sleep 20"], { stdio: ["ignore", full, "pipe"] });
  assert.deepEqual([output.status, output.calls.at(-1)], [1, "down"], output.stderr);
  assert.match(output.stderr, /\nerror: The output could not be written \(ENOSPC\)\. .* It has now been stopped\.\n$/);
  // Without stderr the work goes on.
  const errors = runInBox(source, ["sh", "-c", "echo a; exit 3"], { stdio: ["ignore", "pipe", full] });
  assert.deepEqual([errors.status, errors.stdout, errors.calls.at(-1)], [3, "a\n", "down"]);
  closeSync(full);
});

test("run survives a lost output stream and prints nothing twice", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  const result = runInBox(source, ["sh", "-c", "for i in 1 2 3 4 5 6; do echo $i; sleep 0.5; done; exit 3"], { drop: 1 });
  assert.deepEqual([result.status, result.stdout], [3, "1\n2\n3\n4\n5\n6\n"], result.stderr);
  assert.ok(result.calls.includes("dropped"), result.calls.join());
  // It opens the stream again three times when that brings nothing new.
  assert.equal(runInBox(source, ["true"], { drop: 3, after: 0 }).status, 0);
  const busy = runInBox(source, ["true"], { refuse: 2 });
  assert.equal(busy.status, 0, busy.stderr);
  const lost = runInBox(source, ["true"], { drop: 4, after: 0 });
  assert.deepEqual([lost.status, lost.calls.at(-1)], [1, "down"], lost.stderr);
});

test("push waits for a booting box and fails at once on a stopped one", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  const waited = push(source, "copy", { states: [{ state: "booting" }, { state: "booting" }, { state: "ready" }] });
  assert.deepEqual([waited.status, waited.stderr], [0, "Waiting for " + id + " to finish booting\n"]);
  assert.deepEqual(waited.calls, ["status", "status", "status", "open", "part", "close"]);
  const stopped = refused(push(source, "copy", { states: [{ state: "terminated", endReason: "operator_stop" }] }), /is terminated \(operator_stop\)/);
  assert.deepEqual(stopped.calls, ["status", "status"]);
});

test("wait points to the box's turns when the event stream returns 404", () => {
  const turn = "23345678-1234-4321-8123-123456789abc";
  const advice = ". The turn may have run even if it is not listed: a stopped box lists only turns that had ended, and a running box drops old ones." +
    " Check the box: pylot-cloudflare devbox status " + id + ". Check recorded turns: pylot-cloudflare devbox turns " + id + "\n";
  // The stream ended and the record was dropped before the client read it.
  const dropped = run(["wait", id, turn], { seed: ["true"], seeded: turn, missingRecord: true });
  assert.equal(dropped.status, 1, dropped.stderr);
  assert.ok(dropped.stderr.endsWith("/v1/turns/" + turn + ': HTTP 404: {"error":"turn not found"}' + advice), dropped.stderr);
  for (const missingStream of [false, true]) {
    const { stderr, calls } = refused(run(["wait", id, turn], { missingStream }), /HTTP 404/);
    assert.ok(stderr.endsWith(advice), stderr);
    assert.deepEqual(calls, missingStream ? ["status", "status", "missing stream"] : ["status", "status"]);
    assert.equal(stderr.includes("turn not found"), !missingStream, stderr);
  }
});

test("turns prints the start of a long command", () => {
  const { status, stdout, stderr } = run(["turns", id], { seed: ["true", "x".repeat(5000)] });
  assert.equal(status, 0, stderr);
  assert.match(JSON.parse(stdout)[0].prompt, /^\$ true x{193}\.\.\. \(5007 characters\)$/);
  assert.equal(JSON.parse(run(["turns", id], { seed: ["true", "short"] }).stdout)[0].prompt, "$ true short");
  // It is asked for once. Its error names the cause and the box.
  assert.equal(refused(run(["turns", id], { cut: { events: 1 } }), /fetch failed/).stderr, "error: fetch failed (ECONNRESET). Devbox ID: " + id + "\n");
});

const pull = (source, dest, { flags = [], ...script } = {}) => run(["pull", id, source, dest, ...flags], script);
const received = (result, words) => {
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, words);
  return result;
};
// Nothing is left on either side: no temporary directory here, no packed file there.
const nothingLeft = place => {
  assert.deepEqual(readdirSync(place).filter(name => name.startsWith(".pylot-pull-")), []);
  assert.deepEqual(readdirSync("/tmp").filter(name => name.startsWith(".pylot-pull-")), []);
};

test("pull brings a directory back identical, with ignored files and without .git", () => {
  const guest = fresh("guest"), place = fresh("place");
  const source = write(join(guest, "out"), { ".gitignore": "dist\n", "dist/bundle.bin": randomBytes(2_500_000), "empty.txt": "", "deep/er/a b.txt": "text\n", "run.sh": "#!/bin/sh\n" });
  chmodSync(join(source, "run.sh"), 0o755);
  mkdirSync(join(source, "nothing"));
  symlinkSync("../run.sh", join(source, "deep/link"));
  const expected = snapshot(source);
  git(source, "init", "-q");
  const result = received(pull("out", join(place, "new/copy"), { guest }), /^Received 6 files, 25000\d\d bytes in \S+ s to .*\/new\/copy\n$/);
  assert.match(result.stderr, /^Left out 1 \.git: /);
  assert.deepEqual(snapshot(join(place, "new/copy")), expected);
  assert.ok(!existsSync(join(place, "new/copy/.git")));
  assert.equal(result.calls.filter(call => call === "part").length, 4);
  nothingLeft(join(place, "new"));
});

test("pull receives a directory over 20 MiB compressed in bounded parts", () => {
  const guest = fresh("guest"), place = fresh("place");
  const source = largeTree(join(guest, "out"));
  const result = received(pull("out", join(place, "copy"), { guest }), /^Received 2 files, /);
  assert.equal(partCount(result), 41);
  assert.deepEqual(snapshot(join(place, "copy")), snapshot(source));
  nothingLeft(place);
});

test("pull replaces one file only when asked, and changes nothing when it fails", () => {
  const guest = write(fresh("guest"), { "report.txt": "new\n", "dir/a.txt": "a\n" }), place = write(fresh("place"), { "report.txt": "old\n", "kept/b.txt": "b\n" });
  const dest = join(place, "report.txt");
  assert.deepEqual(refused(pull("report.txt", dest, { guest }), /already exists\. One file can replace it with --replace/).calls, []);
  assert.deepEqual(refused(pull("dir", join(place, "kept"), { guest, flags: ["--replace"] }), /is not a regular file/).calls, []);
  refused(pull("dir", dest, { guest, flags: ["--replace"] }), /--replace needs one file as SOURCE\. DEST was not changed\.\n$/);
  refused(pull("missing", dest, { guest, flags: ["--replace"] }), /ENOENT.*DEST was not changed\.\n$/);
  refused(pull("report.txt", dest, { guest, flags: ["--replace"], fail: 1 }), /HTTP 500.*DEST was not changed\.\n$/);
  refused(pull("report.txt", dest, { guest, flags: ["--replace"], interrupt: "part" }), /Interrupted\. DEST was not changed\.\n$/);
  assert.equal(readFileSync(dest, "utf8"), "old\n");
  received(pull("report.txt", dest, { guest, flags: ["--replace"], cut: { part: 1 }, twice: "open" }), /^Received 1 file, 4 bytes/);
  assert.equal(readFileSync(dest, "utf8"), "new\n");
  assert.deepEqual(snapshot(place), snapshot(write(fresh("place"), { "report.txt": "new\n", "kept/b.txt": "b\n" })));
  writeFileSync(join(guest, "random"), randomBytes(1_000_000));
  refused(pull("random", join(place, "random"), { guest, moved: true }), /The bytes that arrived are not the ones sent\. DEST was not changed\.\n$/);
  truncateSync(join(guest, "report.txt"), 101 * 1024 * 1024);
  refused(pull("report.txt", join(place, "big"), { guest }), /more than 100 MiB of files, the limit of one pull/);
  refused(pull("random", join(place, "random"), { guest, unpacking: true }), /^error: Interrupted\. DEST was not changed\.\n$/);
  assert.ok(!existsSync(join(place, "random")));
  nothingLeft(place);
});

test("pull refuses more than 100 MiB of received file contents even with a valid list", () => {
  const size = 100 * 1024 * 1024 + 1;
  const header = JSON.stringify([{ path: "", size }]) + "\n";
  const data = Buffer.alloc(size + Buffer.byteLength(header));
  data.write(header);
  const dest = join(fresh("place"), "file");
  assert.throws(() => unpack(data, dest), /more than 100 MiB of files/);
  assert.ok(!existsSync(dest));
});

test("pull writes nothing outside DEST, whatever a devbox sends", () => {
  const file = (path, content = "x") => ({ path, size: content.length, mode: 0o644 }), root = { path: "" };
  const sent = (list, content = list.filter(({ size }) => size).map(({ size }) => "x".repeat(size)).join("")) => Buffer.from(JSON.stringify(list) + "\n" + content);
  for (const [list, words, content] of [
    [[root, file("../a")], /not a path below SOURCE/], [[root, file("/a")], /not a path below SOURCE/], [[root, { path: "d" }, file("d/../../a")], /not a path below/],
    [[root, file("a\0b")], /not a path below/], [[root, file(7)], /not a path below/], [[root, file("d/a")], /not in a directory it sent/],
    [[root, { path: "l", link: "/etc" }], /leads out of SOURCE/], [[root, { path: "l", link: ".." }], /leads out/], [[root, { path: "l", link: "" }], /leads out/],
    [[root, { path: "d" }, { path: "d/l", link: "../../x" }], /leads out/], [[root, { path: "d" }, { path: "d/l", link: "e/../../../x" }], /leads out/],
    [[root, { path: "here", link: "." }, { path: "l", link: "here/../x" }], /leads out/], [[{ path: "", link: "/etc/passwd" }], /leads out/],
    [[root, { path: "l", link: "." }, file("l/a")], /not in a directory it sent/], [[root, { path: "d" }, { path: "d", link: "." }], /EEXIST/], [[root, file("a"), file("a")], /EEXIST/],
    [[root, { path: ".git" }], /git on this machine/], [[root, { path: "d" }, { path: "d/.GIT" }], /git on this machine/], [[root, file(".g\u200cit")], /git on this machine/],
    [[root, { path: "a", size: 5 }], /wrong size/, "x"], [[root, { path: "a", size: -1 }], /wrong size/, "x"], [[root], /belong to no file/, "x"], [[file("a")], /not a list of files/],
    [[root, file("HEAD"), { path: "objects" }, { path: "refs" }], /sent "\.", which git on this machine could take for a repository/], [[root, { path: "d" }, { path: "d/HEAD", link: "x" }, { path: "d/objects" }], /could take for a repository/],
    [[root, file("HEAD"), file("commondir")], /could take for a repository/], [[root, ...Array.from({ length: 100_000 }, (_, at) => ({ path: "d" + at }))], /more than 100000 entries/],
    [[root, { path: "l", link: "x".repeat(33 * 1024 * 1024) }], /a list of files that is too long/],
  ]) {
    const place = fresh("place");
    assert.throws(() => unpack(sent(list, content), join(place, "tree")), words, JSON.stringify(list).slice(0, 200));
    assert.deepEqual(readdirSync(place).filter(name => name !== "tree"), [], JSON.stringify(list).slice(0, 200));
  }
  const place = fresh("place"), tree = join(place, "tree");
  assert.deepEqual(unpack(sent([root, { path: "d" }, file("d/a"), { path: "d/up", link: "../d/a" }, { path: "d/top", link: ".." }, { path: "..b", link: "d" }, { path: "s", size: 1, mode: 0o4777 }]), tree), { files: 5, bytes: 2 });
  assert.equal(lstatSync(join(tree, "s")).mode & 0o7777, 0o644);
});

test("exec warns when its output was not text", () => {
  const binary = run(["exec", id, "--", "sh", "-c", "printf '\\377\\376'"]);
  assert.equal(binary.status, 0, binary.stderr);
  assert.match(binary.stderr, /\nwarning: some output was not UTF-8 text and is damaged\. To copy a binary file, use pull\.\n$/);
  assert.doesNotMatch(run(["exec", id, "--", "sh", "-c", "printf 'áé'"]).stderr, /warning/);
});

test("exec names submit-exec when its time limit ended the command, and only then", () => {
  const late = run(["exec", id, "--", "sleep", "20"], { limits: { 60000: 1000 } });
  assert.equal(late.status, 124, late.stderr);
  assert.match(late.stderr, new RegExp("^Turn \\S+\nexec timed out after 60s; .*\nFor a longer command: pylot-cloudflare devbox submit-exec " + id + " <seconds> -- <argv\\.\\.\\.>, then wait\n$"));
  // The command's own exit code can be 124 too.
  const own = run(["exec", id, "--", "sh", "-c", "exit 124"]);
  assert.equal(own.status, 124, own.stderr);
  assert.match(own.stderr, /^Turn \S+\n$/);
  assert.match(run(["--help"]).stdout, /\n  exec <id> [^<]*<argv\.\.\.>[^<]* stopped after 60 seconds,[^<]* background [^<]* submit-exec, then wait\n/);
});

test("exec passes on the runtime's warning about a background process that held the output", () => {
  const { status, stderr } = run(["exec", id, "--", "sh", "-c", "sleep 20 &"]);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /\nwarning: .*a background process holds them.*its process group was killed.*\n$/);
});

test("exec says after a signal that the command goes on, and how to end it", () => {
  for (const [signal, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    const result = run(["exec", id, "--", "sh", "-c", "sleep 20", "alone"], { signal });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, /^Turn (\S+)\nThe turn goes on in the box\. Follow it: pylot-cloudflare devbox wait \S{36} \1\nEnd it: pylot-cloudflare devbox cancel \S{36} \1\n$/);
  }
});

test("cancel --reason records the reason, and refuses an unknown one before it asks for the stop", () => {
  const turn = "11111111-1111-4111-8111-111111111111", script = { seeded: turn, seed: ["sleep", "30"] };
  const given = run(["cancel", id, turn, "--reason", "superseded"], script);
  assert.deepEqual([given.status, JSON.parse(given.stdout).status, given.stderr], [0, "aborted", ""]);
  assert.deepEqual(JSON.parse(given.stdout), { turnId: given.ended.id, status: "aborted", abortReason: "superseded", abortPhase: "running" });
  const { abortReason, abortPhase } = given.ended;
  assert.deepEqual([abortReason, abortPhase], ["superseded", "running"]);
  assert.equal(run(["cancel", id, turn], script).ended.abortReason, "unspecified");
  const unknown = run(["cancel", id, turn, "--reason", "because"], { ...script, seed: ["sleep", "1"] });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /^error: reason must be one of caller_cancel, superseded, client_timeout, operator_stop, other\n$/);
  assert.deepEqual([given.calls.includes("abort"), unknown.calls.includes("abort"), unknown.ended.status], [true, false, "done"]);
  for (const args of [["--reason"], ["--why", "superseded"], ["--reason", "superseded", "more"]]) {
    assert.match(run(["cancel", id, turn, ...args]).stderr, /Unsupported command or arguments/);
  }
  // A runtime from before reasons ignores the body.
  const hostile = run(["cancel", id, turn, "--reason", "superseded"], { ...script, bodiless: { reason: "private", phase: "private" } });
  assert.deepEqual(JSON.parse(hostile.stdout), { turnId: hostile.ended.id, status: "aborted" });
  assert.doesNotMatch(hostile.stderr, /private/);
  const older = run(["cancel", id, turn, "--reason", "superseded"], { ...script, bodiless: true });
  assert.deepEqual([older.status, JSON.parse(older.stdout).status], [0, "aborted"], older.stderr);
  assert.equal(older.stderr, "The box did not record the reason: its runtime is older than cancel reasons.\n");
});

test("cancel prints the turn as it ended", () => {
  const turn = "11111111-1111-4111-8111-111111111111";
  const { status, stdout, stderr } = run(["cancel", id, turn], { seeded: turn, seed: ["sh", "-c", "trap 'sleep 1; exit' TERM; sleep 30 & wait"] });
  assert.equal(status, 0, stderr);
  assert.deepEqual([JSON.parse(stdout).status, stderr], ["aborted", ""]);
  for (const blind of ["silence", "lost"]) {
    const unseen = run(["cancel", id, turn], { seeded: turn, seed: ["sleep", "30"], blind });
    assert.deepEqual([unseen.status, JSON.parse(unseen.stdout).status, unseen.stderr], [0, "running", "The turn was asked to stop and has not ended yet.\n"]);
  }
});

test("a directory outside git is refused for every name the guest protects, in any case", async t => {
  for (const name of [".npmrc", ".git-credentials", ".pgpass", "id_rsa", "id_ed25519", ".ENV", ".Env.Local", ".NETRC", ".SSH/key",
    ".gnupg/key", ".claude/.credentials.json", ".codex/auth.json", "application.yml", "master.key", "credentials.json"]) {
    await t.test(name, () => {
      const holder = write(fresh("source"), { "a.txt": "a\n", ["sub/" + name]: "private\n" });
      const { stderr } = sentNothing(refused(push(holder, "copy"), /may be private/));
      assert.ok(stderr.includes("holds " + JSON.stringify("sub/" + name.split("/")[0]) + ", which may be private. Use a directory without it"), stderr);
    });
  }
  const mixed = write(fresh("source"), { "id_rsa": "private\n", "sub/.env": "private\n", "sub/.npmrc": "private\n", "sub/.env.example": "KEY=\n" });
  sentNothing(refused(push(mixed, "copy"), /holds "id_rsa", "sub\/\.env", "sub\/\.npmrc", which may be private/));

  // Examples, a process number, and names that only contain one of the above.
  const source = write(fresh("source"), { ".ENV.EXAMPLE": "KEY=\n", ".Env.Local.Sample": "KEY=\n", "postmaster.pid": "21\n",
    "id_rsa.pub": "public\n", ".npmrc.md": "notes\n", "sub/credentials.json.txt": "notes\n" });
  const { status, stderr, guest } = push(source, "copy");
  assert.equal(status, 0, stderr);
  assert.deepEqual(snapshot(join(guest, "copy")), snapshot(source));
});

test("private sources outside git stop push and run before transfer", async t => {
  for (const name of ["id_ecdsa", ".pypirc", ".DOCKER/config.json", ".kube/config", ".envrc"]) {
    await t.test(name, () => {
      const source = write(fresh("source"), { [name]: "synthetic" });
      sentNothing(refused(push(source, "copy"), /may be private/));
      assert.deepEqual(refused(runInBox(source, ["true"]), /git status --short --untracked-files=all and git ls-files/).calls, []);
      assert.equal(push(join(source, name), "copy").status, 0);
    });
  }
  for (const name of [".aws", ".CODEX", ".docker", ".kube"]) {
    await t.test("root " + name, () => {
      const parent = write(fresh("source"), { [name + "/config"]: "synthetic" });
      const source = join(parent, name);
      sentNothing(refused(push(source, "copy"), /directory outside git named/));
      assert.deepEqual(refused(runInBox(source, ["true"]), /git status --short --untracked-files=all and git ls-files/).calls, []);
      symlinkSync(source, join(parent, "alias"));
      sentNothing(refused(push(join(parent, "alias"), "copy"), /directory outside git named/));
    });
  }
});

test("inside git only the ignore rules decide, and a private file named as SOURCE is sent", () => {
  const source = write(fresh("source"), { ".gitignore": "id_rsa\n", ".npmrc": "registry=https://registry.example/\n", ".ENV": "tracked\n", ".kube/config": "tracked\n", "id_rsa": "private\n" });
  git(source, "init", "-q");
  git(source, "add", "-A");
  write(source, { "credentials.json": "untracked\n" });
  const { status, stderr, guest } = push(source, "copy");
  assert.equal(status, 0, stderr);
  const expected = snapshot(source);
  delete expected.id_rsa;
  assert.deepEqual(snapshot(join(guest, "copy")), expected);
  const outside = write(fresh("source"), { ".npmrc": "registry=https://registry.example/\n" });
  assert.equal(push(join(outside, ".npmrc"), "copy").status, 0);
});

test("cancel rejects another turn's receipt", () => {
  const turn = crypto.randomUUID();
  const result = run(["cancel", id, turn], { seeded: turn, seed: ["true"], bodiless: { foreign: true } });
  assert.deepEqual([result.status, result.stdout], [1, ""]);
  assert.match(result.stderr, /Invalid cancellation receipt/);
});
