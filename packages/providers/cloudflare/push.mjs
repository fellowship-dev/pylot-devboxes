// Copies a file or directory into a devbox over the runtime's exec route. A
// command there has no stdin, so the bytes travel as base64 arguments. Both
// ends run on Node, which the runtime itself needs, so no tar is involved.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { PRIVATE_NAMES } from "./guest.mjs";
import { overConnection } from "./provider.mjs";

const MiB = 1024 * 1024;
export const MAX_BYTES = 100 * MiB;
export const MAX_LIST = 32 * MiB;
// Leave room for the entry list and gzip overhead without raising the file limit.
export const MAX_PACKED = MAX_BYTES + MAX_LIST + MiB;
// Linux caps one argument at 131072 bytes with its terminator, and the runtime
// one request at 1 MiB (MAX_BODY_BYTES). This is 983040 characters a request.
export const PART_BYTES = 720 * 1024;
const ARGUMENT = 131_000;
const PARALLEL = 4;
const ANSWER_MS = 60_000; // For one request that starts a step.
// PRIVATE_NAMES are never sent from a directory outside git, where nothing says
// what to ignore. These of them hold no secret: examples, and a process number.
const HARMLESS = /^(?:\.env(?:\..*)?\.(?:example|sample|template)|postmaster\.pid)$/i;
const NAMED = 20; // Of those names, in one refusal.

export function parsePush(args) {
  const { values: { ref, commit, replace }, positionals } = parseArgs({ args, allowPositionals: true,
    options: { ref: { type: "string" }, commit: { type: "boolean" }, replace: { type: "boolean" } } });
  const [id, source, dest] = positionals;
  if (positionals.length !== 3 || !source || !dest || ref === "" || ref?.startsWith("-")) {
    throw new Error("Use push <id> SOURCE DEST [--ref REF] [--commit] [--replace]");
  }
  return { id, source, dest, ref, commit, replace };
}

function git(directory, args, input) {
  try {
    return execFileSync("git", ["-C", directory, ...args],
      { input, maxBuffer: 2 * MAX_BYTES, stdio: "pipe", env: { ...process.env, LC_ALL: "C" } });
  } catch (error) {
    if (error.code === "ENOENT") throw new Error("push needs git on this machine to choose the files of a directory");
    throw new Error("git " + args[0] + ": " + (error.stderr?.toString().trim() || error.message));
  }
}

// A name or a link that is not UTF-8 is an error, never a file left out silently.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function text(bytes, link) {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error("Cannot send " + JSON.stringify(link ?? bytes.toString()) + ": its " + (link === undefined ? "name" : "target") + " is not UTF-8");
  }
}
// What git separates with zero bytes, one character for each byte.
const rowsOf = bytes => bytes.toString("latin1").split("\0").filter(Boolean);
const nameOf = row => text(Buffer.from(row, "latin1"));

// Tracked files plus the untracked ones git does not ignore, or undefined
// outside a repository.
function worktree(directory) {
  let found;
  try {
    found = new Set(rowsOf(git(directory, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).map(nameOf));
  } catch (error) {
    // Without "(or any" a repository is named here and cannot be read.
    if (/not a git repository \(or any/.test(error.message)) return undefined;
    throw error;
  }
  // The index still lists files below a directory that is now a file or a
  // link, and a tracked file can now be a directory. Only the disk decides.
  const directories = new Map([[".", true]]);
  const isDirectory = path => {
    if (!directories.has(path)) {
      directories.set(path, isDirectory(dirname(path)) &&
        Boolean(lstatSync(join(directory, path), { throwIfNoEntry: false })?.isDirectory()));
    }
    return directories.get(path);
  };
  return [...found].filter(path => isDirectory(dirname(path)));
}

const namesIn = directory => readdirSync(directory, "buffer").map(name => text(name));

const isPrivate = name => PRIVATE_NAMES.test(name) && !HARMLESS.test(name);
const gitAdvice = "Or use a git repository after checking tracked and untracked files with git status --short --untracked-files=all and git ls-files.";

// Check the resolved directory itself before walking its contents outside git.
function refusePrivate(root) {
  const name = basename(root);
  if (isPrivate(name)) {
    throw new Error("SOURCE is a directory outside git named " + JSON.stringify(name) +
      ", which may be private. Use a different directory. " + gitAdvice);
  }
  const found = [];
  (function look(below) {
    for (const name of namesIn(join(root, below))) {
      const path = join(below, name);
      if (isPrivate(name)) found.push(path);
      else if (lstatSync(join(root, path)).isDirectory()) look(path);
    }
  })("");
  if (!found.length) return;
  const more = found.length - NAMED;
  throw new Error("SOURCE is not in a git repository and holds " + found.sort().slice(0, NAMED).map(path => JSON.stringify(path)).join(", ") +
    (more > 0 ? " and " + more + " more" : "") + ", which may be private. Use a directory without " + (found.length > 1 ? "them" : "it") + ". " + gitAdvice);
}

const sizeAdvice = ". Push smaller sources to separate destinations";

function tooLarge(bytes) {
  if (bytes > MAX_BYTES) throw new Error("SOURCE has more than " + MAX_BYTES / MiB + " MiB of files, the limit of one push" + sizeAdvice);
}

function fromDisk(source) {
  const root = realpathSync(source);
  const directory = lstatSync(root).isDirectory();
  const tracked = directory ? worktree(root) : undefined;
  if (directory && !tracked) refusePrivate(root);
  const entries = [];
  let bytes = 0;
  function add(path) {
    const file = join(root, path);
    // A file deleted in the worktree is still in the index.
    const found = lstatSync(file, { throwIfNoEntry: !tracked });
    if (!found) return;
    if (found.isSymbolicLink()) {
      entries.push({ path, link: text(readlinkSync(file, "buffer"), file) });
    } else if (found.isFile()) {
      tooLarge(bytes + found.size);
      const content = readFileSync(file);
      tooLarge(bytes += content.length);
      entries.push({ path, mode: found.mode & 0o111 ? 0o755 : 0o644, content });
    } else if (found.isDirectory()) {
      entries.push({ path });
      // Inside a repository git names a directory only for a nested repository
      // or a submodule. One without .git is a submodule nobody checked out.
      const names = !tracked ? namesIn(file) : !path ? tracked : existsSync(join(file, ".git")) ? worktree(file) : [];
      for (const name of names) add(join(path, name));
    } else {
      throw new Error("Cannot send " + JSON.stringify(file) + ": it is not a file, a directory or a link");
    }
  }
  add("");
  return { entries };
}

function fromCommit(source, ref) {
  if (!lstatSync(realpathSync(source)).isDirectory()) throw new Error("--ref needs a directory as SOURCE");
  const commit = git(source, ["rev-parse", "--verify", ref + "^{commit}"]).toString().trim();
  const rows = rowsOf(git(source, ["ls-tree", "-r", "-l", "-z", commit]))
    .map(row => /^(\d+) (\w+) (\w+) +(\S+)\t(.*)$/s.exec(row).slice(1));
  const blobs = rows.filter(([, type]) => type === "blob");
  tooLarge(blobs.reduce((sum, [, , , size]) => sum + Number(size), 0));
  const out = git(source, ["cat-file", "--batch"], blobs.map(([, , object]) => object + "\n").join(""));
  let at = 0;
  const entries = rows.map(([mode, type, object, size, name]) => {
    const path = nameOf(name);
    if (type !== "blob") return { path }; // A submodule is an empty directory.
    const header = object + " blob " + size + "\n";
    const start = at + header.length;
    if (out.toString("latin1", at, start) !== header) throw new Error("git cat-file: " + object + " cannot be read");
    at = start + Number(size) + 1;
    const content = out.subarray(start, at - 1);
    return mode === "120000" ? { path, link: text(content, path) } : { path, mode: mode === "100755" ? 0o755 : 0o644, content };
  });
  return { entries: [{ path: "" }, ...entries], commit };
}

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

// One JSON line that names every entry, then the contents in the same order.
export function pack({ source, ref, commit, replace }) {
  const packed = ref ? fromCommit(source, ref) : fromDisk(source);
  const contents = packed.entries.filter(({ content }) => content).map(({ content }) => content);
  const files = packed.entries.filter(({ content, link }) => content || link !== undefined).length;
  if (!files) throw new Error("SOURCE has no files to send. In a git repository, ignored files are left out");
  const kind = packed.entries[0].content ? "file" : "directory";
  if (commit && kind === "file") throw new Error("--commit needs a directory as SOURCE");
  const list = Buffer.from(JSON.stringify(packed.entries.map(({ content, ...entry }) => ({ ...entry, size: content?.length }))) + "\n");
  if (list.length > MAX_LIST) throw new Error("SOURCE has more than " + MAX_LIST / MiB + " MiB of file metadata" + sizeAdvice);
  const data = gzipSync(Buffer.concat([list, ...contents]));
  if (data.length > MAX_PACKED) {
    throw new Error("SOURCE is " + (data.length / MiB).toFixed(1) + " MiB compressed. The limit of one push is " + MAX_PACKED / MiB + " MiB" + sizeAdvice);
  }
  const parts = Math.ceil(data.length / PART_BYTES);
  return { data, files, kind, replace: replace ? (kind === "file" ? sha256(contents[0]) : kind) : undefined,
    bytes: contents.reduce((sum, { length }) => sum + length, 0), parts, from: packed.commit,
    // An allowance, not a measurement: a push that starts later than this is
    // likely to be cut off by the end of the lease.
    seconds: 10 + 2 * parts };
}

// Runs in the devbox, as text. Every value arrives as an argument, so no shell
// or script source ever contains a name. A step whose answer was lost is sent
// again, so two copies of any step may run, even at the same time.
function pylotPush(step, ...args) {
  const fs = require("node:fs"), path = require("node:path");
  const sha256 = bytes => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const entry = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  const identity = found => found ? found.dev + ":" + found.ino : "";
  const matches = (found, kind) => kind === "file" ? found.isFile() : found.isDirectory();
  const check = (dest, kind, replace) => {
    const found = entry(dest);
    if (!found) return;
    const sameType = matches(found, kind);
    const protectedDirectory = sameType && kind === "directory" && containsCheckout(dest);
    if (!replace) {
      const advice = sameType && !protectedDirectory ? ". Use push ID SOURCE DEST --replace to replace this " + kind : "";
      throw new Error(dest + " already exists. Choose a new DEST" + advice);
    }
    if (!sameType) throw new Error(dest + " is not a " + (kind === "file" ? "regular file" : "directory") + ", so --replace leaves it alone. Choose a new DEST");
    if (protectedDirectory) throw new Error("Cannot replace the checkout or one of its parents. Choose a different DEST");
    return found;
  };
  function containsCheckout(dest) {
    const relative = path.relative(fs.realpathSync(dest), fs.realpathSync(process.cwd()));
    return relative !== ".." && !relative.startsWith("../");
  }
  const backup = staging => staging + "-previous";
  const oldTree = staging => path.join(backup(staging), "tree");
  const receipt = staging => path.join(backup(staging), "installed");
  const steps = {
    // Work beside DEST, or in its nearest parent that exists, so that the last
    // step is a rename within one filesystem.
    open(name, staging, kind, replace) {
      let dest = path.resolve(name);
      const found = check(dest, kind, replace);
      if (replace === "directory" && found) dest = fs.realpathSync(dest);
      let near = path.dirname(dest);
      while (!fs.existsSync(near)) near = path.dirname(near);
      staging = path.join(near, staging);
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      const previous = replace === "directory" ? identity(found) : "";
      console.log(JSON.stringify({ dest, staging, previous, saved: previous ? oldTree(staging) : undefined }));
    },
    part(staging, index, ...chunks) {
      const file = path.join(staging, index), own = file + "." + process.pid;
      fs.writeFileSync(own, Buffer.from(chunks.join(""), "base64"));
      fs.renameSync(own, file);
    },
    // The rename lets exactly one copy of this step do the work. The others wait
    // for it and report its error, or what became of DEST: a DEST that somebody
    // else made meanwhile is not a success. The rename also puts the work out of
    // reach of a late part or drop.
    close(staging, dest, parts, size, hash, commit, kind, replace, previous) {
      const work = staging + "-work", failed = staging + "-failed";
      try {
        fs.renameSync(staging, work);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        while (fs.existsSync(work)) pause();
        const reason = fs.existsSync(failed) && fs.readFileSync(failed, "utf8");
        const found = entry(dest);
        if (reason === false && found) {
          if (previous) {
            // The old directory was present before transfer, and another
            // process may have taken DEST since. Confirm the installed inode.
            if (found.isDirectory() && fs.existsSync(receipt(staging)) &&
                identity(found) === fs.readFileSync(receipt(staging), "utf8")) return;
          } else if (replace === "directory" ? found.isDirectory() :
              !replace || (found.isFile() && sha256(fs.readFileSync(dest)) === replace)) return;
        }
        throw new Error(reason || "The copy was not completed");
      }
      let installed = false;
      try {
        place(work, staging, dest, parts, size, hash, commit, kind, replace, previous);
        installed = true;
      } catch (error) {
        fs.writeFileSync(failed, error.message);
        throw error;
      } finally {
        try {
          fs.rmSync(work, { recursive: true, force: true });
        } catch (error) {
          if (installed) error.message = error.message.replace(/\.?$/, ".") + " DEST has the new copy";
          throw error;
        }
      }
    },
    drop(...paths) {
      // A part that is still at work can add a file meanwhile. Node 22 then
      // fails with ENOTEMPTY, and maxRetries does not make it look again.
      for (const each of paths) for (let tries = 50; ; pause()) {
        try {
          fs.rmSync(each, { recursive: true, force: true });
          break;
        } catch (error) {
          if (--tries === 0) throw error;
        }
      }
    },
  };
  function place(work, staging, dest, parts, size, hash, commit, kind, replace, previous) {
    const packed = Buffer.concat(Array.from({ length: Number(parts) }, (_, i) => fs.readFileSync(path.join(work, String(i)))));
    if (packed.length !== Number(size) || sha256(packed) !== hash) {
      throw new Error("The bytes that arrived are not the ones sent" + (previous ? ". DEST was not changed" : ""));
    }
    const data = require("node:zlib").gunzipSync(packed);
    const tree = path.join(work, "tree");
    let at = data.indexOf(10) + 1;
    for (const entry of JSON.parse(data.toString("utf8", 0, at))) {
      const file = path.join(tree, entry.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (entry.link !== undefined) fs.symlinkSync(entry.link, file);
      else if (entry.size === undefined) fs.mkdirSync(file, { recursive: true });
      else {
        fs.writeFileSync(file, data.subarray(at, at += entry.size));
        fs.chmodSync(file, entry.mode);
      }
    }
    if (commit) {
      // No automatic gc: it would keep working in the tree while it moves.
      const git = (...words) => require("node:child_process").execFileSync("git", ["-C", tree,
        "-c", "user.name=pylot", "-c", "user.email=pylot@localhost", "-c", "commit.gpgSign=false",
        "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...words], { stdio: ["ignore", "ignore", "pipe"] });
      git("init", "-q", "-b", "main");
      git("add", "--all", "--force");
      git("commit", "-q", "-m", "Files copied by pylot push");
    }
    const found = check(dest, kind, replace);
    if (replace === "directory" && identity(found) !== previous) throw new Error(dest + " changed during the transfer. Inspect DEST before retrying");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (previous) replaceDirectory(staging, tree, dest, previous);
    else if (replace || kind === "directory") fs.renameSync(tree, dest);
    else fs.linkSync(tree, dest);
  }
  // Node cannot rename over a nonempty directory. Keep the old tree beside
  // DEST, outside transfer cleanup, so even a stopped close cannot delete it.
  function replaceDirectory(staging, tree, dest, previous) {
    const saved = oldTree(staging);
    fs.mkdirSync(backup(staging), { mode: 0o700 });
    const ignore = path.join(backup(staging), ".gitignore");
    let moved = false;
    try {
      // DEST is often in a checkout. There git must neither commit the old
      // tree, with files that were ignored at their old path, nor clean it away.
      fs.writeFileSync(ignore, "*\n");
      fs.renameSync(dest, saved);
      moved = true;
      if (identity(entry(saved)) !== previous || entry(dest)) throw new Error(dest + " changed during the transfer");
      fs.writeFileSync(receipt(staging), identity(entry(tree)));
      fs.renameSync(tree, dest);
    } catch (error) {
      try {
        if (moved) {
          if (entry(dest)) throw new Error("DEST is occupied");
          fs.renameSync(saved, dest);
        }
      } catch {
        throw new Error(error.message + ". The previous directory is at " + saved);
      }
      fs.rmSync(receipt(staging), { force: true });
      fs.rmSync(ignore, { force: true });
      fs.rmdirSync(backup(staging));
      if (moved) error.message = error.message.replace(/\.?$/, ".") + " DEST was not changed";
      throw error;
    }
  }
  try {
    steps[step](...args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
const GUEST = "(" + pylotPush.toString() + ")(...process.argv.slice(1))";

// The client sets no limit on a request that is accepted and never answered, so
// it gets one here, and `signal` ends it at once. The timer and the listener
// keep the controller alive, which AbortSignal.any does not promise.
async function start(connect, signal, argv) {
  signal.throwIfAborted();
  const own = new AbortController();
  const stop = () => own.abort(signal.reason);
  const timer = setTimeout(() => own.abort(new DOMException("No answer", "TimeoutError")), ANSWER_MS);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const client = await connect((url, init) => fetch(url, { ...init, signal: own.signal }));
    return (await client.exec({ argv })).turnId;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

// Runs one step of `guest`, the text of a script for the devbox, and returns
// what it printed. pull.mjs uses it too.
export async function runStep(connect, signal, guest, ...args) {
  const turnId = await start(connect, signal, ["node", "-e", guest, "--", ...args]);
  // Another part may have failed meanwhile. The client must not open a stream
  // with an aborted signal: its rejected request would end the process.
  signal.throwIfAborted();
  const output = { stdout: "", stderr: "" };
  let exitCode;
  // Event 0 repeats the arguments. Asking for what follows it saves reading
  // every part back.
  const client = await connect();
  for await (const { kind, event, end } of client.events(turnId, { signal, lastEventId: 0 })) {
    if (event?.type === "tool_result") output[event.name] += event.output;
    if (event?.type === "done") ({ exitCode } = event);
    if (kind !== "end") continue;
    if (exitCode === 0) return output.stdout;
    throw Object.assign(new Error(output.stderr.trim() || end.error || "The copy step exited with " + exitCode), { answered: true });
  }
  throw new Error("The output of the copy step ended early", { cause: { code: "STREAM_CLOSED" } });
}

// Does `work` for every index below `count`, a few at a time. The first error
// aborts `stop`, which ends the others, and is the one thrown.
export async function inParallel(count, stop, work) {
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    try {
      while (next < count) await work(next++);
    } catch (error) {
      stop.abort(error);
    }
  }));
  stop.signal.throwIfAborted();
}

// Returns the absolute DEST and any saved directory. Each step may be retried.
// `connect` makes a runtime client (or a promise of one), around another fetch if given.
// `replace` is "directory" for a tree, or the SHA-256 of a replacement file.
// `lease` is in seconds, as the Worker counts them: this clock can be wrong.
export async function push(connect, { data, parts, kind, replace }, { dest, commit, lease, peer }) {
  const stop = new AbortController();
  const end = setTimeout(() => stop.abort(new Error("The lease ended")), lease * 1000);
  // A second signal ends the client at once, as usual.
  const interrupt = () => stop.abort(new Error("Interrupted"));
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  const step = (signal, ...args) => overConnection(() => runStep(connect, signal, GUEST, ...args), { peer });
  const name = ".pylot-push-" + randomUUID();
  let staging, saved, closing = false;
  try {
    const opened = JSON.parse(await step(stop.signal, "open", dest, name, kind, replace ?? ""));
    ({ staging, saved } = opened);
    await inParallel(parts, stop, async index => {
      const encoded = data.subarray(index * PART_BYTES, (index + 1) * PART_BYTES).toString("base64");
      const chunks = Array.from({ length: Math.ceil(encoded.length / ARGUMENT) }, (_, i) => encoded.slice(i * ARGUMENT, (i + 1) * ARGUMENT));
      await step(stop.signal, "part", staging, String(index), ...chunks);
    });
    closing = true;
    await step(stop.signal, "close", staging, opened.dest, String(parts), String(data.length),
      sha256(data), commit ? "commit" : "", kind, replace ?? "", opened.previous);
    return { dest: opened.dest, saved };
  } catch (error) {
    // An unconfirmed close can still own its work or leave a late failure record.
    const unconfirmedClose = closing && !error.answered;
    const closePaths = closing ? [staging + "-work", staging + "-failed"] : [];
    const remaining = staging
      ? await step(AbortSignal.timeout(20_000), "drop", staging, staging + "-failed", ...(error.answered ? [staging + "-work"] : []))
        .then(() => unconfirmedClose ? closePaths : [], () => [staging, ...closePaths])
      : [];
    const left = remaining.length
      ? " Temporary files may remain in " + remaining.join(" or ") + " until the devbox stops."
      : !staging && !error.answered ? " An empty directory " + name + " may remain near DEST." : "";
    const unchanged = error.answered && error.message.endsWith(". DEST was not changed");
    const installed = error.answered && error.message.endsWith(". DEST has the new copy");
    const outcome = unchanged || (installed && !saved) ? "" : closing && saved
      ? " Check DEST before pushing again. If the previous directory was moved, look in " + saved + "."
      : unconfirmedClose
        ? " The last step was not confirmed: " + (replace && kind === "file" ? "DEST is the old file or the new one. Push it again." : "check whether DEST exists before pushing again.")
        : " DEST was not changed.";
    throw Object.assign(new Error(error.message.replace(/\.?$/, ".") + outcome + left), { unsent: !staging });
  } finally {
    clearTimeout(end);
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
  }
}
