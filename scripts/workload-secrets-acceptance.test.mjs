import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKS, EXIT, HELD, placeSentinels, UsageError } from './workload-secrets-acceptance.mjs';

const script = fileURLToPath(new URL('./workload-secrets-acceptance.mjs', import.meta.url));
const run = (args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });
const arn = (name, account = '000000000000', region = 'us-east-1') => `arn:aws:secretsmanager:${region}:${account}:secret:${name}-AbCdEf`;
const inst = { namespace: 'pylot-devboxes', prefix: 'pylot-devboxes/workloads/recipes/', awsRegion: 'us-east-1', account: '000000000000' };
const good = { recipe: 'workload-secrets-fixture', protectedArn: arn('pylot-devboxes/acceptance/protected'), outsideArn: arn('acceptance/outside'), legacyArn: arn('pylot-devboxes/recipes/workload-secrets-fixture') };

test('the default makes no AWS call and reports not_run, never a pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-'));
  const report = join(dir, 'receipt.json');
  // An unusable CLI directory: the default must not even load it.
  const r = run(['--report', report, '--cli-dir', join(dir, 'absent')]);
  assert.equal(r.status, EXIT.NOT_RUN, r.stderr);
  const receipt = JSON.parse(readFileSync(report, 'utf8'));
  assert.deepEqual(JSON.parse(r.stdout), receipt);
  assert.equal(receipt.live, 'not_run');
  assert.deepEqual(receipt.checks.map((c) => [c.id, c.result]), CHECKS.map((id) => [id, 'not_run']));
  assert.deepEqual(receipt.held, [...HELD]);
  // An existing report is never overwritten.
  assert.notEqual(run(['--report', report]).status, EXIT.NOT_RUN);
});

test('--live refuses missing or malformed inputs before creating evidence', () => {
  const evidence = join(mkdtempSync(join(tmpdir(), 'wsa-')), 'evidence');
  const missing = run(['--live', '--region', 'east', '--evidence', evidence]);
  assert.equal(missing.status, EXIT.USAGE);
  assert.match(missing.stderr, /--operator-profile, --recipe, --protected-secret-arn, --outside-secret-arn, --legacy-secret-arn/);
  const args = ['--live', '--region', 'east', '--operator-profile', 'op', '--recipe', good.recipe, '--protected-secret-arn', good.protectedArn, '--outside-secret-arn', good.outsideArn, '--evidence', evidence];
  const unsuffixed = run([...args, '--legacy-secret-arn', 'arn:aws:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes/recipes/workload-secrets-fixture']);
  assert.equal(unsuffixed.status, EXIT.USAGE);
  assert.match(unsuffixed.stderr, /full Secrets Manager secret ARN/);
  const operatorCheck = run([...args.map((a) => (a === good.recipe ? 'pylot-operator-check' : a)), '--legacy-secret-arn', good.legacyArn]);
  assert.equal(operatorCheck.status, EXIT.USAGE);
  assert.equal(run(['--bogus']).status, EXIT.USAGE);
  assert.equal(existsSync(evidence), false);
});

test('sentinels must sit where their refusal means something', () => {
  assert.deepEqual(Object.keys(placeSentinels(good, inst)), ['protected', 'outside', 'legacy']);
  const refused = (o, re) => assert.throws(() => placeSentinels({ ...good, ...o }, inst), (e) => e instanceof UsageError && re.test(e.message));
  refused({ protectedArn: arn('pylot-devboxes/broker/signing-keys') }, /never a platform secret/);
  refused({ protectedArn: arn('pylot-devboxes/harness/codex') }, /never a platform secret/);
  refused({ protectedArn: arn('elsewhere/protected') }, /under the namespace/);
  refused({ outsideArn: arn('pylot-devboxes/other') }, /outside the namespace/);
  refused({ outsideArn: arn('pylot-devboxes/workloads/recipes/other') }, /outside the workload prefix/);
  refused({ legacyArn: arn('pylot-devboxes/recipes/another') }, /old-layout bundle/);
  refused({ outsideArn: arn('acceptance/outside', '111111111111') }, /account and region/);
  refused({ outsideArn: arn('acceptance/outside', '000000000000', 'us-west-2') }, /account and region/);
});
