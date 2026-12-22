import { join, relative, resolve } from "node:path";
import type { HarnessId, PersistResult, UsageTotals } from "@pylot-devboxes/core";
import { parseUsageTotals, validTotal } from "./session-usage.js";
import type { ObjectStore, PersistedState } from "./store.js";
import { run, type AgentUser, type Exec, type Fs, type Logger } from "./system.js";

/**
 * Checkpointing (docs/adr/0004-persistence.md). Two durable outputs:
 *  1. Work in progress, pushed as a commit to `devbox/<devboxId>` in each repo.
 *  2. The harness session directories plus state.json, uploaded through
 *     broker-issued presigned URLs.
 *
 * The WIP commit is built with git plumbing against a temporary index, so the
 * agent's own branch, index and working tree are never touched. A checkpoint
 * never throws: failures are logged and returned in the result.
 */

export const CHECKPOINT_MESSAGE = "devbox checkpoint";

export function wipBranch(devboxId: string): string {
  return `devbox/${devboxId}`;
}

export interface PersistRepo {
  /** "owner/name". */
  repo: string;
  /** Absolute checkout path. */
  dir: string;
  /** Repo path under /workspace (state.json key). */
  path: string;
  /** HEAD right after clone/restore; a clean repo still at this commit is not pushed. */
  baseSha?: string;
  /**
   * Sparse checkout (cone or patterns). The temporary index then starts as a copy of
   * the real one, so its skip-worktree bits keep paths outside the checkout at
   * HEAD instead of `add -A` recording them as deleted.
   */
  sparse?: boolean;
}

export interface PersistContext {
  devboxId: string;
  /** A restored checkout must carry its inherited WIP even without new edits. */
  restoreFrom?: string;
  harness: HarnessId;
  repos: PersistRepo[];
  home: string;
  /** Absolute harness session directories (AgentHarness.sessionDirs), under `home`. */
  sessionDirs: string[];
  sessionId?: string;
  /** The last running usage totals seen for sessionId (session-usage.ts). */
  sessionUsage?: UsageTotals;
  /** Environment for git (HOME, GIT_TERMINAL_PROMPT). */
  gitEnv: Record<string, string>;
}

export interface PersisterDeps {
  exec: Exec;
  fs: Fs;
  logger: Logger;
  store: ObjectStore;
  /** Scratch directory for temporary index files and archives (memory-backed /run by default). */
  runDir?: string;
  /** git and tar run as this user, so they work on the agent's files. */
  user?: AgentUser;
  now?: () => Date;
}

interface RepoOutcome {
  repo: PersistRepo;
  pushed?: string;
  error?: string;
}

export class Persister {
  private inflight: Promise<PersistResult> | undefined;
  private seq = 0;

  constructor(private readonly deps: PersisterDeps) {}

  /** Concurrent callers share the in-flight checkpoint. */
  checkpoint(ctx: PersistContext, reason: string): Promise<PersistResult> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doCheckpoint(ctx, reason).finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private get runDir(): string {
    return this.deps.runDir ?? "/run/devbox";
  }

  private async doCheckpoint(ctx: PersistContext, reason: string): Promise<PersistResult> {
    const outcomes: RepoOutcome[] = [];
    for (const repo of ctx.repos) outcomes.push(await this.persistRepo(ctx, repo));
    const session = await this.persistSession(ctx, outcomes);
    const errors = [...outcomes.flatMap((o) => (o.error ? [`${o.repo.path}: ${o.error}`] : [])), ...(session.error ? [`session: ${session.error}`] : [])];
    const result: PersistResult = {
      at: (this.deps.now ?? (() => new Date()))().toISOString(),
      ok: errors.length === 0,
      branches: outcomes.filter((o) => o.pushed).map((o) => `${o.repo.repo}:${wipBranch(ctx.devboxId)}`),
      sessionArchived: session.archived,
      ...(errors.length ? { error: errors.join("; ") } : {}),
    };
    if (result.ok) this.deps.logger.info("checkpoint complete", { reason, branches: result.branches });
    else this.deps.logger.error("checkpoint incomplete", { reason, error: result.error });
    return result;
  }

  private async persistRepo(ctx: PersistContext, repo: PersistRepo): Promise<RepoOutcome> {
    const { exec } = this.deps;
    const opts = { cwd: repo.dir, env: ctx.gitEnv, ...this.deps.user };
    try {
      const status = await run(exec, "git", ["status", "--porcelain"], opts);
      const head = (await run(exec, "git", ["rev-parse", "HEAD"], opts)).stdout.trim();
      let sha = head;
      if (status.stdout.trim()) {
        const index = join(this.runDir, `checkpoint-index-${process.pid}-${++this.seq}`);
        const env = { ...ctx.gitEnv, GIT_INDEX_FILE: index };
        try {
          if (repo.sparse) {
            const real = resolve(repo.dir, (await run(exec, "git", ["rev-parse", "--git-path", "index"], opts)).stdout.trim());
            await run(exec, "cp", ["--", real, index], this.deps.user);
          } else await run(exec, "git", ["read-tree", "HEAD"], { ...opts, env });
          await run(exec, "git", ["add", "-A"], { ...opts, env });
          const tree = (await run(exec, "git", ["write-tree"], { ...opts, env })).stdout.trim();
          sha = (await run(exec, "git", ["commit-tree", tree, "-p", head, "-m", CHECKPOINT_MESSAGE], { ...opts, env })).stdout.trim();
        } finally {
          await this.deps.fs.rm(index).catch(() => {});
        }
      } else if (!ctx.restoreFrom && repo.baseSha && head === repo.baseSha) {
        return { repo };
      }
      await run(exec, "git", ["push", "--force", "--quiet", "origin", `${sha}:refs/heads/${wipBranch(ctx.devboxId)}`], opts);
      return { repo, pushed: sha };
    } catch (err) {
      return { repo, error: (err as Error).message };
    }
  }

  private async persistSession(ctx: PersistContext, outcomes: RepoOutcome[]): Promise<{ archived: boolean; error?: string }> {
    const { exec, fs, store } = this.deps;
    const archive = join(this.runDir, `session-${process.pid}-${++this.seq}.tgz`);
    try {
      const dirs: string[] = [];
      for (const d of ctx.sessionDirs) if (await fs.exists(d)) dirs.push(relative(ctx.home, d));
      if (dirs.length > 0) {
        await run(exec, "tar", ["-czf", archive, "-C", ctx.home, "--", ...dirs], this.deps.user);
        await store.put("session", await fs.readFile(archive));
      }
      const incomplete = outcomes.filter((o) => o.error).map((o) => o.repo.path);
      const totals = parseUsageTotals(ctx.sessionUsage);
      const sessionUsage = totals && Object.keys(totals).length > 0 ? totals : undefined;
      const state: PersistedState = {
        devboxId: ctx.devboxId,
        harness: ctx.harness,
        sessionId: ctx.sessionId,
        ...(ctx.sessionId && sessionUsage ? { sessionUsage } : {}),
        savedAt: new Date().toISOString(),
        commits: Object.fromEntries(outcomes.flatMap((o) => (o.pushed ? [[o.repo.path, o.pushed]] : []))),
        ...(incomplete.length ? { incomplete } : {}),
      };
      await store.put("state", new TextEncoder().encode(JSON.stringify(state)));
      return { archived: dirs.length > 0 };
    } catch (err) {
      return { archived: false, error: (err as Error).message };
    } finally {
      await fs.rm(archive).catch(() => {});
    }
  }
}

export async function readRestoreState(store: ObjectStore, restoreFrom: string, harness?: string): Promise<PersistedState> {
  const bytes = await store.get("state", restoreFrom);
  if (!bytes) throw new Error("restore state is missing; explicit recovery required");
  let state: PersistedState;
  try { state = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error("restore state is invalid"); }
  if (!state || state.devboxId !== restoreFrom || (harness && state.harness !== harness) ||
      !state.harness || !state.commits || typeof state.commits !== "object" || Array.isArray(state.commits) ||
      Object.values(state.commits).some(value => typeof value !== "string" || !value) ||
      (state.sessionId !== undefined && (typeof state.sessionId !== "string" || !state.sessionId)) ||
      (state.sessionUsage !== undefined && (!parseUsageTotals(state.sessionUsage) || !state.sessionId)) ||
      (state.sessionCostUsd !== undefined && (!validTotal(state.sessionCostUsd) || !state.sessionId)) ||
      (state.incomplete !== undefined && (!Array.isArray(state.incomplete) || state.incomplete.some(path => typeof path !== "string" || !path)))) {
    throw new Error("restore state binding is invalid; explicit recovery required");
  }
  // A repo whose checkpoint failed has no trustworthy branch or commit: restoring it
  // would silently drop its (possibly inherited) work, so refuse the whole restore.
  if (state.incomplete?.length) {
    throw new Error(`restore source checkpoint is incomplete for ${state.incomplete.join(", ")}; explicit recovery required`);
  }
  return state;
}

/** Restore the harness session archive and state of a previous devbox. Returns its harness session id, if any. */
export async function restoreSession(
  deps: { exec: Exec; fs: Fs; store: ObjectStore; runDir?: string; user?: AgentUser },
  input: { restoreFrom: string; home: string; harness?: string; state?: PersistedState },
): Promise<{ sessionId?: string; sessionUsage?: UsageTotals; archive: boolean }> {
  const state = input.state ?? await readRestoreState(deps.store, input.restoreFrom, input.harness);
  const bytes = await deps.store.get("session", input.restoreFrom);
  if (state.sessionId && !bytes) throw new Error("required harness session archive is missing; explicit recovery required");
  if (bytes) {
    const file = join(deps.runDir ?? "/run/devbox", `restore-${process.pid}.tgz`);
    await deps.fs.writeFile(file, bytes, 0o600, deps.user);
    try {
      // Extracted by the agent user, so the files are theirs.
      await run(deps.exec, "tar", ["-xzf", file, "-C", input.home], deps.user);
    } finally {
      await deps.fs.rm(file).catch(() => {});
    }
  }
  const sessionUsage = restoredUsage(state);
  return { sessionId: state?.sessionId, ...(state.sessionId && sessionUsage ? { sessionUsage } : {}), archive: Boolean(bytes) };
}

/** The saved running totals, reading a legacy `sessionCostUsd` (Claude Code cost only) as `{ costUsd }`. */
function restoredUsage(state: PersistedState): UsageTotals | undefined {
  const totals = state.sessionUsage !== undefined ? parseUsageTotals(state.sessionUsage) : state.sessionCostUsd !== undefined ? { costUsd: state.sessionCostUsd } : undefined;
  return totals && Object.keys(totals).length > 0 ? totals : undefined;
}
