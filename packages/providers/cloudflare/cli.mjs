#!/usr/bin/env node
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join, posix, resolve as absolute, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkLabel, execRequest, failedBuild, parseBuildCommand, runBuildCommand, verifyReleases } from "./build-cli.mjs";
import { operatorAccess } from "./operators.mjs";
import { CloudflareProvider, DEFAULT_WAIT_SECONDS, protectForward } from "./provider.mjs";
import { checkDest, parsePull, pull } from "./pull.mjs";
import { MAX_BYTES, MAX_LIST, MAX_PACKED, pack, parsePush, push } from "./push.mjs";
import { abortPhases, abortReasons, endReasons, uuidPattern } from "./usage.mjs";
import { skillExport } from "./skills.mjs";

// When a host has several addresses, Node 22 and 24 give each one but the last 250 ms to
// connect. On a slow network that can drop every usable address, and the request fails with
// ETIMEDOUT within a second. 2.5 s still leaves time for a fourth address within fetch's 10 s
// connect limit. Keep a longer limit the operator set. packages/cli/src/bin.ts does the same.
setDefaultAutoSelectFamilyAttemptTimeout(Math.max(2_500, getDefaultAutoSelectFamilyAttemptTimeout()));

const usage = `pylot-cloudflare devbox <command>
  build RECIPE [--check | --refresh] [--wait]  Inspect freshness or prepare a candidate
  lifecycle RECIPE           Export recent baked consumer attempts as JSON Lines
  verify RECIPE              Start and stop active and previous fixtures (billable)
  builds RECIPE              List the recipe's builds
  promote RECIPE BUILD       Select a verified candidate
  rollback RECIPE BUILD      Restore a previous verified release
  up RECIPE [--build BUILD] [--label TEXT] [--no-wait-for-slot] [--wait [--down-on-failure]]
                             Launch the default or a verified build. --wait
                             waits until ready. --down-on-failure stops the box
                             if it does not become ready.
                             TEXT marks the box in ls and status: up to 160
                             letters, digits and _ . : @ + -
  up pony [--wait]           Start the pinned Pony app on Cloudflare
  up runtime-probe [--wait] Exercise a Pylot runtime with a test broker
  up claude-pony [--wait]   Start a private Claude devbox for public Pony
  run RECIPE DIR [--seconds N] [--label TEXT] [--ref REF] [--commit] [--keep]
      [--pull SOURCE:DEST]... -- <argv...>
                             Run one command on a local project, in a box of its
                             own: up --wait, push DIR, run the command there,
                             pass on its output and exit code, and stop the box,
                             after a failure or Ctrl-C too. N limits the command:
                             600 unless given, at most 3600. --keep leaves the
                             box running if the command fails or reaches N, or
                             a --pull fails.
                             --pull copies SOURCE, relative to the project in the
                             box, to the local DEST when the command has ended,
                             after a failure too. DEST must not exist
  ls [--all]                 List active devboxes, or stopped ones too
                             (also: list)
  usage --turns --account ALIAS --since ISO --until ISO --json
  export --all --format json --limit N --from ISO --to ISO [--allow-partial]
  recipes                    List recipes, credential profiles and leases
  recipes --names            One line per recipe: name, profile, lease, browser
  recipes --secrets NAME     Check declared recipe bindings by name without launching
  version                    Print the versions of this client and of the Worker
  analytics status|preview|enable|disable|reset|delete
                             Usage counts for the Pylot maintainers, off unless
                             a person turns them on at a terminal. Same command
                             and setting as pylot devbox analytics
  status <id>                Check Cloudflare state and service readiness
  push <id> SOURCE DEST [--ref REF] [--commit] [--replace]
                             Copy a local file or directory into the devbox.
                             A relative DEST is below the checkout. DEST must
                             not exist unless --replace is given and its type
                             matches SOURCE. A replaced directory is saved
                             beside DEST and its location is printed.
                             In a git repository, ignored files are left out.
                             --ref sends the files of a commit instead. --commit
                             makes DEST a git repository with one commit.
                             Sends up to ${MAX_BYTES / 2 ** 20} MiB of files and ${MAX_LIST / 2 ** 20} MiB of file
                             metadata in parts, up to ${MAX_PACKED / 2 ** 20} MiB compressed.
  pull <id> SOURCE DEST [--replace]
                             Copy a file or a directory out of the devbox,
                             ignored files included and .git left out. A
                             relative SOURCE is below the checkout. --replace
                             replaces a single local file. Size limits are the
                             same as push. Directories need an unused DEST.
  forward <id> <port>        Forward Pony (8787), status (8080) or declared previewPort
  prompt <id> <text>         Run a guest model turn and wait for completion
  submit <id> <text>         Queue one guest turn and print its ID
  submit-once <id> UUIDv4 <text>  Return the same turn ID on retry
  cancel <id> <turn-id> [--reason REASON]
                             Ask the runtime to abort a turn. REASON is kept with
                             the turn and in usage --turns: caller_cancel,
                             superseded, client_timeout, operator_stop or other
  turns <id>                 List runtime turns. After down, read a content-free
                             snapshot for up to 24 hours when available
  submit-exec <id> <seconds> -- <argv...>  Start a tracked command and print its turn ID
  exec <id> -- <argv...>     Run a command in a Pylot runtime and wait. It is
                             stopped after 60 seconds, and what it left in the
                             background ends with it. For a longer command use
                             submit-exec, then wait
  wait <id> <turn-id>        Follow a turn until it ends or the lease expires.
                             No --timeout. Use turns <id> to find the turn ID.
  inference-receipt <full-id>  Read grant state and reserved requests and output tokens
  revoke-inference <id>      Revoke a scoped model grant without stopping the box
  down <id>                  Stop this exact devbox and verify shutdown
<command> --help prints this text. pylot-cloudflare --version prints the version.
IDs may be full UUIDs or unique prefixes. Use --json with ls or status.
up --wait, forward and the commands that reach the runtime wait while a box
boots: ${DEFAULT_WAIT_SECONDS} seconds unless PYLOT_CLOUDFLARE_WAIT_SECONDS is set (0 to 3600, 0 checks
once), and never past the lease. They fail at once in any other state.
up and run first wait for a free slot, within the same limit. Add
--no-wait-for-slot to up to fail immediately if the Worker is full. A slot won
late still leaves up --wait and run up to 60 seconds for the box to boot.`;

function waitLimit(value = process.env.PYLOT_CLOUDFLARE_WAIT_SECONDS) {
  if (!value) return undefined;
  if (!/^(0|[1-9][0-9]{0,3})$/.test(value) || Number(value) > 3600) {
    throw new Error("PYLOT_CLOUDFLARE_WAIT_SECONDS must be a whole number of seconds from 0 to 3600");
  }
  return Number(value);
}

// The installer records the version beside the client it copies. In the package
// it is the package's own. A source checkout has no release version to state.
async function version() {
  for (const path of ["./version.json", "../package.json"]) {
    const text = await readFile(new URL(path, import.meta.url), "utf8").catch(() => null);
    if (text) return JSON.parse(text).version;
  }
  return "source checkout, no release version";
}

const isHelp = arg => arg === "--help" || arg === "-h";

// After "--" the words are the guest's, and after a prompt command's first
// word they can be prompt text.
function asksHelp(command, args) {
  if (isHelp(args[0])) return true;
  const end = args.indexOf("--");
  return !["prompt", "submit", "submit-once"].includes(command) && args.slice(0, end < 0 ? undefined : end).some(isHelp);
}

const profilePath = () => process.env.PYLOT_CLOUDFLARE_CONFIG ??
  join(homedir(), ".config", "pylot-cloudflare", "profile.json");

// The installed pylot-cli that has `file`: the profile's, the package this client is in, or the launcher's.
async function pylotCli(file) {
  const profile = await readFile(profilePath(), "utf8").then(JSON.parse).catch(() => null);
  const upstream = await realpath(join(homedir(), ".local", "share", "pylot-cloudflare", "upstream-pylot")).catch(() => null);
  return [profile?.pylotCliDir, fileURLToPath(new URL("..", import.meta.url)), upstream && dirname(dirname(upstream))]
    .filter(dir => typeof dir === "string").map(dir => join(dir, "dist", file)).find(path => existsSync(path));
}

// Opt-in usage counts. The recorder is pylot-cli's and is loaded only after a person turned counts on there.
// Otherwise this client looks whether the file exists and does nothing else.
// `standing` is what was in force before this command's first request. It decides for all that the command records.
let analytics, counts, standing;
// What the command is doing, for a failure that does not name its own stage. An error with a null stage is none.
let stage;
const reached = event => { if (event) counts?.note({ route: "cloudflare", surface: "cli", ...event }, standing); };
// A turn, command or boot that started here. Its end counts when a command sees it.
const began = turnId => reached({ began: turnId });
const booted = id => ({ did: "ready", key: analytics?.bootOf(id) });
// The turn's record also has to say when it was made: after the last enable or reset.
const ended = turn => reached(analytics?.turnReached({ id: turn.id, kind: turn.kind, status: turn.status, exitCode: turn.exec?.exitCode, createdAt: turn.createdAt ?? null, finishedAt: turn.finishedAt }));
const failedAt = error => { const at = error.stage === undefined ? stage : error.stage; if (at) reached({ failed: at }); };

async function openCounts() {
  try {
    if (!existsSync(join(userInfo().homedir, ".local", "state", "pylot-devboxes", "analytics", "state.json"))) return;
    const recorder = await import(pathToFileURL(await pylotCli("analytics.js")).href);
    counts = recorder.accountCounts(process.env);
    standing = counts?.standing();
    analytics = recorder;
  } catch {} // An older pylot-cli, or an account without a home directory. Counting never affects the command.
}

async function runAnalytics(args) {
  const entry = await pylotCli("bin.js");
  if (!entry) throw new Error("No pylot-cli found. Run pylot devbox analytics from an installed pylot-cli");
  const child = spawn(process.execPath, [entry, "devbox", "analytics", ...args], { stdio: "inherit" });
  process.exitCode = await new Promise((done, fail) => child.once("error", fail).once("exit", (code, signal) => done(signal ? 1 : code)));
}

async function openProvider(operator = false) {
  return readProfile(operator).catch(error => { throw Object.assign(error, { stage: "setup" }); });
}

async function readProfile(operator) {
  const config = JSON.parse(await readFile(profilePath(), "utf8"));
  const metadata = await stat(config.bindingsFile);
  if (!metadata.isFile() || (metadata.mode & 0o077)) {
    throw new Error("The fixture bindings file must have owner-only permissions");
  }
  const access = operatorAccess(JSON.parse(await readFile(config.bindingsFile, "utf8")));
  const bakeAccess = operator ? process.env.PYLOT_CLOUDFLARE_BAKE_ACCESS : undefined;
  return { config, provider: new CloudflareProvider({ origin: config.origin, access, bakeAccess,
    bindingsFile: config.bindingsFile, waitSeconds: waitLimit() }) };
}

async function resolve(provider, input) {
  if (!/^[0-9a-f-]{6,36}$/.test(input ?? "")) throw new Error("Enter a devbox ID or prefix");
  const checked = box => {
    if (typeof box?.id !== "string" || !uuidPattern.test(box.id) || !box.id.startsWith(input) ||
        (box.endReason !== undefined && !endReasons.includes(box.endReason))) throw new Error("Invalid Cloudflare devbox status");
    return box;
  };
  if (input.length === 36) {
    const box = await provider.get(input);
    if (box) return checked(box);
    throw new Error("No Cloudflare devbox matches that ID");
  }
  const matches = (await provider.list({ all: true })).filter(box => typeof box?.id === "string" && box.id.startsWith(input));
  if (matches.length !== 1) throw new Error(matches.length ? "Devbox ID prefix is ambiguous" : "No Cloudflare devbox matches that ID");
  return checked(matches[0]);
}

async function forward(config, provider, box, port) {
  const entry = pathToFileURL(join(config.pylotCliDir, "dist", "forward.js")).href;
  const { startForward } = await import(entry);
  const endpoint = await provider.endpointForPort(box.id, port);
  const handle = await startForward({
    endpoint: async () => endpoint, host: "127.0.0.1", localPort: 0,
  });
  protectForward(handle, box.previewPort === port);
  console.log(handle.url);
  await new Promise((done) => {
    process.once("SIGINT", done);
    process.once("SIGTERM", done);
  });
  await handle.close();
}

// Returns a function that makes a client, around another fetch if it is given one.
async function runtimeClients(config, provider, id, check) {
  const entry = pathToFileURL(join(config.pylotCliDir, "dist", "runtime-client.js")).href;
  const { httpRuntimeClient } = await import(entry);
  const endpoint = await provider.runtimeEndpoint(id, check);
  return fetchImpl => httpRuntimeClient(endpoint, fetchImpl);
}

const runtimeClient = async (...args) => (await runtimeClients(...args))();

const remainingLease = seen => seen.remainingSeconds ?? Math.floor((Date.parse(seen.expiresAt) - Date.now()) / 1000);

async function runPush(config, provider, box, args, { packed = pack(args), say = console.log } = {}) {
  const connect = await runtimeClients(config, provider, box.id, seen => {
    if (!(remainingLease(seen) >= packed.seconds)) {
      throw new Error("Nothing was sent: this push needs about " + packed.seconds + " seconds of lease and " + remainingLease(seen) + " remain");
    }
    box = seen;
  });
  const begun = Date.now();
  const { dest, saved } = await push(connect, packed, { ...args, lease: remainingLease(box) });
  say("Sent " + packed.files + (packed.files === 1 ? " file, " : " files, ") + packed.bytes + " bytes in " +
    ((Date.now() - begun) / 1000).toFixed(1) + " s to " + dest + (packed.from ? " from commit " + packed.from : ""));
  if (saved) console.error("Previous directory saved at " + saved);
  return dest;
}

async function runPull(config, provider, box, args, say = console.log) {
  const connect = await runtimeClients(config, provider, box.id, seen => { box = seen; });
  const begun = Date.now();
  const { files, bytes, dest, left } = await pull(connect, { ...args, lease: remainingLease(box) });
  reached({ did: "artifact" });
  say("Received " + files + (files === 1 ? " file, " : " files, ") + bytes + " bytes in " + ((Date.now() - begun) / 1000).toFixed(1) + " s to " + dest);
  if (left) console.error("Left out " + left + " .git: use a git bundle or a patch to bring commits back.");
}

// The record of a command repeats its arguments, up to 1 MiB for one request of
// a push. Print the start of a long one.
function shortCommand(turn) {
  if (turn.kind !== "exec" || !(turn.prompt?.length > 2000)) return turn;
  return { ...turn, prompt: turn.prompt.slice(0, 200) + "... (" + turn.prompt.length + " characters)" };
}

async function runTurn(config, provider, box, command, args) {
  const prompt = ["prompt", "submit", "submit-once"].includes(command);
  // Refuse what this box can never run before waiting for it to boot. A box
  // whose start is not recorded yet has no profile.
  const check = seen => {
    if (prompt && (seen.profile || seen.state === "ready") && !["claude", "codex"].includes(seen.profile)) {
      throw Object.assign(new Error("Model turns require a Claude or Codex runtime with configured model access"), { stage: null });
    }
    if (command !== "submit-exec") return;
    if (!/^[1-9][0-9]{0,3}$/.test(args[0]) || !(Number(args[0]) <= Math.min(3600, remainingLease(seen)))) {
      throw Object.assign(new Error("Choose a whole number of seconds within the remaining lease (maximum 3600)"), { stage: null });
    }
  };
  if (command === "submit-once") {
    await provider.waitUntilReady(box.id, { check });
    const { turnId, created } = await provider.submit(box.id, args[0], args.slice(1).join(" "));
    // A repeated request gets the turn of the first one, which may have been sent while counts were off or paused, and
    // then nothing here could note it. So the turn began here only if the Worker says that this very request made it.
    if (created) began(turnId);
    return console.log(turnId);
  }
  const client = await runtimeClient(config, provider, box.id, seen => { check(seen); box = seen; });
  if (command === "submit-exec") {
    const { turnId } = await client.exec({ argv: args.slice(2), timeoutSeconds: Number(args[0]) });
    began(turnId);
    return console.log(turnId);
  }
  if (command === "cancel") {
    const [, , reason] = args; // After "--reason".
    const { turnId, status } = await client.abort(args[0], reason);
    const statuses = ["queued", "running", "done", "failed", "aborted"];
    if (turnId !== args[0] || typeof turnId !== "string" || !uuidPattern.test(turnId) || !statuses.includes(status)) throw new Error("Invalid cancellation receipt");
    const turn = { turnId, status };
    let ended = false;
    // The runtime answers before the turn has ended. The stop was accepted, so a
    // status that cannot be read is no failure.
    for (const until = Date.now() + 10_000; ["queued", "running"].includes(turn.status) && Date.now() < until;) {
      await sleep(500);
      const seen = await Promise.race([client.turn(args[0]).catch(() => {}), sleep(2000)]);
      if (seen?.id !== turnId || !statuses.includes(seen.status)) continue;
      turn.status = seen.status;
      if (seen.status === "aborted") {
        ended = true;
        if (abortReasons.includes(seen.abortReason)) turn.abortReason = seen.abortReason;
        if (abortPhases.includes(seen.abortPhase)) turn.abortPhase = seen.abortPhase;
      }
    }
    if (["queued", "running"].includes(turn.status)) console.error("The turn was asked to stop and has not ended yet.");
    if (reason && ended && !turn.abortReason) console.error("The box did not record the reason: its runtime is older than cancel reasons.");
    process.stdout.write(JSON.stringify(turn) + "\n", () => process.exit()); // A read may still be open.
    return;
  }
  if (command === "turns") return console.log(JSON.stringify((await client.turns()).map(shortCommand)));
  let turnId;
  if (prompt) {
    ({ turnId } = await client.prompt({ prompt: args.join(" ") }));
    began(turnId);
    if (command === "submit") return console.log(turnId);
  } else if (command === "exec") {
    ({ turnId } = await client.exec(execRequest(args.slice(1), box)));
    began(turnId);
  } else {
    [turnId] = args;
  }
  onLostOutput((code, reason) => {
    if (reason) console.error("error: " + reason);
    process.exit(code);
  });
  // Ending this client does not end the turn.
  onSignal(exitCode => {
    const rest = " " + box.id + " " + turnId;
    console.error("The turn goes on in the box. Follow it: pylot-cloudflare devbox wait" + rest + "\nEnd it: pylot-cloudflare devbox cancel" + rest);
    process.exit(exitCode);
  });
  const turn = await follow(client, box, turnId, AbortSignal.timeout(Math.max(1, Date.parse(box.expiresAt) - Date.now()))).catch(error => {
    if (error.status === 404 && error.path?.startsWith("/v1/turns/")) {
      throw new Error(error.message + ". The turn may have run even if it is not listed: a stopped box lists only turns that had ended, and a running box drops old ones." +
        " Check the box: pylot-cloudflare devbox status " + box.id +
        ". Check recorded turns: pylot-cloudflare devbox turns " + box.id);
    }
    throw error;
  });
  ended(turn);
  // The runtime's own error, printed before this, names the limit.
  if (command === "exec" && turn.exec?.timedOut) {
    console.error("For a longer command: pylot-cloudflare devbox submit-exec " + box.id + " <seconds> -- <argv...>, then wait");
  }
}

// Calls `end` with the usual exit code when a signal asks this client to end. A
// second one ends it at once. But a terminal that closes sends SIGHUP more than once.
function onSignal(end) {
  process.on("SIGHUP", () => end(129)).once("SIGINT", () => end(130)).once("SIGTERM", () => end(143));
}

// A reader such as `head` may close the pipe early. End then as other commands do, with SIGPIPE's
// code. Only for a turn's output: elsewhere a changed exit code could make a caller repeat an `up`
// that worked.
function onLostOutput(end) {
  process.stdout.on("error", error => error.code === "EPIPE" ? end(141) : end(1, "The output could not be written (" + error.code + ")"));
  process.stderr.on("error", () => {}); // There is nowhere left to say it, and stdout goes on.
}

// Prints a turn's output until it ends, takes over its exit code and returns the turn.
// A stream that is lost is opened again after the last event it brought.
async function follow(client, box, turnId, signal) {
  console.error("Turn " + turnId);
  const state = { wroteText: false };
  for (let tries = 3; ;) {
    const before = state.lastEventId;
    let lost;
    try {
      const turn = await printTurn(client, turnId, signal, state);
      if (turn) return turn;
    } catch (error) {
      if (signal.aborted || !(error.cause?.code || error.status >= 500)) throw error;
      lost = error;
    }
    if (state.lastEventId !== before) tries = 3;
    if (tries-- <= 0) throw lost ?? new Error("Turn stream closed. Reattach using wait " + box.id + " " + turnId);
    await sleep(1500, undefined, { signal }).catch(() => {}); // An abort ends the pause.
    signal.throwIfAborted();
  }
}

// Returns the turn once it ended. Returns nothing if the stream closed early.
async function printTurn(client, turnId, signal, state) {
  for await (const frame of client.events(turnId, { signal, lastEventId: state.lastEventId })) {
    if (frame.kind === "event") state.lastEventId = frame.id ?? state.lastEventId;
    if (frame.kind === "event" && frame.event.type === "text") {
      process.stdout.write(frame.event.text);
      state.wroteText = true;
    }
    if (frame.kind === "event" && frame.event.type === "tool_result" && frame.event.output) {
      // A command's output arrives in chunks and is passed on as it came.
      if (frame.event.name === "stdout") {
        process.stdout.write(frame.event.output);
        state.replaced ||= frame.event.output.includes("\ufffd");
      } else if (frame.event.name === "stderr") process.stderr.write(frame.event.output);
      else console.log(frame.event.output.trimEnd());
    }
    if (frame.kind === "event" && frame.event.type === "warning") console.error("warning: " + frame.event.message);
    if (frame.kind === "end") {
      const outcome = await client.turn(turnId);
      if (outcome.kind !== "exec" && !state.wroteText && frame.end.result) console.log(frame.end.result);
      else if (state.wroteText) process.stdout.write("\n");
      if (frame.end.error) console.error(frame.end.error);
      // The runtime puts U+FFFD where a command's output is not UTF-8.
      if (state.replaced) console.error("warning: some output was not UTF-8 text and is damaged. To copy a binary file, use pull.");
      process.exitCode = outcome.exec?.timedOut ? 124 : outcome.exec?.exitCode ?? (frame.end.status === "done" ? 0 : 1);
      return outcome;
    }
  }
}

// Appended to the reason a command failed. A refused start left no box to stop.
async function stopAfter(provider, id) {
  try {
    const box = await provider.get(id).catch(() => null); // An unreadable box still gets a stop.
    if (box === undefined || box?.state === "terminated") return "";
    await provider.terminate(id);
    reached({ did: "cleanup" });
    return " It has now been stopped.";
  } catch {
    return " Stopping it was not confirmed. Check it with: pylot-cloudflare devbox status " + id;
  }
}

// Starts a box in the first free slot. Ctrl-C ends the wait for one. If it comes
// while the Worker answers, that answer decides whether there is a box to name.
async function startInFreeSlot(provider, request, stopHint) {
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  // A second signal ends the client at once, as usual.
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt);
  try {
    const started = await provider.createInFreeSlot(request, { say: line => console.error(line), signal: stop.signal });
    if (!stop.signal.aborted) return started;
    throw Object.assign(new Error("Interrupted, but the Cloudflare devbox " + request.devboxId + " had just started. It runs until its lease ends at " +
      started.box.expiresAt + "." + (stopHint ? " Stop it with: pylot-cloudflare devbox down " + request.devboxId : "")), { stage: null });
  } finally {
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
  }
}

// Ends a command that would outlast the lease while the box can still report it.
const LEASE_MARGIN_SECONDS = 15;
const PULL_MARGIN_SECONDS = 60; // Files are copied out after that.

function parseRun(args) {
  const end = args.indexOf("--");
  let parsed;
  try {
    parsed = parseArgs({ args: args.slice(0, end < 0 ? undefined : end), allowPositionals: true,
      options: { seconds: { type: "string" }, label: { type: "string" }, ref: { type: "string" }, commit: { type: "boolean" }, keep: { type: "boolean" },
        pull: { type: "string", multiple: true, default: [] } } });
  } catch (error) {
    // Node advises to put such a DIR after "--", but here the words after it are the command.
    throw new Error(error.message.replace(/ To specify a positional argument.*/s, " Write a DIR that starts with - as ./-name."));
  }
  const { values: { seconds = "600", label, ref, commit, keep, pull: wanted }, positionals } = parsed;
  const [recipe, source] = positionals, argv = end < 0 ? [] : args.slice(end + 1);
  if (positionals.length !== 2 || !/^[a-z][a-z0-9-]{0,47}$/.test(recipe) || !source || ref === "" || ref?.startsWith("-") || !argv.length) {
    throw new Error("Use run RECIPE DIR [--seconds N] [--label TEXT] [--ref REF] [--commit] [--keep] [--pull SOURCE:DEST]... -- <argv...>");
  }
  if (!/^[1-9][0-9]{0,3}$/.test(seconds) || Number(seconds) > 3600) throw new Error("--seconds must be a whole number from 1 to 3600");
  if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new Error("DIR must be a directory: " + source);
  checkLabel(label);
  const pulls = wanted.map(text => {
    const [, from, dest] = /^([^:]+):(.+)$/s.exec(text) ?? [];
    if (!dest) throw new Error("--pull must be SOURCE:DEST, not " + text);
    if (/^~(\/|$)/.test(dest)) throw new Error("The shell leaves ~ as it is in --pull " + text + ". Write $HOME");
    checkDest(absolute(dest));
    return { source: from, dest: absolute(dest) };
  });
  const within = (a, b) => (a.dest + sep).startsWith(b.dest + sep);
  if (pulls.some((a, i) => pulls.some((b, j) => i !== j && within(a, b)))) throw new Error("Each --pull needs a DEST of its own, outside the others");
  return { recipe, source, seconds: Number(seconds), label, ref, commit, keep, pulls, argv };
}

// One command on a local project, in a box that is stopped after a failure or a signal too.
// Only `keep` leaves it running, and only after the command itself failed or reached its limit, or a pull failed.
async function runProject(config, provider, { recipe, label, seconds, keep, pulls, argv, ...args }) {
  const packed = pack(args); // Before a box starts, so that a bad DIR costs nothing.
  const id = randomUUID();
  // A signal, or a reader that closed the pipe, ends the work and then the box.
  const stop = new AbortController();
  const stopped = new Promise((resolve, reject) => stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true }));
  stopped.catch(() => {});
  let code;
  const end = (exitCode, reason = "Interrupted") => { code ??= exitCode; stop.abort(new Error(reason)); };
  onLostOutput(end);
  onSignal(exitCode => {
    console.error("Stopping " + id + ". If you interrupt again, it may run until its lease ends.");
    end(exitCode);
  });
  const unlessStopped = work => Promise.race([work, stopped]);
  console.error("Starting " + id);
  let failure;
  try {
    // This one waits for the Worker's answer even after a signal: a stop sent
    // before the start has arrived would find no box.
    const { bootSeconds } = await provider.createInFreeSlot({ devboxId: id, recipe, label },
      { say: line => console.error(line), signal: stop.signal });
    reached({ did: "created", began: analytics?.bootOf(id) });
    stage = "boot";
    let box = await unlessStopped(provider.waitUntilReady(id, { started: true, stopHint: false, seconds: bootSeconds }));
    reached(booted(id));
    stage = "command";
    // Beside the checkout, so that git in the project does not find the checkout's repository.
    const send = dest => unlessStopped(runPush(config, provider, box, { ...args, dest }, { packed, say: console.error }));
    const tryElsewhere = (error, dest) => {
      // The checkout can already be called project. Retry only before any part was sent.
      if (!error.unsent || !/ already exists/.test(error.message)) throw error;
      return send(dest);
    };
    const dest = await send("../project").catch(error =>
      tryElsewhere(error, "../local-project").catch(error => tryElsewhere(error, "../local-project-" + id)));
    const client = await unlessStopped(runtimeClient(config, provider, id, seen => { box = seen; }));
    const allowed = Math.max(1, Math.min(seconds, remainingLease(box) - (pulls.length ? PULL_MARGIN_SECONDS : LEASE_MARGIN_SECONDS)));
    let leaseEnd = Date.now() + remainingLease(box) * 1000;
    if (allowed < seconds) console.error("The lease leaves " + allowed + " seconds for the command, not " + seconds);
    const { turnId } = await unlessStopped(client.exec({ argv: ["sh", "-c", 'cd "$1" && shift && exec "$@"', "run", dest, ...argv],
      timeoutSeconds: allowed }));
    began(turnId);
    const turn = await unlessStopped(follow(client, box, turnId, stop.signal));
    const { exec } = turn;
    ended(turn);
    stage = "artifact";
    let missed = false;
    for (const { source, dest: to } of pulls) {
      try {
        await unlessStopped(runPull(config, provider, box, { source: posix.resolve(dest, source), dest: to, signal: stop.signal }, console.error));
      } catch (error) {
        stop.signal.throwIfAborted();
        // The command's own exit code says more than that of a copy.
        missed = true;
        reached({ failed: "artifact" });
        process.exitCode ||= 1;
        console.error("error: " + source + " was not copied: " + error.message);
      }
    }
    let kept = keep && Boolean(exec?.timedOut || exec?.exitCode || missed);
    if (kept && missed) {
      // The copy may have failed because the box is gone. If nobody can tell, keep it.
      const now = await unlessStopped(provider.get(id).catch(() => null));
      kept = now === null || now?.state === "ready";
      if (now && kept) leaseEnd = Date.now() + remainingLease(now) * 1000;
      if (now === null) console.error("warning: the state of the box could not be read, so it may have ended");
    }
    if (kept) {
      // Until both readers have everything, a signal or a lost reader still stops the box. So does a message nobody got.
      const taken = (stream, text) => unlessStopped(new Promise((done, fail) => stream.write(text, error => error ? fail(error) : done())));
      await taken(process.stdout, "");
      const told = await taken(process.stderr, "Kept " + id + ", which runs for " + Math.max(0, Math.floor((leaseEnd - Date.now()) / 1000)) + " more seconds. Look into it: " +
        "pylot-cloudflare devbox exec " + id + " -- ls " + dest + "\nStop it: pylot-cloudflare devbox down " + id + "\n").then(() => true, () => false);
      if (told) return;
    }
  } catch (error) {
    if (error.refused) throw Object.assign(error, { exitCode: code }); // Nothing started, so there is no box to stop.
    failure = error;
    if (!stop.signal.aborted) failedAt(error);
  }
  const outcome = await stopAfter(provider, id);
  if (/not confirmed/.test(outcome)) reached({ failed: "cleanup" });
  if (stop.signal.aborted) failure ??= stop.signal.reason; // It may also come while the box stops.
  if (failure && code !== 141) console.error("error: " + failure.message.replace(/\.?$/, "") + (failure.cause?.code ? " (" + failure.cause.code + ")." : ".") +
    (failure.message.includes(id) ? "" : " Devbox ID: " + id + ".") + outcome);
  else if (/not confirmed/.test(outcome)) console.error("warning:" + outcome);
  if (!failure) return;
  // Let a slow reader have the output that is still here, but not wait for one that has stopped reading.
  const taken = [process.stdout, process.stderr].map(stream => new Promise(done => stream.write("", done)));
  await Promise.race([Promise.all(taken), sleep(2000)]);
  await counts?.flush();
  process.exit(code ?? 1); // The work that was given up may still hold connections.
}

async function main([group, command, ...args]) {
  if (group === "--version") return console.log(await version());
  if (command === "list") command = "ls";
  if (group === "devbox" && command === "analytics") return runAnalytics(args);
  // A command is one the usage text lists. Any other gets the error below.
  const known = usage.includes("\n  " + command + " ");
  if (!group || isHelp(group) || (group === "devbox" && (!command || isHelp(command) || (known && asksHelp(command, args))))) {
    console.log(usage);
    return;
  }
  if (group !== "devbox") throw new Error("Run pylot-cloudflare devbox --help");
  if (command === "export") {
    const { values } = parseArgs({ args, options: {
      all: { type: "boolean" }, format: { type: "string" }, limit: { type: "string", default: "1000" },
      from: { type: "string" }, to: { type: "string" }, "allow-partial": { type: "boolean" },
    } });
    if (!values.all || values.format !== "json" || !/^[1-9][0-9]{0,3}$|^10000$/.test(values.limit)) {
      throw new Error("Use --all --format json with a limit from 1 to 10000");
    }
    const { provider } = await openProvider();
    const envelope = await skillExport(query => provider.skillPage(query), {
      from: values.from, to: values.to, limit: Number(values.limit), allowPartial: values["allow-partial"],
    });
    console.log(JSON.stringify(envelope));
    return;
  }
  if (command === "usage") {
    const { values } = parseArgs({ args, options: {
      turns: { type: "boolean" }, json: { type: "boolean" }, account: { type: "string" },
      since: { type: "string" }, until: { type: "string" },
    } });
    const timestamp = value => {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
          !Number.isFinite(Date.parse(value))) throw new Error("Expected an ISO timestamp with timezone");
      return new Date(value).toISOString();
    };
    if (!values.turns || !values.json || !values.account) throw new Error("usage requires --turns --account ALIAS --since ISO --until ISO --json");
    const query = { account: values.account, since: timestamp(values.since), until: timestamp(values.until) };
    const { provider } = await openProvider();
    console.log(JSON.stringify(await provider.usage(query)));
    return;
  }
  if (command === "lifecycle") {
    const { recipe } = parseBuildCommand("builds", args);
    const { provider } = await openProvider();
    for (const row of await provider.lifecycle(recipe)) console.log(JSON.stringify(row));
    return;
  }
  if (command === "verify") {
    const { recipe } = parseBuildCommand("builds", args);
    const { provider } = await openProvider(true);
    const receipt = await verifyReleases(provider, recipe);
    console.log(JSON.stringify(receipt));
    if (!receipt.verified) process.exitCode = 1;
    return;
  }
  const buildArgs = parseBuildCommand(command, args);
  if (buildArgs && command !== "up") {
    const { provider } = await openProvider(true);
    const result = await runBuildCommand(provider, buildArgs);
    console.log(JSON.stringify(result));
    if (!buildArgs.check && failedBuild(result)) process.exitCode = 1;
    return;
  }
  if (command === "recipes" && args.length === 2 && args[0] === "--secrets") {
    const { provider } = await openProvider();
    const report = await provider.recipeSecrets(args[1]);
    console.log(JSON.stringify(report));
    if (!report.ready) process.exitCode = 1;
    return;
  }
  const read = command === "ls" || command === "status";
  const json = read && args.at(-1) === "--json";
  if (json) args.pop();
  const names = command === "recipes" && args.at(-1) === "--names";
  if (names) args.pop();
  const all = command === "ls" && ["--all", "-a"].includes(args.at(-1));
  if (all) args.pop();
  const pushArgs = command === "push" ? parsePush(args) : undefined;
  const pullArgs = command === "pull" ? parsePull(args) : undefined;
  const runArgs = command === "run" ? parseRun(args) : undefined;
  if (command === "wait" && args.some(arg => arg === "--timeout" || arg.startsWith("--timeout="))) {
    throw new Error("wait does not accept --timeout. Use pylot devbox --provider cloudflare wait <id> <turn-id> to follow output until the turn ends or the lease expires. Find the turn ID with pylot devbox --provider cloudflare turns <id>");
  }
  const lengths = { ls: 0, recipes: 0, version: 0, status: 1, forward: 2, down: 1, "revoke-inference": 1, "inference-receipt": 1, wait: 2, turns: 1 };
  const valid = ["prompt", "submit"].includes(command) ? args.length >= 2
    : command === "submit-once" ? args.length >= 3
    : command === "submit-exec" ? args.length >= 4 && args[2] === "--"
    : command === "cancel" ? args.length === 2 || (args.length === 4 && args[2] === "--reason")
    : command === "exec" ? args.length >= 3 && args[1] === "--"
      : Object.hasOwn(lengths, command) && args.length === lengths[command];
  if (!valid && !buildArgs && !pushArgs && !pullArgs && !runArgs) {
    throw new Error("Unsupported command or arguments. Run pylot-cloudflare devbox --help");
  }
  await openCounts();
  if (runArgs || command === "up") {
    reached({ did: "create_attempted" });
    stage = "create";
  }
  const { config, provider } = await openProvider();
  if (command === "inference-receipt") {
    console.log(JSON.stringify(await provider.inferenceReceipt(args[0])));
    return;
  }
  if (command === "recipes") {
    const recipes = await provider.recipes();
    if (!names) return console.log(JSON.stringify(recipes, null, 2));
    for (const [name, { profile, leaseSeconds, browser }] of Object.entries(recipes)) {
      // A Worker older than 2.12.0 does not state the lease.
      console.log(name, profile, (leaseSeconds ? Math.floor(leaseSeconds / 60) : "?") + " min" + (browser ? " browser" : ""));
    }
    return;
  }
  if (command === "version") {
    console.log("client " + await version());
    console.log("worker " + (await provider.version() ?? "unknown"));
    return;
  }
  if (runArgs) return runProject(config, provider, runArgs);
  if (command === "up") {
    const { recipe, buildId, label, wait, noWaitForSlot, downOnFailure } = buildArgs;

    const id = randomUUID();
    console.error("Starting " + id);
    try {
      const request = { devboxId: id, recipe, buildId, label };
      const { box, bootSeconds } = noWaitForSlot
        ? { box: await provider.create(request) }
        : await startInFreeSlot(provider, request, !downOnFailure);
      reached({ did: "created", began: analytics?.bootOf(id) });
      stage = "boot";
      if (box.label !== label) console.error("The Worker did not record the label. It needs a Worker at 2.12.0 or newer.");
      if (wait) {
        await provider.waitUntilReady(id, { started: true, stopHint: !downOnFailure, seconds: bootSeconds });
        reached(booted(id));
      }
    } catch (error) {
      if (error.full) error.message += " Remove --no-wait-for-slot to wait for a free slot.";
      if (error.refused) throw error; // Nothing started, so there is no box to check or stop.
      const stopped = downOnFailure ? await stopAfter(provider, id) : "";
      const message = error.message.includes(id) ? error.message : error.message.replace(/\.?$/, ".") + " Devbox ID: " + id + "." +
        (stopped ? "" : " If it started, it runs until its lease ends. Check it with: pylot-cloudflare devbox status " + id);
      throw Object.assign(new Error(message + stopped), { stage: error.stage });
    }
    console.log(id);
    return;
  }
  const boxes = command === "ls" ? await provider.list({ all }) : [await resolve(provider, (pushArgs ?? pullArgs)?.id ?? args[0])];
  if (read) {
    if (json) console.log(JSON.stringify(command === "ls" ? boxes : boxes[0], null, 2));
    else for (const box of boxes) {
      const remaining = box.remainingSeconds == null ? "" : " (" + box.remainingSeconds + "s remaining)";
      const label = box.label ? " label " + box.label : "";
      const ended = box.endReason ? " ended " + box.endReason : "";
      console.log(box.id, box.recipe, box.state, "lease ends " + box.expiresAt + remaining + label + ended);
    }
    return;
  }
  if (command === "revoke-inference") {
    console.log(JSON.stringify(await provider.revokeInference(boxes[0].id)));
    return;
  }
  // An id that matches nothing, above, is a typing mistake and no failed step.
  stage = { down: "cleanup", pull: "artifact", exec: "command", "submit-exec": "command", prompt: "turn", submit: "turn", "submit-once": "turn" }[command];
  if (command === "down") {
    await provider.terminate(boxes[0].id);
    // One that was already stopping or stopped was asked to by another command, perhaps while counts were off.
    reached({ did: ["terminating", "terminated"].includes(boxes[0].state) ? "gone" : "cleanup" });
    console.log(boxes[0].id + " terminated");
    return;
  }
  if (command === "turns" && boxes[0].state === "terminated") {
    const snapshot = await provider.stoppedTurns(boxes[0].id);
    if (snapshot) return console.log(JSON.stringify(snapshot));
    throw new Error("The Cloudflare devbox " + boxes[0].id + " has stopped" + (boxes[0].endReason ? " (" + boxes[0].endReason + ")" : "") +
      ", and no turn snapshot is available. If the Worker keeps usage, read its model turns, without their text, with: " +
      "pylot-cloudflare devbox usage --turns --account ALIAS --since ISO --until ISO --json");
  }
  if (boxes[0].state === "booting") console.error("Waiting for " + boxes[0].id + " to finish booting");
  if (pushArgs) return runPush(config, provider, boxes[0], pushArgs);
  if (pullArgs) return runPull(config, provider, boxes[0], pullArgs);
  if (["prompt", "submit", "submit-once", "submit-exec", "turns", "exec", "wait", "cancel"].includes(command)) {
    // These requests are sent once. fetch keeps the reason of a failure in its cause.
    await runTurn(config, provider, boxes[0], command, args.slice(1)).catch(error => {
      throw error.cause?.code ? new Error(error.message + " (" + error.cause.code + "). Devbox ID: " + boxes[0].id) : error;
    });
    return;
  }
  const port = [boxes[0].port, boxes[0].previewPort].find(p => p && args[1] === String(p));
  if (!port) throw new Error(boxes[0].recipe + " does not expose that port");
  await forward(config, provider, boxes[0], port);
}

main(process.argv.slice(2)).catch((error) => {
  console.error("error: " + error.message);
  process.exitCode = error.exitCode ?? 1;
  failedAt(error);
}).then(() => counts?.flush()); // After the output. At most one short request.
