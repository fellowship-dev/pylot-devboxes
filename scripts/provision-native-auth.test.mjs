import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeSecret, prepare } from './provision-native-auth.mjs';

const raw = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', id_token: 'synthetic-id', account_id: 'synthetic-account' }, last_refresh: '2026-10-12T00:00:00Z' });
test('dedicated native login uses a fresh home and exports exact auth in protected exclusive file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-provision-test-'));
  const out = join(dir, 'secret.json');
  let loginHome;
  prepare({ out, env: { HOME: '/desktop', CODEX_HOME: '/desktop/auth', OPENAI_API_KEY: 'never-forward' }, login: (_bin, args, options) => {
    assert.deepEqual(args, ['login', '--device-auth']);
    assert.notEqual(options.env.HOME, '/desktop');
    assert.notEqual(options.env.CODEX_HOME, '/desktop/auth');
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    loginHome = options.env.CODEX_HOME;
    writeFileSync(join(loginHome, 'auth.json'), raw);
    return { status: 0 };
  } });
  const handoff = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(handoff.codexAuthJson, raw);
  assert.match(handoff.codexAuthStreamId, /^[a-f0-9-]{36}$/);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(statSync(loginHome).mode & 0o777, 0o700);
  assert.throws(() => prepare({ out }), /overwrite/);
});
test('invalid auth errors contain no credential bytes and never synthesize refresh', () => {
  for (const value of ['synthetic-secret-invalid', JSON.stringify({ auth_mode: 'api', OPENAI_API_KEY: 'synthetic-secret' }), raw.replace('synthetic-refresh', 'devbox-no-refresh')]) {
    assert.throws(() => nativeSecret(value, 'stream'), e => !e.message.includes('synthetic-secret'));
  }
});

test('CLI invoked through a symlink performs isolated native provisioning instead of silent success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-provision-cli-'));
  const entry = join(dir, 'provision.mjs');
  symlinkSync(fileURLToPath(new URL('./provision-native-auth.mjs', import.meta.url)), entry);
  const codex = join(dir, 'codex');
  writeFileSync(codex, `#!${process.execPath}
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (JSON.stringify(process.argv.slice(2)) !== '["login","--device-auth"]') process.exit(2);
writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), ${JSON.stringify(raw)});
`);
  chmodSync(codex, 0o700);
  const out = join(dir, 'handoff.json');
  const result = spawnSync(process.execPath, [entry, '--out', out], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: dir, HOME: '/desktop', CODEX_HOME: '/desktop/auth' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Protected handoff ready:/);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).codexAuthJson, raw);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.ok(!result.stdout.includes('synthetic-access'));
  const usage = spawnSync(process.execPath, [entry], { encoding: 'utf8', timeout: 10000 });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /usage: node/);
});
