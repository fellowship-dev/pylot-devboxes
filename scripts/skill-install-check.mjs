#!/usr/bin/env node
// Installs the shipped skills with the real open skills installer into a
// throwaway home and checks what an agent would find there:
//
//   node scripts/skill-install-check.mjs [--source <dir>] [--agent claude-code]
//
// - the installer discovers exactly the skills under <source>/skills (default: this repo);
// - installing with the documented selector (`-g -a <agent>`) leaves ONE copy of each skill;
// - the copy has the same files as the source skill directory;
// - every link and file reference in the installed copy resolves from where it now lives.
//
// It needs network and npm (npx fetches the pinned installer), runs entirely
// under a temporary HOME with telemetry off, and never touches the real agent
// directories. The installer is not a dependency of this repository and the
// npm package does not install skills.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSkills, referenceErrors } from './skill-lint.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Pinned so the check does not move under us; bump it on purpose. */
export const SKILLS_INSTALLER = 'skills@1.7.2';

function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), base) : [relative(base, join(dir, e.name))])).sort();
}

/** Real (non-symlink) directories called `name` anywhere under home. */
function copiesOf(name, home) {
  const found = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (lstatSync(p).isSymbolicLink()) {
        if (e.name === name) found.push({ path: p, link: true });
        continue;
      }
      if (!e.isDirectory()) continue;
      if (e.name === name) found.push({ path: p, link: false });
      else walk(p);
    }
  };
  walk(home);
  return found;
}

export function installCheck({ source = repoRoot, agent = 'claude-code', log = () => {} } = {}) {
  const errors = [];
  const work = mkdtempSync(join(tmpdir(), 'pylot-skills-'));
  const home = join(work, 'home');
  mkdirSync(home);
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), npm_config_cache: join(work, 'npm'), DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1', CI: '1', NO_COLOR: '1' };
  const skills = (args) => execFileSync('npx', ['--yes', SKILLS_INSTALLER, ...args], { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 240_000 });
  try {
    const expected = existsSync(join(source, 'skills')) ? readSkills(join(source, 'skills'), readdirSync) : [];
    if (!expected.length) return [`no skills under ${source}/skills`];

    log(`> ${SKILLS_INSTALLER} add --list`);
    const listing = skills(['add', source, '--list']);
    for (const s of expected) if (!listing.includes(s.dir)) errors.push(`the installer did not discover ${s.dir}`);

    log(`> ${SKILLS_INSTALLER} add -g -a ${agent}`);
    skills(['add', source, '-g', '-a', agent, '-s', '*', '-y']);
    for (const s of expected) {
      const copies = copiesOf(s.dir, home);
      const real = copies.filter((c) => !c.link);
      if (real.length !== 1) errors.push(`${s.dir}: expected one installed copy, found ${real.length}${copies.length ? ` (${copies.map((c) => relative(home, c.path)).join(', ')})` : ''}`);
      if (!real.length) continue;
      const installed = real[0].path;
      if (!statSync(join(installed, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) {
        errors.push(`${s.dir}: installed copy has no SKILL.md`);
        continue;
      }
      const want = files(s.skillDir).join('\n');
      const have = files(installed).join('\n');
      if (want !== have) errors.push(`${s.dir}: installed files differ from the source skill directory (source: ${want.split('\n').join(', ')}; installed: ${have.split('\n').join(', ')})`);
      errors.push(...referenceErrors({ dir: s.dir, skillDir: installed, text: readFileSync(join(installed, 'SKILL.md'), 'utf8'), repoRoot: source }));
    }
  } catch (err) {
    errors.push(`the installer failed: ${(err.stderr || err.message).toString().trim().split('\n').slice(-3).join(' | ')}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, fallback) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback);
  const errors = installCheck({ source: arg('--source', repoRoot), agent: arg('--agent', 'claude-code'), log: (m) => console.error(m) });
  if (errors.length) {
    console.error(errors.map((e) => `skill-install-check: ${e}`).join('\n'));
    process.exit(1);
  }
  console.log(`skill-install-check: ok (${SKILLS_INSTALLER}, one copy of each skill, references resolve)`);
}
