#!/usr/bin/env python3
"""Shows what the packed CLI sends and keeps for the opt-in usage counts, and when it does neither.

    python3 scripts/analytics-silence-check.py --disposable [--tarball pylot-cli-X.tgz] [--strace PATH]

It installs the candidate, and the published 2.26.0 for the upgrade, into clean
prefixes and homes. A receiver on this machine records requests, and strace
records every connection and datagram of the silent cases, so a request to
another address is seen too. Enabling goes through a real pseudo-terminal.

The state is in the home directory of the operating system account, which no
variable moves, so this runs only in a disposable Linux box or CI account.
Without --tarball it packs this checkout first (run `npm run build` before).
It takes about 7 minutes, and twice that on a machine that also runs the tests.
"""

import argparse
import atexit
import http.server
import json
import os
import pty
import pwd
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATE = Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/state/pylot-devboxes/analytics"
CAP = 1.5
# What the recorder lets itself wait in all, in ms: for the lock and for an answer. The rest of CAP is for its own work.
LIMIT = 1400
STARTED = time.monotonic()
failures = []


def check(ok, what, detail=""):
    print(("ok    " if ok else "FAIL  ") + what + ("" if ok else f"\n      {detail}"), flush=True)
    if not ok:
        failures.append(what)


def section(title):
    print(f"\n# {title} ({time.monotonic() - STARTED:.0f} s)", flush=True)


# The installed package's own command line, MCP server and recorder, with a scripted devbox behind them.
#   act.mjs PREFIX cli|mcp|day [DATE]
ACT_MJS = """
import { userInfo } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
const [, , prefix, what, date] = process.argv;
const from = file => import(prefix + "/lib/node_modules/pylot-cli/dist/" + file);
const { accountCounts, Counts } = await from("analytics.js");
const id = "12345678-1234-4abc-8abc-123456789abc", turnId = "87654321-4321-4abc-8abc-987654321abc", at = process.env.CHECK_ENDED ?? new Date().toISOString();
const box = { devboxId: id, providerId: id, state: "ready", recipe: "check", harness: "claude", tags: {}, runtime: { version: "2.26.0", capabilities: ["exec"] }, createdAt: at };
const turn = { id: turnId, kind: "exec", status: "done", createdAt: at, startedAt: at, finishedAt: at, prompt: "check", exec: { exitCode: 0, truncated: false, durationMs: 1 }, events: [{ type: "done", exitCode: 0 }] };
const client = { status: async () => ({ phase: "ready", busy: false, turns: 1 }), turns: async () => [turn], turn: async () => turn, exec: async () => ({ turnId, status: "running" }),
  async *events() { yield { kind: "end", end: { status: "done" } }; } };
const deps = {
  config: { provider: "microsandbox", recipesDir: "." }, runtimeClient: () => client, recipes: { list: async () => [], load: async () => { throw new Error("no recipe"); } },
  provider: async () => ({ name: "microsandbox", capabilities: {}, get: async () => box, list: async () => [box], resolveId: async () => id, endpoint: async () => ({ baseUrl: "http://127.0.0.1:9" }) }),
  broker: async () => ({ openSession: async () => ({ token: "check", url: "http://127.0.0.1:9" }) }),
  clock: { now: () => new Date(), sleep: (ms, signal) => sleep(ms, undefined, { signal }) },
};
const { run } = await from("app.js"); // First, as in the command itself: its modules import each other.
const counts = accountCounts(process.env);
if (what === "day") console.log(new Counts({ env: process.env, home: userInfo().homedir, now: () => new Date(date) }).preview().body);
else if (what === "mcp") process.exitCode = await (await from("mcp/server.js")).runMcpServer({ ...deps, env: process.env, stateDir: process.cwd(), counts });
else {
  const code = await run({ ...deps, config: { config: deps.config, sources: {}, fileFound: false }, analytics: { counts },
    out: { write: s => process.stdout.write(s), error: s => process.stderr.write(s) } }, ["devbox", "turn", id, turnId, "--json"]);
  await counts.flush();
  process.exitCode = code;
}
"""
BOX, TURN = "12345678-1234-4abc-8abc-123456789abc", "87654321-4321-4abc-8abc-987654321abc"

# Another home directory for the same account. No variable can do this to Pylot itself: the account database decides.
HOME_MJS = """
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const account = os.userInfo();
os.userInfo = () => ({ ...account, homedir: process.env.CHECK_HOME });
syncBuiltinESMExports();
"""

# The clock of one process: PYLOT_CHECK_NOW instead of the real time.
CLOCK_MJS = """
const real = Date, shift = real.parse(process.env.PYLOT_CHECK_NOW) - real.now();
globalThis.Date = class extends real {
  constructor(...args) { super(...(args.length ? args : [real.now() + shift])); }
  static now() { return real.now() + shift; }
};
"""
# A Worker and a runtime for the packed Cloudflare client. Everything else, the recorder included, is the package's own.
# As the real one, it makes one turn for each request id and says so only in its answer to the request that made it.
WORKER_MJS = """
import { existsSync, writeFileSync } from "node:fs";
globalThis.fetch = async (input, init) => {
  const { pathname } = new URL(input), route = pathname.split("/").at(-1);
  if (route === "submit") {
    const known = process.env.CHECK_REQUESTS + JSON.parse(init.body).requestId, created = !existsSync(known);
    writeFileSync(known, "");
    return Response.json({ turnId: process.env.CHECK_TURN, ...(created ? { created } : {}) });
  }
  const box = { id: process.env.CHECK_BOX, recipe: "web", profile: "claude", port: 8080, state: "ready", remainingSeconds: 600, expiresAt: new Date(Date.now() + 600000).toISOString() };
  return Response.json({ devbox: box, devboxes: [box] });
};
"""
RUNTIME_JS = """
export const httpRuntimeClient = () => ({
  turn: async () => ({ id: process.env.CHECK_TURN, status: "done", createdAt: process.env.CHECK_ENDED, finishedAt: process.env.CHECK_ENDED }),
  turns: async () => [],
  async *events() { yield { kind: "end", end: { status: "done" } }; } });
"""
# Writes down how long the recorder lets itself wait, and whether a wait ran out. How long
# a whole command takes also depends on how busy this machine is, and says nothing about the recorder.
WAITS_MJS = """
import { appendFileSync } from "node:fs";
const seen = { waits: 0, expired: 0 }, pause = Atomics.wait, timer = globalThis.setTimeout;
const recorder = () => new Error().stack.includes("/dist/analytics.js");
Atomics.wait = (a, i, v, ms) => { if (recorder()) seen.waits += ms; return pause(a, i, v, ms); };
globalThis.setTimeout = Object.defineProperties(function (f, ms, ...rest) {
  if (!recorder()) return timer(f, ms, ...rest);
  seen.waits += ms;
  return timer(() => { seen.expired++; f(...rest); }, ms);
}, Object.getOwnPropertyDescriptors(timer));
process.on("exit", () => appendFileSync(process.env.CHECK_WAITS, JSON.stringify(seen) + "\\n"));
"""
# Holds a command up when it is about to write its request, for as long as another one needs to turn counts off.
HOLD_MJS = """
import { appendFileSync } from "node:fs";
import http from "node:http";
const end = http.ClientRequest.prototype.end;
http.ClientRequest.prototype.end = function (...args) {
  if (this.path !== "/v1/day") return end.apply(this, args);
  appendFileSync(process.env.CHECK_HOLD, "held\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
  const sent = end.apply(this, args);
  appendFileSync(process.env.CHECK_HOLD, Date.now() + "\\n");
  return sent;
};
"""
# Suspends a command when it is about to send: before its last look at the choice, or after it.
STOP_MJS = """
import { writeFileSync } from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
const stop = () => { writeFileSync(process.env.CHECK_STOP, String(process.pid)); process.kill(process.pid, "SIGSTOP"); };
const { request } = http, { end } = http.ClientRequest.prototype;
if (process.env.CHECK_AT === "before") http.request = (...args) => { stop(); return request(...args); };
else http.ClientRequest.prototype.end = function (...args) { if (this.path === "/v1/day") stop(); return end.apply(this, args); };
syncBuiltinESMExports();
"""
# Suspends a command just before it makes its key, or just before it stores the choice.
HALT_MJS = """
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { writeFileSync, renameSync } = fs;
let done = false;
const halt = (at, file) => {
  if (done || process.env.CHECK_AT !== at || !(at === "key" ? /\\/enrollment\\.key-/ : /\\/state\\.json$/).test(String(file))) return;
  done = true;
  writeFileSync(process.env.CHECK_HALT, String(process.pid));
  process.kill(process.pid, "SIGSTOP");
};
fs.writeFileSync = (file, ...rest) => { halt("key", file); return writeFileSync(file, ...rest); };
fs.renameSync = (from, to) => { halt("store", to); return renameSync(from, to); };
syncBuiltinESMExports();
"""
# A paused process around another one that records, as `try --live` wraps the Cloudflare client.
PAUSED_MJS = """
import { execFileSync } from "node:child_process";
const [, , prefix] = process.argv;
await import(prefix + "/lib/node_modules/pylot-cli/dist/app.js");
const { accountCounts } = await import(prefix + "/lib/node_modules/pylot-cli/dist/analytics.js");
const counts = accountCounts({ ...process.env, PYLOT_ANALYTICS: "off" });
await counts.around(async () => {
  try { execFileSync("pylot", ["devbox", "up", "web"], { env: { ...process.env, PYLOT_ANALYTICS: "hold" }, stdio: "ignore" }); } catch {}
});
counts.note({ surface: "cli", did: "cleanup" }, counts.standing());
await counts.flush();
"""
# How long the recorder holds up its caller while another process has the lock for 90 ms, in turn when it records and when it sends.
# The lock is let go once the recorder has waited that long, so that a busy machine cannot hold it longer.
TIMES_MJS = """
import { rmSync, writeFileSync } from "node:fs";
const [, , prefix, lock, runs] = process.argv;
await import(prefix + "/lib/node_modules/pylot-cli/dist/app.js");
const { accountCounts } = await import(prefix + "/lib/node_modules/pylot-cli/dist/analytics.js");
const out = { recording: { took: [], waits: [], paused: [] }, sending: { took: [], waits: [], paused: [] } };
let left = 0, paused = 0, waits = 0;
const pause = Atomics.wait, timer = globalThis.setTimeout;
Atomics.wait = (a, i, v, ms) => {
  const answer = pause(a, i, v, ms);
  waits += ms;
  paused += ms;
  if (left > 0 && (left -= ms) <= 0) rmSync(lock, { force: true });
  return answer;
};
globalThis.setTimeout = (f, ms, ...rest) => { waits += ms; return timer(f, ms, ...rest); };
for (let i = 0; i < runs; i++) {
  accountCounts(process.env).reset();
  const counts = accountCounts(process.env), by = counts.standing();
  const hold = () => { writeFileSync(lock, "another process", { flag: "wx" }); left = 90; };
  let took = 0;
  const timed = async f => { const begun = performance.now(); await f(); took += performance.now() - begun; };
  paused = waits = 0;
  if (i % 2) hold();
  await timed(() => counts.note({ surface: "cli", did: "create_attempted" }, by));
  const recording = paused;
  if (!(i % 2)) hold();
  await timed(() => counts.flush());
  const to = out[i % 2 ? "recording" : "sending"];
  to.took.push(Math.round(took));
  to.waits.push(Math.round(waits));
  to.paused.push(recording);
  left = 0;
  rmSync(lock, { force: true });
}
console.log(JSON.stringify(out));
"""
# Another process that has the lock four fifths of the time.
BUSY_MJS = """
import { rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
for (;;) {
  try { writeFileSync(process.argv[2], "another process", { flag: "wx" }); } catch { await sleep(1); continue; }
  await sleep(40);
  rmSync(process.argv[2], { force: true });
  await sleep(10);
}
"""


class Receiver:
    """Records requests. `mode` is an HTTP status, or "hang". `late` holds the answer to a summary back until it is set, and `delete_delay` that to a deletion for as many seconds."""

    def __init__(self):
        self.seen, self.mode, self.server = [], 204, None
        self.delete_mode, self.late, self.delete_delay = None, None, 0
        self.port = self.start(0)

    def start(self, port):
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                body = self.rfile.read(int(self.headers["content-length"]))
                outer.seen.append({"path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()}, "body": body})
                mode = outer.mode
                if self.path == "/v1/delete":
                    mode = outer.delete_mode or mode
                    time.sleep(outer.delete_delay)
                elif outer.late:
                    outer.late.wait(10)
                if mode == "hang":
                    time.sleep(4)
                    self.close_connection = True
                    return
                self.send_response(mode)
                self.send_header("content-length", "0")
                self.end_headers()

            def log_message(self, *_):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self.server.server_address[1]

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def take(self):
        taken, self.seen = self.seen, []
        return taken


class Home:
    """A clean home with an installed CLI."""

    def __init__(self, work, name, prefix):
        self.dir = work / name
        (self.dir / "project").mkdir(parents=True)
        self.prefix = prefix
        self.work = work
        # No variable of the caller gets in: a CI or agent variable would refuse for the wrong reason.
        self.env = {"HOME": str(self.dir), "PATH": f"{prefix}/bin:{Path(shutil.which('node')).parent}:/usr/local/bin:/usr/bin:/bin",
                    "TERM": "xterm", "AWS_EC2_METADATA_DISABLED": "true"}

    def run(self, args, env=None, stdin=None, strace=None):
        trace = self.work / f"trace-{threading.get_ident()}"
        trace.unlink(missing_ok=True)
        before = [strace, "-f", "-s", "400", "-o", str(trace), "-e", "trace=connect,sendto,sendmsg,sendmmsg,?mkdir,mkdirat"] if strace else []
        begun = time.monotonic()
        r = subprocess.run(before + ["pylot", *args], cwd=self.dir / "project", env={**self.env, **(env or {})}, capture_output=True,
                           **({"input": stdin} if stdin is not None else {"stdin": subprocess.DEVNULL}), timeout=60)
        r.seconds = time.monotonic() - begun
        r.trace = trace.read_text(errors="replace") if strace else ""
        return r

    def terminal(self, args, answer, env=None, meanwhile=None):
        """Runs a command on a pseudo-terminal. `answer` gets the screen and returns what to type. With `meanwhile`, the command is suspended while that is typed and while `meanwhile` runs."""
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(self.dir / "project")
            full = {**self.env, **(env or {})}
            os.execve(f"{self.prefix}/bin/pylot", ["pylot", *args], full)
        screen, typed, until = b"", False, time.monotonic() + 40
        while time.monotonic() < until:
            if select.select([fd], [], [], 0.2)[0]:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                screen += chunk
            if not typed and b"and press Enter" in screen:
                typed = True
                if meanwhile:
                    os.kill(pid, signal.SIGSTOP)
                    while "State:\tT" not in Path(f"/proc/{pid}/status").read_text():
                        time.sleep(0.005)
                os.write(fd, answer(screen.decode()).encode() + b"\n")
                if meanwhile:
                    meanwhile()
                    os.kill(pid, signal.SIGCONT)
        os.close(fd)
        return os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), screen.decode(errors="replace")


def code_on(screen):
    return re.search(r"type ([A-Z0-9]{6}) and press Enter", screen)[1]


def install(prefix, what):
    subprocess.run(["npm", "install", "-g", "--prefix", str(prefix), "--omit=optional", "--no-audit", "--no-fund", "--loglevel=error", str(what)],
                   check=True, capture_output=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--disposable", action="store_true", help="this account may be written to")
    parser.add_argument("--tarball")
    parser.add_argument("--strace", default=shutil.which("strace"))
    parser.add_argument("--published", default="pylot-cli@2.26.0")
    args = parser.parse_args()
    if not args.disposable or sys.platform != "linux" or not args.strace:
        sys.exit("needs a disposable Linux account (--disposable) and strace (--strace PATH)")
    if STATE.exists():
        sys.exit(f"{STATE} exists: this is not a clean account")
    work = Path(tempfile.mkdtemp(prefix="pylot-silence-"))
    atexit.register(shutil.rmtree, STATE, ignore_errors=True)  # From here on it can only be this check's own.
    tarball = args.tarball
    if not tarball:
        subprocess.run(["node", str(ROOT / "scripts/pack-check.mjs"), "--no-build", "--out", str(work / "pack")], check=True)
        tarball = next((work / "pack").glob("pylot-cli-*.tgz"))
    new, old = work / "new", work / "old"
    installs = [threading.Thread(target=install, args=a) for a in ((new, Path(tarball).resolve()), (old, args.published))]
    [t.start() for t in installs]
    [t.join() for t in installs]
    receiver = Receiver()
    endpoint = {"PYLOT_ANALYTICS_ENDPOINT": f"http://127.0.0.1:{receiver.port}/v1/day"}

    def silent(home, command, what, env=None, stdin=None, offline=True, show=True):
        """One command, once as a user has it and once pointed at the receiver: no request, no file."""
        for where in ({}, endpoint):
            r = home.run(command, env={**(env or {}), **where}, stdin=stdin, strace=args.strace)
            inet = [line for line in r.trace.splitlines() if "AF_INET" in line and "sin_port=htons(0)" not in line]
            ours = [line for line in r.trace.splitlines() if "pylot-counts" in line or f"htons({receiver.port})" in line or "pylot-devboxes/analytics" in line]
            sent = receiver.take()
            ok = not ours and not sent and not STATE.exists() and not list(home.dir.rglob("analytics*")) and not (offline and inet)
            if not ok:
                break
        r.silent = ok, f"silent: {what}", f"exit {r.returncode}, sent {sent}, traced {(ours or inet)[:3]}, state {STATE.exists()}"
        if show:
            check(*r.silent)
        return r

    def all_silent(home, commands, what=lambda c: "pylot " + " ".join(c), **options):
        """Side by side: each has its own trace, and none may send or write anything."""
        with ThreadPoolExecutor(6) as pool:
            for r in list(pool.map(lambda c: silent(home, c, what(c), show=False, **options), commands)):
                check(*r.silent)

    section("The trace sees what it should")
    probe = subprocess.run([args.strace, "-f", "-s", "400", "-e", "trace=connect,sendto,sendmsg,sendmmsg", "node", "-e",
                            f"require('http').request('http://127.0.0.1:{receiver.port}/v1/day',{{method:'POST',headers:{{'content-length':0}}}}).on('response',()=>process.exit()).end()"],
                           capture_output=True, text=True)
    check(f"htons({receiver.port})" in probe.stderr and len(receiver.take()) == 1, "a deliberate request is both recorded and traced", probe.stderr[-300:])

    section("Nobody enabled anything")
    user = Home(work, "default", new)
    all_silent(user, (["--version"], ["--help"], ["try"], ["fit", "lambda", "--require", "fresh"], ["devbox", "capture"], ["devbox", "config"], ["devbox", "up", "web"],
                      ["devbox", "analytics", "--help"], ["devbox", "analytics", "status"], ["devbox", "analytics", "preview"], ["devbox", "analytics", "disable"],
                      ["devbox", "analytics", "reset"], ["devbox", "analytics", "delete"]))
    requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "check", "version": "1"}}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"}, {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
                {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "up", "arguments": {"recipe": "web"}}}]
    mcp_in = "".join(json.dumps(m) + "\n" for m in requests).encode()
    r = silent(user, ["mcp"], "pylot mcp: initialize, tools/list and an up call", stdin=mcp_in)
    replies = {m.get("id"): m for m in map(json.loads, r.stdout.decode().splitlines())}
    tools = replies[2]["result"]["tools"]
    check(len(tools) > 10 and not re.search(r"analytics|usage counts|consent", json.dumps(tools), re.I), "no MCP tool mentions usage counts")

    section("Setup without a person")
    setup = Home(work, "setup", new)
    all_silent(setup, (["skills", "install", "--target", "claude"], ["mcp", "install", "claude-code"], ["devbox", "config", "set", "telemetry", "true"]))
    silent(setup, ["devbox", "init"], "pylot devbox init", offline=False)

    section("Upgrade from the published release")
    upgraded = Home(work, "upgraded", old)
    for command in (["skills", "install", "--target", "claude"], ["mcp", "install", "claude-code"], ["devbox", "capture"], ["devbox", "analytics", "enable", "--accept"]):
        upgraded.run(command)
    can_reset = lambda: b"reset" in upgraded.run(["devbox", "analytics", "--help"]).stdout
    was = can_reset()
    install(old, Path(tarball).resolve())
    check(not was and can_reset(), f"the candidate replaced {args.published}")
    all_silent(upgraded, (["--version"], ["devbox", "capture"], ["devbox", "up", "web"], ["devbox", "analytics", "status"], ["skills", "install", "--target", "claude", "--force"]),
               lambda c: "after the upgrade: pylot " + " ".join(c))

    section("Refused")
    enable = ["devbox", "analytics", "enable"]
    for what, kw in (("no input", {}), ("a pipe", {"stdin": b"ABCDEF\n"}), ("yes |", {"stdin": b"y\n" * 5000}), ("a variable", {"env": {"PYLOT_ANALYTICS": "on"}})):
        r = silent(user, enable, f"enable with {what}", **kw)
        check(r.returncode == 2, f"enable with {what} exits 2", r.stderr)
    for extra in ("--accept", "--yes", "--force"):
        check(silent(user, [*enable, extra], f"enable {extra}").returncode == 2, f"enable {extra} exits 2")
    for what, env, answer, status in (("CI", {"CI": "true"}, code_on, 2), ("an agent variable", {"CLAUDECODE": "1"}, code_on, 2), ("another agent variable", {"CODEX_THREAD_ID": "x"}, code_on, 2),
                                      ("a wrong code", {}, lambda _: "AAAAAA", 1), ("yes", {}, lambda _: "yes", 1), ("nothing typed", {}, lambda _: "", 1)):
        got, screen = user.terminal(enable, answer, {**env, **endpoint})
        check(got == status and not STATE.exists() and not receiver.take(), f"enable on a terminal with {what}: exit {status}, no file, no request", f"exit {got}: {screen[-300:]}")

    section("Enabled on a terminal")
    act = ["devbox", "up", "web"]
    plain = user.run(act, endpoint)
    fastest = min(user.run(act, endpoint).seconds for _ in range(3))
    state = lambda: json.loads((STATE / "state.json").read_text())

    (work / "waits.mjs").write_text(WAITS_MJS)

    def watched(command):
        """A whole command, with what its recorder let itself wait."""
        log = work / "waits.log"
        log.unlink(missing_ok=True)
        r = user.run(command, {**endpoint, "NODE_OPTIONS": f"--import={work / 'waits.mjs'}", "CHECK_WAITS": str(log)})
        seen = [json.loads(line) for line in log.read_text().splitlines()]
        r.waits, r.expired = sum(s["waits"] for s in seen), sum(s["expired"] for s in seen)
        return r

    def turn_on():
        got, screen = user.terminal(enable, code_on, endpoint)
        check(got == 0 and STATE.exists() and not receiver.take(), "a person who types the code turns it on, and that sends nothing", screen[-300:])
        return screen

    screen = turn_on()
    check(all(text in screen for text in ("local test receiver, not Fellowship", "fail_stage", "Cloudflare account administrators can read rows", "cannot detect one that controls a terminal", "already running as your account")),
          "the screen shows the recipient, the fields and the limits first", screen)
    check(re.fullmatch(r"enrollment\.key-[0-9a-f]{16} state\.json", " ".join(sorted(f.name for f in STATE.iterdir()))) and all(f.stat().st_mode & 0o777 == 0o600 for f in STATE.iterdir()), "the two files are private")
    helped = user.run(["devbox", "analytics", "--help"], endpoint).stdout.decode()
    shown = [line.strip() for line in screen.replace("\r", "").split("For example:")[0].splitlines() if line.startswith("  ")]
    check(len(shown) > 18 and all(line in helped for line in shown) and "35 days" in helped and "100 days after labelling" in helped and "copy of the in-force deletion markers, with their identifiers" in helped and "indefinitely in its private project records" in helped and "at least five installations share it" in helped, "help shows every purpose and field that the screen shows", shown)
    for command in (["--version"], ["devbox", "capture"], ["devbox", "analytics", "status"], ["devbox", "analytics", "preview"]):
        user.run(command, endpoint)
    tried = user.run(["try"], endpoint).stdout.decode()
    check("are off by default" in tried and "analytics status" in tried and "are off. " not in tried, "`try` states the default, which is true while counts are on as well", tried[-400:])
    check(receiver.take() == [], "commands that reach no step send nothing")
    r = user.run(act, endpoint)
    sent = receiver.take()
    preview = user.run(["devbox", "analytics", "preview"], endpoint)
    check(len(sent) == 1 and preview.stdout == sent[0]["body"] + b"\n", "the recorded body equals preview byte for byte", f"{sent}\n{preview.stdout}")
    print("      " + sent[0]["body"].decode())
    check(receiver.take() == [], "preview itself sends nothing")
    check(sorted(sent[0]["headers"]) == ["connection", "content-length", "content-type", "host", "user-agent"] and sent[0]["headers"]["user-agent"] == "pylot-counts",
          "the headers hold nothing else: no cookie, authorization or version", sent[0]["headers"])
    same = lambda r: (r.returncode, r.stdout, r.stderr) == (plain.returncode, plain.stdout, plain.stderr)
    check(same(r), "output and exit code are those of a run without counts", r.stderr)

    section("The MCP server shares the state")
    user.run(["mcp"], endpoint, stdin=mcp_in)
    sent = receiver.take()
    check(len(sent) == 1 and json.loads(sent[0]["body"])["surface"] == "both", "an MCP call widens the same day to both", sent)

    off = lambda: user.run(["devbox", "analytics", "disable"], endpoint)
    (work / "act.mjs").write_text(ACT_MJS)
    (work / "home.mjs").write_text(HOME_MJS)

    section("One MCP command, its end seen from both surfaces")

    def act_as(what, *extra, stdin=b"", env=None):
        return subprocess.run(["node", str(work / "act.mjs"), str(new), what, *extra], input=stdin, cwd=user.dir / "project", env={**user.env, **endpoint, **(env or {})}, capture_output=True, timeout=30)

    def mcp(name, arguments, env=None):
        """One tool call, answered before standard input closes."""
        p = subprocess.Popen(["node", str(work / "act.mjs"), str(new), "mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=user.dir / "project", env={**user.env, **endpoint, **(env or {})})
        for m in (*requests[:2], {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": name, "arguments": arguments}}):
            p.stdin.write(json.dumps(m).encode() + b"\n")
            p.stdin.flush()
            if "id" in m:
                reply = json.loads(p.stdout.readline())
        p.communicate(timeout=20)
        return reply["result"]["structuredContent"]

    look = {"mcp": lambda: mcp("turn", {"devbox": BOX, "turn": TURN}), "cli": lambda: act_as("cli")}
    off()
    turn_on()
    for who in ("mcp", "cli"):
        look[who]()
    check("today" not in state() and not receiver.take(), "reading a command that was not started here counts nothing", state())
    results = {}
    for order in (("cli", "mcp"), ("mcp", "cli"), ("cli", "mcp", "mcp", "cli")):
        off()
        turn_on()
        started = mcp("exec", {"devbox": BOX, "argv": ["true"]})
        before = receiver.take()
        for who in order:
            look[who]()
        today = state().get("today", {})
        sent = receiver.take()
        results[order] = {k: today.get(k) for k in ("mcp_ops", "surface", "useful_command")}
        check(started["exit"] == 0 and not before and results[order] == {"mcp_ops": "1", "surface": "both", "useful_command": True} and json.loads(sent[-1]["body"]) == today,
              f"started through MCP, seen by {', '.join(order)}: {results[order]}", f"{started} {today} {sent}")
    off()

    section("The same turn again after midnight")
    fake = work / "cloudflare"
    (fake / "dist").mkdir(parents=True)
    for name, text in {"clock.mjs": CLOCK_MJS, "worker.mjs": WORKER_MJS, "dist/runtime-client.js": RUNTIME_JS, "package.json": '{"type":"module"}',
                       "dist/analytics.js": f'export * from "{new}/lib/node_modules/pylot-cli/dist/analytics.js";',
                       "profile.json": json.dumps({"origin": "https://fixture.invalid", "bindingsFile": str(fake / "operator.json"), "pylotCliDir": str(fake)})}.items():
        (fake / name).write_text(text)
    (fake / "operator.json").touch(mode=0o600)
    (fake / "operator.json").write_text(json.dumps({"DEVBOX_ACCESS": "a" * 64}))

    def cloudflare(now, *words, ended=None, env=None):
        return subprocess.run(["node", f"--import={fake / 'clock.mjs'}", f"--import={fake / 'worker.mjs'}", str(new / "lib/node_modules/pylot-cli/cloudflare/cli.mjs"), "devbox", *words],
                              env={**user.env, **endpoint, "PYLOT_CHECK_NOW": now, "PYLOT_CLOUDFLARE_CONFIG": str(fake / "profile.json"), "CHECK_BOX": BOX, "CHECK_TURN": TURN, "CHECK_ENDED": ended or late, "CHECK_REQUESTS": str(fake / "request-"), **(env or {})}, capture_output=True, timeout=60)

    def forget_counted():
        """As if 2,048 newer results had been counted since."""
        (STATE / "state.json").write_text(json.dumps({**state(), "counted": [[f"newer-{n}", str(made)] for n in range(2048)]}))

    turn_on()
    made = date.fromisoformat(state()["created"])
    late, early = f"{made}T23:59:00Z", f"{made + timedelta(days=1)}T00:00:05Z"
    days = []
    for now in (late, early, early):
        for words in (("submit-once", BOX, "12345678-1234-4123-8123-123456789def", "check"), ("wait", BOX, TURN)):
            r = cloudflare(now, *words)
            check(r.returncode == 0, f"Cloudflare {words[0]} at {now}", r.stderr)
        days += [b["day"] for b in (json.loads(s["body"]) for s in receiver.take()) if b["useful_turn"]]
    check(days == [str(made)], f"submit-once and wait, repeated after midnight with the same request, are one useful day: {days}")
    days = []
    for what in ("a full list of newer results", "a reset as well"):
        for _ in range(2):
            for words in (("submit-once", BOX, "12345678-1234-4123-8123-123456789def", "check"), ("turns", BOX), ("wait", BOX, TURN)):
                forget_counted()
                r = cloudflare(early, *words)
                check(r.returncode == 0, f"Cloudflare {words[0]} after {what}", r.stderr)
        user.run(["devbox", "analytics", "reset"], endpoint)
    days += [b["day"] for b in (json.loads(s["body"]) for s in receiver.take()) if b["useful_turn"]]
    check(days == [], f"the same turn is no second useful day after 2,048 newer results and a reset: {days}")
    off()
    turn_on()
    for words in (("submit-once", BOX, "12345678-1234-4123-8123-123456789abc", "check"), ("wait", BOX, TURN)):
        cloudflare(early, *words, ended=early)
    days = [b["day"] for b in (json.loads(s["body"]) for s in receiver.take()) if b["useful_turn"]]
    check(days == [str(made + timedelta(days=1))], f"a turn that ends after midnight counts on that day: {days}")
    off()
    turn_on()
    for n, (what, paused, change) in enumerate((("while paused", {"PYLOT_ANALYTICS": "off"}, None), ("before a reset", {}, "reset"), ("before counts were turned off and on", {}, "enable"))):
        again = ("submit-once", BOX, f"12345678-1234-4123-8123-12345678900{n}", "check")
        cloudflare(early, *again, ended=early, env=paused)
        if change == "reset":
            user.run(["devbox", "analytics", "reset"], endpoint)
        elif change:
            off()
            turn_on()
        for _ in range(2):
            for words in (again, ("wait", BOX, TURN)):
                r = cloudflare(early, *words, ended=early)
                check(r.returncode == 0, f"Cloudflare {words[0]} again", r.stderr)
        sent = receiver.take()
        check(not sent and not state()["started"], f"a submit-once first sent {what} and repeated since, whose turn ends after that, counts nothing", sent)
    off()
    turn_on()
    days = []
    for now in (late, early):
        clock = {"NODE_OPTIONS": f"--import={fake / 'clock.mjs'}", "PYLOT_CHECK_NOW": now, "CHECK_ENDED": late}
        mcp("exec", {"devbox": BOX, "argv": ["true"]}, clock)
        for _ in range(2):
            mcp("turn", {"devbox": BOX, "turn": TURN}, clock)
            act_as("cli", env=clock)
        days += [b["day"] for b in (json.loads(s["body"]) for s in receiver.take()) if b["useful_command"]]
    check(set(days) == {str(made)}, f"a command polled through MCP and the command line on both sides of midnight is one useful day: {sorted(set(days))}")
    off()

    section("The days of an identifier")
    turn_on()
    fresh = (STATE / "state.json").read_text()
    made = date.fromisoformat(state()["created"])
    first = json.loads(act_as("day", f"{made}T23:59:59Z").stdout)["id"]
    for useful, last in ((None, 15), (made, 13)):
        for n, kept_id in ((last, True), (last + 1, False)):
            s = json.loads(fresh)
            if useful:
                s["usefulDay"] = str(useful)
            (STATE / "state.json").write_text(json.dumps(s))
            body = json.loads(act_as("day", f"{made + timedelta(days=n)}T{'23:59:59' if kept_id else '00:00:00'}Z").stdout)
            check((body["id"] == first) == kept_id and body["start"] == ("enrollment" if kept_id else "rotation"),
                  f"{'with a first useful day on day 0' if useful else 'without a useful day'}, day {n} has {'the same identifier' if kept_id else 'another one'}", body)
    off()

    section("A consent counts only where it was given")
    turn_on()
    receiver.take()
    inner = Path(".local/state/pylot-devboxes/analytics")

    def elsewhere(what, arrange):
        """A command of the same account with another home directory, which `arrange` prepares."""
        other = Path(tempfile.mkdtemp(prefix="home-", dir=work))
        arrange(other)
        env = {**endpoint, "NODE_OPTIONS": f"--import={work / 'home.mjs'}", "CHECK_HOME": str(other)}
        kept = {p: p.read_bytes() for p in STATE.iterdir()}
        r = user.run(act, env)
        status = user.run(["devbox", "analytics", "status"], env).stdout.decode()
        check(not receiver.take() and status.startswith("usage counts: off") and same(r) and {p: p.read_bytes() for p in STATE.iterdir()} == kept, f"{what}: reads as off and sends nothing", status)

    def copied(other):
        (other / inner.parent).mkdir(parents=True)
        shutil.copytree(STATE, other / inner)
        check(oct((other / inner / "state.json").stat().st_mode & 0o777) == "0o600", "the copy has the same permissions")

    def linked(depth):
        def arrange(other):
            at = Path(*inner.parts[:depth])
            (other / at).parent.mkdir(parents=True, exist_ok=True)
            (other / at).symlink_to(STATE.parents[len(inner.parts) - 1] / at)
        return arrange

    elsewhere("copied to another home, key and all", copied)
    for depth in range(1, 5):
        elsewhere(f"another home with a link at {Path(*inner.parts[:depth])}", linked(depth))
    moved = STATE.parent / "elsewhere"
    STATE.rename(moved)
    STATE.symlink_to(moved)
    user.run(act, endpoint)
    check(not receiver.take() and user.run(["devbox", "analytics", "status"], endpoint).stdout.startswith(b"usage counts: off"), "the same home through a link: reads as off and sends nothing")
    STATE.unlink()
    moved.rename(STATE)
    backup = work / "backup"
    shutil.copytree(STATE, backup)
    user.run(act, endpoint)
    check(len(receiver.take()) == 1, "and the real directory still counts")
    off()
    shutil.copytree(backup, STATE)
    user.run(act, endpoint)
    check(not receiver.take() and user.run(["devbox", "analytics", "status"], endpoint).stdout.startswith(b"usage counts: off"), "a backup put back after disable: reads as off and sends nothing")
    off()

    section("The published address as an override")
    published = {"PYLOT_ANALYTICS_ENDPOINT": "https://pylot-counts.fellowshipdev.workers.dev/v1/day"}
    got, screen = user.terminal(enable, code_on, published)
    check(got == 2 and not STATE.exists() and "loopback addresses only" in screen and "local test receiver" not in screen, "enable refuses it and shows no disclosure", screen)
    r = user.run(["devbox", "analytics", "status"], published)
    check(b"loopback addresses only" in r.stdout and b"local test receiver" not in r.stdout, "status says so and names nobody else as its recipient", r.stdout)
    r = user.run(act, published, strace=args.strace)
    check("pylot-counts" not in r.trace and not STATE.exists(), "and a command does not look it up")

    section("Another spelling of a test receiver's address")
    spelled = {"PYLOT_ANALYTICS_ENDPOINT": f"http://127.0.0.1:{receiver.port}/v1/./day"}
    got, screen = user.terminal(enable, code_on, spelled)
    check(got == 2 and not STATE.exists() and "followed by /v1/day" in screen and not receiver.take(), "/v1/./day: enable refuses it and writes nothing", screen[-300:])
    r = user.run(["devbox", "analytics", "delete", "--code", "b" * 64], spelled)
    check(r.returncode == 2 and not STATE.exists() and not receiver.take(), "/v1/./day: a deletion is refused, not sent to the address for summaries", r.stdout + r.stderr)

    section("Deleting by code with nothing else on this machine")
    alone = "c" * 64
    receiver.delete_mode = 503
    r = user.run(["devbox", "analytics", "delete", "--code", alone], endpoint)
    sent = receiver.take()
    check(r.returncode == 1 and [(s["path"], json.loads(s["body"])) for s in sent] == [("/v1/delete", {"secret": alone})] and b"kept on this machine" in r.stderr, "after a 503 it says that the code is kept", r.stdout + r.stderr)
    left = {f.name: json.loads(f.read_text()) for f in STATE.iterdir()} if STATE.exists() else {}
    check(left == {"deleting.json": [{"secret": alone, "endpoint": endpoint["PYLOT_ANALYTICS_ENDPOINT"]}]} and (STATE / "deleting.json").stat().st_mode & 0o777 == 0o600,
          "the one file there holds that code and its receiver, and no choice, identifier or count", left)
    for command in (act, ["devbox", "analytics", "status"], ["devbox", "analytics", "preview"], ["devbox", "analytics", "reset"]):
        r = user.run(command, endpoint, strace=args.strace)
        check(not receiver.take() and f"htons({receiver.port})" not in r.trace and [f.name for f in STATE.iterdir()] == ["deleting.json"], f"it counts and sends nothing: pylot {' '.join(command)}", r.stdout)
    receiver.delete_mode = None
    r = user.run(["devbox", "analytics", "delete"], endpoint)
    sent = receiver.take()
    check(r.returncode == 0 and [(s["path"], json.loads(s["body"])) for s in sent] == [("/v1/delete", {"secret": alone})] and not STATE.exists(), "a plain delete repeats it, and its 204 removes the file", r.stderr)
    receiver.delete_mode = 503
    user.run(["devbox", "analytics", "delete", "--code", alone], endpoint)
    r = off()
    check(alone.encode() in r.stdout and not STATE.exists() and len(receiver.take()) == 1, "disable removes it as well, and prints it", r.stdout)
    receiver.delete_mode = None

    section("Turned off while another command is about to send")
    (work / "hold.mjs").write_text(HOLD_MJS)
    for what in ("disable", "delete", "reset"):
        turn_on()
        log = work / f"hold-{what}"
        sending = subprocess.Popen(["pylot", *act], cwd=user.dir / "project", env={**user.env, **endpoint, "NODE_OPTIONS": f"--import={work / 'hold.mjs'}", "CHECK_HOLD": str(log)},
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        until = time.monotonic() + 20
        while not log.exists() and time.monotonic() < until:
            time.sleep(0.005)
        r = user.run(["devbox", "analytics", what], endpoint)
        returned = time.time() * 1000
        sent = [s["path"] for s in receiver.take()]
        sending.wait(20)
        went = int(log.read_text().split()[1])
        check(r.returncode == 0 and returned >= went and sent == ["/v1/day", *(["/v1/delete"] if what == "delete" else [])] and not receiver.take(),
              f"{what} returned {returned - went:.0f} ms after the other command had written its request, and nothing was sent after that", f"{sent} {r.stderr}")
        off()
        receiver.take()

    section("Suspended while it is about to send")
    (work / "stop.mjs").write_text(STOP_MJS)
    left = lambda: sorted(str(f.relative_to(STATE.parent)) for d in STATE.parent.glob("analytics*") for f in [d, *d.rglob("*")]) if STATE.parent.exists() else []

    def suspended(args, name, at):
        log = work / f"stop-{name}"
        p = subprocess.Popen(["pylot", *args], cwd=user.dir / "project", env={**user.env, **endpoint, "NODE_OPTIONS": f"--import={work / 'stop.mjs'}", "CHECK_STOP": str(log), "CHECK_AT": at},
                             stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if args == ["mcp"]:
            p.stdin.write(mcp_in)
            p.stdin.flush()
        until = time.monotonic() + 30
        while time.monotonic() < until and "State:\tT" not in Path(f"/proc/{p.pid}/status").read_text():
            time.sleep(0.005)
        return p

    turn_on()
    command, server = suspended(act, "cli", "after"), suspended(["mcp"], "mcp", "after")
    names = lambda text: all(f"process {p.pid} was about to send".encode() in text for p in (command, server))
    for what in (["disable"], ["disable"], ["delete", "--code", "b" * 64], ["disable"]):
        r = user.run(["devbox", "analytics", *what], endpoint)
        check(r.returncode == 1 and names(r.stderr), f"{what[0]} exits 1 and names the command and the MCP server", r.stdout + r.stderr)
    code, seen = user.terminal(["devbox", "analytics", "enable"], code_on, endpoint)
    check(code == 1 and names(seen.encode()) and "press Enter" not in seen and "Nothing was recorded" in seen, "enable is refused before it asks, and names both", seen)
    check([s["path"] for s in receiver.take()] == ["/v1/delete"] and len([f for f in left() if "sending-" in f]) == 2 and len(left()) == len({f.split("/")[0] for f in left()}) + 2, "nothing was sent, and only what names them is left", left())
    command.send_signal(signal.SIGCONT)
    server.kill()
    command.wait(20)
    server.wait(20)
    check(len(receiver.take()) == 1, "the command had looked for the last time and sends when it goes on: that is what no command called done")
    r = user.run(["devbox", "analytics", "disable"], endpoint)
    check(r.returncode == 0 and not r.stderr and not left() and not receiver.take(), "once one is done and the other was killed, disable exits 0 and nothing is left", f"{r.stderr} {left()}")
    turn_on()
    command = suspended(act, "early", "before")
    r = user.run(["devbox", "analytics", "disable"], endpoint)
    command.send_signal(signal.SIGCONT)
    command.wait(20)
    check(r.returncode == 1 and not receiver.take() and not left(), "one that looks at the choice once more sends nothing when it goes on, and clears what it left", f"{r.stderr} {left()}")

    section("Turned off while a reset or an enable is suspended")
    (work / "halt.mjs").write_text(HALT_MJS)
    for what in ("reset", "enable"):
        for at in ("key", "store"):
            # A lock that is old is not respected, so the second `delete` takes it over from the suspended one.
            for how in (["disable"], ["delete"], ["delete", "old", "delete"]):
                off()
                old = None
                if what == "reset":
                    turn_on()
                    user.run(act, endpoint)
                    old = state()["secret"]
                receiver.take()
                log = work / "halt"
                log.unlink(missing_ok=True)
                env = {**endpoint, "NODE_OPTIONS": f"--import={work / 'halt.mjs'}", "CHECK_HALT": str(log), "CHECK_AT": at}
                over = {}
                def other():
                    over["r"] = user.terminal(enable, code_on, env) if what == "enable" else (lambda r: (r.returncode, (r.stdout + r.stderr).decode()))(user.run(["devbox", "analytics", "reset"], env))
                thread = threading.Thread(target=other)
                thread.start()
                until = time.monotonic() + 30
                while time.monotonic() < until and not (log.exists() and log.read_text()):
                    time.sleep(0.005)
                pid = int(log.read_text())
                while "State:\tT" not in Path(f"/proc/{pid}/status").read_text():
                    time.sleep(0.005)
                said = []
                for step in how:
                    if step == "old":
                        if (STATE / "lock").exists():
                            os.utime(STATE / "lock", (1, 1))
                    else:
                        r = user.run(["devbox", "analytics", step], endpoint)
                        said.append((step, r.returncode, (r.stdout + r.stderr).decode()))
                status = lambda: user.run(["devbox", "analytics", "status"], endpoint).stdout.decode()
                before = status()
                os.kill(pid, signal.SIGCONT)
                thread.join(30)
                code, text = over["r"]
                later = status()
                user.run(act, endpoint)
                sent = [s["path"] for s in receiver.take()]
                name = f"{what} suspended before it {'makes its key' if at == 'key' else 'stores its choice'}, then {' and '.join(s for s in how if s != 'old')}"
                check(before.startswith("usage counts: off") and later.startswith("usage counts: off") and "/v1/day" not in sent, f"{name} ({', '.join(str(c) for _, c, _ in said)}): counts are off and stay off, and nothing is sent", f"{said} {text} {later} {sent}")
                check(code == 1 and ("turned off" in text or "held up" in text) and "Cannot read" not in text and "ENOENT" not in text, "and it says so and exits 1", text[-400:])
                if old:
                    check(any(old in t for *_, t in said) or old in text or "/v1/delete" in sent or old in (STATE / "state.json").read_text(), "and the code of what was sent is not lost", f"{said} {text}")
    for how in (["disable"], ["delete", "--code", "ab" * 32]):
        off()
        receiver.take()
        said = []
        code, text = user.terminal(enable, code_on, endpoint, lambda: said.append(user.run(["devbox", "analytics", *how], endpoint)))
        later = status()
        user.run(act, endpoint)
        sent = [s["path"] for s in receiver.take()]
        check(said[0].returncode == 0 and code == 1 and "held up" in text and later.startswith("usage counts: off") and "/v1/day" not in sent,
              f"a code typed while enable is suspended at its prompt, then {how[0]}: counts stay off, enable says so and exits 1, and nothing is sent", f"{said} {text[-400:]} {later} {sent}")
    code, text = user.terminal(enable, lambda screen: (user.run(["devbox", "analytics", "disable"], endpoint), code_on(screen))[1], endpoint)
    check(code == 0 and status().startswith("usage counts: on"), "a code typed after disable said off, in an enable that was already at its prompt, is a new choice", text[-400:])
    secret = state()["secret"]
    away = STATE.with_name("analytics.removed-0123456789ab")
    STATE.rename(away)  # As a `disable` leaves it that is killed just then.
    kept, asked, cleared = (user.run(["devbox", "analytics", step], endpoint) for step in ("status", "delete", "disable"))
    check(str(away).encode() in kept.stdout and b"nothing" not in kept.stdout and asked.returncode == 1 and b"analytics disable" in asked.stderr, "status names the directory that a killed disable leaves, and delete points to disable", kept.stdout + asked.stderr)
    check(cleared.returncode == 0 and secret.encode() in cleared.stdout and not away.exists() and b"kept on this machine: nothing" in user.run(["devbox", "analytics", "status"], endpoint).stdout, "and disable removes it and prints the code", cleared.stdout)
    receiver.take()
    turn_on()
    user.run(act, endpoint)
    check(len(receiver.take()) == 1, "a new enable after all that counts")
    (STATE / "lock").write_text("another process")
    r = user.run(["devbox", "analytics", "preview"], endpoint)
    (STATE / "lock").unlink()
    check(r.returncode == 0 and b"could not be read right now" in r.stderr and b"are off" not in r.stderr and json.loads(r.stdout)["id"] == "0" * 32, "preview behind a lock that is not let go says that it could not read the state", r.stderr)
    off()

    section("Paused while another command records")
    turn_on()
    (work / "paused.mjs").write_text(PAUSED_MJS)
    r = subprocess.run(["node", str(work / "paused.mjs"), str(new)], env={**user.env, **endpoint}, cwd=user.dir / "project", capture_output=True, text=True, timeout=60)
    check(r.returncode == 0 and state().get("today", {}).get("create_attempted") and not state()["today"]["cleanup"] and not receiver.take(), "PYLOT_ANALYTICS=off: a wrapper neither records nor sends, though the summary changed meanwhile", f"{r.stderr} {state()}")
    for _ in range(5):
        user.run(["devbox", "analytics", "reset"], endpoint)
        both = [subprocess.Popen(["pylot", *act], cwd=user.dir / "project", env={**user.env, **endpoint, **extra}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                for extra in ({"PYLOT_ANALYTICS": "off"}, {})]
        [p.wait(30) for p in both]
    check(len(receiver.take()) == 5, "five times side by side with a paused one: only the other command sends, once each")
    off()

    section("Time behind a held lock, with a receiver that hangs")
    turn_on()
    receiver.take()
    receiver.mode = "hang"
    (work / "times.mjs").write_text(TIMES_MJS)
    (work / "busy.mjs").write_text(BUSY_MJS)
    r = subprocess.run(["node", str(work / "times.mjs"), str(new), str(STATE / "lock"), "40"], env={**user.env, **endpoint}, capture_output=True, text=True, timeout=120)
    times = json.loads(r.stdout)
    asked = len(receiver.take())
    for when, seen in times.items():
        check(len(seen["waits"]) == 20 and max(seen["waits"]) <= LIMIT, f"lock held while {when}: recording and sending let themselves wait at most {max(seen['waits'])} ms in {len(seen['waits'])} runs", seen)
        # A busy machine only adds to this, and each run is the same: a longer limit would show in all of them.
        check(min(seen["took"]) <= CAP * 1000, f"and took {min(seen['took'])} to {max(seen['took'])} ms in all", seen)
    check(asked == 20 and not any(times["recording"]["paused"] + times["sending"]["paused"]) and not any(times["recording"]["waits"]), f"recording does not wait: {asked} requests, and no pause where the observation was given up", times)
    busy = subprocess.Popen(["node", str(work / "busy.mjs"), str(STATE / "lock")])
    slow, held = [], []
    for _ in range(20):
        r = watched(act)
        slow.append(r.seconds - fastest)
        held.append(r.waits)
        if not same(r):
            check(False, "a busy lock changes neither output nor exit code", r.stderr)
        s = state()
        s.pop("today", None)
        (STATE / "new").write_text(json.dumps(s))
        (STATE / "new").chmod(0o600)
        (STATE / "new").rename(STATE / "state.json")
    busy.kill()
    busy.wait()
    (STATE / "lock").unlink(missing_ok=True)
    print(f"      {len(receiver.take())} of 20 commands got to send; the slowest took {max(slow):.2f} s more than the fastest without counts, and let itself wait {max(held):.0f} ms")
    check(0 < max(held) <= LIMIT, "20 whole commands with another process on the lock: none lets itself wait beyond the limit", held)
    receiver.mode = 204
    off()

    section("Deleting by code while counts are on")
    turn_on()
    user.run(act, endpoint)
    receiver.take()
    secret, given = state()["secret"], "a" * 64
    receiver.delete_mode = 503
    r = user.run(["devbox", "analytics", "delete", "--code", given], endpoint)
    sent = receiver.take()
    kept = lambda: [c["secret"] for c in json.loads((STATE / "deleting.json").read_text())]
    check(r.returncode == 1 and [f.name for f in STATE.iterdir()] == ["deleting.json"] and kept() == [secret, given] and all(c.encode() in r.stdout for c in (secret, given)),
          "it turns counts off, prints both codes and keeps both after a 503", r.stdout + r.stderr)
    check([(s["path"], json.loads(s["body"])["secret"]) for s in sent] == [("/v1/delete", secret), ("/v1/delete", given)], "and asked for both", sent)
    user.run(act, endpoint)
    check(not receiver.take(), "nothing is counted or sent meanwhile")
    receiver.delete_mode = None
    r = user.run(["devbox", "analytics", "delete"], endpoint)
    check(r.returncode == 0 and len(receiver.take()) == 2 and not STATE.exists(), "a repeat after the receiver is back finishes it", r.stderr)

    section("The time that disable, delete, reset and enable take here")
    # What the program needs to start is not theirs: `status` does nothing else.
    starting = min(user.run(["devbox", "analytics", "status"], endpoint).seconds for _ in range(5))
    print(f"      status takes {starting:.2f} s")
    turn_on()
    user.run(act, endpoint)
    receiver.take()
    receiver.delete_delay = 2.4
    r = user.run(["devbox", "analytics", "delete"], endpoint)
    receiver.delete_delay = 0
    check(r.returncode == 0 and len(receiver.take()) == 1 and not STATE.exists() and r.seconds - starting - 2.4 <= 2, f"delete waits for a 204 that takes 2.4 s and exits 0 after {r.seconds:.2f} s", r.stderr)
    for what, code, says in (("disable", 0, b""), ("reset", 1, b"nothing changed"), ("delete", 1, b"usage counts are off, but")):
        turn_on()
        user.run(act, endpoint)
        receiver.take()
        before = state()
        (STATE / "lock").write_text("another process")
        r = user.run(["devbox", "analytics", what], endpoint)
        check(r.returncode == code and says in r.stderr and not receiver.take() and r.seconds - starting <= 2.1, f"{what} behind a lock that is not let go exits {code} after {r.seconds:.2f} s", r.stdout + r.stderr)
        if what == "reset":
            check(state() == before, "and the identifier is the last one", state())
        else:
            (STATE / "lock").unlink(missing_ok=True)
            user.run(act, endpoint)
            check(not receiver.take() and user.run(["devbox", "analytics", "status"], endpoint).stdout.startswith(b"usage counts: off"), "and counts are off, also once the lock is free")
        (STATE / "lock").unlink(missing_ok=True)
        off()
    turn_on()
    (STATE / "state.json").write_text("{}")
    (STATE / "lock").write_text("another process")
    begun = time.monotonic()
    got, screen = user.terminal(enable, code_on, endpoint)
    took = time.monotonic() - begun
    check(got == 1 and "so they stay off" in screen and json.loads((STATE / "state.json").read_text()) == {} and took - starting <= 2.5, f"enable behind it exits 1 after {took:.2f} s, and counts stay off", screen[-300:])
    off()

    section("A 410 while another process has the lock")
    turn_on()
    receiver.mode, receiver.late = 410, threading.Event()
    sending = subprocess.Popen(["pylot", *act], cwd=user.dir / "project", env={**user.env, **endpoint}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until = time.monotonic() + 20
    while not receiver.seen and time.monotonic() < until:
        time.sleep(0.005)
    (STATE / "lock").write_text("another process")
    receiver.late.set()
    sending.wait(20)
    receiver.mode, receiver.late = 204, None
    check(len(receiver.take()) == 1 and (STATE / "state.json").exists(), "the choice could not be removed")
    (STATE / "lock").unlink()
    forgotten = state()
    forgotten.pop("today", None)
    (STATE / "state.json").write_text(json.dumps(forgotten))
    for command in (act, ["mcp"]):
        user.run(command, endpoint, stdin=mcp_in if command == ["mcp"] else None)
    r = user.run(["devbox", "analytics", "status"], endpoint)
    check(not receiver.take() and b"off (the receiver said that this identifier was deleted)" in r.stdout, "and still no process sends under that identifier once the lock is free", r.stdout)
    off()
    check(not STATE.exists(), "disable removes what was left")

    section("A deletion that fails while a 410 is on its way")
    turn_on()
    secret = state()["secret"]
    receiver.mode, receiver.delete_mode, receiver.late = 410, 503, threading.Event()
    sending = subprocess.Popen(["pylot", *act], cwd=user.dir / "project", env={**user.env, **endpoint}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until = time.monotonic() + 20
    while not receiver.seen and time.monotonic() < until:
        time.sleep(0.005)
    from_process = subprocess.run(["node", "--input-type=module", "-e", """
const { accountCounts } = await import(process.argv[1]);
const r = await accountCounts(process.env).delete(() => {});
console.log(JSON.stringify(r));""", str(new / "lib/node_modules/pylot-cli/dist/analytics.js")], env={**user.env, **endpoint}, capture_output=True, text=True)
    was = kept()
    in_time = sending.poll() is None
    receiver.late.set()
    sending.wait(20)
    check(in_time and json.loads(from_process.stdout)["status"] == 503 and was == [secret] and kept() == [secret], "the late 410 leaves the code that waits for its deletion", f"in time {in_time}, {from_process}, {was}")
    receiver.mode, receiver.delete_mode, receiver.late = 204, None, None
    receiver.take()
    off()
    turn_on()
    receiver.mode = 410
    user.run(act, endpoint)
    receiver.mode = 204
    check(len(receiver.take()) == 1 and not STATE.exists(), "a 410 for the identifier in use turns counts off")
    turn_on()
    user.run(act, endpoint)
    receiver.take()

    section("A receiver that does not answer")
    # Each run must change the day to have something to send, so the day is taken back first.
    def forget_today():
        s = state()
        s.pop("today", None)
        (STATE / "state.json").write_text(json.dumps(s))

    for what, mode in (("hangs", "hang"), ("fails", 500), ("redirects", 307), ("is closed", 503)):
        receiver.mode = mode
        forget_today()
        r = watched(act)
        check(len(receiver.take()) == 1 and same(r), f"a receiver that {what} changes neither output nor exit code", r.stderr)
        if mode == "hang":
            check(r.expired == 1 and 0 < r.waits <= LIMIT, "and the command gives up on it itself, within the 1.5 s limit", f"{r.waits:.0f} ms, {r.expired} ran out")
            print(f"      it let itself wait {r.waits:.0f} ms; {r.seconds:.2f} s against {fastest:.2f} s without")
    receiver.mode = 204
    receiver.stop()
    forget_today()
    r = watched(act)
    check(same(r) and r.expired == 0, "an unreachable receiver changes nothing either, and is not waited for", f"{r.seconds:.2f} s: {r.stderr}")
    receiver.start(receiver.port)
    user.run(act, endpoint)
    check(receiver.take() == [], "what could not be sent is not sent again later")

    section("Reset, disable, delete")
    first = state()["secret"]
    r = user.run(["devbox", "analytics", "reset"], endpoint)
    second = state()["secret"]
    forget_today()
    user.run(act, endpoint)
    sent = receiver.take()
    body = json.loads(sent[0]["body"])
    check(r.returncode == 0 and first.encode() in r.stdout and first != second and body["start"] == "reset" and body["id"] in user.run(["devbox", "analytics", "status"], endpoint).stdout.decode(),
          "reset changes the identifier and prints the last code", sent)
    r = user.run(["devbox", "analytics", "disable"], endpoint)
    check(r.returncode == 0 and not STATE.exists() and second.encode() in r.stdout and first.encode() in r.stdout, "disable removes every file at once and prints every code", r.stdout)
    check(not receiver.take(), "disable sends nothing")
    for command in (act, ["devbox", "analytics", "preview"]):
        silent(user, command, "after disable: pylot " + " ".join(command))
    r = user.run(["devbox", "analytics", "delete", "--code", second], endpoint)
    sent = receiver.take()
    check(r.returncode == 0 and [(s["path"], s["body"]) for s in sent] == [("/v1/delete", json.dumps({"secret": second}, separators=(",", ":")).encode())] and not STATE.exists(),
          "delete --code with nothing on this machine sends that secret and no more", sent)
    turn_on()
    user.run(act, endpoint)
    receiver.take()
    secret = state()["secret"]
    receiver.mode = 503
    r = user.run(["devbox", "analytics", "delete"], endpoint)
    check(r.returncode == 1 and secret.encode() in r.stdout and [f.name for f in STATE.iterdir()] == ["deleting.json"], "an unconfirmed delete turns counts off and keeps only the code", r.stderr)
    receiver.take()
    user.run(act, endpoint)
    check(not receiver.take(), "nothing is counted or sent meanwhile")
    receiver.mode = 204
    r = user.run(["devbox", "analytics", "delete"], endpoint)
    sent = receiver.take()
    check(r.returncode == 0 and [s["path"] for s in sent] == ["/v1/delete"] and json.loads(sent[0]["body"]) == {"secret": secret} and not STATE.exists(),
          "a second delete finishes it and leaves no file", sent)

    shutil.rmtree(work, ignore_errors=True)
    print(f"\n{len(failures)} failed" if failures else "\nall passed")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
