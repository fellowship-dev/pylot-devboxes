import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { UsageError, UserError } from "../ops/index.js";

/**
 * `pylot skills ...`: the agent skills that shipped with this CLI (skills/ in
 * the pylot-cli package, the repository's skills/ in a checkout), copied into
 * an agent's skills directory so the skill matches the binary it describes.
 *
 * Safety: an installed copy carries a marker (MARKER) with the hash of every
 * file pylot wrote. A copy whose files still match the marker is pylot's to
 * update; one that was edited since (modified) or that pylot did not write
 * (foreign: no marker, or a symlink such as `npx skills` leaves) is replaced
 * only with --force, and then moved to a backup under the state directory,
 * never deleted. Each skill is staged beside its destination and swapped in by
 * rename; a refusal anywhere writes nothing at all. A dry run reads only.
 */

export type SkillTarget = "claude" | "codex" | "agents";
export const SKILL_TARGETS: readonly SkillTarget[] = ["claude", "codex", "agents"];

/** Written into each installed skill directory; never part of the bundle. */
export const MARKER = ".pylot-skill.json";
const MARKER_SCHEMA = "pylot.skill";

export class SkillsError extends UserError {}

export interface SkillsPlace {
  env: Record<string, string | undefined>;
  home: string;
  /** Working directory, for --project. */
  cwd: string;
}

/**
 * Where an agent reads user-level (or, with project, project-level) skills.
 * claude: $CLAUDE_CONFIG_DIR/skills, default ~/.claude/skills (project: .claude/skills).
 * codex, agents: ~/.agents/skills, the shared location Codex and other agents read (project: .agents/skills).
 * These are the directories the open skills installer (`npx skills -g -a claude-code|codex`) uses.
 */
export function skillsDirFor(target: SkillTarget, place: SkillsPlace, project = false): string {
  if (target === "claude") return project ? join(place.cwd, ".claude", "skills") : join(place.env.CLAUDE_CONFIG_DIR?.trim() || join(place.home, ".claude"), "skills");
  return project ? join(place.cwd, ".agents", "skills") : join(place.home, ".agents", "skills");
}

export function targetArg(v: string): SkillTarget {
  if (!(SKILL_TARGETS as readonly string[]).includes(v)) throw new UsageError(`unknown target "${v}" (one of: ${SKILL_TARGETS.join(", ")})`);
  return v as SkillTarget;
}

/**
 * The bundled skills directory for a CLI entry (dist/bin.js): the package's
 * own skills/ when installed from npm, else the repository's skills/ in a
 * workspace checkout (packages/cli/dist/bin.js).
 */
export function bundledSkillsDir(entry: string): string | undefined {
  const pkg = dirname(dirname(entry));
  for (const dir of [join(pkg, "skills"), join(pkg, "..", "..", "skills")]) {
    try {
      if (statSync(dir).isDirectory() && existsSync(join(dir, "pylot-cli", "SKILL.md"))) return dir;
    } catch {
      // try the next one
    }
  }
  return undefined;
}

export interface BundledSkill {
  name: string;
  /** metadata.version in the frontmatter, when present. */
  version?: string;
  /** Relative path (always '/') -> bytes. */
  files: Map<string, Buffer>;
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, base)));
    else if (e.isFile()) out.push(relative(base, p).split(sep).join("/"));
    else throw new SkillsError(`${p} is not a regular file or directory`);
  }
  return out.sort();
}

export function skillVersion(text: string): string | undefined {
  const front = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  return front.match(/^\s+version: ["']?([^\s"']+)/m)?.[1];
}

/** Every skills/<name>/SKILL.md in the bundle, with its files. */
export async function readBundle(dir: string): Promise<BundledSkill[]> {
  const skills: BundledSkill[] = [];
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isDirectory() || !existsSync(join(dir, e.name, "SKILL.md"))) continue;
    const files = new Map<string, Buffer>();
    for (const rel of await walk(join(dir, e.name))) {
      if (rel === MARKER) continue;
      files.set(rel, await readFile(join(dir, e.name, ...rel.split("/"))));
    }
    const version = skillVersion(files.get("SKILL.md")!.toString("utf8"));
    skills.push({ name: e.name, ...(version ? { version } : {}), files });
  }
  if (!skills.length) throw new SkillsError(`no skills found in ${dir}`);
  return skills;
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface Marker {
  schema: typeof MARKER_SCHEMA;
  skill: string;
  /** The pylot-cli version that wrote it. */
  cliVersion?: string;
  /** Relative path -> sha256 of what pylot wrote. */
  files: Record<string, string>;
}

/**
 * What is at a skill's destination now:
 *  - absent: nothing;
 *  - current: a directory with exactly the bundled files (whoever wrote it);
 *  - outdated: pylot's copy, unchanged since pylot wrote it, from another bundle;
 *  - modified: pylot's copy, edited since;
 *  - foreign: not pylot's (no marker, a symlink, a file, or an unreadable copy).
 */
export type SkillState = "absent" | "current" | "outdated" | "modified" | "foreign";

export interface Changes {
  added: string[];
  changed: string[];
  removed: string[];
}

interface Observed {
  state: SkillState;
  /** Fingerprint of what is there, to notice a change between plan and swap. */
  fingerprint: string;
  installedVersion?: string;
  /** Bundle vs installed files (installed side ignores the marker). */
  changes: Changes;
  /** For modified: files that differ from what pylot wrote. */
  edited?: string[];
  /** For foreign: what kind of thing is there. */
  kind?: "symlink" | "file" | "directory";
}

function diff(want: Map<string, Buffer>, have: Map<string, Buffer>): Changes {
  return {
    added: [...want.keys()].filter((k) => !have.has(k)),
    changed: [...want.keys()].filter((k) => have.has(k) && !have.get(k)!.equals(want.get(k)!)),
    removed: [...have.keys()].filter((k) => !want.has(k)),
  };
}

async function observe(skill: BundledSkill, dest: string): Promise<Observed> {
  const none: Changes = { added: [...skill.files.keys()], changed: [], removed: [] };
  let st;
  try {
    st = await lstat(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent", fingerprint: "absent", changes: none };
    throw new SkillsError(`cannot read ${dest} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (st.isSymbolicLink()) return { state: "foreign", kind: "symlink", fingerprint: `link:${await readlink(dest)}`, changes: none };
  if (!st.isDirectory()) return { state: "foreign", kind: "file", fingerprint: `file:${st.size}:${st.mtimeMs}`, changes: none };

  const have = new Map<string, Buffer>();
  let marker: Marker | undefined;
  try {
    for (const rel of await walk(dest)) {
      const bytes = await readFile(join(dest, ...rel.split("/")));
      if (rel === MARKER) {
        try {
          const m = JSON.parse(bytes.toString("utf8")) as Marker;
          if (m?.schema === MARKER_SCHEMA && m.skill === skill.name && m.files && typeof m.files === "object") marker = m;
        } catch {
          // an unreadable marker is no marker
        }
      } else have.set(rel, bytes);
    }
  } catch (err) {
    if (err instanceof SkillsError) return { state: "foreign", kind: "directory", fingerprint: `odd:${st.mtimeMs}`, changes: none };
    throw new SkillsError(`cannot read ${dest} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const fingerprint = "dir:" + sha(Buffer.from(JSON.stringify([...have].map(([k, v]) => [k, sha(v)]).concat(marker ? [[MARKER, JSON.stringify(marker)]] : []))));
  const changes = diff(skill.files, have);
  const installedVersion = (have.has("SKILL.md") ? skillVersion(have.get("SKILL.md")!.toString("utf8")) : undefined) ?? marker?.cliVersion;
  const base = { fingerprint, changes, ...(installedVersion ? { installedVersion } : {}) };
  if (!changes.added.length && !changes.changed.length && !changes.removed.length) return { state: "current", ...base };
  if (!marker) return { state: "foreign", kind: "directory", ...base };
  const written = new Set(Object.keys(marker.files));
  const edited = [...new Set([...written, ...have.keys()])].filter((k) => !have.has(k) || marker!.files[k] !== sha(have.get(k)!)).sort();
  return edited.length ? { state: "modified", edited, ...base } : { state: "outdated", ...base };
}

export type SkillAction = "create" | "update" | "replace" | "none" | "refuse";

export interface SkillPlan {
  skill: string;
  path: string;
  state: SkillState;
  action: SkillAction;
  bundledVersion?: string;
  installedVersion?: string;
  changes: Changes;
  edited?: string[];
  kind?: "symlink" | "file" | "directory";
  /** Where the replaced copy was moved (replace only, after a real run). */
  backup?: string;
}

export interface InstallOptions {
  target: SkillTarget;
  place: SkillsPlace;
  project?: boolean;
  bundleDir: string;
  /** Skill names to install; default: every bundled skill. */
  only?: string[];
  force?: boolean;
  dryRun?: boolean;
  /** The CLI version, recorded in the marker. */
  cliVersion?: string;
  /** Where replaced copies go (a subdirectory is made per run). */
  backupRoot: string;
  now?: () => Date;
  /** Test seam: runs after staging, before the swap. */
  hooks?: { beforeSwap?: (skill: string) => void | Promise<void> };
}

export interface InstallResult {
  target: SkillTarget;
  dir: string;
  plans: SkillPlan[];
  /** Nothing was written: a dry run, a refusal, or everything current. */
  wrote: boolean;
  refused: boolean;
}

export interface ListRow {
  target: SkillTarget;
  path: string;
  skill: string;
  state: SkillState;
  bundledVersion?: string;
  installedVersion?: string;
}

/** The bundled skills and their state in each target. codex and agents share a directory, so `all` lists it once, as codex. */
export async function listSkills(o: { bundleDir: string; place: SkillsPlace; project?: boolean; targets: SkillTarget[] }): Promise<ListRow[]> {
  const bundle = await readBundle(o.bundleDir);
  const rows: ListRow[] = [];
  for (const target of o.targets) {
    const dir = skillsDirFor(target, o.place, o.project);
    for (const s of bundle) {
      const path = join(dir, s.name);
      const ob = await observe(s, path);
      rows.push({ target, path, skill: s.name, state: ob.state, ...(s.version ? { bundledVersion: s.version } : {}), ...(ob.installedVersion ? { installedVersion: ob.installedVersion } : {}) });
    }
  }
  return rows;
}

function planOne(skill: BundledSkill, path: string, ob: Observed, force: boolean): SkillPlan {
  const action: SkillAction = { absent: "create", current: "none", outdated: "update", modified: force ? "replace" : "refuse", foreign: force ? "replace" : "refuse" }[ob.state] as SkillAction;
  return {
    skill: skill.name,
    path,
    state: ob.state,
    action,
    ...(skill.version ? { bundledVersion: skill.version } : {}),
    ...(ob.installedVersion ? { installedVersion: ob.installedVersion } : {}),
    changes: ob.changes,
    ...(ob.edited ? { edited: ob.edited } : {}),
    ...(ob.kind ? { kind: ob.kind } : {}),
  };
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

async function moveAside(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    // Another filesystem: copy (links stay links), then remove the original.
    await cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(from, { recursive: true, force: true });
  }
}

export async function installSkills(o: InstallOptions): Promise<InstallResult> {
  const bundle = await readBundle(o.bundleDir);
  const names = bundle.map((s) => s.name);
  for (const n of o.only ?? []) if (!names.includes(n)) throw new UsageError(`no bundled skill named "${n}" (bundled: ${names.join(", ")})`);
  const chosen = o.only?.length ? bundle.filter((s) => o.only!.includes(s.name)) : bundle;
  const dir = skillsDirFor(o.target, o.place, o.project);

  const observed = await Promise.all(chosen.map(async (s) => ({ s, path: join(dir, s.name), ob: await observe(s, join(dir, s.name)) })));
  const plans = observed.map(({ s, path, ob }) => planOne(s, path, ob, o.force === true));
  const refused = plans.some((p) => p.action === "refuse");
  const result = (wrote: boolean): InstallResult => ({ target: o.target, dir, plans, wrote, refused });
  if (o.dryRun || refused || plans.every((p) => p.action === "none")) return result(false);

  await mkdir(dir, { recursive: true });
  const backupDir = join(o.backupRoot, `${stamp((o.now ?? (() => new Date()))())}-${o.target}-${randomBytes(3).toString("hex")}`);
  let wrote = false;
  for (const [i, { s, path, ob }] of observed.entries()) {
    const plan = plans[i]!;
    if (plan.action === "none") continue;
    const tag = randomBytes(6).toString("hex");
    const temp = join(dir, `.${s.name}.pylot-tmp-${tag}`);
    const old = join(dir, `.${s.name}.pylot-old-${tag}`);
    try {
      // Stage the whole copy beside its destination, so the swap is a rename on one filesystem.
      for (const [rel, bytes] of s.files) {
        const p = join(temp, ...rel.split("/"));
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, bytes, { flag: "wx" });
      }
      const marker: Marker = { schema: MARKER_SCHEMA, skill: s.name, ...(o.cliVersion ? { cliVersion: o.cliVersion } : {}), files: Object.fromEntries([...s.files].map(([k, v]) => [k, sha(v)])) };
      await writeFile(join(temp, MARKER), JSON.stringify(marker, null, 2) + "\n", { flag: "wx" });
      await o.hooks?.beforeSwap?.(s.name);
      if ((await observe(s, path)).fingerprint !== ob.fingerprint) throw new SkillsError(`${path} changed while this ran; it was left as it is (run it again)`);
      if (ob.state === "absent") {
        await rename(temp, path);
      } else {
        await rename(path, old);
        try {
          await rename(temp, path);
        } catch (err) {
          await rename(old, path).catch(() => undefined);
          throw err;
        }
        if (plan.action === "replace") {
          const to = join(backupDir, s.name);
          await moveAside(old, to);
          plan.backup = to;
        } else {
          await rm(old, { recursive: true, force: true });
        }
      }
      wrote = true;
    } catch (err) {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
      if (err instanceof SkillsError) throw err;
      throw new SkillsError(`cannot install ${s.name} into ${path} (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    }
  }
  return result(wrote);
}

const list = (xs: string[]) => (xs.length > 6 ? `${xs.slice(0, 6).join(", ")} and ${xs.length - 6} more` : xs.join(", "));

export function describeChanges(c: Changes): string {
  const parts = [c.added.length ? `add ${list(c.added)}` : "", c.changed.length ? `change ${list(c.changed)}` : "", c.removed.length ? `remove ${list(c.removed)}` : ""].filter(Boolean);
  return parts.join("; ") || "no file changes";
}

/** Human-readable lines for an install result. */
export function renderInstall(r: InstallResult, dryRun: boolean): string {
  const lines: string[] = [];
  const would = (s: string) => (dryRun || r.refused ? `would ${s}` : s);
  for (const p of r.plans) {
    const v = p.bundledVersion ? ` ${p.bundledVersion}` : "";
    const from = p.installedVersion && p.installedVersion !== p.bundledVersion ? ` (installed: ${p.installedVersion})` : "";
    switch (p.action) {
      case "none":
        lines.push(`${p.skill}${v}: current in ${p.path}; nothing to change`);
        break;
      case "create":
        lines.push(`${p.skill}${v}: ${would("create")} ${p.path} (${p.changes.added.length} file${p.changes.added.length === 1 ? "" : "s"})`);
        break;
      case "update":
        lines.push(`${p.skill}${v}: ${would("update")} ${p.path}${from}: ${describeChanges(p.changes)}`);
        break;
      case "replace":
        lines.push(`${p.skill}${v}: ${would("replace")} ${p.path}, which ${why(p)}${p.backup ? `; previous copy moved to ${p.backup}` : "; the previous copy is moved to a backup"}`);
        break;
      case "refuse":
        lines.push(`${p.skill}: refusing to overwrite ${p.path}, which ${why(p)}; pass --force to replace it (the previous copy is moved to a backup)`);
        break;
    }
  }
  if (r.refused) lines.push("nothing was written");
  else if (dryRun) lines.push("dry run: nothing was written");
  else if (r.wrote) lines.push(`restart ${r.target === "claude" ? "Claude Code" : r.target === "codex" ? "Codex" : "the agent"} (or start a new session) to load the skills`);
  return lines.join("\n") + "\n";
}

function why(p: SkillPlan): string {
  if (p.state === "modified") return `was edited since pylot installed it (${list(p.edited ?? [])})`;
  if (p.kind === "symlink") return "is a symlink pylot did not create (another installer's?)";
  if (p.kind === "file") return "is a file, not a skill directory";
  return `pylot did not install (${describeChanges(p.changes)})`;
}
