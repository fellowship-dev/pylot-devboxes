import { describe, expect, it } from "vitest";
import type { RepoSpec } from "@pylot-devboxes/core";
import { cloneSteps, sparseStep, transferFlags } from "./clone.js";
import { Persister } from "./persist.js";
import { silentLogger } from "./system.js";
import { DEVBOX_ID as ID, MemoryStore } from "./test-support/fakes.js";

const URL = "https://github.com/acme/web.git";
const DIR = "/workspace/web";
const SHA = "a".repeat(40);
const lines = (spec: RepoSpec) => cloneSteps(spec, DIR).map((s) => `${s.inRepo ? "[repo] " : ""}git ${s.args.join(" ")}`);

describe("cloneSteps", () => {
  it("defaults to a blobless partial clone", () => {
    expect(lines({ repo: "acme/web" })).toEqual([`git clone --filter=blob:none -- ${URL} ${DIR}`]);
    expect(lines({ repo: "acme/web", ref: "main" })).toEqual([`git clone --filter=blob:none --branch main -- ${URL} ${DIR}`]);
    expect(lines({ repo: "acme/web", clone: {} })).toEqual([`git clone --filter=blob:none -- ${URL} ${DIR}`]);
  });

  it("filter none is the legacy full clone; tree:0 is passed through", () => {
    expect(lines({ repo: "acme/web", ref: "main", clone: { filter: "none" } })).toEqual([`git clone --branch main -- ${URL} ${DIR}`]);
    expect(lines({ repo: "acme/web", clone: { filter: "tree:0" } })).toEqual([`git clone --filter=tree:0 -- ${URL} ${DIR}`]);
  });

  it("depth makes a shallow clone, with or without a filter", () => {
    expect(lines({ repo: "acme/web", ref: "main", clone: { depth: 1 } })).toEqual([`git clone --filter=blob:none --depth 1 --branch main -- ${URL} ${DIR}`]);
    expect(lines({ repo: "acme/web", clone: { filter: "none", depth: 50 } })).toEqual([`git clone --depth 50 -- ${URL} ${DIR}`]);
  });

  it("sparse (cone): no-checkout clone, cone set inside the repo, then checkout", () => {
    expect(lines({ repo: "acme/web", ref: "main", clone: { sparse: ["apps/web", "lib"] } })).toEqual([
      `git clone --no-checkout --filter=blob:none --branch main -- ${URL} ${DIR}`,
      "[repo] git sparse-checkout set --cone -- apps/web lib",
      "[repo] git checkout --quiet",
    ]);
  });

  it("sparse (patterns): non-cone gitignore-style patterns, negations passed verbatim after --", () => {
    const patterns = ["/*", "!/.procedure-output/", "/.procedure-output/invocations/"];
    expect(lines({ repo: "acme/web", ref: "main", clone: { sparse: { patterns } } })).toEqual([
      `git clone --no-checkout --filter=blob:none --branch main -- ${URL} ${DIR}`,
      "[repo] git sparse-checkout set --no-cone -- /* !/.procedure-output/ /.procedure-output/invocations/",
      "[repo] git checkout --quiet",
    ]);
    expect(sparseStep({ repo: "a/b", clone: { sparse: { patterns } } })[0]!.args).toEqual(["sparse-checkout", "set", "--no-cone", "--", ...patterns]);
  });

  it("a frozen SHA: no-checkout clone (with every option), sparse set, fetch by SHA at depth, detached checkout", () => {
    expect(lines({ repo: "acme/web", ref: SHA })).toEqual([
      `git clone --no-checkout --filter=blob:none -- ${URL} ${DIR}`,
      `[repo] git fetch --quiet origin ${SHA}`,
      "[repo] git checkout --quiet --detach FETCH_HEAD",
    ]);
    expect(lines({ repo: "acme/web", ref: SHA, clone: { filter: "tree:0", depth: 1, sparse: ["app"] } })).toEqual([
      `git clone --no-checkout --filter=tree:0 --depth 1 -- ${URL} ${DIR}`,
      "[repo] git sparse-checkout set --cone -- app",
      `[repo] git fetch --quiet --depth 1 origin ${SHA}`,
      "[repo] git checkout --quiet --detach FETCH_HEAD",
    ]);
    expect(lines({ repo: "acme/web", ref: SHA, clone: { filter: "none" } })[0]).toBe(`git clone --no-checkout -- ${URL} ${DIR}`);
  });

  it("transferFlags and sparseStep, used by the baked fast-forward", () => {
    expect(transferFlags({ repo: "a/b" })).toEqual(["--filter=blob:none"]);
    expect(transferFlags({ repo: "a/b", clone: { filter: "none" } })).toEqual([]);
    expect(transferFlags({ repo: "a/b", clone: { depth: 3 } })).toEqual(["--filter=blob:none", "--depth", "3"]);
    expect(sparseStep({ repo: "a/b" })).toEqual([]);
  });
});

describe("real Git: blobless sparse clone → checkpoint → restore", () => {
  const cases: { name: string; spec: (sha: string) => RepoSpec }[] = [
    { name: "cone", spec: () => ({ repo: "acme/web", ref: "main", clone: { sparse: ["app", "archives/keep"] } }) },
    { name: "patterns", spec: () => ({ repo: "acme/web", ref: "main", clone: { sparse: { patterns: ["/*", "!/archives/", "/archives/keep/"] } } }) },
    { name: "patterns at a pinned SHA", spec: (sha) => ({ repo: "acme/web", ref: sha, clone: { sparse: { patterns: ["/*", "!/archives/", "/archives/keep/"] } } }) },
  ];

  for (const c of cases) {
    it(`${c.name}: fetches only matching blobs, checkpoints WIP without dropping the rest, restores it`, async () => {
      const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
      const { existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { nodeExec, nodeFs, run } = await import("./system.js");
      const root = await mkdtemp(join(tmpdir(), "devbox-clone-git-"));
      // github.com is rewritten to local repos, the way the credential proxy's insteadOf rewrites it in a devbox.
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.file://${root}/.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/",
      } as Record<string, string>;
      const git = async (cwd: string, ...args: string[]) => (await run(nodeExec, "git", args, { cwd, env })).stdout.trim();
      const clone = async (spec: RepoSpec, dir: string) => {
        for (const s of cloneSteps(spec, dir)) await git(s.inRepo ? dir : root, ...s.args);
      };
      const missing = async (dir: string) => (await git(dir, "rev-list", "--objects", "--all", "--missing=print")).split("\n").filter((l) => l.startsWith("?")).length;
      try {
        // Upstream: acme/web with an app dir and a big generated archive dir, one small part of which is wanted.
        const seed = join(root, "seed");
        const remote = join(root, "acme", "web.git");
        await mkdir(join(seed, "app"), { recursive: true });
        await mkdir(join(seed, "archives", "old"), { recursive: true });
        await mkdir(join(seed, "archives", "keep"), { recursive: true });
        await writeFile(join(seed, "README"), "readme\n");
        await writeFile(join(seed, "app", "main.ts"), "v1\n");
        await writeFile(join(seed, "archives", "old", "dump.tar.gz"), "huge\n");
        await writeFile(join(seed, "archives", "keep", "index.json"), "{}\n");
        await git(root, "init", "--quiet", "--bare", remote);
        // What GitHub's server allows (local transports do not pass GIT_CONFIG_* to upload-pack).
        await git(remote, "config", "uploadpack.allowFilter", "true");
        await git(remote, "config", "uploadpack.allowReachableSHA1InWant", "true");
        await git(seed, "init", "--quiet", "-b", "main");
        await git(seed, "add", "-A");
        await git(seed, "commit", "--quiet", "-m", "base");
        await git(seed, "push", "--quiet", remote, "main");
        const spec = c.spec(await git(seed, "rev-parse", "HEAD"));

        const a = join(root, "A");
        await clone(spec, a);
        expect(existsSync(join(a, "app", "main.ts"))).toBe(true);
        expect(existsSync(join(a, "archives", "keep", "index.json"))).toBe(true);
        expect(existsSync(join(a, "archives", "old"))).toBe(false);
        expect(await git(a, "config", "remote.origin.partialclonefilter")).toBe("blob:none");
        expect(await missing(a)).toBe(1); // only dump.tar.gz was never downloaded
        const baseSha = await git(a, "rev-parse", "HEAD");

        // A later pinned-SHA fetch works in the blobless clone.
        await writeFile(join(seed, "app", "main.ts"), "upstream\n");
        await git(seed, "commit", "--quiet", "-am", "upstream");
        await git(seed, "push", "--quiet", remote, "main");
        const upstream = await git(seed, "rev-parse", "HEAD");
        await git(a, "fetch", "--quiet", "origin", upstream);
        expect(await git(a, "show", `${upstream}:app/main.ts`)).toBe("upstream");

        await writeFile(join(a, "app", "main.ts"), "v2\n");
        await writeFile(join(a, "app", "new.ts"), "new\n");
        await mkdir(join(root, "run"));
        const store = new MemoryStore();
        const persister = new Persister({ exec: nodeExec, fs: nodeFs, logger: silentLogger, store, runDir: join(root, "run") });
        const result = await persister.checkpoint(
          { devboxId: ID, harness: "claude", repos: [{ repo: "acme/web", path: "web", dir: a, baseSha, sparse: true }], home: root, sessionDirs: [], gitEnv: env },
          "test",
        );
        expect(result).toMatchObject({ ok: true, branches: [`acme/web:devbox/${ID}`] });
        // The pushed WIP keeps the unchecked-out files and carries the edits; the agent's index is untouched.
        const files = (await git(root, "--git-dir", remote, "ls-tree", "-r", "--name-only", `devbox/${ID}`)).split("\n");
        expect(files.sort()).toEqual(["README", "app/main.ts", "app/new.ts", "archives/keep/index.json", "archives/old/dump.tar.gz"]);
        expect(await git(a, "status", "--porcelain")).toBe("M app/main.ts\n?? app/new.ts");

        // Restore into a fresh blobless sparse clone, as the supervisor does.
        const b = join(root, "B");
        await clone(spec, b);
        await git(b, "fetch", "--quiet", "origin", `refs/heads/devbox/${ID}:refs/remotes/origin/devbox/${ID}`);
        await git(b, "checkout", "--quiet", "-B", `devbox/${ID}`, `origin/devbox/${ID}`);
        expect(await readFile(join(b, "app", "main.ts"), "utf8")).toBe("v2\n");
        expect(await readFile(join(b, "app", "new.ts"), "utf8")).toBe("new\n");
        expect(existsSync(join(b, "archives", "old"))).toBe(false);
        expect(await git(b, "status", "--porcelain")).toBe("");
        // Blobs outside the checkout are still fetched on demand.
        expect(await git(b, "show", "HEAD:archives/old/dump.tar.gz")).toBe("huge");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
