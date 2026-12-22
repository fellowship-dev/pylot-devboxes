// Needs network and npm: the check runs the real skills installer (pinned) in a temporary home.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installCheck } from './skill-install-check.mjs';

const root = join(import.meta.dirname, '..');
const skillText = (name, body) => `---\nname: ${name}\ndescription: a fixture skill\n---\n\n# ${name}\n${body}\n`;

function fixture(skills, repoFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-fixture-'));
  for (const [name, body] of Object.entries(skills)) {
    mkdirSync(join(dir, 'skills', name), { recursive: true });
    writeFileSync(join(dir, 'skills', name, 'SKILL.md'), skillText(name, body));
  }
  for (const [path, content] of Object.entries(repoFiles)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

test('the shipped skills install once each and their references resolve', () => {
  assert.deepEqual(installCheck({ source: root }), []);
});

test('negative control: a repository-root reference that breaks after install is caught from the installed copy', () => {
  const dir = fixture({ demo: 'See `docs/guide.md`.' }, { 'docs/guide.md': '# guide' });
  const errors = installCheck({ source: dir });
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /repository-root path/);
});

test('negative control: a relative link to a bundled companion passes only when the companion ships', () => {
  const dir = fixture({ demo: 'See [more](references/more.md).' });
  assert.match(installCheck({ source: dir }).join('\n'), /not in the skill directory/);
  mkdirSync(join(dir, 'skills', 'demo', 'references'));
  writeFileSync(join(dir, 'skills', 'demo', 'references', 'more.md'), '# more');
  assert.deepEqual(installCheck({ source: dir }), []);
});

test('a source without skills is reported, not passed', () => {
  assert.match(installCheck({ source: mkdtempSync(join(tmpdir(), 'empty-')) })[0], /no skills/);
});
