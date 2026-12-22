#!/usr/bin/env node
// Owner-run native login preparation. No AWS writes, desktop auth reads or refresh calls.
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function nativeSecret(raw, streamId) {
  let auth;
  try { auth = JSON.parse(raw); } catch { throw new Error('native login did not produce valid JSON'); }
  if (auth.auth_mode !== 'chatgpt' || auth.OPENAI_API_KEY || !auth.tokens ||
      ['access_token', 'refresh_token', 'id_token', 'account_id'].some(k => typeof auth.tokens[k] !== 'string' || !auth.tokens[k].trim()) ||
      auth.tokens.refresh_token === 'devbox-no-refresh') throw new Error('native login must contain genuine managed ChatGPT refresh credentials');
  return { codexAuthJson: raw, codexAuthStreamId: streamId };
}

export function prepare({ out, bin = 'codex', login = spawnSync, env = process.env }) {
  if (!isAbsolute(out)) throw new Error('--out must be an absolute private file path outside the checkout');
  const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  const parent = realpathSync(dirname(out));
  const rel = relative(root, parent);
  if (!rel || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('auth output must stay outside the checkout');
  if (existsSync(out)) throw new Error('refusing to overwrite an existing handoff file');
  const work = mkdtempSync(join(parent, 'native-codex-'));
  chmodSync(work, 0o700);
  const home = join(work, 'home');
  mkdirSync(home, { mode: 0o700 });
  const codexHome = join(work, 'codex');
  mkdirSync(codexHome, { mode: 0o700 });
  writeFileSync(join(codexHome, 'config.toml'), 'cli_auth_credentials_store = "file"\nforced_login_method = "chatgpt"\n', { mode: 0o600, flag: 'wx' });
  const cleanEnv = { ...env, HOME: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, '.config') };
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL', 'CODEX_REFRESH_TOKEN_URL_OVERRIDE']) delete cleanEnv[key];
  const result = login(bin, ['login', '--device-auth'], { env: cleanEnv, cwd: work, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error('native login failed; protected working directory retained for owner diagnosis');
  const authFile = join(codexHome, 'auth.json');
  chmodSync(authFile, 0o600);
  const secret = nativeSecret(readFileSync(authFile, 'utf8'), randomUUID());
  const fd = openSync(out, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(secret)); } finally { closeSync(fd); }
  // This dedicated native home is now quiescent. It must never run Codex again
  // after the secret is handed off; retained only for explicit owner disposal.
  return { out, retiredHome: codexHome };
}

// Node canonicalizes import.meta.url; argv may retain /tmp or a user symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const argv = process.argv.slice(2);
    if (argv.length !== 2 || argv[0] !== '--out') throw new Error('usage: node scripts/provision-native-auth.mjs --out /absolute/private/new-secret.json');
    const result = prepare({ out: argv[1] });
    console.log(`Protected handoff ready: ${result.out}\nRetired native home (never run again): ${result.retiredHome}`);
  } catch (err) {
    // Filesystem/parser/provider errors can contain sensitive input; show only
    // our closed set of validation messages, never native output or auth bytes.
    const known = /^(--out |auth output |refusing |usage: |native login )/;
    console.error(known.test(err.message) ? err.message : 'native provisioning failed; inspect the protected owner directory');
    process.exitCode = 1;
  }
}
