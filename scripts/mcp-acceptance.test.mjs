import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { REQUIRED_TOOLS, UsageError, parseArgs, runAcceptance, sdkConnect } from './mcp-acceptance.mjs';

const SECRET = 'sentinel-secret-7f3a';

const root = join(import.meta.dirname, '..');

/** A pylot-shaped server in memory, with a clock that only moves when a wait "blocks". */
function fake(over = {}) {
  const f = {
    t: 1_000_000,
    cap: 5,
    calls: [],
    boxes: [{ devbox: 'other-1', label: 'someone-elses', state: 'ready' }],
    execEnd: 0,
    downResults: [],
    ...over,
  };
  f.clock = { now: () => f.t, sleep: async (ms) => void (f.t += ms) };
  const result = (s, isError = false) => ({ isError, structuredContent: s });
  f.handle = async (name, a, opts = {}) => {
    f.calls.push({ name, args: a, signal: opts.signal });
    if (f.hang?.includes(name) && (name !== 'wait' || a.target !== 'ready' || f.hangReady)) {
      f.hung = (f.hung ?? 0) + 1;
      // never resolves until the caller's signal aborts it
      return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => (f.aborted = (f.aborted ?? 0) + 1, reject(opts.signal.reason)), { once: true }));
    }
    if (f.leak && name === name && f.leak === name) throw new Error(`server said ${SECRET}`);
    switch (name) {
      case 'ls':
        return result({ devboxes: f.boxes.filter((b) => b.state !== 'terminated' && (b.visibleAt ?? 0) <= f.t) });
      case 'up':
        if (f.lateUp) {
          // The server keeps creating the box after the caller gave up; it becomes visible only later.
          f.boxes.push({ devbox: 'owned-1', label: a.label, state: 'ready', visibleAt: f.t + f.lateUp.visibleAfterMs });
          for (const extra of f.lateUp.others ?? []) f.boxes.push({ ...extra, label: extra.label ?? a.label, visibleAt: f.t + f.lateUp.visibleAfterMs });
          return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(opts.signal.reason), { once: true }));
        }
        f.boxes.push({ devbox: 'owned-1', label: a.label, state: 'ready' });
        if (f.upThrows) throw new Error('connection lost');
        return result({ devbox: 'owned-1', status: 'booting', exit: 0 });
      case 'status':
        return result({ status: f.boxes.find((b) => b.devbox === a.devbox)?.state ?? 'terminated' });
      case 'exec':
        f.execEnd = f.t + Number(a.argv[1]) * 1000;
        return result({ devbox: a.devbox, exec: 'exec-1', status: 'running', exit: 0 });
      case 'wait': {
        if (a.target === 'ready') return result({ status: 'ready', exit: 0, ...diag(0, f.cap, 'ready') });
        if (f.execFails) return result({ status: 'failed', exit: 1, ...diag(0, f.cap, 'exec_ended') });
        const remaining = f.execEnd - f.t;
        if (remaining <= f.cap * 1000) {
          f.t += remaining;
          return result({ status: 'done', exit: 0, command_exit: 0, ...diag(remaining, f.cap, 'exec_ended') });
        }
        f.t += f.cap * 1000;
        return result({ status: 'running', exit: 5, next_poll_after_s: 0, ...diag(f.wrongElapsed ? 100 : f.cap * 1000, f.cap, 'cap_reached') });
      }
      case 'down': {
        const scripted = f.downResults.shift();
        const verified = scripted ?? !f.downNever;
        if (verified) f.boxes.find((b) => b.devbox === a.devbox).state = 'terminated';
        return result({ status: verified ? 'terminated' : 'terminating', exit: verified ? 0 : 5, verified });
      }
      default:
        throw new Error(`unexpected tool ${name}`);
    }
  };
  const diag = (elapsed, budget, reason) => (f.omitDiag ? {} : { wait_elapsed_ms: elapsed, wait_budget_s: budget, wait_return: reason });
  f.deps = (extra = {}) => ({
    clock: f.clock,
    label: 'acceptance-test',
    connect: async () => {
      f.connected = true;
      return { serverInfo: { name: f.serverName ?? 'pylot' }, tools: (f.tools ?? REQUIRED_TOOLS).map((name) => ({ name })), call: (n, a, o) => f.handle(n, a, o), close: async () => void (f.closed = true) };
    },
    ...extra,
  });
  return f;
}
const bounded = { timeout: 8000 };
const live = { live: true, recipe: 'web', region: 'west', harness: 'codex', downAttempts: 3 };
const names = (f) => f.calls.map((c) => c.name);
const downs = (f) => f.calls.filter((c) => c.name === 'down').map((c) => c.args.devbox);

test('default: connection only, no tool call, and the report says no client UI was exercised', async () => {
  const f = fake();
  const r = await runAcceptance({}, f.deps());
  assert.equal(r.ok, true, r.failures.join('; '));
  assert.equal(r.mode, 'connection');
  assert.equal(r.tool_calls.total, 0);
  assert.deepEqual(f.calls, []);
  assert.equal(r.acceptance.client_ui_exercised, false);
  assert.equal(r.acceptance.kind, 'direct-protocol');
  assert.equal(f.closed, true);
});

test('connection: a missing tool or a server that is not pylot fails', async () => {
  const a = await runAcceptance({}, fake({ tools: ['up', 'wait'] }).deps());
  assert.equal(a.ok, false);
  assert.match(a.failures.join(), /does not serve the exec tool/);
  const b = await runAcceptance({}, fake({ serverName: 'other' }).deps());
  assert.match(b.failures.join(), /identify itself as pylot/);
  const f = fake({ tools: ['up'] });
  await runAcceptance(live, f.deps());
  assert.deepEqual(f.calls, [], 'a live run on a server missing tools boots nothing');
});

test('live needs recipe, region and harness before anything connects', async () => {
  const f = fake();
  await assert.rejects(runAcceptance({ live: true, recipe: 'web' }, f.deps()), UsageError);
  await assert.rejects(runAcceptance({ ...live, harness: 'opencode' }, f.deps()), /harness must be/);
  await assert.rejects(runAcceptance({ ...live, downAttempts: 0 }, f.deps()), /at least 1/);
  assert.equal(f.connected, undefined);
});

test('live: a sleep past the cap continues across capped waits, then terminates only its own devbox', async () => {
  const f = fake();
  const r = await runAcceptance({ ...live, sleepS: 12, requireContinuation: true }, f.deps());
  assert.equal(r.ok, true, r.failures.join('; '));
  assert.deepEqual(r.waits.filter((w) => w.target === 'exec').map((w) => w.wait_return), ['cap_reached', 'cap_reached', 'exec_ended']);
  assert.equal(r.continuation.cap_reached_waits, 2);
  const capped = r.waits.find((w) => w.wait_return === 'cap_reached');
  assert.deepEqual([capped.wait_elapsed_ms, capped.wait_budget_s, capped.next_poll_after_s, capped.exit], [5000, 5, 0, 5]);
  assert.equal(capped.observed_ms, 5000, 'observed on the injected clock');
  assert.deepEqual(f.calls.find((c) => c.name === 'up').args, { recipe: 'web', harness: 'codex', region: 'west', label: 'acceptance-test' });
  assert.deepEqual(downs(f), ['owned-1']);
  assert.deepEqual(r.cleanup, { attempted: true, attempts: 1, verified: true });
  assert.equal(r.preexisting.count, 1);
  assert.deepEqual(r.preexisting.missing, []);
  assert.equal(f.boxes.find((b) => b.devbox === 'other-1').state, 'ready');
  assert.deepEqual(r.owned, { devbox: 'owned-1', label: 'acceptance-test' });
});

test('live: --require-continuation fails a sleep that never reached the cap', async () => {
  const f = fake();
  const r = await runAcceptance({ ...live, sleepS: 2, requireContinuation: true }, f.deps());
  assert.equal(r.ok, false);
  assert.match(r.failures.join(), /no wait reached the host cap/);
  assert.deepEqual(downs(f), ['owned-1']);
});

test('negative control: wait results without the diagnostics, or with a wrong elapsed time, fail the run', async () => {
  const missing = await runAcceptance({ ...live, sleepS: 12 }, fake({ omitDiag: true }).deps());
  assert.equal(missing.ok, false);
  assert.match(missing.failures.join(), /lacks wait_elapsed_ms/);
  const wrong = await runAcceptance({ ...live, sleepS: 12, slackMs: 500 }, fake({ wrongElapsed: true }).deps());
  assert.equal(wrong.ok, false);
  assert.match(wrong.failures.join(), /cap_reached after 100 ms but the budget is 5000 ms/);
});

test('a failure mid-run still terminates the booted devbox, and the run fails', async () => {
  const f = fake({ execFails: true });
  const r = await runAcceptance({ ...live, sleepS: 12 }, f.deps());
  assert.equal(r.ok, false);
  assert.match(r.failures.join(), /did not finish cleanly/);
  assert.deepEqual(downs(f), ['owned-1']);
  assert.equal(r.cleanup.verified, true);
});

test('a cancelled run terminates its devbox', async () => {
  const f = fake();
  const stop = new AbortController();
  stop.abort();
  const r = await runAcceptance(live, f.deps({ signal: stop.signal }));
  assert.equal(r.ok, false);
  assert.deepEqual(downs(f), ['owned-1']);
});

test('cleanup retries a bounded number of times against the exact owned id, then fails the run if unverified', async () => {
  const f = fake({ downNever: true });
  const r = await runAcceptance({ ...live, downAttempts: 2 }, f.deps());
  assert.equal(r.ok, false);
  assert.deepEqual(downs(f), ['owned-1', 'owned-1']);
  assert.equal(r.cleanup.attempts, 2);
  assert.equal(r.cleanup.verified, false);
  assert.match(r.failures.join(), /cleanup of the booted devbox was not verified/);
  assert.equal(f.boxes.find((b) => b.devbox === 'other-1').state, 'ready');
  assert.equal(r.owned.devbox, 'owned-1');
});

test('cleanup succeeds on a later attempt', async () => {
  const f = fake({ downResults: [false, true] });
  const r = await runAcceptance(live, f.deps());
  assert.equal(r.ok, true, r.failures.join('; '));
  assert.equal(r.cleanup.attempts, 2);
});

test('an up that failed after creating the box is found by this run\'s label and terminated, nothing else', async () => {
  const f = fake({ upThrows: true });
  const r = await runAcceptance(live, f.deps());
  assert.equal(r.ok, false);
  assert.match(r.failures.join(), /up did not return a devbox/);
  assert.deepEqual(downs(f), ['owned-1']);
  assert.equal(r.owned.devbox, 'owned-1');
  assert.equal(r.cleanup.verified, true);
  assert.equal(f.boxes.find((b) => b.devbox === 'other-1').state, 'ready');
});

test('a pre-existing devbox is never a cleanup target, even when it is the only box listed', async () => {
  const f = fake({ upThrows: true, boxes: [{ devbox: 'other-1', label: 'acceptance-test', state: 'ready' }] });
  f.handle = ((inner) => async (n, a) => (n === 'up' ? (f.calls.push({ name: n, args: a }), Promise.reject(new Error('lost'))) : inner(n, a)))(f.handle);
  const r = await runAcceptance(live, f.deps());
  assert.deepEqual(downs(f), []);
  assert.equal(r.ok, false);
});

test('an up that timed out before its box was visible is found by bounded repeated discovery, then terminated and verified', bounded, async () => {
  const f = fake({ lateUp: { visibleAfterMs: 5000 } });
  const r = await runAcceptance({ ...live, callTimeoutS: 0.05, cleanupTimeoutS: 120 }, f.deps());
  assert.match(r.failures.join(), /up did not return a devbox/);
  assert.deepEqual(names(f).slice(0, 3), ['ls', 'up', 'ls']);
  assert.ok(names(f).filter((n) => n === 'ls').length >= 3, 'discovery repeated');
  assert.equal(r.owned.devbox, 'owned-1');
  assert.deepEqual(downs(f), ['owned-1']);
  assert.deepEqual([r.cleanup.attempted, r.cleanup.verified], [true, true]);
  assert.equal(f.boxes.find((b) => b.devbox === 'other-1').state, 'ready');
});

test('discovery adopts only the exact unique label and never a pre-existing id or another label', bounded, async () => {
  const f = fake({ lateUp: { visibleAfterMs: 3000, others: [{ devbox: 'stranger-2', label: 'someone-elses', state: 'ready' }] } });
  f.boxes.push({ devbox: 'old-3', label: 'acceptance-test', state: 'ready' });
  const r = await runAcceptance({ ...live, callTimeoutS: 0.05, cleanupTimeoutS: 120 }, f.deps());
  assert.deepEqual(downs(f), ['owned-1']);
  assert.equal(r.cleanup.verified, true);
  for (const id of ['other-1', 'stranger-2', 'old-3']) assert.equal(f.boxes.find((b) => b.devbox === id).state, 'ready', id);
});

test('exhausted discovery fails with unresolved cleanup custody, never implying a clean run, and downs nothing', bounded, async () => {
  const f = fake({ lateUp: { visibleAfterMs: 10 ** 9 } });
  const r = await runAcceptance({ ...live, callTimeoutS: 0.05, cleanupTimeoutS: 120 }, f.deps());
  assert.equal(r.ok, false);
  assert.deepEqual(downs(f), []);
  assert.deepEqual([r.cleanup.attempted, r.cleanup.verified], [false, false]);
  assert.match(r.failures.join(), /cleanup custody unresolved: up was dispatched but no devbox with this run's label was found.*may still appear/);
  const lsAfterUp = names(f).slice(names(f).indexOf('up') + 1).filter((n) => n === 'ls').length;
  assert.ok(lsAfterUp >= 2 && lsAfterUp <= 8, `bounded discovery (${lsAfterUp} ls)`);
});

test('no discovery budget is spent when up was never dispatched', bounded, async () => {
  const f = fake({ hang: ['ls'] });
  const r = await runAcceptance({ ...live, callTimeoutS: 0.05, cleanupTimeoutS: 5, cleanupCallTimeoutS: 0.05 }, f.deps());
  assert.equal(r.ok, false);
  assert.equal(names(f).includes('up'), false);
  assert.ok(names(f).filter((n) => n === 'ls').length <= 2, 'at most the run call and one cleanup check');
  assert.doesNotMatch(r.failures.join(), /custody unresolved/);
});

test('parseArgs reads the documented options', () => {
  assert.deepEqual(parseArgs(['--live', '--recipe', 'web', '--region', 'west', '--harness', 'claude', '--sleep-s', '300', '--require-continuation', '--command', '/x/pylot', '--arg', 'mcp']), {
    live: true, recipe: 'web', region: 'west', harness: 'claude', sleepS: 300, requireContinuation: true, command: '/x/pylot', args: ['mcp'],
  });
  assert.throws(() => parseArgs(['--nope']), UsageError);
  assert.throws(() => parseArgs(['--recipe']), /needs a value/);
});

const built = existsSync(join(root, 'packages/cli/dist/bin.js'));
test('the script against the built server: default run is connection-only; --live without parameters is a usage error', { skip: built ? false : 'run npm run build first' }, () => {
  const run = (args) => spawnSync(process.execPath, [join(root, 'scripts/mcp-acceptance.mjs'), ...args], { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const connection = run([]);
  assert.equal(connection.status, 0, connection.stderr);
  const report = JSON.parse(connection.stdout);
  assert.deepEqual([report.mode, report.ok, report.tool_calls.total], ['connection', true, 0]);
  assert.ok(REQUIRED_TOOLS.every((t) => report.tools.includes(t)));
  assert.equal(run(['--live']).status, 2);
});



test('a wait that never answers is aborted at the run deadline, then the owned devbox is terminated with a fresh signal', bounded, async () => {
  const f = fake({ hang: ['wait'] });
  const t0 = Date.now();
  const r = await runAcceptance({ ...live, runTimeoutS: 0.3, cleanupTimeoutS: 5 }, f.deps());
  assert.ok(Date.now() - t0 < 4000, 'returned promptly');
  assert.equal(r.ok, false);
  assert.match(r.failures.join(), /run failed: timeout/);
  assert.equal(f.aborted, 1, 'the in-flight wait was aborted');
  assert.deepEqual(downs(f), ['owned-1']);
  const down = f.calls.find((c) => c.name === 'down');
  assert.equal(down.signal.aborted, false, 'cleanup does not inherit the aborted run signal');
  assert.equal(r.cleanup.verified, true);
});

test('cancelling the run (SIGINT) aborts the in-flight wait and terminates only the owned devbox promptly', bounded, async () => {
  const f = fake({ hang: ['wait'] });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 150);
  const t0 = Date.now();
  const r = await runAcceptance({ ...live, runTimeoutS: 600 }, f.deps({ signal: stop.signal }));
  assert.ok(Date.now() - t0 < 4000);
  assert.match(r.failures.join(), /run failed: cancelled/);
  assert.deepEqual(downs(f), ['owned-1']);
  assert.equal(r.cleanup.verified, true);
  assert.equal(f.boxes.find((b) => b.devbox === 'other-1').state, 'ready');
});

test('the ready wait is capped by the remaining ready budget, not the host cap', async () => {
  const f = fake();
  await runAcceptance({ ...live, readyTimeoutS: 90 }, f.deps());
  const ready = f.calls.find((c) => c.name === 'wait' && c.args.target === 'ready');
  assert.ok(ready.args.timeout_s > 0 && ready.args.timeout_s <= 90, `timeout_s ${ready.args.timeout_s}`);
});

test('a call that outlives its own call timeout is aborted even with run time left', bounded, async () => {
  const f = fake({ hang: ['exec'] });
  const r = await runAcceptance({ ...live, callTimeoutS: 0.2, runTimeoutS: 600 }, f.deps());
  assert.match(r.failures.join(), /run failed: timeout/);
  assert.deepEqual(downs(f), ['owned-1']);
});

test('cleanup is bounded: stalled down, status and ls calls are aborted and the run fails within the cleanup budget', bounded, async () => {
  const f = fake({ hang: ['down', 'status'], hangReady: false });
  const t0 = Date.now();
  const r = await runAcceptance({ ...live, downAttempts: 5, cleanupCallTimeoutS: 0.1, cleanupTimeoutS: 0.5, sleepS: 1 }, f.deps());
  assert.ok(Date.now() - t0 < 5000, 'bounded');
  assert.equal(r.ok, false);
  assert.equal(r.cleanup.verified, false);
  assert.ok(r.cleanup.attempts >= 1 && r.cleanup.attempts <= 5);
  assert.deepEqual([...new Set(downs(f))], ['owned-1']);
  assert.ok(f.aborted >= 1);
  assert.match(r.failures.join(), /cleanup of the booted devbox was not verified/);
});

test('raw server error text never reaches the report', async () => {
  for (const tool of ['wait', 'exec']) {
    const f = fake({ leak: tool });
    const r = await runAcceptance(live, f.deps());
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes(SECRET), tool);
    assert.match(r.failures.join(), /run failed: call-failed/);
  }
});

/** A stdio server that initializes, then misbehaves on tools/list. */
function childServer(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'acc-child-'));
  const file = join(dir, 'server.mjs');
  writeFileSync(file, `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
setInterval(() => {}, 1000);
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'pylot', version: '1.0.0' } } });
  if (m.method === 'tools/list' && ${JSON.stringify(mode)} === 'error') send({ id: m.id, error: { code: -32603, message: 'list failed ${SECRET}' } });
});
`);
  return { file, pid: () => Number(readFileSync(join(dir, 'pid'), 'utf8')) };
}
async function dead(pid) {
  for (let i = 0; i < 80; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await sleep(100);
  }
  return false;
}

for (const mode of ['error', 'hang']) {
  test(`sdkConnect: a tools/list ${mode === 'error' ? 'error' : 'that never answers'} after initialize rejects safely and the child exits`, { timeout: 20000 }, async () => {
    const c = childServer(mode);
    const err = await sdkConnect({ command: process.execPath, args: [c.file], clientName: 'acc', clientVersion: '0', timeoutMs: 600 }).then(() => null, (e) => e);
    assert.ok(err, 'rejected');
    assert.ok(!String(err.message).includes(SECRET));
    assert.match(err.category, mode === 'error' ? /protocol-error/ : /timeout/);
    assert.equal(await dead(c.pid()), true, 'child is gone');
  });
}

test('sdkConnect: a cancelled connect closes the child', { timeout: 20000 }, async () => {
  const c = childServer('hang');
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  const err = await sdkConnect({ command: process.execPath, args: [c.file], clientName: 'acc', clientVersion: '0', timeoutMs: 15000, signal: stop.signal }).then(() => null, (e) => e);
  assert.equal(err?.category, 'cancelled');
  assert.equal(await dead(c.pid()), true);
});
