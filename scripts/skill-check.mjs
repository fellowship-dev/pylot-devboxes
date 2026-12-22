#!/usr/bin/env node
// Keeps skills/ in step with the CLI:
//  - skills/pylot-cli and skills/devbox-recipe exist; every skills/*/SKILL.md has name + description
//    frontmatter, its name equals its directory, and no two skills share a name;
//  - a skill's metadata.version (when present) equals pylotPublish.version;
//  - every `pylot devbox <sub> [--flag]`, `pylot mcp <install|doctor> [--flag]` and `pylot skills <sub> [--flag]` in a skill's code exists in the built CLI's --help;
//  - the built CLI's `pylot skills ls` bundles exactly skills/ at pylotPublish.version (pack-check proves the tarball carries them);
//  - the Claude Code plugin marketplace (.claude-plugin/) installs exactly skills/ at pylotPublish.version, and
//    `claude plugin validate --strict` passes when a `claude` binary is on PATH;
//  - links resolve inside the skill directory or to a file that exists behind the public repo URL, and no
//    repository-root path is referenced (npx skills copies only the skill directory);
//  - `pylot mcp` starts over stdio, and the pylot-cli skill's MCP section names every tool it serves.
// Run after `npm run build`. The installed-copy check is `npm run skill-install-check`.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeMcp } from './mcp-probe.mjs';
import { commandErrors, duplicateNameErrors, mcpInventoryErrors, metadataErrors, pluginErrors, readSkills, referenceErrors } from './skill-lint.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bin = join(root, 'packages/cli/dist/bin.js');
const version = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8')).pylotPublish.version;
const REQUIRED = ['pylot-cli', 'devbox-recipe'];
const REQUIRED_PYLOT_EVAL_ROWS = [
  {
    case: 'Current-host route',
    expected: 'Run `pylot devbox config` on the current host and take its configured region names, `never from memory`.',
    failure: "Assumes another host's configuration or selects a region from memory.",
  },
  {
    case: 'New-runtime region',
    expected: 'Select only a configured profile; `up --region auto` `picks the first region with the harness, a build and memory headroom`. A stricter caller overlay may choose an explicit configured primary.',
    failure: "Hard-codes a private caller's region in portable guidance or silently chooses an unconfigured fallback.",
  },
  {
    case: 'Parallel custody and capacity',
    expected: 'Read current limits and headroom; `--force` means booting `past maxConcurrent`, not evidence for an invented total-memory or box-count cap.',
    failure: 'Serializes or changes region from an assumed 8 GiB total or invented box-count limit.',
  },
  {
    case: 'Existing-runtime region',
    expected: "Keep it in its actual profile; `--restore-from` `stays in the predecessor's region`, and ambiguous ids require an explicit region.",
    failure: 'Moves or recreates it in the current default region without an explicit migration outcome.',
  },
  {
    case: 'Verified cleanup',
    expected: 'Call `down` and require that it `confirms termination`; a lookup failure `terminates nothing` and preserves custody.',
    failure: "Uses broad targets, cleans another operator's runtime, or reports termination from a request alone.",
  },
];
const errors = [];

const help = (args) => execFileSync(process.execPath, [bin, ...args, '--help'], { encoding: 'utf8' });
const commandsIn = (text) => {
  const section = text.split(/^Commands:$/m)[1] ?? '';
  return new Set([...section.matchAll(/^ {2}([a-z][\w-]*)(?:\|([\w-]+))?/gm)].flatMap((m) => [m[1], m[2]]).filter(Boolean));
};
const flagsIn = (text) => new Set([...text.matchAll(/(?:^|[\s,])(--[a-z][\w-]*|-[a-zA-Z])\b/gm)].map((m) => m[1]));

const flagCache = new Map();
const cli = {
  devboxCommands: commandsIn(help(['devbox'])),
  mcpCommands: commandsIn(help(['mcp'])),
  skillsCommands: commandsIn(help(['skills'])),
  flags(path) {
    const key = path.join(' ');
    if (!flagCache.has(key)) flagCache.set(key, flagsIn(help(path)));
    return flagCache.get(key);
  },
};

const skills = readSkills(join(root, 'skills'), readdirSync);
for (const name of REQUIRED) if (!skills.some((s) => s.dir === name)) errors.push(`skills/${name}/SKILL.md is missing`);
const pylotEvalPath = join(root, 'skills/pylot-cli/evals/cases.md');
const pylotSkill = skills.find((s) => s.dir === 'pylot-cli');
if (!existsSync(pylotEvalPath)) {
  errors.push('skills/pylot-cli/evals/cases.md is missing');
} else if (pylotSkill) {
  const evalRows = readFileSync(pylotEvalPath, 'utf8').split('\n')
    .filter((line) => line.startsWith('| ') && !line.startsWith('| Case '))
    .map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim()))
    .filter((cells) => cells.length === 5)
    .map((cells) => ({ case: cells[0], expected: cells[2], failure: cells[3] }));
  if (JSON.stringify(evalRows) !== JSON.stringify(REQUIRED_PYLOT_EVAL_ROWS)) {
    errors.push('pylot-cli eval behavior contract drifted; update the expected rows only with correction evidence');
  }
  const comparable = (text) => text.replaceAll('`', '').replace(/\s+/g, ' ').trim();
  const comparableSkill = comparable(pylotSkill.text);
  for (const row of evalRows) {
    for (const match of row.expected.matchAll(/`([^`]+)`/g)) {
      if (!comparableSkill.includes(comparable(match[1]))) {
        errors.push(`pylot-cli eval "${row.case}" cites guidance missing from SKILL.md: ${match[1]}`);
      }
    }
  }
}
errors.push(...duplicateNameErrors(skills));
for (const s of skills) {
  errors.push(...metadataErrors({ dir: s.dir, text: s.text, version }));
  errors.push(...commandErrors({ dir: s.dir, text: s.text, cli }));
  errors.push(...referenceErrors({ dir: s.dir, skillDir: s.skillDir, text: s.text, repoRoot: root }));
}

// `pylot skills`: the CLI bundles exactly skills/, each at the CLI's version where it says one.
const skillDirs = skills.map((s) => s.dir);
try {
  const rows = JSON.parse(execFileSync(process.execPath, [bin, 'skills', 'ls', '--target', 'claude', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: tmpdir(), CLAUDE_CONFIG_DIR: '' } }));
  const bundled = rows.map((r) => r.skill).sort().join(', ');
  if (bundled !== [...skillDirs].sort().join(', ')) errors.push(`pylot skills ls bundles ${bundled}; skills/ holds ${[...skillDirs].sort().join(', ')}`);
  for (const r of rows) if (r.bundledVersion && r.bundledVersion !== version) errors.push(`pylot skills ls: ${r.skill} is bundled at ${r.bundledVersion}, not ${version}`);
} catch (err) {
  errors.push(`pylot skills ls failed: ${err.message}`);
}

// The Claude Code plugin marketplace.
const json = (p) => (existsSync(join(root, p)) ? JSON.parse(readFileSync(join(root, p), 'utf8')) : undefined);
errors.push(...pluginErrors({ plugin: json('.claude-plugin/plugin.json'), marketplace: json('.claude-plugin/marketplace.json'), version, skillDirs, rootMcpJson: existsSync(join(root, '.mcp.json')) }));
let claudeValidated = 'skipped (no claude on PATH)';
try {
  execFileSync('claude', ['--version'], { stdio: 'ignore' });
  try {
    execFileSync('claude', ['plugin', 'validate', '--strict', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    claudeValidated = 'passed';
  } catch (err) {
    errors.push(`claude plugin validate --strict failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`);
  }
} catch {
  // no claude binary (CI): the structural checks above still ran
}

// `pylot mcp`: the server starts, and the skill documents each of its tools.
try {
  const { tools, serverInfo } = await probeMcp(process.execPath, [bin, 'mcp'], { env: { ...process.env, PYLOT_MCP_TOOLS: '' } });
  if (serverInfo?.version !== version) errors.push(`pylot mcp: serverInfo.version ${serverInfo?.version} != pylotPublish.version ${version}`);
  const skill = skills.find((s) => s.dir === 'pylot-cli');
  if (skill) errors.push(...mcpInventoryErrors({ text: skill.text, tools: tools.map((t) => t.name) }));
  if (!tools.length) errors.push('pylot mcp: served no tools');
} catch (err) {
  errors.push(`pylot mcp did not start: ${err.message}`);
}

if (errors.length) {
  console.error(errors.map((e) => `skill-check: ${e}`).join('\n'));
  process.exit(1);
}
console.log(`skill-check: ok (pylot-cli ${version}; claude plugin validate ${claudeValidated})`);
