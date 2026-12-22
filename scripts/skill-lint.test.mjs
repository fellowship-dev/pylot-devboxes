import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PUBLIC_BLOB, commandErrors, duplicateNameErrors, mcpInventoryErrors, metadataErrors, pluginErrors, referenceErrors } from './skill-lint.mjs';

const root = join(import.meta.dirname, '..');
const cli = {
  devboxCommands: new Set(['up', 'wait', 'build']),
  mcpCommands: new Set(['install', 'doctor']),
  skillsCommands: new Set(['install', 'ls', 'path']),
  flags: (path) => new Set(path.join(' ') === 'mcp install' ? ['--dry-run', '--region'] : path.join(' ') === 'mcp doctor' ? ['--read-call', '--json', '--region'] : path.join(' ') === 'skills install' ? ['--target', '--force', '--dry-run', '--project'] : ['--wait', '--region']),
};
const skill = (name, extra = '') => `---\nname: ${name}\ndescription: does things\nmetadata:\n  version: 2.5.0\n---\n\n# ${name}\n${extra}\n`;
const refs = (text) => referenceErrors({ dir: 's', skillDir: mkdtempSync(join(tmpdir(), 'skill-')), text, repoRoot: root });

test('metadata: name must equal the directory, description present, version equal', () => {
  assert.deepEqual(metadataErrors({ dir: 'a', text: skill('a'), version: '2.5.0' }), []);
  assert.match(metadataErrors({ dir: 'a', text: skill('b'), version: '2.5.0' })[0], /differs from its directory/);
  assert.match(metadataErrors({ dir: 'a', text: skill('a'), version: '9.9.9' })[0], /metadata.version 2.5.0 != pylotPublish.version 9.9.9/);
  assert.match(metadataErrors({ dir: 'a', text: '---\nname: a\n---\n', version: '1' })[0], /no description/);
});

test('duplicate discovery names are reported once', () => {
  assert.deepEqual(duplicateNameErrors([{ dir: 'a', text: skill('a') }, { dir: 'b', text: skill('b') }]), []);
  const dup = duplicateNameErrors([{ dir: 'a', text: skill('same') }, { dir: 'b', text: skill('same') }]);
  assert.equal(dup.length, 1);
  assert.match(dup[0], /both named same/);
});

test('commands: real devbox and mcp commands and flags pass; drift fails', () => {
  const ok = 'Run `pylot devbox up --wait` then `pylot mcp install codex --dry-run --region web` and `pylot mcp doctor claude-code --read-call`.';
  assert.deepEqual(commandErrors({ dir: 's', text: ok, cli }), []);
  const bad = commandErrors({ dir: 's', text: '`pylot devbox frobnicate`, `pylot devbox up --nope`, `pylot mcp serve`, `pylot mcp install --nope`', cli });
  assert.deepEqual(bad.map((e) => e.replace(/^s: /, '')), ['unknown command "pylot devbox frobnicate"', '"pylot devbox up" has no flag --nope', 'unknown command "pylot mcp serve"', '"pylot mcp install" has no flag --nope']);
});

test('commands: pylot skills subcommands and flags are checked too', () => {
  assert.deepEqual(commandErrors({ dir: 's', text: '`pylot skills install --target claude --force`', cli }), []);
  const bad = commandErrors({ dir: 's', text: '`pylot skills add`, `pylot skills install --global`', cli });
  assert.deepEqual(bad.map((e) => e.replace(/^s: /, '')), ['unknown command "pylot skills add"', '"pylot skills install" has no flag --global']);
});

test('plugin marketplace: matching manifests pass; version, entry, skills and MCP drift fail', () => {
  const plugin = { name: 'pylot', version: '2.5.2' };
  const marketplace = { name: 'pylot-devboxes', owner: { name: 'F' }, plugins: [{ name: 'pylot', source: './' }] };
  const base = { plugin, marketplace, version: '2.5.2', skillDirs: ['pylot-cli', 'devbox-recipe'] };
  assert.deepEqual(pluginErrors(base), []);
  assert.deepEqual(pluginErrors({ ...base, plugin: { ...plugin, skills: ['./skills/devbox-recipe/', './skills/pylot-cli'] } }), []);
  const check = (over, re) => {
    const errs = pluginErrors({ ...base, ...over });
    assert.ok(errs.some((e) => re.test(e)), `${re} not in ${JSON.stringify(errs)}`);
  };
  check({ plugin: undefined }, /plugin.json is missing/);
  check({ version: '9.9.9' }, /plugin.json: version 2.5.2 != pylotPublish.version 9.9.9/);
  check({ marketplace: { ...marketplace, plugins: [{ name: 'pylot', source: './', version: '1.0.0' }] } }, /entry pylot version 1.0.0/);
  check({ marketplace: { ...marketplace, plugins: [{ name: 'other', source: './' }] } }, /expected one plugin entry named pylot, found 0/);
  check({ marketplace: { ...marketplace, plugins: [{ name: 'pylot', source: './plugins/pylot' }] } }, /is not the repository root/);
  check({ plugin: { ...plugin, skills: ['./skills/pylot-cli'] } }, /skills lists skills\/pylot-cli; skills\/ holds devbox-recipe, pylot-cli/);
  check({ plugin: { ...plugin, mcpServers: { pylot: { command: 'pylot', args: ['mcp'] } } } }, /declares mcpServers/);
  check({ rootMcpJson: true }, /\.mcp\.json at the repository root/);
});

test('commands outside code are prose and ignored', () => {
  assert.deepEqual(commandErrors({ dir: 's', text: 'the pylot devbox frobnicate story', cli }), []);
});

test('references: public repo URLs to real files pass, to missing files fail', () => {
  assert.deepEqual(refs(`[q](${PUBLIC_BLOB}docs/quickstart.md#top) and [x](https://example.com/a)`), []);
  assert.match(refs(`[q](${PUBLIC_BLOB}docs/nope.md)`)[0], /not in the repository/);
});

test('references: a relative link must be a file inside the skill directory', () => {
  const skillDir = mkdtempSync(join(tmpdir(), 'skill-'));
  mkdirSync(join(skillDir, 'references'));
  writeFileSync(join(skillDir, 'references', 'a.md'), 'x');
  const check = (text) => referenceErrors({ dir: 's', skillDir, text, repoRoot: root });
  assert.deepEqual(check('[a](references/a.md)'), []);
  assert.match(check('[a](references/missing.md)')[0], /not in the skill directory/);
  assert.match(check('[a](../../docs/quickstart.md)')[0], /outside the skill directory/);
  assert.match(check('[a](/etc/passwd)')[0], /outside the skill directory/);
  assert.match(check('[a](http://example.com)')[0], /not https/);
});

test('references: a repository-root path in the text breaks after install', () => {
  assert.match(refs('See `docs/quickstart.md` for setup.')[0], /repository-root path/);
  assert.match(refs('Fields: `packages/core/src/recipe.ts` wins.')[0], /repository-root path/);
  // A link label naming the file is fine when the target is the public URL; a path that is not in this repo is just an example.
  assert.deepEqual(refs(`[\`docs/quickstart.md\`](${PUBLIC_BLOB}docs/quickstart.md)`), []);
  assert.deepEqual(refs('sparse: [apps/web, packages/ui]'), []);
});

test('the shipped skills pass the reference check', async () => {
  const { readdirSync } = await import('node:fs');
  const { readSkills } = await import('./skill-lint.mjs');
  const skills = readSkills(join(root, 'skills'), readdirSync);
  assert.deepEqual(skills.map((s) => s.dir).sort(), ['devbox-recipe', 'pylot-cli']);
  for (const s of skills) assert.deepEqual(referenceErrors({ dir: s.dir, skillDir: s.skillDir, text: s.text, repoRoot: root }), []);
});

test('mcp inventory: every served tool must be listed in the MCP section', () => {
  const text = '# x\n\n## MCP server\n\n| `up` | boot |\n| `wait` | block |\n\n## Next\n`down` here is outside the section\n';
  assert.deepEqual(mcpInventoryErrors({ text, tools: ['up', 'wait'] }), []);
  assert.deepEqual(mcpInventoryErrors({ text, tools: ['up', 'down'] }), ['pylot-cli: MCP section does not list tool `down`']);
  assert.match(mcpInventoryErrors({ text: '# x', tools: ['up'] })[0], /no "## MCP server" section/);
});
