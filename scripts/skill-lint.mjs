// The checks `npm run skill-check` and `npm run skill-install-check` run over
// skills/*/SKILL.md, as functions of text and a few facts about the built CLI,
// so each has a negative control in skill-lint.test.mjs.
//
// They check what a script can know: that frontmatter, names, links, file
// references and `pylot ...` commands are real. They do not, and cannot, check
// that an agent follows the routing prose.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** Where repo files are published; a link under it must name a file that exists in the repo. */
export const PUBLIC_BLOB = 'https://github.com/fellowship-dev/pylot-devboxes-public/blob/main/';
export const PUBLIC_TREE = 'https://github.com/fellowship-dev/pylot-devboxes-public/tree/main/';

export function frontmatter(text) {
  const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  return {
    name: front.match(/^name: (\S.*)$/m)?.[1]?.trim(),
    description: front.match(/^description: (\S.*)$/m)?.[1]?.trim(),
    version: front.match(/^\s+version: (\S+)/m)?.[1],
  };
}

/** Fenced blocks and inline code: where commands live. */
export function codeOf(text) {
  return [...text.matchAll(/```[\s\S]*?```|`[^`\n]+`/g)].map((m) => m[0]).join('\n');
}

export function metadataErrors({ dir, text, version }) {
  const errors = [];
  const f = frontmatter(text);
  if (!f.name) errors.push(`${dir}: frontmatter has no name`);
  else if (f.name !== dir) errors.push(`${dir}: frontmatter name "${f.name}" differs from its directory name`);
  if (!f.description) errors.push(`${dir}: frontmatter has no description`);
  if (f.version && f.version !== version) errors.push(`${dir}: metadata.version ${f.version} != pylotPublish.version ${version}`);
  return errors;
}

/** Two skills answering to one name would shadow each other in an installed agent. */
export function duplicateNameErrors(skills) {
  const seen = new Map();
  const errors = [];
  for (const { dir, text } of skills) {
    const name = frontmatter(text).name;
    if (!name) continue;
    if (seen.has(name)) errors.push(`skills "${seen.get(name)}" and "${dir}" are both named ${name}`);
    else seen.set(name, dir);
  }
  return errors;
}

/**
 * Links and file references that would break once the skill directory is
 * copied somewhere else (npx skills copies only that directory):
 *  - a relative link must resolve to a file inside the skill directory;
 *  - a link under the public repo URL must name a file that exists in the repo;
 *  - a bare repo-root path in the text (docs/guide.md) is a reference that
 *    only works from a repository checkout.
 */
export function referenceErrors({ dir, skillDir, text, repoRoot }) {
  const errors = [];
  const urls = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  for (const target of urls) {
    const bare = target.split('#')[0].split('?')[0];
    if (!bare || target.startsWith('mailto:')) continue;
    if (/^https:\/\//.test(target)) {
      const rest = bare.startsWith(PUBLIC_BLOB) ? bare.slice(PUBLIC_BLOB.length) : bare.startsWith(PUBLIC_TREE) ? bare.slice(PUBLIC_TREE.length) : undefined;
      if (rest !== undefined && repoRoot && !existsSync(join(repoRoot, decodeURIComponent(rest)))) errors.push(`${dir}: link ${target} names a file that is not in the repository`);
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      errors.push(`${dir}: link ${target} is not https`);
      continue;
    }
    const path = isAbsolute(bare) ? bare : resolve(skillDir, decodeURIComponent(bare));
    const inside = !relative(skillDir, path).startsWith('..') && !isAbsolute(relative(skillDir, path));
    if (!inside) errors.push(`${dir}: link ${target} points outside the skill directory, so it breaks once the skill is installed; bundle the file in the skill or use a ${PUBLIC_BLOB} URL`);
    else if (!existsSync(path)) errors.push(`${dir}: link ${target} points at a file that is not in the skill directory`);
  }
  if (repoRoot) {
    // A link's label may name a file; only its target matters, and that is checked above.
    const prose = text.replace(/\[[^\]]*\]\([^)]*\)/g, '').replace(/https?:\/\/\S+/g, '');
    for (const m of prose.matchAll(/(?<![\w/.<{$-])((?:docs|packages|scripts|skills|recipes)\/[\w./@-]*[\w/-])/g)) {
      const p = m[1].replace(/\/$/, '');
      if (existsSync(join(repoRoot, p)) && !existsSync(join(skillDir, p))) errors.push(`${dir}: "${p}" is a repository-root path; after the skill is installed it does not exist. Link it by its ${PUBLIC_BLOB} URL`);
    }
  }
  return errors;
}

/**
 * `pylot devbox <sub> [--flag]`, `pylot mcp <install|doctor> [--flag]` and
 * `pylot skills <sub> [--flag]` in code must exist in the built CLI's --help.
 * cli: { devboxCommands: Set, mcpCommands: Set, skillsCommands?: Set, flags(path: string[]): Set }
 */
export function commandErrors({ dir, text, cli }) {
  const errors = [];
  const flagsOf = (rest, path) => {
    for (const f of rest.match(/(?<![\w-])--[a-z][\w-]*/g) ?? []) {
      if (!cli.flags(path).has(f)) errors.push(`${dir}: "pylot ${path.join(' ')}" has no flag ${f}`);
    }
  };
  for (const line of codeOf(text).split('\n')) {
    for (const m of line.matchAll(/pylot devbox(?:es)? ([a-z][\w-]*)([^`|#\n]*)/g)) {
      const [, sub, rest] = m;
      if (!cli.devboxCommands.has(sub)) errors.push(`${dir}: unknown command "pylot devbox ${sub}"`);
      else flagsOf(rest, ['devbox', sub]);
    }
    for (const m of line.matchAll(/pylot mcp ([a-z][\w-]*)([^`|#\n]*)/g)) {
      const [, sub, rest] = m;
      if (!cli.mcpCommands.has(sub)) errors.push(`${dir}: unknown command "pylot mcp ${sub}"`);
      else flagsOf(rest, ['mcp', sub]);
    }
    for (const m of line.matchAll(/pylot skills ([a-z][\w-]*)([^`|#\n]*)/g)) {
      const [, sub, rest] = m;
      if (!cli.skillsCommands?.has(sub)) errors.push(`${dir}: unknown command "pylot skills ${sub}"`);
      else flagsOf(rest, ['skills', sub]);
    }
  }
  return errors;
}

/**
 * The Claude Code plugin marketplace (.claude-plugin/) must install exactly
 * the skills in skills/ at the CLI's version:
 *  - marketplace.json lists the plugin by its plugin.json name, with source "./" (the repository root, whose skills/ it scans);
 *  - plugin.json version (and the entry's, when set) equals pylotPublish.version;
 *  - a `skills` list, where either manifest sets one, names exactly the skills/ directories;
 *  - no MCP server is declared: a plugin can only name `pylot` by PATH, which GUI-started
 *    clients and version managers break; `pylot mcp install` writes absolute paths instead.
 * plugin, marketplace: parsed JSON (or undefined when missing); skillDirs: names under skills/.
 */
export function pluginErrors({ plugin, marketplace, version, skillDirs, rootMcpJson = false }) {
  const errors = [];
  if (!plugin) return ['.claude-plugin/plugin.json is missing'];
  if (!marketplace) return ['.claude-plugin/marketplace.json is missing'];
  if (!plugin.name) errors.push('plugin.json: no name');
  if (plugin.version !== version) errors.push(`plugin.json: version ${plugin.version} != pylotPublish.version ${version}`);
  if (!marketplace.name || !marketplace.owner?.name) errors.push('marketplace.json: needs name and owner.name');
  const entries = (marketplace.plugins ?? []).filter((e) => e.name === plugin.name);
  if (entries.length !== 1) errors.push(`marketplace.json: expected one plugin entry named ${plugin.name}, found ${entries.length}`);
  for (const e of marketplace.plugins ?? []) if (e.name !== plugin.name) errors.push(`marketplace.json: entry ${e.name} is not the plugin in .claude-plugin/plugin.json`);
  const entry = entries[0];
  if (entry) {
    if (!['./', '.'].includes(entry.source)) errors.push(`marketplace.json: entry ${entry.name} source ${JSON.stringify(entry.source)} is not the repository root ("./")`);
    if (entry.version !== undefined && entry.version !== version) errors.push(`marketplace.json: entry ${entry.name} version ${entry.version} != pylotPublish.version ${version}`);
  }
  const want = [...skillDirs].sort().join(', ');
  for (const [where, m] of [['plugin.json', plugin], ['marketplace.json entry', entry ?? {}]]) {
    if (m.skills !== undefined) {
      const listed = [m.skills].flat().map((p) => String(p).replace(/^\.\//, '').replace(/\/$/, ''));
      const names = listed.map((p) => p.replace(/^skills\//, '')).sort().join(', ');
      if (listed.some((p) => !p.startsWith('skills/')) || names !== want) errors.push(`${where}: skills lists ${listed.join(', ')}; skills/ holds ${want}`);
    }
    if (m.mcpServers !== undefined) errors.push(`${where}: declares mcpServers; register the server with \`pylot mcp install\` instead (a plugin can only name pylot by PATH)`);
  }
  if (rootMcpJson) errors.push('.mcp.json at the repository root would be loaded as the plugin\'s MCP config; register the server with `pylot mcp install` instead');
  return errors;
}

/** The pylot-cli skill's MCP section must name every tool the server serves. */
export function mcpInventoryErrors({ text, tools }) {
  const section = text.split(/^## /m).find((s) => /^MCP server\b/.test(s));
  if (!section) return ['pylot-cli: no "## MCP server" section listing the pylot mcp tools'];
  return tools.filter((t) => !section.includes(`\`${t}\``)).map((t) => `pylot-cli: MCP section does not list tool \`${t}\``);
}

export function readSkills(skillsDir, readdir) {
  return readdir(skillsDir)
    .map((dir) => ({ dir, skillDir: join(skillsDir, dir), file: join(skillsDir, dir, 'SKILL.md') }))
    .filter((s) => existsSync(s.file) && statSync(s.skillDir).isDirectory())
    .map((s) => ({ ...s, text: readFileSync(s.file, 'utf8') }));
}
