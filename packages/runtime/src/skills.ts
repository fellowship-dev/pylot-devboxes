import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import { CAPTURE_LIMITS, type HarnessId, type SkillEvidenceMethod } from "@pylot-devboxes/core";

/**
 * Skill-use detection and skill definition evidence for agent traces
 * (docs/adr/0008-telemetry.md). A skill name is an observation; whether the
 * skill loaded is decided by the matching tool result, not here.
 *
 * What counts as a skill file: a `SKILL.md` that is a direct child directory of a skill root. The roots are the
 * standard ones (`.claude/skills`, `.agents/skills`, `.codex/skills` in each repository and in the agent home, and
 * the agent home's `.claude/plugins` tree, where a plugin's `skills/<name>/SKILL.md` lives) plus any the operator
 * configured (`skillRoots`, absolute or repository-relative), which is how a repository that vendors its own skills
 * (say under `skills/`) makes them count. A file named SKILL.md anywhere else, such as documentation in a
 * repository, is an ordinary file and is not a skill use.
 *
 * Supported evidence per harness (core's HARNESS_SKILL_DETECTION):
 * - claude: the `Skill` tool, and a read of a skill file through `Read` or a plain read command in `Bash`.
 * - codex: a plain read command (one `cat`, `head`, `tail`, `sed -n` or `bat` on one skill file, no pipe,
 *   redirect, `&&` or substitution) in `shell`. Codex has no skill invocation event.
 * - opencode and anything else: unsupported (no detection, never reported as zero use).
 */

export interface DetectedSkill {
  skill: string;
  method: Exclude<SkillEvidenceMethod, "typed">;
  /** The skill file that was read (file_read only), normalised and inside a skill root. */
  path?: string;
}

interface Root {
  dir: string;
  kind: "direct" | "plugin";
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A recorded skill version looks like a version: no spaces, `=`, `:` or other field syntax, and short. */
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

export class SkillRoots {
  readonly roots: Root[];
  private readonly repoDirs: string[];
  private readonly home: string;

  constructor(o: { repoDirs: string[]; home: string; extra?: string[] }) {
    this.repoDirs = o.repoDirs.map((d) => posix.normalize(d));
    this.home = posix.normalize(o.home);
    const roots: Root[] = [];
    for (const base of [...this.repoDirs, this.home]) for (const d of [".claude/skills", ".agents/skills", ".codex/skills"]) roots.push({ dir: posix.join(base, d), kind: "direct" });
    roots.push({ dir: posix.join(this.home, ".claude/plugins"), kind: "plugin" });
    for (const e of o.extra ?? []) {
      if (e.split("/").includes("..")) continue;
      if (e.startsWith("/")) roots.push({ dir: posix.normalize(e), kind: "direct" });
      else for (const r of this.repoDirs) roots.push({ dir: posix.join(r, e), kind: "direct" });
    }
    this.roots = roots;
  }

  /** The skill a path names, if it is a SKILL.md inside a skill root. Paths are normalised, so `..` cannot escape a root. */
  fromPath(raw: string, cwd?: string): { skill: string; path: string } | undefined {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) return undefined;
    const expanded = raw === "~" || raw.startsWith("~/") ? posix.join(this.home, raw.slice(1)) : raw;
    // A relative path is relative to the turn's own working directory; only without one is it tried against each repository.
    const base = cwd !== undefined && cwd.startsWith("/") ? [posix.normalize(cwd)] : this.repoDirs;
    const candidates = expanded.startsWith("/") ? [posix.normalize(expanded)] : base.map((r) => posix.join(r, expanded));
    for (const abs of candidates) {
      for (const root of this.roots) {
        if (!abs.startsWith(`${root.dir}/`)) continue;
        const rest = abs.slice(root.dir.length + 1);
        const m = root.kind === "direct" ? new RegExp(`^(${NAME.source.slice(1, -1)})/SKILL\\.md$`).exec(rest) : /(?:^|\/)skills\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/SKILL\.md$/.exec(rest);
        if (m) return { skill: m[1]!, path: abs };
      }
    }
    return undefined;
  }

  /** Where a skill invoked by name would live, root by root. */
  candidates(skill: string): string[] {
    return this.roots.filter((r) => r.kind === "direct").map((r) => posix.join(r.dir, skill, "SKILL.md"));
  }

  /** Whether a resolved real path lies inside one of the roots (realpath'd by the caller's fs). */
  contains(real: string, fs: SkillFs): boolean {
    return this.roots.some((r) => {
      const root = fs.realpath(r.dir) ?? r.dir;
      return real.startsWith(`${root}/`);
    });
  }
}

const READ_COMMANDS = new Set(["cat", "head", "tail", "bat", "sed"]);

/**
 * Words of a plain shell command, or undefined when it is anything more: an unquoted pipe, redirect, `;`, `&`,
 * parenthesis, backtick, `$` (substitution or expansion) or backslash.
 */
function shellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let cur = "";
  let started = false;
  let quote: "'" | '"' | undefined;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (quote === '"' && (ch === "$" || ch === "`" || ch === "\\")) return undefined;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else if ("|;&<>()`$\\".includes(ch)) return undefined;
    else {
      cur += ch;
      started = true;
    }
  }
  if (quote) return undefined;
  if (started) words.push(cur);
  return words;
}

/** The skill file a plain read command reads, or undefined. `bash -lc "cat x"` is unwrapped once. */
function skillFromShell(command: string, roots: SkillRoots, cwd?: string): { skill: string; path: string } | undefined {
  let words = shellWords(command);
  if (words && words.length === 3 && /^(?:ba|z|da)?sh$/.test(posix.basename(words[0]!)) && /^-[a-z]*c$/.test(words[1]!)) words = shellWords(words[2]!);
  if (!words || words.length < 2) return undefined;
  const cmd = posix.basename(words[0]!);
  if (!READ_COMMANDS.has(cmd)) return undefined;
  const args = words.slice(1);
  if (cmd === "sed" && (!args.includes("-n") || args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === "--in-place"))) return undefined;
  const files = args.filter((a) => /SKILL\.md$/.test(a));
  if (files.length !== 1) return undefined;
  for (const a of args) {
    if (a === files[0] || a.startsWith("-")) continue;
    // Other words may only be a count (head/tail -n 20) or a sed print range.
    if (/^\d+$/.test(a)) continue;
    if (cmd === "sed" && /^\d+(,\d+)?p$/.test(a)) continue;
    return undefined;
  }
  return roots.fromPath(files[0]!, cwd);
}

function obj(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" ? (input as Record<string, unknown>) : {};
}

/** The skill a tool call is trying to use, or undefined when it is not a skill invocation or skill-file read for this harness. */
export function detectSkillUse(harness: HarnessId | string, tool: string, input: unknown, roots?: SkillRoots, cwd?: string): DetectedSkill | undefined {
  const i = obj(input);
  if (harness === "claude") {
    if (tool === "Skill") {
      const name = i.skill ?? i.command ?? i.name;
      return typeof name === "string" && name.length > 0 && name.length <= CAPTURE_LIMITS.nameLength ? { skill: name, method: "skill_tool" } : undefined;
    }
    if (!roots) return undefined;
    if (tool === "Read") {
      const found = typeof i.file_path === "string" ? roots.fromPath(i.file_path, cwd) : undefined;
      return found ? { skill: found.skill, method: "file_read", path: found.path } : undefined;
    }
    if (tool === "Bash") {
      const found = typeof i.command === "string" ? skillFromShell(i.command, roots, cwd) : undefined;
      return found ? { skill: found.skill, method: "file_read", path: found.path } : undefined;
    }
    return undefined;
  }
  if (harness === "codex" && tool === "shell" && roots) {
    const found = typeof i.command === "string" ? skillFromShell(i.command, roots, cwd) : undefined;
    return found ? { skill: found.skill, method: "file_read", path: found.path } : undefined;
  }
  return undefined;
}

/** `/name ...` at the very start of a request: the operator asked for a skill or command. It is a request, not a load. */
export function typedSkillRequest(prompt: string): string | undefined {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_:.-]{0,127})(?=\s|$)/.exec(prompt);
  return m?.[1];
}

export interface SkillEvidence {
  /** sha256 of the SKILL.md as the runtime found it when the load completed. */
  hash: string;
  version?: string;
  description?: string;
  /** The file that was hashed. */
  path?: string;
}

export type SkillUnavailable = "not_found" | "ambiguous" | "unsafe" | "unreadable";
export type SkillEvidenceResult = SkillEvidence | { unavailable: SkillUnavailable };

/** The few filesystem operations skill evidence needs, so confinement can be tested without a real disk. */
export interface SkillFs {
  /** The file's bytes (a string is taken as its UTF-8 bytes), or undefined when unreadable. */
  readFile(path: string): Uint8Array | string | undefined;
  /** The canonical path, or undefined when it does not exist. */
  realpath(path: string): string | undefined;
  /** Whether the path itself is a symbolic link. */
  isSymlink(path: string): boolean;
  size(path: string): number | undefined;
}

export const MAX_SKILL_FILE_BYTES = 1_048_576;

export function nodeSkillFs(): SkillFs {
  const guard = <T>(f: () => T): T | undefined => {
    try {
      return f();
    } catch {
      return undefined;
    }
  };
  return {
    readFile: (p) => guard(() => readFileSync(p)),
    realpath: (p) => guard(() => realpathSync(p)),
    isSymlink: (p) => guard(() => lstatSync(p).isSymbolicLink()) ?? false,
    size: (p) => guard(() => statSync(p).size),
  };
}

function frontMatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.slice(0, CAPTURE_LIMITS.skillFileBytes));
  if (!m) return {};
  const out: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(lines[n]!);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (/^[>|][+-]?$/.test(value) || value === "") {
      const parts: string[] = [];
      while (n + 1 < lines.length && /^\s+\S/.test(lines[n + 1]!)) parts.push(lines[++n]!.trim());
      value = parts.join(" ");
    }
    out[kv[1]!] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/**
 * The definition of `skill` as found on disk now. With `exactPath` (the file the agent read) that file is hashed;
 * otherwise (a skill invoked by name) every root is searched, identical copies are one, differing copies are
 * "ambiguous" rather than a guess. A symlink, or a file whose real path is outside every root, is "unsafe"; a file
 * over the size cap or unreadable is "unreadable". Nothing is hashed at export time: this runs when the load
 * completes.
 */
export function readSkillEvidence(skill: string, o: { roots: SkillRoots; fs?: SkillFs; exactPath?: string }): SkillEvidenceResult {
  const fs = o.fs ?? nodeSkillFs();
  if (skill.includes("/") || skill.includes("..")) return { unavailable: "unsafe" };
  if (!NAME.test(skill)) return { unavailable: "not_found" };
  const targets = o.exactPath ? [o.exactPath] : o.roots.candidates(skill);
  const found: SkillEvidence[] = [];
  let unsafe = false;
  let unreadable = false;
  for (const target of targets) {
    const real = fs.realpath(target);
    if (real === undefined) continue;
    if (fs.isSymlink(target) || !o.roots.contains(real, fs)) {
      unsafe = true;
      continue;
    }
    const size = fs.size(real);
    const raw = size !== undefined && size <= MAX_SKILL_FILE_BYTES ? fs.readFile(real) : undefined;
    if (raw === undefined) {
      unreadable = true;
      continue;
    }
    // The hash is of the file's actual bytes (what sha256sum reports); only the front matter is read from decoded text.
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    const fm = frontMatter(Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, CAPTURE_LIMITS.skillFileBytes)).toString("utf8"));
    found.push({
      hash: createHash("sha256").update(bytes).digest("hex"),
      ...(fm.version && VERSION.test(fm.version) ? { version: fm.version } : {}),
      ...(fm.description ? { description: fm.description.slice(0, CAPTURE_LIMITS.skillDescriptionBytes * 2) } : {}),
      path: target,
    });
  }
  if (found.length === 0) return { unavailable: unsafe ? "unsafe" : unreadable ? "unreadable" : "not_found" };
  if (new Set(found.map((f) => f.hash)).size > 1) return { unavailable: "ambiguous" };
  return found[0]!;
}
