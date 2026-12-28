// Copies a file or directory out of a devbox over the runtime's exec route, in
// the format of push.mjs. A command there answers in UTF-8 text of at most 1 MiB,
// so the bytes travel as base64 in the output of several commands.
//
// What runs in a devbox may be hostile, and this side is the operator's machine.
// Nothing here trusts the list of entries that arrives.
import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { overConnection } from "./provider.mjs";
import { inParallel, MAX_BYTES, MAX_LIST, MAX_PACKED, PART_BYTES, runStep, sha256 } from "./push.mjs";

const MAX_ENTRIES = 100_000;

export function parsePull(args) {
  const { values: { replace }, positionals } = parseArgs({ args, allowPositionals: true, options: { replace: { type: "boolean" } } });
  const [id, source, dest] = positionals;
  if (positionals.length !== 3 || !source || !dest) throw new Error("Use pull <id> SOURCE DEST [--replace]");
  checkDest(resolve(dest), Boolean(replace)); // Before anything is asked of the devbox.
  return { id, source, dest, replace: Boolean(replace) };
}

// `replace` is undefined where the caller has no --replace.
export function checkDest(dest, replace) {
  // Below a file or a closed directory there is nothing to find either.
  const entry = path => { try { return lstatSync(path); } catch { /* Not there. */ } };
  const found = entry(dest);
  if (found && !replace) throw new Error(dest + " already exists" + (found.isFile() && replace === false ? ". One file can replace it with --replace" : ""));
  if (found && !found.isFile()) throw new Error(dest + " is not a regular file, so --replace leaves it alone");
  let near = dirname(dest);
  while (!entry(near) && dirname(near) !== near) near = dirname(near);
  try {
    accessSync(near, constants.W_OK | constants.X_OK);
    if (statSync(near).isDirectory()) return;
  } catch { /* Said below. */ }
  throw new Error("Cannot write " + dest + ": " + near + " is not a directory this user can write to");
}

// Runs in the devbox, as text. A step whose answer was lost is sent again.
function pylotPull(step, ...args) {
  const fs = require("node:fs"), path = require("node:path");
  const steps = {
    // Packs SOURCE once, so that every part is of the same moment.
    open(source, staging, maxBytes, maxList, maxPacked) {
      const root = path.resolve(source), entries = [], contents = [], left = [];
      const text = bytes => {
        const name = bytes.toString();
        if (!Buffer.from(name).equals(bytes)) throw new Error("Cannot send " + JSON.stringify(name) + ": it is not UTF-8");
        return name;
      };
      let bytes = 0;
      const checkSize = size => {
        if (size > maxBytes) throw new Error("SOURCE has more than " + maxBytes / 1048576 + " MiB of files, the limit of one pull. Name a smaller directory or a file in it");
      };
      const add = below => {
        const file = path.join(root, below), found = below ? fs.lstatSync(file) : fs.statSync(file);
        if (found.isSymbolicLink()) entries.push({ path: below, link: text(fs.readlinkSync(file, "buffer")) });
        else if (found.isDirectory()) {
          entries.push({ path: below });
          for (const name of fs.readdirSync(file, "buffer").map(text).sort()) {
            if (name.toLowerCase() === ".git") left.push(path.join(below, name));
            else add(path.join(below, name));
          }
        } else if (found.isFile()) {
          checkSize(bytes + found.size);
          const content = fs.readFileSync(file);
          checkSize(bytes += content.length);
          contents.push(content);
          entries.push({ path: below, size: content.length, mode: found.mode & 0o111 ? 0o755 : 0o644 });
        } else throw new Error("Cannot send " + JSON.stringify(file) + ": it is not a file, a directory or a link");
      };
      add("");
      const list = Buffer.from(JSON.stringify(entries) + "\n");
      if (list.length > maxList) throw new Error("SOURCE has more than " + maxList / 1048576 + " MiB of file metadata. Name a smaller directory or a file in it");
      const data = require("node:zlib").gzipSync(Buffer.concat([list, ...contents]));
      if (data.length > maxPacked) throw new Error("SOURCE is " + (data.length / 1048576).toFixed(1) + " MiB compressed. The limit of one pull is " + maxPacked / 1048576 + " MiB");
      const own = staging + "." + process.pid;
      fs.writeFileSync(own, data, { mode: 0o600 });
      fs.renameSync(own, staging);
      console.log(JSON.stringify({ size: data.length, hash: require("node:crypto").createHash("sha256").update(data).digest("hex"), left: left.length }));
    },
    part(staging, at, length) {
      const part = Buffer.alloc(Number(length)), file = fs.openSync(staging, "r");
      const read = fs.readSync(file, part, 0, part.length, Number(at));
      console.log(part.toString("base64", 0, read));
    },
    drop(staging) {
      fs.rmSync(staging, { force: true });
    },
  };
  try {
    steps[step](...args);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
const GUEST = "(" + pylotPull.toString() + ")(...process.argv.slice(1))";

// Characters that HFS+ ignores in a name, so that ".g\u200cit" is ".git" there.
const IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

// Writes the entries below `tree`, which must not exist and whose parent only
// this process uses. An entry's directory must be one made here before it, and
// nothing is ever written over or through something that is already there.
export function unpack(data, tree) {
  const refuse = (path, why) => { throw new Error("The devbox sent " + JSON.stringify(path) + ", " + why + ". Nothing was kept"); };
  let at = data.indexOf(10) + 1;
  if (at > MAX_LIST) refuse("", "with a list of files that is too long");
  const list = JSON.parse(data.toString("utf8", 0, at));
  if (!Array.isArray(list) || !list.length || list[0].path !== "") refuse("", "which is not a list of files");
  if (list.length > MAX_ENTRIES) refuse("", "with more than " + MAX_ENTRIES + " entries");
  const directories = new Set();
  let files = 0, bytes = 0;
  for (const [index, { path, link, size, mode }] of list.entries()) {
    const names = typeof path === "string" ? path.split("/") : [];
    if (index > 0) {
      if (!names.length || names.some(name => !name || name === "." || name === ".." || name.includes("\0"))) refuse(path, "which is not a path below SOURCE");
      if (process.platform === "win32" && /[\\:]/.test(path)) refuse(path, "which is not a name on this system");
      if (names.some(name => name.replace(IGNORED, "").toLowerCase() === ".git")) refuse(path, "which git on this machine could obey");
      if (!directories.has(names.slice(0, -1).join("/"))) refuse(path, "which is not in a directory it sent");
    }
    const file = path ? join(tree, path) : tree;
    if (link !== undefined) {
      // Only leading ".." and then plain names: a ".." after a name could go
      // through another link and end up elsewhere.
      const [, up, rest] = /^((?:\.\.(?:\/|$))*)(.*)$/s.exec(String(link));
      if (!path || !link || link.startsWith("/") || link.includes("\0") || up.split("..").length > names.length ||
          rest.split("/").includes("..") || (process.platform === "win32" && /[\\:]/.test(link))) {
        refuse(path, "a link to " + JSON.stringify(link) + ", which leads out of SOURCE");
      }
      symlinkSync(link, file);
      files++;
    } else if (size === undefined) {
      mkdirSync(file);
      directories.add(path);
    } else {
      if (!Number.isSafeInteger(size) || size < 0 || at + size > data.length) refuse(path, "with a wrong size");
      if ((bytes += size) > MAX_BYTES) refuse(path, "with more than " + MAX_BYTES / 1048576 + " MiB of files");
      writeFileSync(file, data.subarray(at, at += size), { flag: "wx" });
      chmodSync(file, mode === 0o755 ? 0o755 : 0o644);
      files++;
    }
  }
  if (at !== data.length) refuse("", "with bytes that belong to no file");
  // Git takes a directory with these names for a repository, without any ".git",
  // and runs commands that its config names. The file system decides on case.
  for (const directory of directories) {
    const has = name => lstatSync(join(tree, directory, name), { throwIfNoEntry: false });
    if (has("HEAD") && (has("objects") || has("commondir"))) refuse(directory || ".", "which git on this machine could take for a repository");
  }
  return { files, bytes };
}

// Returns what arrived. DEST appears in one step, after all of it was checked.
// `connect` and `lease` are those of push. An abort of `signal` ends the copy too.
export async function pull(connect, { source, dest: name, replace, lease, signal, peer }) {
  const dest = resolve(name), staging = "/tmp/.pylot-pull-" + randomUUID();
  const stop = new AbortController();
  const end = setTimeout(() => stop.abort(new Error("The lease ended")), lease * 1000);
  const interrupt = () => stop.abort(new Error("Interrupted"));
  signal?.addEventListener("abort", interrupt);
  if (signal?.aborted) interrupt(); // Then the event is over.
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt); // A second signal ends the client at once.
  const step = (signal, ...args) => overConnection(() => runStep(connect, signal, GUEST, ...args.map(String)), { peer });
  let work;
  try {
    const { size, hash, left } = JSON.parse(await step(stop.signal, "open", source, staging, MAX_BYTES, MAX_LIST, MAX_PACKED));
    if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PACKED) throw new Error("The devbox stated a wrong size");
    const packed = Buffer.alloc(size);
    await inParallel(Math.ceil(size / PART_BYTES), stop, async index => {
      const at = index * PART_BYTES, length = Math.min(PART_BYTES, size - at);
      const part = Buffer.from(await step(stop.signal, "part", staging, at, length), "base64");
      if (part.length !== length) throw new Error("A part of the copy did not arrive whole");
      part.copy(packed, at);
    });
    if (sha256(packed) !== hash) throw new Error("The bytes that arrived are not the ones sent");
    const data = gunzipSync(packed, { maxOutputLength: MAX_BYTES + MAX_LIST });
    let near = dirname(dest);
    while (!existsSync(near)) near = dirname(near);
    work = mkdtempSync(join(near, ".pylot-pull-"));
    const tree = join(work, "tree"), received = unpack(data, tree);
    // A signal that came while it unpacked is seen when the event loop next waits
    // for input, which lies for certain between two of these.
    for (let turns = 2; turns > 0; turns--) await new Promise(setImmediate);
    stop.signal.throwIfAborted();
    const directory = lstatSync(tree).isDirectory();
    if (replace && directory) throw new Error("--replace needs one file as SOURCE");
    checkDest(dest, replace);
    mkdirSync(dirname(dest), { recursive: true });
    // Without --replace neither call replaces a file or a directory with something in it.
    if (replace || directory) renameSync(tree, dest);
    else linkSync(tree, dest);
    return { ...received, dest, left };
  } catch (error) {
    throw new Error(error.message.replace(/\.?$/, ".") + " DEST was not changed.");
  } finally {
    clearTimeout(end);
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
    signal?.removeEventListener("abort", interrupt);
    if (work) rmSync(work, { recursive: true, force: true });
    // An interrupted run stops the box, which also removes its staging file.
    const cleanup = AbortSignal.timeout(20_000);
    await step(signal ? AbortSignal.any([cleanup, signal]) : cleanup, "drop", staging).catch(() => {});
  }
}
