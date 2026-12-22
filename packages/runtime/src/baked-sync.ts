import { join } from "node:path";
import type { RepoSpec } from "@pylot-devboxes/core";
import { sparseStep, transferFlags } from "./clone.js";
import { run, type Exec, type ExecOptions, type Fs } from "./system.js";

/**
 * Bring a repo baked into the image to the recipe ref at boot, so the tree
 * matches that ref exactly.
 *
 * A bake archives the repo without `.git`. Boot initialises it, fetches the
 * ref and sets the index to the fetched commit without touching files, then
 * compares the tree with that commit:
 *
 *  - tracked files that differ (the ref moved, or the bake edited them) are
 *    reset with `reset --hard`;
 *  - untracked files (in the image but not at the ref: later commits when the
 *    ref is older than the bake, or files deleted upstream since it) are
 *    removed with `git clean -fd`;
 *  - gitignored files stay. `-x` is deliberately not used: `node_modules`,
 *    build caches and decrypted config are what the bake is for.
 *
 * A tree that already matches is left alone, so file-watching dev servers do
 * not restart. Each change is reported as a clone-phase warning with the
 * affected paths.
 *
 * A repo that does have `.git` is fast-forwarded. When that fails it is reset
 * and cleaned the same way.
 */
export interface BakedSyncOptions {
  spec: RepoSpec;
  /** Workspace path, used in warnings. */
  path: string;
  dir: string;
  url: string;
  /** cwd is set to `dir`. */
  exec: Omit<ExecOptions, "cwd">;
  warn(message: string): void;
}

export async function syncBakedRepo(deps: { exec: Exec; fs: Fs }, o: BakedSyncOptions): Promise<void> {
  const { exec, fs } = deps;
  const opts = { ...o.exec, cwd: o.dir };
  const git = (args: string[]) => run(exec, "git", args, opts);
  if (!(await fs.exists(o.dir))) throw new Error(`baked repo ${o.spec.repo} missing at ${o.dir}`);
  const ref = o.spec.ref ?? "HEAD";
  // Same partial/shallow fetch as a clone; sparse is applied once the index exists.
  const fetch = ["fetch", "--quiet", ...transferFlags(o.spec), "origin", ref];
  const reset = async (why: string) => {
    await git(["reset", "--quiet", "--hard", "FETCH_HEAD"]);
    o.warn(`${o.path}: ${why}; reset to origin ${ref} (baked changes to tracked files discarded)`);
  };
  const clean = async () => {
    const removed = parseClean((await git(["clean", "-fd"])).stdout);
    if (removed.length) o.warn(`${o.path}: removed ${count(removed, "untracked path")} absent from origin ${ref} (${sample(removed)}); gitignored files kept`);
  };

  if (!(await fs.exists(join(o.dir, ".git")))) {
    await git(["init", "--quiet"]);
    await git(["remote", "add", "origin", o.url]);
    await git(fetch);
    await git(["reset", "--quiet", "FETCH_HEAD"]);
    // Sparse: mark paths outside the checkout skip-worktree (a cone bake never shipped them) before judging the tree.
    for (const step of sparseStep(o.spec)) await git(step.args);
    const { tracked, untracked } = parseStatus((await git(["status", "--porcelain"])).stdout);
    if (tracked.length) await reset(`the image's files differ from the ref (${count(tracked, "path")}: ${sample(tracked)})`);
    // After a reset, clean regardless: the untracked list above was judged by the image's .gitignore, not the ref's.
    if (tracked.length || untracked.length) await clean();
    return;
  }
  const hasOrigin = (await exec("git", ["remote", "get-url", "origin"], opts)).code === 0;
  await git(["remote", hasOrigin ? "set-url" : "add", "origin", o.url]);
  await git(fetch);
  const ff = await exec("git", ["merge", "--ff-only", "--quiet", "FETCH_HEAD"], opts);
  if (ff.code === 0) return;
  await reset("could not fast-forward");
  await clean();
}

/** `git status --porcelain` (v1): untracked (`??`) versus every other change. */
export function parseStatus(stdout: string): { tracked: string[]; untracked: string[] } {
  const tracked: string[] = [];
  const untracked: string[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length < 4) continue;
    (line.startsWith("??") ? untracked : tracked).push(line.slice(3));
  }
  return { tracked, untracked };
}

/** `git clean` prints `Removing <path>` per removed file or directory. */
export function parseClean(stdout: string): string[] {
  return stdout.split("\n").filter((l) => l.startsWith("Removing ")).map((l) => l.slice("Removing ".length));
}

function count(items: string[], noun: string): string {
  return `${items.length} ${noun}${items.length === 1 ? "" : "s"}`;
}

function sample(items: string[], max = 5): string {
  return items.length > max ? `${items.slice(0, max).join(", ")}, …` : items.join(", ");
}
