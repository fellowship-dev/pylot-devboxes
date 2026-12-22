#!/usr/bin/env node
// Acceptance for the pylot MCP server over the real protocol, with no client UI.
//
//   node scripts/mcp-acceptance.mjs [--command <exe> [--arg <a>]...] [--client-name <n>] [--report <file>]
//       Connection only (the default): start the server, initialize, list tools. Makes NO tools/call.
//
//   node scripts/mcp-acceptance.mjs --live --recipe <name> --region <profile> --harness <claude|codex>
//       [--sleep-s <n>] [--require-continuation] [--ready-timeout-s <n>] [--down-attempts <n>]
//       Live: boots one devbox through the tools, runs `sleep <n>` in it with exec and waits on it until it
//       ends, then terminates exactly that devbox. Costs money and needs AWS credentials in the environment.
//       Set --sleep-s above the host's wait cap (default Claude Code 1500 s, Codex 250 s, other 50 s,
//       PYLOT_MCP_WAIT_MAX_S overrides) and pass --require-continuation to prove a capped wait returns
//       `running` and that the next wait continues. The caps follow the client name the script announces
//       (--client-name codex-mcp-client / claude-code), which only imitates that host.
//
// The default server is the workspace build (packages/cli/dist/bin.js mcp) under this Node; pass --command
// and --arg to run an installed pylot or the exact registration of a client. This proves the server's
// protocol behaviour. It does NOT prove a client's UI, approvals, restart or configuration loading: the
// report says so (acceptance.client_ui_exercised is always false).
//
// Time: the run has an absolute deadline (--run-timeout-s) and every call its own (--call-timeout-s); both, and
// Ctrl-C, abort the request in flight. Cleanup then runs on a FRESH budget (--cleanup-timeout-s overall,
// --cleanup-call-timeout-s per call), so a hung call cannot delay or prevent it and a hung cleanup cannot run forever.
//
// Cleanup: the devbox the run booted is tracked by id, found by its unique label if `up` returned no id.
// Only that id is ever passed to `down`, in a finally block, retried a bounded number of times, and
// verified. Cleanup that cannot be verified fails the run. Devboxes that existed before are never touched.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REQUIRED_TOOLS = ['up', 'wait', 'exec', 'down', 'status', 'ls'];
const HARNESSES = ['claude', 'codex'];

export class UsageError extends Error {}

/** A failure reduced to a category: server and SDK error text is untrusted and never goes into the report. */
export class SafeError extends Error {
  constructor(category) {
    super(category);
    this.category = category;
  }
}

/**
 * An abort signal that fires after ms with a TimeoutError. Unlike AbortSignal.timeout it keeps the event loop
 * alive (a pending request must not let the process exit unnoticed); clear() releases it.
 */
export function deadline(ms) {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms);
  return { signal: c.signal, clear: () => clearTimeout(timer) };
}

/** Why a request or connection step failed, as one of a few fixed words. */
export function categoryOf(err, signal) {
  if (err instanceof SafeError) return err.category;
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled';
  if (typeof err?.code === 'number') return err.code === -32001 ? 'timeout' : err.code === -32000 ? 'connection-closed' : 'protocol-error';
  if (typeof err?.code === 'string' && /^E[A-Z]+$/.test(err.code)) return 'spawn-failed';
  return 'call-failed';
}

export function checkOptions(o) {
  if (!o.live) return;
  const missing = ['recipe', 'region', 'harness'].filter((k) => !o[k]);
  if (missing.length) throw new UsageError(`--live needs ${missing.map((m) => `--${m}`).join(', ')}`);
  if (!HARNESSES.includes(o.harness)) throw new UsageError(`--harness must be one of ${HARNESSES.join(', ')}`);
  for (const k of ['sleepS', 'readyTimeoutS', 'downAttempts']) if (!(o[k] >= 0) || !Number.isFinite(o[k])) throw new UsageError(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a non-negative number`);
  for (const k of ['runTimeoutS', 'callTimeoutS', 'cleanupTimeoutS', 'cleanupCallTimeoutS']) if (o[k] !== undefined && !(o[k] > 0 && Number.isFinite(o[k]))) throw new UsageError(`--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a positive number`);
  if (o.downAttempts < 1) throw new UsageError('--down-attempts must be at least 1');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.region)) throw new UsageError('--region must be a profile name');
}

const DEFAULTS = { live: false, sleepS: 5, readyTimeoutS: 900, downAttempts: 3, requireContinuation: false, slackMs: 5000, maxWaits: 500, callTimeoutS: 2400, cleanupTimeoutS: 180, cleanupCallTimeoutS: 60, connectTimeoutS: 30, discoveryAttempts: 6, clientName: 'pylot-mcp-acceptance', clientVersion: '0' };

/**
 * deps.connect({ clientName, clientVersion, signal }) -> { serverInfo, tools: [{name}], call(name, args, { signal }) -> { isError, structuredContent }, close() }
 * deps.signal cancels the run (Ctrl-C).
 * deps.clock -> { now(): ms, sleep(ms): Promise }
 */
export async function runAcceptance(options, deps) {
  const o = { ...DEFAULTS, ...options };
  checkOptions(o);
  const clock = deps.clock ?? { now: () => Date.now(), sleep: (ms) => sleep(ms) };
  const label = deps.label ?? `acceptance-${randomBytes(4).toString('hex')}`;
  const report = {
    schema: 1,
    mode: o.live ? 'live' : 'connection',
    acceptance: { kind: 'direct-protocol', client_ui_exercised: false, client_info: { name: o.clientName, version: o.clientVersion } },
    ok: false,
    failures: [],
    tools: [],
    tool_calls: { total: 0, by_name: {} },
    waits: [],
    continuation: { required: o.requireContinuation, cap_reached_waits: 0 },
    owned: { devbox: null, label: o.live ? label : null },
    cleanup: { attempted: false, attempts: 0, verified: null },
    up_dispatched: false,
    preexisting: { count: 0, missing: [] },
  };
  const fail = (m) => report.failures.push(m);
  let session;
  // The run's absolute deadline and Ctrl-C abort whatever is in flight; cleanup never uses this signal.
  const runMs = (o.runTimeoutS ?? o.readyTimeoutS + o.sleepS + 600) * 1000;
  const runDeadline = deadline(runMs);
  const runSignal = AbortSignal.any([runDeadline.signal, ...(deps.signal ? [deps.signal] : [])]);
  const stopped = () => runSignal.aborted;

  /** One tool call under `signal` and its own timeout; failures arrive as SafeError. */
  const callWith = async (name, args, signal, timeoutMs) => {
    report.tool_calls.total++;
    report.tool_calls.by_name[name] = (report.tool_calls.by_name[name] ?? 0) + 1;
    const limit = deadline(timeoutMs);
    const sig = AbortSignal.any([signal, limit.signal]);
    try {
      return await session.call(name, args, { signal: sig });
    } catch (err) {
      throw new SafeError(categoryOf(err, sig));
    } finally {
      limit.clear();
    }
  };
  const call = (name, args) => callWith(name, args, runSignal, o.callTimeoutS * 1000);

  let liveStarted = false;
  try {
    try {
      session = await deps.connect({ clientName: o.clientName, clientVersion: o.clientVersion, signal: runSignal });
    } catch (err) {
      throw new SafeError(categoryOf(err, runSignal));
    }
    report.tools = session.tools.map((t) => t.name).sort();
    if (session.serverInfo?.name !== 'pylot') fail('the server did not identify itself as pylot');
    for (const t of REQUIRED_TOOLS) if (!report.tools.includes(t)) fail(`the server does not serve the ${t} tool`);
    if (!report.failures.length && o.live) {
      liveStarted = true;
      await live(o, report, { call, clock, label, fail, stopped });
    }
  } catch (err) {
    fail(`${session ? 'run' : 'connection'} failed: ${err instanceof SafeError ? err.category : 'unexpected-error'}`);
  } finally {
    if (session && liveStarted) {
      // A fresh budget: the run signal may already be aborted.
      const start = clock.now();
      const budgetMs = o.cleanupTimeoutS * 1000;
      const remaining = () => budgetMs - (clock.now() - start);
      const cleanupCall = (name, args) => {
        if (remaining() <= 0) throw new SafeError('timeout');
        return callWith(name, args, new AbortController().signal, Math.min(o.cleanupCallTimeoutS * 1000, remaining()));
      };
      await cleanup(o, report, { call: cleanupCall, clock, label, fail, remaining });
    }
    if (session) await Promise.race([session.close().catch(() => undefined), sleep(15_000, undefined, { ref: false })]);
    runDeadline.clear();
  }
  return finish(report, o);
}

function finish(report, o) {
  if (report.mode === 'connection' && report.tool_calls.total !== 0) report.failures.push('a connection-only run made tool calls');
  if (o.live && report.cleanup.verified !== true && report.owned.devbox) report.failures.push('cleanup of the booted devbox was not verified');
  delete report.up_dispatched;
  report.ok = report.failures.length === 0;
  return report;
}

const ok = (r) => r && !r.isError && r.structuredContent;

/** The devboxes the server lists as live. */
async function listLive(call) {
  const r = await call('ls', {});
  if (!ok(r) || !Array.isArray(r.structuredContent.devboxes)) throw new Error('ls did not return a list');
  return r.structuredContent.devboxes;
}

async function live(o, report, { call, clock, label, fail, stopped }) {
  const before = await listLive(call);
  report.preexisting.count = before.length;
  report._before = before.map((d) => d.devbox);

  report.up_dispatched = true;
  const up = await call('up', { recipe: o.recipe, harness: o.harness, region: o.region, label }).catch((e) => ({ isError: true, thrown: e }));
  if (ok(up) && typeof up.structuredContent.devbox === 'string') report.owned.devbox = up.structuredContent.devbox;
  else {
    fail('up did not return a devbox');
    return;
  }

  const ready = await waitLoop({ target: 'ready', report, call, clock, o, deadlineMs: clock.now() + o.readyTimeoutS * 1000, stopped });
  if (ready?.status !== 'ready') return fail(`the devbox did not become ready (${ready?.status ?? 'no result'})`);

  const started = await call('exec', { devbox: report.owned.devbox, argv: ['sleep', String(o.sleepS)], timeout_s: Math.ceil(o.sleepS) + 120 });
  const execId = ok(started) ? started.structuredContent.exec : undefined;
  if (typeof execId !== 'string') return fail('exec did not return an exec id');
  const done = await waitLoop({ target: execId, report, call, clock, o, deadlineMs: clock.now() + (o.sleepS + 300) * 1000, stopped });
  if (done?.status !== 'done' || done.exit !== 0 || done.command_exit !== 0) fail(`the sleep command did not finish cleanly (status ${done?.status ?? 'none'}, exit ${done?.exit ?? 'none'}, command_exit ${done?.command_exit ?? 'none'})`);
  if (o.requireContinuation && report.continuation.cap_reached_waits < 1) fail(`no wait reached the host cap with --sleep-s ${o.sleepS}: raise --sleep-s above the cap, or the cap is longer than assumed`);
}

/** Calls wait on a target until it ends, recording and checking each call's diagnostics. */
async function waitLoop({ target, report, call, clock, o, deadlineMs, stopped }) {
  for (let n = 0; n < o.maxWaits; n++) {
    if (stopped()) return undefined;
    if (clock.now() > deadlineMs) return undefined;
    const t0 = clock.now();
    // Never block past this phase's own deadline, whatever the host cap is.
    const timeout_s = Math.max(1, Math.ceil((deadlineMs - t0) / 1000));
    const r = await call('wait', { devbox: report.owned.devbox, target, timeout_s });
    const observed = clock.now() - t0;
    const s = r?.structuredContent;
    if (!s) {
      report.failures.push('wait returned no structured content');
      return undefined;
    }
    const entry = { target: target === 'ready' ? 'ready' : 'exec', status: s.status, exit: s.exit, wait_elapsed_ms: s.wait_elapsed_ms, wait_budget_s: s.wait_budget_s, wait_return: s.wait_return, next_poll_after_s: s.next_poll_after_s, observed_ms: observed };
    report.waits.push(entry);
    checkWait(entry, o, (m) => report.failures.push(m));
    if (entry.wait_return === 'cap_reached') report.continuation.cap_reached_waits++;
    if (s.status !== 'running' && s.status !== 'booting' && s.status !== 'queued') return s;
  }
  report.failures.push(`wait did not finish within ${o.maxWaits} calls`);
  return undefined;
}

/** What one wait result must say about itself. */
export function checkWait(w, o, fail) {
  const at = `wait #${w.target}`;
  if (typeof w.wait_elapsed_ms !== 'number' || typeof w.wait_budget_s !== 'number' || typeof w.wait_return !== 'string') return fail(`${at}: the result lacks wait_elapsed_ms, wait_budget_s or wait_return`);
  if (w.wait_return === 'cap_reached' || w.wait_return === 'timeout_reached') {
    if (w.exit !== 5 || w.next_poll_after_s !== 0) fail(`${at}: a ${w.wait_return} wait must return exit 5 and next_poll_after_s 0 (got ${w.exit}, ${w.next_poll_after_s})`);
    const budgetMs = w.wait_budget_s * 1000;
    if (w.wait_elapsed_ms < budgetMs - o.slackMs || w.wait_elapsed_ms > budgetMs + o.slackMs) fail(`${at}: ${w.wait_return} after ${w.wait_elapsed_ms} ms but the budget is ${budgetMs} ms`);
    if (w.observed_ms + o.slackMs < w.wait_elapsed_ms) fail(`${at}: the call took ${w.observed_ms} ms here but reports ${w.wait_elapsed_ms} ms`);
  } else if (w.wait_elapsed_ms > w.wait_budget_s * 1000 + o.slackMs) fail(`${at}: elapsed ${w.wait_elapsed_ms} ms exceeds the ${w.wait_budget_s} s budget`);
}

/** Terminate exactly the devbox this run booted; retried, verified, never anything else. */
async function cleanup(o, report, { call, clock, label, fail, remaining }) {
  const before = new Set(report._before ?? []);
  delete report._before;
  try {
    if (!report.owned.devbox) {
      // up was dispatched but its outcome is unknown: the server may still be creating the box, which carries this
      // run's unique label. Look for it a bounded number of times; adopt only that label and only a new id.
      if (!report.up_dispatched) return;
      for (let n = 1; n <= o.discoveryAttempts && !report.owned.devbox; n++) {
        if (n > 1) {
          if (remaining() <= 0) break;
          await clock.sleep(Math.min(2000 * (n - 1), remaining()));
        }
        if (remaining() <= 0) break;
        const listed = await Promise.resolve().then(() => listLive(call)).catch(() => undefined);
        const found = (listed ?? []).filter((d) => d.label === label && !before.has(d.devbox));
        if (found.length === 1) report.owned.devbox = found[0].devbox;
        else if (found.length > 1) return fail(`more than one live devbox carries the label ${label}; not terminating any`);
      }
      if (!report.owned.devbox) {
        report.cleanup.verified = false;
        return fail('cleanup custody unresolved: up was dispatched but no devbox with this run\'s label was found within the discovery budget; one may still appear later and was not terminated');
      }
    }
    const id = report.owned.devbox;
    if (!id) return;
    report.cleanup.attempted = true;
    for (let attempt = 1; attempt <= o.downAttempts; attempt++) {
      report.cleanup.attempts = attempt;
      const r = await Promise.resolve().then(() => call('down', { devbox: id })).catch(() => undefined);
      if (r?.structuredContent?.verified === true) {
        report.cleanup.verified = true;
        break;
      }
      if (attempt >= o.downAttempts || remaining() <= 0) break;
      await clock.sleep(Math.min(2000 * attempt, remaining()));
    }
    if (report.cleanup.verified !== true) {
      // down did not confirm; ask the provider about this id.
      const state = await Promise.resolve().then(() => call('status', { devbox: id })).catch(() => undefined);
      report.cleanup.verified = ['terminated'].includes(state?.structuredContent?.status);
    }
    const after = await Promise.resolve().then(() => listLive(call)).catch(() => undefined);
    if (after) {
      report.preexisting.missing = [...before].filter((x) => !after.some((d) => d.devbox === x));
      if (after.some((d) => d.devbox === id)) report.cleanup.verified = false;
    }
  } catch (err) {
    report.cleanup.verified = report.cleanup.verified === true ? true : false;
    fail(`cleanup error: ${err instanceof SafeError ? err.category : 'unexpected-error'}`);
  }
}

// ---- real connection and CLI -------------------------------------------------------------

/** Starts the server and lists its tools. Any failure after the child starts closes it before rejecting with a SafeError. */
export async function sdkConnect({ command, args, clientName, clientVersion, env = process.env, signal, timeoutMs = 30_000 }) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command, args, env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)), stderr: 'ignore' });
  const client = new Client({ name: clientName, version: clientVersion }, { capabilities: {} });
  const close = async () => {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  };
  const step = { timeout: timeoutMs, ...(signal ? { signal } : {}) };
  try {
    await client.connect(transport, step);
    const { tools } = await client.listTools(undefined, step);
    return {
      serverInfo: client.getServerVersion(),
      tools,
      // The caller's signal bounds each call; the SDK's own timeout is only a ceiling.
      call: (name, args, { signal: callSignal } = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 2 * 60 * 60 * 1000, ...(callSignal ? { signal: callSignal } : {}) }),
      close,
    };
  } catch (err) {
    await close();
    throw new SafeError(categoryOf(err, signal));
  }
}

export function parseArgs(argv) {
  const o = {};
  const args = [];
  const take = (i, name) => {
    if (argv[i + 1] === undefined) throw new UsageError(`${name} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--live': o.live = true; break;
      case '--require-continuation': o.requireContinuation = true; break;
      case '--recipe': o.recipe = take(i++, a); break;
      case '--region': o.region = take(i++, a); break;
      case '--harness': o.harness = take(i++, a); break;
      case '--sleep-s': o.sleepS = Number(take(i++, a)); break;
      case '--ready-timeout-s': o.readyTimeoutS = Number(take(i++, a)); break;
      case '--down-attempts': o.downAttempts = Number(take(i++, a)); break;
      case '--run-timeout-s': o.runTimeoutS = Number(take(i++, a)); break;
      case '--call-timeout-s': o.callTimeoutS = Number(take(i++, a)); break;
      case '--cleanup-timeout-s': o.cleanupTimeoutS = Number(take(i++, a)); break;
      case '--cleanup-call-timeout-s': o.cleanupCallTimeoutS = Number(take(i++, a)); break;
      case '--client-name': o.clientName = take(i++, a); break;
      case '--client-version': o.clientVersion = take(i++, a); break;
      case '--command': o.command = take(i++, a); break;
      case '--arg': args.push(take(i++, a)); break;
      case '--report': o.report = take(i++, a); break;
      default: throw new UsageError(`unknown option ${a}`);
    }
  }
  if (args.length) o.args = args;
  return o;
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
    checkOptions({ sleepS: DEFAULTS.sleepS, readyTimeoutS: DEFAULTS.readyTimeoutS, downAttempts: DEFAULTS.downAttempts, ...o });
  } catch (err) {
    console.error(`mcp-acceptance: ${err.message}`);
    process.exit(2);
  }
  const command = o.command ?? process.execPath;
  const args = o.args ?? (o.command ? [] : [join(root, 'packages/cli/dist/bin.js'), 'mcp']);
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  const report = await runAcceptance(o, {
    connect: ({ clientName, clientVersion, signal }) => sdkConnect({ command, args, clientName, clientVersion, signal }),
    clock: { now: () => Date.now(), sleep: (ms) => sleep(ms) },
    signal: stop.signal,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (o.report) writeFileSync(o.report, text, { mode: 0o600 });
  process.stdout.write(text);
  console.error(`mcp-acceptance (${report.mode}, direct protocol, client UI not exercised): ${report.ok ? 'ok' : `FAILED: ${report.failures.join('; ')}`}`);
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
