import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoSpec } from "@pylot-devboxes/core";
import { parseClean, parseStatus, syncBakedRepo } from "./baked-sync.js";
import { nodeExec, nodeFs, run } from "./system.js";

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
} as Record<string, string>;
const git = async (cwd: string, ...args: string[]) => (await run(nodeExec, "git", args, { cwd, env })).stdout.trim();

/**
 * A remote with an old ref (`base`) and a newer `main` that adds files,
 * deletes one and edits one. `bake(sha)` unpacks `git archive <sha>` like the
 * image build does (no .git), plus gitignored bake output.
 */
async function world() {
  const root = await mkdtemp(join(tmpdir(), "devbox-baked-sync-"));
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  await git(root, "clone", remote, work);
  await writeFile(join(work, ".gitignore"), "node_modules/\n");
  await writeFile(join(work, "app.rb"), "v1\n");
  await writeFile(join(work, "old_spec.rb"), "old\n");
  await git(work, "add", "-A");
  await git(work, "commit", "-m", "base");
  await git(work, "push", "origin", "HEAD:refs/heads/base");
  const base = await git(work, "rev-parse", "HEAD");
  await mkdir(join(work, "lib", "fix"), { recursive: true });
  await writeFile(join(work, "lib", "fix", "fix.rb"), "the fix\n");
  await writeFile(join(work, "fix_spec.rb"), "spec of the fix\n");
  await writeFile(join(work, "app.rb"), "v2\n");
  // Only main ignores generated/: at base it is an ordinary (untracked) path.
  await writeFile(join(work, ".gitignore"), "node_modules/\ngenerated/\n");
  await git(work, "rm", "-q", "old_spec.rb");
  await git(work, "add", "-A");
  await git(work, "commit", "-m", "fix");
  await git(work, "push", "origin", "HEAD:refs/heads/main");
  const main = await git(work, "rev-parse", "HEAD");

  const bake = async (sha: string, name: string) => {
    const dir = join(root, name);
    await mkdir(dir);
    const tar = join(root, `${name}.tar`);
    await git(work, "archive", "--format=tar", "-o", tar, sha);
    await run(nodeExec, "tar", ["-xf", tar, "-C", dir]);
    await mkdir(join(dir, "node_modules", "dep"), { recursive: true });
    await writeFile(join(dir, "node_modules", "dep", "index.js"), "baked\n");
    await mkdir(join(dir, "generated"));
    await writeFile(join(dir, "generated", "out.txt"), "bake output\n");
    return dir;
  };
  const sync = async (dir: string, ref: string) => {
    const warnings: string[] = [];
    const spec: RepoSpec = { repo: "acme/web", ref, clone: { filter: "none" } };
    await syncBakedRepo({ exec: nodeExec, fs: nodeFs }, { spec, path: "web", dir, url: `file://${remote}`, exec: { env }, warn: (m) => warnings.push(m) });
    return warnings;
  };
  return { root, base, main, bake, sync };
}

describe("syncBakedRepo with real git", () => {
  it("booting an older ref from a newer bake leaves exactly the ref's files, plus gitignored bake output", async () => {
    const w = await world();
    try {
      const dir = await w.bake(w.main, "img");
      const warnings = await w.sync(dir, "base");
      expect(await git(dir, "rev-parse", "HEAD")).toBe(w.base);
      expect(await git(dir, "status", "--porcelain")).toBe("");
      expect((await readdir(dir)).sort()).toEqual([".git", ".gitignore", "app.rb", "node_modules", "old_spec.rb"]);
      expect(await readFile(join(dir, "app.rb"), "utf8")).toBe("v1\n");
      expect(await readFile(join(dir, "node_modules", "dep", "index.js"), "utf8")).toBe("baked\n");
      expect(warnings).toEqual([
        "web: the image's files differ from the ref (3 paths: .gitignore, app.rb, old_spec.rb); reset to origin base (baked changes to tracked files discarded)",
        "web: removed 3 untracked paths absent from origin base (fix_spec.rb, generated/, lib/); gitignored files kept",
      ]);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });

  it("forward drift: files deleted upstream since the bake do not survive", async () => {
    const w = await world();
    try {
      const dir = await w.bake(w.base, "img");
      await w.sync(dir, "main");
      expect(await git(dir, "rev-parse", "HEAD")).toBe(w.main);
      expect(await git(dir, "status", "--porcelain")).toBe("");
      // generated/ is ignored at main, so it stays.
      expect((await readdir(dir)).sort()).toEqual([".git", ".gitignore", "app.rb", "fix_spec.rb", "generated", "lib", "node_modules"]);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });

  it("ignore rules come from the ref: a path only the newer image ignores is removed after the reset", async () => {
    const w = await world();
    try {
      // The image is base, except that its .gitignore (a tracked difference) also ignores generated/.
      // Nothing else is untracked, so only a clean after the reset, under the ref's rules, removes it.
      const dir = await w.bake(w.base, "img");
      await writeFile(join(dir, ".gitignore"), "node_modules/\ngenerated/\n");
      expect(await w.sync(dir, "base")).toEqual([
        "web: the image's files differ from the ref (1 path: .gitignore); reset to origin base (baked changes to tracked files discarded)",
        "web: removed 1 untracked path absent from origin base (generated/); gitignored files kept",
      ]);
      expect((await readdir(dir)).includes("generated")).toBe(false);
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("node_modules/\n");
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });

  it("a bake that already matches the ref is left untouched: no reset, no clean, no warning", async () => {
    const w = await world();
    try {
      const dir = await w.bake(w.main, "img");
      const { mtimeMs } = await stat(join(dir, "app.rb"));
      expect(await w.sync(dir, "main")).toEqual([]);
      expect(await git(dir, "status", "--porcelain")).toBe("");
      expect((await stat(join(dir, "app.rb"))).mtimeMs).toBe(mtimeMs);
    } finally {
      await rm(w.root, { recursive: true, force: true });
    }
  });
});

describe("baked-sync parsers", () => {
  it("splits porcelain status into tracked changes and untracked paths", () => {
    expect(parseStatus(" M a.rb\n D b.rb\n?? c/\n?? d.rb\n")).toEqual({ tracked: ["a.rb", "b.rb"], untracked: ["c/", "d.rb"] });
    expect(parseStatus("")).toEqual({ tracked: [], untracked: [] });
  });

  it("reads removed paths from git clean output", () => {
    expect(parseClean("Removing a.rb\nRemoving lib/\n")).toEqual(["a.rb", "lib/"]);
  });
});
