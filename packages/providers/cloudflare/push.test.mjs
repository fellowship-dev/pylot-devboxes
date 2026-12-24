import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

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
import { appendFileSync } from "node:fs";
import { ExecRegistry } from "${dist("runtime/dist/exec.js")}";
import { createRuntimeServer } from "${dist("runtime/dist/server.js")}";
const { states = [{ state: "ready" }], fail, down, damage, interrupt, lost, twice, cut = {}, seed } = JSON.parse(process.env.SCRIPT);
const env = { PATH: process.env.PATH, HOME: process.env.GUEST };
const log = line => appendFileSync(process.env.CALLS, line + "\\n");
const execs = new ExecRegistry();
const start = argv => execs.start({ argv, cwd: process.env.GUEST, timeoutMs: 60000, env });
let parts = 0, interrupted = false;
const runtime = {
  exec({ argv }) {
    const step = argv[4];
    log(step);
    if (step === "part") parts++;
    if ((step === "part" && parts === fail) || (down && parts >= down)) throw new Error("scripted failure");
    if (step === "part" && damage) argv[7] = "A".repeat(argv[7].length);
    if (step === interrupt && !interrupted) {
      interrupted = true;
      process.kill(process.pid, "SIGINT");
    }
    if (step === twice) start(argv);
    const { id: turnId, status } = start(argv);
    if (step === lost) throw new Error("the answer is lost");
    return { turnId, status };
  },
  turn: id => execs.get(id), turns: () => execs.list(), subscribe: (id, listener) => execs.subscribe(id, listener),
};
if (seed) start(seed);
const server = createRuntimeServer({ runtime, apiToken: "fixture" });
server.on("connection", socket => socket.unref());
await new Promise(done => server.listen(0, "127.0.0.1", done));
server.unref();
const local = "http://127.0.0.1:" + server.address().port, real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { pathname } = new URL(url);
  if (!pathname.startsWith("/__devbox/")) {
    const kind = init.body ? JSON.parse(init.body).argv[4] : "events";
    const answer = await real(local + pathname, { ...init, headers: { ...init.headers, authorization: "Bearer fixture" } });
    // The request was carried out and its answer is lost.
    if (cut[kind]-- > 0) throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) });
    return answer;
  }
  log("status");
  const state = states.length > 1 ? states.shift() : states[0];
  return Response.json({ devbox: { id: "${id}", recipe: "web", profile: "fixture", port: 8080, remainingSeconds: 600,
    expiresAt: new Date(Date.now() + 600000).toISOString(), ...state } });
};`);

const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));
const fresh = name => realpathSync(mkdtempSync(file(name + "-")));
function run(args, { guest = fresh("guest"), ...script } = {}) {
  writeFileSync(file("calls"), "");
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--import", pathToFileURL(file("control.mjs")).href, cli, "devbox", ...args],
    { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, PYLOT_CLOUDFLARE_CONFIG: file("profile.json"),
      SCRIPT: JSON.stringify(script), CALLS: file("calls"), GUEST: guest } });
  return { status, stdout, stderr, guest, calls: readFileSync(file("calls"), "utf8").split("\n").filter(Boolean) };
}
const push = (source, dest, { flags = [], ...script } = {}) => run(["push", id, source, dest, ...flags], script);
const sentNothing = ({ calls }) => assert.ok(!calls.includes("open"), calls.join());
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
    "run me.sh": "#!/bin/sh\n", "it's \"quoted\" $(id) `id` \\n.txt": "quotes\n", "two\nlines": "newline\n", "-n": "dash\n",
    "ñandú/日本語.txt": "名前\n", "empty": "", "deep/er/file": "deep\n",
  });
  git(source, "init", "-q");
  git(source, "add", "-A");
  git(source, "commit", "-qm", "first");
  chmodSync(join(source, "run me.sh"), 0o755);
  symlinkSync("run me.sh", join(source, "link"));
  symlinkSync("/nowhere/at all", join(source, "dangling"));
  // Uncommitted work: a deletion, a directory that became a link, and a file
  // that needs several requests. Random bytes do not compress.
  rmSync(join(source, "deleted.txt"));
  rmSync(join(source, "moved"), { recursive: true });
  symlinkSync("deep", join(source, "moved"));
  writeFileSync(join(source, "untracked.bin"), randomBytes(1_600_000));
  git(write(join(source, "nested"), { "inner.txt": "nested\n" }), "init", "-q");
  git(join(source, "nested"), "add", "-A");
  git(join(source, "nested"), "commit", "-qm", "nested");

  const { status, stdout, stderr, calls, guest } = push(source, "new parent/copy");
  assert.deepEqual([status, stderr], [0, ""]);
  const expected = snapshot(source);
  for (const path of [".env", "dist", "dist/out.js"]) delete expected[path];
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

test("a directory outside git is sent whole, and refused when it holds private names", () => {
  const source = write(fresh("source"), { "a.txt": "a\n", ".env.example": "KEY=\n", "sub/b.txt": "b\n" });
  mkdirSync(join(source, "hollow"));
  const { status, stderr, guest } = push(source, "copy");
  assert.equal(status, 0, stderr);
  assert.deepEqual(snapshot(join(guest, "copy")), snapshot(source));
  for (const name of [".env", ".env.local", ".ssh/key", ".git/config"]) {
    const holder = write(fresh("source"), { "a.txt": "a\n", ["sub/" + name]: "private\n" });
    sentNothing(refused(push(holder, "copy"), /not in a git repository and holds "sub\/\.\w+.*may be private/));
  }
});

test("one file is sent under the name DEST, and nothing that exists is replaced", () => {
  const source = write(fresh("source"), { "tool": "#!/bin/sh\n" });
  chmodSync(join(source, "tool"), 0o755);
  const guest = write(fresh("guest"), { "taken": "mine\n", "full/file": "mine\n" });
  const before = snapshot(guest);
  for (const dest of ["taken", "full", ".", join(guest, "taken")]) {
    const result = refused(push(join(source, "tool"), dest, { guest }), /already exists\. DEST was not changed\./);
    assert.deepEqual(result.calls, ["status", "status", "open"]);
    refused(push(source, dest, { guest }), /already exists/);
  }
  assert.deepEqual(snapshot(guest), before);
  const sent = push(join(source, "tool"), "renamed", { guest });
  assert.match(sent.stdout, /^Sent 1 file, 10 bytes in /);
  assert.equal(snapshot(guest).renamed, snapshot(source).tool);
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
    assert.equal(calls.at(-1), "drop");
  }
  const gone = refused(push(source, "copy", { down: 2 }), /DEST was not changed\. Temporary files may remain in \S+\.pylot-push-\S+ until the devbox stops/);
  assert.ok(!existsSync(join(gone.guest, "copy")));
  // Nobody waits for the last step here. It ends by itself, whole or not at all.
  for (const script of [{ lost: "close" }, { interrupt: "close" }, { cut: { close: 9 } }]) {
    const { guest } = refused(push(source, "copy", script), /last step was not confirmed: check whether DEST exists/);
    if (readdirSync(guest).length) assert.deepEqual([readdirSync(guest), snapshot(join(guest, "copy"))], [["copy"], snapshot(source)], JSON.stringify(script));
  }
});

test("a step whose answer is lost is sent again without harm", () => {
  const source = write(fresh("source"), { "big.bin": randomBytes(2_000_000), "a.txt": "a\n" });
  for (const script of [{ cut: { open: 2, part: 2, close: 2 } }, { cut: { events: 2 } }, { twice: "part" }, { twice: "close" }]) {
    const { status, stderr, guest } = push(source, "copy", script);
    assert.deepEqual([status, stderr], [0, ""], JSON.stringify(script));
    assert.deepEqual([readdirSync(guest), snapshot(join(guest, "copy"))], [["copy"], snapshot(source)], JSON.stringify(script));
  }
  const { guest, calls } = refused(push(source, "copy", { cut: { part: 99 } }), /failed \(ECONNRESET\)\. This is not an answer from the Worker\. DEST was not changed\.\n$/);
  assert.deepEqual(readdirSync(guest), []);
  assert.ok(calls.filter(step => step === "part").length <= 9);
  assert.match(refused(push(source, "copy", { cut: { open: 3 } }), /DEST was not changed\. An empty directory \.pylot-push-\S+ may remain near DEST/).calls.join(), /open,open,open$/);
});

test("a source over a limit or too long for the lease is refused before anything is sent", () => {
  const source = fresh("source");
  writeFileSync(join(source, "sparse"), "");
  truncateSync(join(source, "sparse"), 101 * 1024 * 1024);
  sentNothing(refused(push(source, "copy"), /more than 100 MiB of files/));
  writeFileSync(join(source, "sparse"), randomBytes(21 * 1024 * 1024));
  sentNothing(refused(push(source, "copy"), /is 21\.0 MiB compressed\. The limit of one push is 20 MiB/));
  writeFileSync(join(source, "sparse"), "small");
  sentNothing(refused(push(source, "copy", { states: [{ state: "ready", remainingSeconds: 5 }] }), /Nothing was sent.* 12 seconds of lease and 5 remain/));
  assert.deepEqual(refused(run(["push", id, source]), /Use push <id> SOURCE DEST/).calls, []);
});

test("push waits for a booting box and fails at once on a stopped one", () => {
  const source = write(fresh("source"), { "a.txt": "a\n" });
  const waited = push(source, "copy", { states: [{ state: "booting" }, { state: "booting" }, { state: "ready" }] });
  assert.deepEqual([waited.status, waited.stderr], [0, "Waiting for " + id + " to finish booting\n"]);
  assert.deepEqual(waited.calls, ["status", "status", "status", "open", "part", "close"]);
  const stopped = refused(push(source, "copy", { states: [{ state: "terminated", endReason: "operator_stop" }] }), /is terminated \(operator_stop\)/);
  assert.deepEqual(stopped.calls, ["status", "status"]);
});

test("turns prints the start of a long command", () => {
  const { status, stdout, stderr } = run(["turns", id], { seed: ["true", "x".repeat(5000)] });
  assert.equal(status, 0, stderr);
  assert.match(JSON.parse(stdout)[0].prompt, /^\$ true x{193}\.\.\. \(5007 characters\)$/);
  assert.equal(JSON.parse(run(["turns", id], { seed: ["true", "short"] }).stdout)[0].prompt, "$ true short");
});
