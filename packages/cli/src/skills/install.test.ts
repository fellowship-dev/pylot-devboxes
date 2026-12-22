import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { bundledSkillsDir, installSkills, listSkills, MARKER, renderInstall, SkillsError, skillsDirFor, type InstallOptions, type SkillsPlace } from "./install.js";

let root: string;
let home: string;
let bundle: string;
let place: SkillsPlace;

const SKILL = (name: string, version = "2.5.2", body = "body") => `---\nname: ${name}\ndescription: d\nmetadata:\n  version: ${version}\n---\n\n${body}\n`;

async function writeBundle(dir: string, skills: Record<string, Record<string, string>>) {
  await rm(dir, { recursive: true, force: true });
  for (const [name, files] of Object.entries(skills)) {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(dir, name, rel, ".."), { recursive: true });
      await writeFile(join(dir, name, rel), text);
    }
  }
}

/** Every path under dir (links not followed) with file text or link target. */
async function tree(dir: string, base = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    const s = await lstat(p);
    const rel = p.slice(base.length);
    if (s.isSymbolicLink()) out[rel] = `-> ${await readlink(p)}`;
    else if (s.isDirectory()) Object.assign(out, await tree(p, base));
    else out[rel] = await readFile(p, "utf8");
  }
  return out;
}

const opts = (extra: Partial<InstallOptions> = {}): InstallOptions => ({ target: "claude", place, bundleDir: bundle, cliVersion: "2.5.2", backupRoot: join(root, "state", "skill-backups"), ...extra });
const claudeSkills = () => join(home, ".claude", "skills");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pylot skills "));
  home = join(root, "home dir");
  await mkdir(home, { recursive: true });
  bundle = join(root, "pkg", "skills");
  await writeBundle(bundle, { "pylot-cli": { "SKILL.md": SKILL("pylot-cli"), "references/a.md": "ref a" }, "devbox-recipe": { "SKILL.md": SKILL("devbox-recipe") } });
  place = { env: {}, home, cwd: join(root, "project") };
});

describe("where skills go", () => {
  it("claude honours CLAUDE_CONFIG_DIR; codex and agents share ~/.agents/skills; --project uses the working directory", () => {
    expect(skillsDirFor("claude", place)).toBe(join(home, ".claude", "skills"));
    expect(skillsDirFor("claude", { ...place, env: { CLAUDE_CONFIG_DIR: "/cfg/claude" } })).toBe("/cfg/claude/skills");
    expect(skillsDirFor("claude", { ...place, env: { CLAUDE_CONFIG_DIR: "  " } })).toBe(join(home, ".claude", "skills"));
    expect(skillsDirFor("codex", place)).toBe(join(home, ".agents", "skills"));
    expect(skillsDirFor("agents", place)).toBe(join(home, ".agents", "skills"));
    expect(skillsDirFor("claude", place, true)).toBe(join(place.cwd, ".claude", "skills"));
    expect(skillsDirFor("codex", place, true)).toBe(join(place.cwd, ".agents", "skills"));
  });

  it("finds the bundle in the published package, else in the workspace checkout", async () => {
    expect(bundledSkillsDir(join(root, "pkg", "dist", "bin.js"))).toBe(bundle);
    const repo = join(root, "repo");
    await writeBundle(join(repo, "skills"), { "pylot-cli": { "SKILL.md": SKILL("pylot-cli") } });
    expect(bundledSkillsDir(join(repo, "packages", "cli", "dist", "bin.js"))).toBe(join(repo, "skills"));
    expect(bundledSkillsDir(join(root, "nowhere", "dist", "bin.js"))).toBeUndefined();
  });
});

describe("pylot skills install", () => {
  it("a dry run reports and writes nothing, not even a directory", async () => {
    const r = await installSkills(opts({ dryRun: true }));
    expect(r.plans.map((p) => [p.skill, p.action])).toEqual([["devbox-recipe", "create"], ["pylot-cli", "create"]]);
    expect(r.wrote).toBe(false);
    expect(await readdir(home)).toEqual([]);
    expect(renderInstall(r, true)).toMatch(/would create[\s\S]*dry run: nothing was written/);
  });

  it("installs every bundled file plus a marker, and a second run changes nothing", async () => {
    const r = await installSkills(opts());
    expect(r.wrote).toBe(true);
    const t = await tree(claudeSkills());
    expect(Object.keys(t).sort()).toEqual([`/devbox-recipe/${MARKER}`, "/devbox-recipe/SKILL.md", `/pylot-cli/${MARKER}`, "/pylot-cli/SKILL.md", "/pylot-cli/references/a.md"]);
    expect(t["/pylot-cli/references/a.md"]).toBe("ref a");
    expect(JSON.parse(t[`/pylot-cli/${MARKER}`]!)).toMatchObject({ schema: "pylot.skill", skill: "pylot-cli", cliVersion: "2.5.2" });

    const again = await installSkills(opts());
    expect(again.plans.every((p) => p.action === "none")).toBe(true);
    expect(again.wrote).toBe(false);
    expect(await tree(claudeSkills())).toEqual(t);
    expect((await readdir(claudeSkills())).sort()).toEqual(["devbox-recipe", "pylot-cli"]); // no temp or old dirs left
  });

  it("installs only the named skills; an unknown name is a usage error", async () => {
    await installSkills(opts({ only: ["pylot-cli"] }));
    expect(await readdir(claudeSkills())).toEqual(["pylot-cli"]);
    await expect(installSkills(opts({ only: ["nope"] }))).rejects.toThrow(/no bundled skill named "nope"/);
  });

  it("updates its own unedited copy to a new bundle, removing files the bundle dropped", async () => {
    await installSkills(opts());
    await writeBundle(bundle, { "pylot-cli": { "SKILL.md": SKILL("pylot-cli", "2.6.0", "new"), "references/b.md": "ref b" }, "devbox-recipe": { "SKILL.md": SKILL("devbox-recipe") } });
    const dry = await installSkills(opts({ dryRun: true, cliVersion: "2.6.0" }));
    const p = dry.plans.find((x) => x.skill === "pylot-cli")!;
    expect(p).toMatchObject({ state: "outdated", action: "update", installedVersion: "2.5.2", bundledVersion: "2.6.0", changes: { added: ["references/b.md"], changed: ["SKILL.md"], removed: ["references/a.md"] } });
    await installSkills(opts({ cliVersion: "2.6.0" }));
    const t = await tree(join(claudeSkills(), "pylot-cli"));
    expect(Object.keys(t).sort()).toEqual([`/${MARKER}`, "/SKILL.md", "/references/b.md"]);
    expect(t["/SKILL.md"]).toContain("new");
    expect(await readdir(join(root, "state")).catch(() => [])).toEqual([]); // an update of pylot's own copy keeps no backup
  });

  it("refuses an edited copy without --force and then writes nothing at all, for any skill", async () => {
    await installSkills(opts());
    await writeFile(join(claudeSkills(), "pylot-cli", "SKILL.md"), "my edits");
    await rm(join(claudeSkills(), "devbox-recipe"), { recursive: true });
    const before = await tree(home);
    const r = await installSkills(opts());
    expect(r.refused).toBe(true);
    expect(r.plans.find((p) => p.skill === "pylot-cli")).toMatchObject({ state: "modified", action: "refuse", edited: ["SKILL.md"] });
    expect(await tree(home)).toEqual(before); // devbox-recipe was not created either
    expect(renderInstall(r, false)).toMatch(/refusing to overwrite .*edited since pylot installed it \(SKILL\.md\); pass --force[\s\S]*nothing was written/);
  });

  it("an added file in pylot's copy also counts as an edit", async () => {
    await installSkills(opts());
    await writeFile(join(claudeSkills(), "pylot-cli", "notes.md"), "mine");
    const r = await installSkills(opts({ dryRun: true }));
    expect(r.plans.find((p) => p.skill === "pylot-cli")).toMatchObject({ state: "modified", edited: ["notes.md"] });
  });

  it("refuses a foreign directory (no marker); --force moves it to a backup and installs", async () => {
    await mkdir(join(claudeSkills(), "pylot-cli"), { recursive: true });
    await writeFile(join(claudeSkills(), "pylot-cli", "SKILL.md"), "someone else's skill");
    const refused = await installSkills(opts());
    expect(refused.plans.find((p) => p.skill === "pylot-cli")).toMatchObject({ state: "foreign", kind: "directory", action: "refuse" });

    const forced = await installSkills(opts({ force: true }));
    const p = forced.plans.find((x) => x.skill === "pylot-cli")!;
    expect(p.action).toBe("replace");
    expect(p.backup).toMatch(/skill-backups\/.*-claude-.*\/pylot-cli$/);
    expect(await readFile(join(p.backup!, "SKILL.md"), "utf8")).toBe("someone else's skill");
    expect(await readFile(join(claudeSkills(), "pylot-cli", "SKILL.md"), "utf8")).toBe(SKILL("pylot-cli"));
  });

  it("a foreign copy identical to the bundle is current and left untouched (no marker added)", async () => {
    await writeBundle(join(claudeSkills()), { "pylot-cli": { "SKILL.md": SKILL("pylot-cli"), "references/a.md": "ref a" } });
    const r = await installSkills(opts({ only: ["pylot-cli"] }));
    expect(r.plans[0]).toMatchObject({ state: "current", action: "none" });
    expect(await readdir(join(claudeSkills(), "pylot-cli"))).not.toContain(MARKER);
  });

  it("a symlink (another installer's) is foreign; --force replaces the link and never touches what it points at", async () => {
    const elsewhere = join(home, ".agents", "skills", "pylot-cli");
    await writeBundle(join(home, ".agents", "skills"), { "pylot-cli": { "SKILL.md": "linked copy" } });
    await mkdir(claudeSkills(), { recursive: true });
    await symlink(elsewhere, join(claudeSkills(), "pylot-cli"));
    const r = await installSkills(opts({ only: ["pylot-cli"] }));
    expect(r.plans[0]).toMatchObject({ state: "foreign", kind: "symlink", action: "refuse" });
    expect(renderInstall(r, false)).toMatch(/is a symlink pylot did not create/);

    const f = await installSkills(opts({ only: ["pylot-cli"], force: true }));
    expect((await lstat(join(claudeSkills(), "pylot-cli"))).isDirectory()).toBe(true);
    expect(await readFile(join(elsewhere, "SKILL.md"), "utf8")).toBe("linked copy");
    expect(await readlink(f.plans[0]!.backup!)).toBe(elsewhere);
  });

  it("a destination that changes between plan and swap is left alone, with no temp directory behind", async () => {
    await installSkills(opts());
    await writeBundle(bundle, { "pylot-cli": { "SKILL.md": SKILL("pylot-cli", "2.6.0") }, "devbox-recipe": { "SKILL.md": SKILL("devbox-recipe") } });
    const racing = join(claudeSkills(), "pylot-cli", "SKILL.md");
    await expect(
      installSkills(opts({ hooks: { beforeSwap: async (s) => void (s === "pylot-cli" && (await writeFile(racing, "edited meanwhile"))) } })),
    ).rejects.toThrow(SkillsError);
    expect(await readFile(racing, "utf8")).toBe("edited meanwhile");
    expect((await readdir(claudeSkills())).sort()).toEqual(["devbox-recipe", "pylot-cli"]);
  });

  it("ls reports each target's state; codex and agents read the same directory", async () => {
    await installSkills(opts({ target: "codex", only: ["pylot-cli"] }));
    const rows = await listSkills({ bundleDir: bundle, place, targets: ["claude", "agents"] });
    expect(rows.map((r) => [r.target, r.skill, r.state])).toEqual([
      ["claude", "devbox-recipe", "absent"],
      ["claude", "pylot-cli", "absent"],
      ["agents", "devbox-recipe", "absent"],
      ["agents", "pylot-cli", "current"],
    ]);
    expect(rows[3]).toMatchObject({ bundledVersion: "2.5.2", installedVersion: "2.5.2" });
  });

  it("a bundle without skills is an error", async () => {
    await writeBundle(bundle, {});
    await mkdir(bundle, { recursive: true });
    await expect(installSkills(opts())).rejects.toThrow(/no skills found/);
  });
});
