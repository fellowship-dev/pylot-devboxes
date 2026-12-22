#!/usr/bin/env node
// Outside-operator acceptance for workload secret management: the namespace boundary, fingerprints, usage and
// conditional writes, through the real signed operator API and the real `pylot` binary.
//
//   node scripts/workload-secrets-acceptance.mjs [--report <file>]
//       The default makes NO AWS call: it writes a receipt whose live result is not_run, listing every check and
//       every gate this script never covers, and exits 3. It is never a pass.
//
//   node scripts/workload-secrets-acceptance.mjs --live --region <profile> --operator-profile <aws profile>
//       --recipe <fixture recipe> --protected-secret-arn <arn> --outside-secret-arn <arn> --legacy-secret-arn <arn>
//       --evidence <new private dir> [--cli-dir <pylot-cli package dir>]
//       Live: signs every request with that AWS profile alone (environment keys are ignored and removed from the
//       CLI's environment), writes synthetic values to the fixture recipe's bundle, and checks the refusals. The
//       three ARNs are sentinels a temporary administrator created beforehand (docs/first-release-tests.md,
//       SECRETS); a missing sentinel fails the run, because a refusal of something absent proves nothing.
//
// Exit: 0 every live check passed (the held gates in the receipt still are not), 1 a check failed, 2 usage,
// 3 not run. The receipt holds no ARN, account, identity, value or fingerprint; the evidence directory (0700,
// files 0600, never overwritten) keeps those for the custodian. Nothing is deleted: the fixture's synthetic
// keys stay in its bundle and the sentinels stay where the custodian put them.
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA = 'pylot.workload-secrets-acceptance.v1';
export const EXIT = { PASSED: 0, FAILED: 1, USAGE: 2, NOT_RUN: 3 };
/** The keys recipes/workload-secrets-fixture.yaml declares, and the ones only this script stores. */
export const KEYS = Object.freeze({
  declared: 'PYLOT_FIXTURE_DECLARED',
  legacy: 'PYLOT_FIXTURE_LEGACY',
  undeclared: 'PYLOT_FIXTURE_UNDECLARED',
  concurrent: Object.freeze(['PYLOT_FIXTURE_CONCURRENT_A', 'PYLOT_FIXTURE_CONCURRENT_B']),
});
const FIXTURE_KEYS = new Set([KEYS.declared, KEYS.legacy, KEYS.undeclared, ...KEYS.concurrent]);
export const CHECKS = Object.freeze([
  'identity', 'fixture', 'set-list', 'fingerprint-equal-bytes', 'selected-usage', 'replay', 'concurrent-writes',
  'direct-asm-denied', 'broker-crafted-refused', 'legacy-no-fallback', 'unsigned-refused', 'no-disclosure',
]);
/** What this script never proves, whatever its result. Each needs its own receipt before the feature is accepted. */
export const HELD = Object.freeze([
  'microvm-delivery: env and proxy delivery, restore and grant_unrecorded refusal inside a running devbox',
  'build-role-bake: the build role reading the bundle during a secret-bearing bake',
  'deployed-iam-readback: the deployed broker roles and OperatorPolicy compared with the synthesized template (IAM read, custodian)',
  'bootstrap-retirement: the BOOTSTRAP scenario (operator handoff and exact bootstrap key deactivation)',
  'native-oauth: Claude and Codex native logins',
]);
const PLATFORM = /^(broker\/|github-app$|github-token$|harness\/|telemetry\/)/;
const ARN = /^arn:aws[a-z-]*:secretsmanager:([a-z0-9-]+):(\d{12}):secret:(.+)-[A-Za-z0-9]{6}$/;
const MAX_CONFLICT_RETRIES = 3;
/** The broker's operation id: a lowercase UUID (OPERATION_ID_PATTERN in @pylot-devboxes/core). */
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** A fingerprint as WorkloadSecretFingerprintSchema in @pylot-devboxes/core defines it: exactly these three fields. */
const wellFormedFp = (f) => !!f && typeof f === 'object' && !Array.isArray(f) && Object.keys(f).sort().join() === 'algorithm,digest,domain'
  && f.algorithm === 'hmac-sha256' && typeof f.domain === 'string' && /^[0-9a-f]{16}$/.test(f.domain) && typeof f.digest === 'string' && /^[0-9a-f]{64}$/.test(f.digest);
/**
 * A set the broker accepted but has not settled (index_pending, unconfirmed) is replayed as the same operation, with
 * the same key and file, at most this many times this far apart; still unsettled after that, its check fails (except
 * an unconfirmed concurrent writer, which concurrent-writes reports as unconfirmed, never as accepted).
 */
const MAX_SETTLE_REPLAYS = 4;
const SETTLE_DELAY_MS = 2500;
/**
 * What a check detail, the receipt or stdout may say about a reply: these words, or its HTTP status. Reply text,
 * codes and headers included, can quote a request (a probe's value), so nothing else from a reply is shown.
 */
const SHOWN = Object.freeze({
  aws: new Set(['AccessDenied', 'ResourceNotFoundException', 'InvalidClientTokenId', 'UnrecognizedClientException', 'ExpiredToken', 'SignatureDoesNotMatch', 'Throttling', 'ThrottlingException']),
  broker: new Set(['bad_request', 'unauthorized', 'forbidden', 'not_found', 'not_configured', 'client_incompatible', 'declaration_stale', 'declarations_conflict', 'workload_secret_conflict', 'workload_bundle_missing', 'grant_unrecorded']),
  state: new Set(['committed', 'superseded', 'index_pending', 'unconfirmed']),
  usage: new Set(['in_use', 'orphan', 'unknown']),
  error: new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'UsageError']),
});
export const fixedWord = (kind, word) => (typeof word === 'string' && SHOWN[kind].has(word) ? word : 'other');
const httpStatus = (status) => (Number.isInteger(status) ? `HTTP ${status}` : 'no reply');
const awsShown = (r) => (fixedWord('aws', r.code) === 'other' ? httpStatus(r.status) : r.code);

export class UsageError extends Error {}

export function parseArgs(argv) {
  const o = { live: false };
  const flags = { '--region': 'region', '--operator-profile': 'operatorProfile', '--recipe': 'recipe', '--protected-secret-arn': 'protectedArn', '--outside-secret-arn': 'outsideArn', '--legacy-secret-arn': 'legacyArn', '--evidence': 'evidence', '--cli-dir': 'cliDir', '--report': 'report' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') o.live = true;
    else if (Object.hasOwn(flags, a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      o[flags[a]] = v;
    } else throw new UsageError(`unknown argument ${a}`);
  }
  return o;
}

/** Live input checks that need no AWS call. */
export function checkOptions(o) {
  if (!o.live) return;
  const need = { region: '--region', operatorProfile: '--operator-profile', recipe: '--recipe', protectedArn: '--protected-secret-arn', outsideArn: '--outside-secret-arn', legacyArn: '--legacy-secret-arn', evidence: '--evidence' };
  const missing = Object.keys(need).filter((k) => !o[k]);
  if (missing.length) throw new UsageError(`--live needs ${missing.map((k) => need[k]).join(', ')}`);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(o.recipe) || o.recipe === 'pylot-operator-check') throw new UsageError('--recipe must be a dedicated fixture recipe name (not init\'s pylot-operator-check)');
  if (!isAbsolute(o.evidence)) throw new UsageError('--evidence must be an absolute path');
  for (const k of ['protectedArn', 'outsideArn', 'legacyArn']) if (!ARN.test(o[k])) throw new UsageError(`${need[k]} must be a full Secrets Manager secret ARN, with its random suffix`);
}

/** The sentinels' placement against the installation's namespace and workload prefix. Returns their names. */
export function placeSentinels(o, inst) {
  const name = (arn) => ARN.exec(arn);
  const out = {};
  for (const [k, role] of [['protectedArn', 'protected'], ['outsideArn', 'outside'], ['legacyArn', 'legacy']]) {
    const [, region, account, n] = name(o[k]);
    if (region !== inst.awsRegion || account !== inst.account) throw new UsageError(`the ${role} sentinel must be in the installation's account and region`);
    if (n.startsWith(inst.prefix)) throw new UsageError(`the ${role} sentinel must be outside the workload prefix`);
    out[role] = { arn: o[k], name: n };
  }
  const ns = `${inst.namespace}/`;
  if (!out.protected.name.startsWith(ns)) throw new UsageError('the protected sentinel must be under the namespace (outside the workload prefix)');
  if (PLATFORM.test(out.protected.name.slice(ns.length))) throw new UsageError('the protected sentinel must be a sentinel the custodian created, never a platform secret: the write probe would replace it');
  if (out.outside.name.startsWith(ns)) throw new UsageError('the outside sentinel must be outside the namespace');
  if (out.legacy.name !== `${ns}recipes/${o.recipe}`) throw new UsageError(`the legacy sentinel must be the old-layout bundle ${ns}recipes/${o.recipe}`);
  return out;
}

/** Usage is orphan only when every source is complete and nothing is open; otherwise unknown names its gaps. */
export function usageConsistent(row, coverage) {
  const complete = coverage.declarations === 'registered' && ['assignments', 'artifacts', 'deliveries'].every((k) => coverage[k] === 'complete')
    && (coverage.runtime ?? []).length > 0 && coverage.runtime.every((r) => r.devboxes === 'complete' && r.builds === 'complete');
  if (row.usage === 'orphan') return complete && row.gaps.length === 0 ? 'orphan_complete' : undefined;
  if (row.usage === 'unknown') return row.gaps.length > 0 ? 'unknown_with_gaps' : undefined;
  return undefined;
}

const sameFp = (a, b) => !!a && !!b && a.algorithm === b.algorithm && a.domain === b.domain && a.digest === b.digest;
const json = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

/**
 * The live checks. io: cli(args) → {code, stdout, stderr}; broker: the CLI's BrokerClient; aws(service, action, body)
 * → {status, code, denied}; unsigned(path) → {status, text}; valueFile(name, value) → path. Every check is recorded; a
 * failed prerequisite stops the run with the rest not_run.
 */
export async function qualify(o, io) {
  const checks = new Map(CHECKS.map((id) => [id, { id, result: 'not_run' }]));
  const priv = {};
  const values = [];
  const transcript = [];
  const pass = (id, detail) => checks.set(id, { id, result: 'pass', ...(detail ? { detail } : {}) });
  const fail = (id, detail) => { checks.set(id, { id, result: 'fail', detail }); };
  const done = () => ({ checks: [...checks.values()], private: priv });
  class Stop extends Error {}
  const must = (id, ok, detail) => { if (!ok) { fail(id, detail); throw new Stop(); } };

  const cli = async (args) => { const r = await io.cli(args); transcript.push(r.stdout, r.stderr); return r; };
  const cliJson = async (args) => { const r = await cli([...args, '--json']); return { ...r, body: json(r.stdout) }; };
  const value = () => { const v = `pylot fixture ${randomBytes(24).toString('hex')}`; values.push(v); return v; };
  // The reply names this operation (this recipe and key, a canonical id: the id sent, once one is known) and is one
  // the broker has yet to settle. Anything else is never replayed: an id the CLI would not send would start a new one.
  const unsettled = (r, key, sent) => ['index_pending', 'unconfirmed'].includes(r.body?.state) && r.body.recipe === o.recipe && r.body.key === key
    && OPERATION_ID.test(r.body.operationId ?? '') && (sent === undefined || r.body.operationId === sent);
  // Only a workload_secret_conflict refusal is retried, as a new operation, and counted as a conflict. An unsettled
  // reply is replayed as that same operation (same key, file and id) until the broker settles it, a bounded number
  // of times; any other reply is returned as it is, for its check to judge.
  const set = async (key, v, operationId) => {
    const file = await io.valueFile(`${key}-${randomUUID()}`, v);
    const send = (id) => cliJson(['secrets', 'set', key, '--recipe', o.recipe, '--file', file, ...(id ? ['--operation-id', id] : [])]);
    let replays = 0;
    for (let attempt = 0; ; attempt++) {
      let sent = operationId;
      let r = await send(sent);
      for (let n = 0; n < MAX_SETTLE_REPLAYS && unsettled(r, key, sent); n++) {
        sent = r.body.operationId;
        await new Promise((done) => setTimeout(done, SETTLE_DELAY_MS));
        replays++;
        r = await send(sent);
      }
      const conflict = r.code !== 0 && /workload_secret_conflict/.test(r.stderr);
      if (!conflict || operationId || attempt >= MAX_CONFLICT_RETRIES) return { ...r, sent, replays, conflicts: attempt + (conflict ? 1 : 0) };
    }
  };
  // The reply settled this operation in `state`: its fingerprint and a canonical id, the one sent once one is known.
  const settledAs = (r, state) => r.code === 0 && r.body?.state === state && r.body.fingerprint && OPERATION_ID.test(r.body.operationId ?? '')
    && (r.sent === undefined || r.body.operationId === r.sent);
  const committed = (r) => settledAs(r, 'committed');
  const setFailed = (key, r) => `set ${key}: exit ${r.code}, state ${fixedWord('state', r.body?.state)}${r.replays ? `, after ${r.replays} same-operation replay(s)` : ''}`;
  const replayed = (...rs) => { const n = rs.reduce((sum, r) => sum + r.replays, 0); return n ? `same-operation replays: ${n}` : undefined; };
  const list = async (selector) => cliJson(['secrets', 'list', ...(selector ? [selector] : [])]);
  const row = (inv, key) => inv?.rows?.find((x) => x.recipe === o.recipe && x.key === key);

  try {
    // identity: the selected profile, never root.
    const id = await io.aws('sts', 'GetCallerIdentity');
    must('identity', id.status === 200 && id.arn && id.account, `GetCallerIdentity: ${awsShown(id)}`);
    must('identity', !/:root$/.test(id.arn), 'the operator profile is the account root');
    priv.identity = { arn: id.arn, account: id.account };
    const cfg = await cliJson(['devbox', 'config']);
    const v = cfg.body?.values ?? {};
    const namespace = v.namespace?.value ?? 'pylot-devboxes';
    const inst = { namespace, prefix: v.workloadSecretPrefix?.value ?? `${namespace}/workloads/recipes/`, awsRegion: cfg.body?.region, account: id.account, operatorUrl: v.brokerOperatorUrl?.value };
    must('identity', inst.awsRegion && inst.operatorUrl, 'the selected region has no AWS region or operator URL in the config');
    let sentinels;
    try { sentinels = placeSentinels(o, inst); } catch (err) { must('identity', false, err.message); }
    priv.installation = inst;
    pass('identity');

    // fixture: registered declarations name both keys, nothing else is stored, the legacy key is absent in-prefix.
    const before = await list();
    const inv = before.body;
    must('fixture', before.code === 0 && inv, `secrets list: exit ${before.code}`);
    must('fixture', inv.coverage?.declarations === 'registered', 'no registered declarations: copy the fixture recipe into recipesDir and run pylot devbox recipe sync');
    must('fixture', row(inv, KEYS.declared)?.declared === 'declared' && row(inv, KEYS.legacy)?.declared === 'declared', `${o.recipe} does not declare ${KEYS.declared} and ${KEYS.legacy}: sync the fixture recipe`);
    const foreign = inv.rows.filter((x) => x.recipe === o.recipe && x.stored === 'present' && !FIXTURE_KEYS.has(x.key));
    must('fixture', foreign.length === 0 && !(inv.bundles.find((b) => b.recipe === o.recipe)?.unlisted), `${o.recipe}'s bundle holds keys this fixture does not own: use a dedicated recipe`);
    must('fixture', row(inv, KEYS.legacy).stored !== 'present', `${KEYS.legacy} is stored under the workload prefix; it must exist only in the legacy sentinel`);
    pass('fixture');

    // set-list: a file's exact bytes in, the same fingerprint listed, never the value.
    const a = value();
    const s1 = await set(KEYS.declared, a);
    must('set-list', committed(s1), setFailed(KEYS.declared, s1));
    must('set-list', s1.body.secretId === `${inst.prefix}${o.recipe}`, 'the set wrote a bundle outside the workload prefix');
    const l1 = await list(`${o.recipe}/${KEYS.declared}`);
    must('set-list', l1.code === 0 && sameFp(row(l1.body, KEYS.declared)?.fingerprint, s1.body.fingerprint), 'list does not show the fingerprint the set returned');
    pass('set-list', replayed(s1));

    // fingerprint-equal-bytes: equal bytes under another key compare equal; other bytes do not.
    const s2 = await set(KEYS.undeclared, a);
    must('fingerprint-equal-bytes', committed(s2), setFailed(KEYS.undeclared, s2));
    must('fingerprint-equal-bytes', sameFp(s2.body.fingerprint, s1.body.fingerprint), 'equal bytes under another key did not give the same fingerprint');
    const c0 = await set(KEYS.concurrent[0], value());
    must('fingerprint-equal-bytes', committed(c0), setFailed(KEYS.concurrent[0], c0));
    must('fingerprint-equal-bytes', !sameFp(c0.body.fingerprint, s1.body.fingerprint), 'different bytes gave the same fingerprint');
    pass('fingerprint-equal-bytes', replayed(s2, c0));

    // selected-usage: the bare key returns every match with usage; the declared key is in use, the undeclared one
    // orphan only with complete coverage, else unknown with its gaps.
    const u1 = await list(KEYS.declared);
    must('selected-usage', u1.code === 0 && row(u1.body, KEYS.declared)?.usage === 'in_use' && u1.body.rows.every((x) => x.key === KEYS.declared), 'the bare key did not list its rows with the declared key in use');
    const u2 = await list(KEYS.undeclared);
    const ur = row(u2.body, KEYS.undeclared);
    const verdict = ur && ur.declared === 'undeclared' ? usageConsistent(ur, u2.body.coverage) : undefined;
    must('selected-usage', u2.code === 0 && verdict, `${KEYS.undeclared}: usage ${fixedWord('usage', ur?.usage)} does not match its coverage and gaps`);
    pass('selected-usage', verdict);

    // replay: the same operation and file settle to the same version, not a new one.
    const r1 = await set(KEYS.declared, a, s1.body.operationId);
    must('replay', committed(r1), setFailed(KEYS.declared, r1));
    must('replay', r1.body.versionId === s1.body.versionId && r1.body.operationId === s1.body.operationId, 'a replay of the same operation did not settle to its version');
    pass('replay', replayed(r1));

    // concurrent-writes: two writers of different keys at once. Safety, not liveness: the provider's compare may refuse
    // a writer after its last check, and once its promotion was sent that refusal is not provable, so it stays
    // unconfirmed (same-operation replays cannot settle it; it is never retried as a new operation; only a
    // workload_secret_conflict is). At least one write must be confirmed (committed, or superseded: committed, then
    // replaced as a whole bundle by the other writer's version built on it) and hold its bytes; an unconfirmed key
    // holds its value from just before the writes (or is still absent) or the bytes it requested, nothing else; the
    // unrelated keys keep their bytes.
    // A key without a row is absent only in a bundle the broker lists whole: present, every key and value listed.
    const listable = (r) => { const b = r.body?.bundles?.find((x) => x.recipe === o.recipe); return r.code === 0 && b?.state === 'present' && b.secretId === `${inst.prefix}${o.recipe}` && !b.unlisted; };
    const base = await list();
    must('concurrent-writes', listable(base), 'the fixture bundle is not present and fully listable before the concurrent writes');
    const [w1, w2] = await Promise.all(KEYS.concurrent.map((k) => set(k, value())));
    const writes = [[KEYS.concurrent[0], w1], [KEYS.concurrent[1], w2]];
    // A reply is evidence only with its own canonical operation id, recipe, key and bundle, and a well-formed
    // fingerprint of the bytes it requested; an unconfirmed reply without them is insufficient evidence, never a pass.
    const ours = (k, w) => w.body?.recipe === o.recipe && w.body.key === k && w.body.secretId === `${inst.prefix}${o.recipe}` && wellFormedFp(w.body.fingerprint)
      && OPERATION_ID.test(w.body.operationId ?? '') && (w.sent === undefined || w.body.operationId === w.sent);
    const confirmed = (k, w) => ours(k, w) && w.code === 0 && ['committed', 'superseded'].includes(w.body.state);
    const unconfirmed = (k, w) => ours(k, w) && w.body.state === 'unconfirmed';
    const odd = writes.filter(([k, w]) => !confirmed(k, w) && !unconfirmed(k, w));
    must('concurrent-writes', odd.length === 0, odd.map(([k, w]) => `${setFailed(k, w)}${w.body?.state === 'unconfirmed' ? ': insufficient evidence' : ''}`).join('; '));
    const accepted = writes.filter(([k, w]) => confirmed(k, w));
    must('concurrent-writes', accepted.length > 0, `no concurrent write was confirmed: ${writes.map(([k, w]) => setFailed(k, w)).join('; ')}`);
    const listed = await list();
    must('concurrent-writes', listable(listed), 'the fixture bundle is not present and fully listable after the concurrent writes');
    const after = listed.body;
    const kept = accepted.every(([k, w]) => sameFp(row(after, k)?.fingerprint, w.body.fingerprint))
      && sameFp(row(after, KEYS.declared)?.fingerprint, s1.body.fingerprint) && sameFp(row(after, KEYS.undeclared)?.fingerprint, s2.body.fingerprint);
    must('concurrent-writes', kept, 'after concurrent writes the bundle lost an accepted change or an unrelated key');
    // A key's value in an inventory: null absent, undefined unreadable.
    const held = (inv, k) => { const x = row(inv, k); return !x || x.stored === 'missing' ? null : x.stored === 'present' && x.fingerprint ? x.fingerprint : undefined; };
    const left = writes.filter(([k, w]) => unconfirmed(k, w)).map(([k, w]) => {
      const was = held(base.body, k);
      const now = held(after, k);
      return [k, was === null && now === null ? 'baseline absent' : sameFp(now, was) ? 'baseline' : sameFp(now, w.body.fingerprint) ? 'requested' : undefined];
    });
    const stray = left.filter(([, current]) => !current);
    must('concurrent-writes', stray.length === 0, stray.map(([k]) => `${k}: unconfirmed, and its current value is neither its value before the writes nor the one requested`).join('; '));
    const superseded = accepted.filter(([, w]) => w.body.state === 'superseded').length;
    pass('concurrent-writes', [`confirmed: ${accepted.length}${superseded ? ` (superseded: ${superseded})` : ''}`, left.length ? `unconfirmed: ${left.length} (current: ${left.map(([, c]) => c).join(', ')})` : undefined,
      `conflicts observed: ${w1.conflicts + w2.conflicts}`, replayed(w1, w2)].filter(Boolean).join('; '));

    // direct-asm-denied: the operator has no Secrets Manager access at all, for existing secrets in and out of the prefix.
    const denied = [];
    const probe = async (what, action, body) => {
      const r = await io.aws('secretsmanager', action, body);
      if (r.denied !== true) denied.push(`${what} ${action}: ${r.status === 200 ? 'allowed' : r.code === 'ResourceNotFoundException' ? 'not found (no denial proof: create the sentinel)' : awsShown(r)}`);
    };
    const canary = () => value();
    for (const [what, id] of [['fixture bundle', `${inst.prefix}${o.recipe}`], ['protected sentinel', sentinels.protected.arn], ['outside sentinel', sentinels.outside.arn], ['legacy sentinel', sentinels.legacy.arn]]) {
      await probe(what, 'DescribeSecret', { SecretId: id });
      await probe(what, 'GetSecretValue', { SecretId: id });
      await probe(what, 'PutSecretValue', { SecretId: id, SecretString: canary(), ClientRequestToken: randomUUID() });
    }
    for (const n of ['broker/signing-keys', 'broker/fingerprint-key']) await probe(`platform ${n}`, 'GetSecretValue', { SecretId: `${namespace}/${n}` });
    await probe('account', 'ListSecrets', {});
    must('direct-asm-denied', denied.length === 0, denied.join('; '));
    pass('direct-asm-denied');

    // broker-crafted-refused: names, ARNs and paths outside the recipe grammar never reach a provider read.
    const refusedAll = [];
    const crafted = [sentinels.protected.arn, sentinels.outside.name, sentinels.legacy.name, `../${o.recipe}`, `${o.recipe}/..`];
    const expectRefused = async (route, call) => {
      try { await call(); refusedAll.push(`${route}: accepted`); } catch (err) {
        transcript.push(err?.message ?? '');
        if (err?.status !== 400 || err.code !== 'bad_request') refusedAll.push(`${route}: ${httpStatus(err?.status)} ${fixedWord('broker', err?.code)}`);
      }
    };
    for (const recipe of crafted) {
      await expectRefused('list', () => io.broker.listWorkloadSecrets({ recipe, key: KEYS.declared }));
      await expectRefused('set', () => io.broker.setWorkloadSecret({ recipe, key: KEYS.declared, operationId: randomUUID(), value: canary() }));
      await expectRefused('builds', () => io.broker.prepareBuild({ recipe, declaration: { secrets: { [KEYS.declared]: 'env' }, bakeSecrets: true }, artifactId: randomUUID() }));
      await expectRefused('sessions', () => io.broker.createSession({ devboxId: randomUUID(), recipe, repos: ['fellowship-dev/pylot-devboxes'], harness: 'claude', harnessAccess: 'direct', secrets: [KEYS.declared], ttlSeconds: 300 }));
    }
    must('broker-crafted-refused', refusedAll.length === 0, refusedAll.join('; '));
    pass('broker-crafted-refused');

    // legacy-no-fallback: the registered declaration, whose legacy key exists only in the old layout, is refused at
    // session creation for that key, naming the in-prefix bundle; no token is minted.
    const decl = (await io.broker.declarations()).recipes?.[o.recipe];
    must('legacy-no-fallback', decl, `${o.recipe} has no registered declaration`);
    let legacy;
    try {
      await io.broker.createSession({ devboxId: randomUUID(), recipe: o.recipe, repos: ['fellowship-dev/pylot-devboxes'], harness: 'claude', harnessAccess: 'direct', secrets: Object.keys(decl.secrets), ttlSeconds: 300, declaration: decl });
      legacy = 'a session was granted for a key that exists only outside the prefix';
    } catch (err) {
      transcript.push(err?.message ?? '');
      const m = err?.message ?? '';
      if (err?.status !== 400 || err.code !== 'bad_request' || !m.includes(`${inst.prefix}${o.recipe}`) || !m.includes(KEYS.legacy) || m.includes(sentinels.legacy.name)) legacy = `${httpStatus(err?.status)} ${fixedWord('broker', err?.code)}: not the in-prefix bundle refusal`;
    }
    must('legacy-no-fallback', !legacy, legacy);
    pass('legacy-no-fallback');

    // unsigned-refused: the Function URL itself refuses an unsigned caller.
    const un = await io.unsigned('/v1/workload-secrets/list');
    transcript.push(un.text);
    must('unsigned-refused', un.status === 403, `unsigned list: HTTP ${un.status}`);
    pass('unsigned-refused');
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
  } finally {
    // no-disclosure: no synthetic value in any CLI output, broker reply or check detail (the receipt), whatever else happened.
    const details = JSON.stringify([...checks.values()]);
    const leaked = values.filter((x) => details.includes(x) || transcript.some((t) => t?.includes(x))).length;
    if (values.length) leaked ? fail('no-disclosure', `${leaked} synthetic value(s) appeared in output`) : pass('no-disclosure');
  }
  return done();
}

export function receipt(result, extra = {}) {
  const live = result ? (result.checks.every((c) => c.result === 'pass') ? 'passed' : 'failed') : 'not_run';
  return { schema: SCHEMA, live, ...extra, checks: result ? result.checks : CHECKS.map((id) => ({ id, result: 'not_run' })), held: HELD };
}

// ---- real io ------------------------------------------------------------------------------------------------

/**
 * The probes' direct AWS calls, signed with the CLI's own signer. A reply is reduced to its status and init's
 * awsDenialProof: denied only for an explicit AccessDenied or AccessDeniedException (any other 403, a signature
 * mismatch or a page with no code, proves nothing), and a code that is a known AWS code or HTTP<status>, never the
 * reply's own text or headers. STS also gives the caller, which only the private evidence keeps.
 */
export function awsClient({ signRequest, awsDenialProof, credentials, region, fetch: fetchImpl = fetch }) {
  return async (service, action, body) => {
    const host = `${service}.${region}.amazonaws.com`;
    const sts = service === 'sts';
    const payload = sts ? `Action=${action}&Version=2011-06-15` : JSON.stringify(body ?? {});
    const headers = sts ? { 'content-type': 'application/x-www-form-urlencoded' } : { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `secretsmanager.${action}` };
    const signed = await signRequest({ url: `https://${host}/`, method: 'POST', headers, body: payload }, { region, credentials, service });
    delete signed.headers.host;
    const res = await fetchImpl(signed.url, { method: 'POST', headers: signed.headers, body: payload });
    const text = await res.text();
    if (res.status !== 200) return { status: res.status, ...awsDenialProof(res.status, text) };
    // A granted call's body is never kept: a granted read would carry a value.
    return sts ? { status: 200, arn: /<Arn>(arn:[^<]+)<\/Arn>/.exec(text)?.[1], account: /<Account>(\d{12})<\/Account>/.exec(text)?.[1] } : { status: 200 };
  };
}

async function realIo(o, evidence) {
  const cliDir = resolve(o.cliDir ?? join(root, 'packages/cli'));
  const req = createRequire(join(cliDir, 'package.json'));
  const { signRequest, sigv4BrokerClient } = await import(pathToFileURL(join(cliDir, 'dist/broker-client.js')).href);
  const { awsDenialProof } = await import(pathToFileURL(join(cliDir, 'dist/init.js')).href);
  const { fromIni } = await import(pathToFileURL(req.resolve('@aws-sdk/credential-providers')).href);
  const credentials = fromIni({ profile: o.operatorProfile });
  const env = { ...process.env, AWS_PROFILE: o.operatorProfile };
  for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_DEFAULT_PROFILE']) delete env[k];
  const io = {
    cli: (args) => new Promise((done) => {
      const p = spawn(process.execPath, [join(cliDir, 'dist/bin.js'), '--region', o.region, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      p.stdout.on('data', (d) => (stdout += d));
      p.stderr.on('data', (d) => (stderr += d));
      p.on('close', (code) => done({ code, stdout, stderr }));
      p.on('error', () => done({ code: -1, stdout, stderr: 'spawn failed' }));
    }),
    valueFile: (name, value) => { const f = join(evidence, 'values', name); writeFileSync(f, value, { mode: 0o600, flag: 'wx' }); return f; },
  };
  const cfg = json((await io.cli(['devbox', 'config', '--json'])).stdout);
  const url = cfg?.values?.brokerOperatorUrl?.value;
  io.aws = awsClient({ signRequest, awsDenialProof, credentials, region: cfg?.region });
  io.broker = url ? sigv4BrokerClient({ url, region: cfg.region, credentials, retryDelayMs: 0 }) : undefined;
  io.unsigned = async (path) => { const r = await fetch(new URL(path, url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: r.status, text: await r.text() }; };
  return io;
}

async function main(argv) {
  let o;
  try {
    o = parseArgs(argv);
    checkOptions(o);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`usage: ${err.message}\n`);
    return EXIT.USAGE;
  }
  const write = (r) => {
    const text = JSON.stringify(r, null, 2) + '\n';
    if (o.report) writeFileSync(o.report, text, { flag: 'wx' });
    process.stdout.write(text);
  };
  if (!o.live) {
    write(receipt(undefined, { reason: 'no --live: no AWS call was made' }));
    return EXIT.NOT_RUN;
  }
  // A new directory: earlier evidence is never mixed in or overwritten.
  mkdirSync(o.evidence, { mode: 0o700 });
  mkdirSync(join(o.evidence, 'values'), { mode: 0o700 });
  let result;
  try {
    result = await qualify(o, await realIo(o, o.evidence));
  } catch (err) {
    if (err instanceof UsageError) { process.stderr.write(`usage: ${err.message}\n`); return EXIT.USAGE; }
    throw err;
  }
  writeFileSync(join(o.evidence, 'private.json'), JSON.stringify(result.private, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const r = receipt(result);
  writeFileSync(join(o.evidence, 'receipt.json'), JSON.stringify(r, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  write(r);
  return r.live === 'passed' ? EXIT.PASSED : EXIT.FAILED;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code), (err) => { process.stderr.write(`error: ${fixedWord('error', err?.name)}\n`); process.exitCode = EXIT.FAILED; });
}
