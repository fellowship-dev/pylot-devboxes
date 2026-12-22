import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createZip, inSparseCone, readZip, sparseCheckout, type RepoSpec } from "@pylot-devboxes/core";

/**
 * Source snapshots for `source: bake` recipes (ADR 0007). Each fetcher returns
 * a zip of the repo tree at one commit, with paths relative to the repo root
 * (no top-level directory), ready for ImageBuildSpec.sources.
 */
export interface SourceFetcher {
  fetch(spec: RepoSpec, sha: string): Promise<Uint8Array>;
  /** Resolve a ref to a commit when `git ls-remote` could not. Optional. */
  resolve?(spec: RepoSpec): Promise<string | undefined>;
}

/** Builds the fetcher for one `build` run, given `--source-dir repo=path` overrides. */
export type SourceFetcherFactory = (sourceDirs: Record<string, string>) => SourceFetcher;

type Run = (cmd: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string | Buffer }>;
const defaultRun = promisify(execFile) as unknown as Run;

/**
 * Re-pack an archive deterministically. With `stripTopLevel`, drops the single
 * leading directory GitHub zipballs wrap everything in (`owner-repo-sha/`).
 */
export function repackZip(zip: Uint8Array, opts: { stripTopLevel?: boolean } = {}): Uint8Array {
  const files = readZip(zip);
  if (!opts.stripTopLevel) return createZip(files);
  const tops = new Set(files.map((f) => f.path.split("/")[0]));
  if (tops.size !== 1 || files.some((f) => !f.path.includes("/"))) throw new Error("expected a single top-level directory in the archive");
  return createZip(files.map((f) => ({ ...f, path: f.path.slice(f.path.indexOf("/") + 1) })));
}

/**
 * Keep only the files a cone-mode sparse checkout of `dirs` would check out
 * (RepoSpec.clone.sparse), so a sparse bake's build context and image hold
 * just the cone.
 */
export function coneArchive(zip: Uint8Array, dirs: readonly string[]): Uint8Array {
  return createZip(readZip(zip).filter((f) => inSparseCone(f.path, dirs)));
}

/** `git archive` pathspecs for a cone: root files, files in each cone dir's ancestors, the cone dirs. */
export function conePathspecs(dirs: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const d of dirs) {
    const parts = d.split("/");
    for (let i = 1; i < parts.length; i++) ancestors.add(parts.slice(0, i).join("/"));
  }
  return [":(glob)*", ...[...ancestors].map((a) => `:(glob)${a}/*`), ...dirs.map((d) => `${d}/`)];
}

/**
 * GitHub token for zipball downloads: GITHUB_TOKEN or GH_TOKEN, then
 * `gh auth token`. The value is only ever placed in a request header.
 */
export function githubTokenSource(env: Record<string, string | undefined> = process.env, run: Run = defaultRun): () => Promise<string> {
  let memo: Promise<string> | undefined;
  return () =>
    (memo ??= (async () => {
      const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
      if (fromEnv) return fromEnv;
      try {
        const { stdout } = await run("gh", ["auth", "token"], { timeout: 10_000 });
        const t = String(stdout).trim();
        if (t) return t;
      } catch {
        // fall through to the error below
      }
      throw new Error("no GitHub token for baking sources: set GITHUB_TOKEN or run `gh auth login`, or pass --source-dir repo=path");
    })());
}

/** GET /repos/{owner}/{repo}/zipball/{sha}; fetch follows the redirect to codeload. */
export function githubZipballFetcher(opts: { token: () => Promise<string>; fetch?: typeof fetch; apiUrl?: string }): SourceFetcher {
  const doFetch = opts.fetch ?? fetch;
  const api = (opts.apiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  return {
    async fetch(spec, sha) {
      const res = await doFetch(`${api}/repos/${spec.repo}/zipball/${encodeURIComponent(sha)}`, {
        headers: { authorization: `Bearer ${await opts.token()}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`GitHub zipball ${spec.repo}@${sha.slice(0, 12)}: HTTP ${res.status}`);
      return repackZip(new Uint8Array(await res.arrayBuffer()), { stripTopLevel: true });
    },
  };
}

/** `git -C <dir> archive --format=zip <sha>` from an operator checkout. */
export function localGitFetcher(dir: string, run: Run = defaultRun): SourceFetcher {
  const git = (args: string[], encoding: "buffer" | "utf8") =>
    run("git", ["-C", dir, ...args], { encoding, maxBuffer: 2 * 1024 ** 3, timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return {
    async fetch(spec, sha) {
      let stdout: string | Buffer;
      try {
        const sparse = sparseCheckout(spec);
        ({ stdout } = await git(["archive", "--format=zip", sha, ...(sparse?.cone ? ["--", ...conePathspecs(sparse.paths)] : [])], "buffer"));
      } catch (err) {
        throw new Error(`git archive ${sha.slice(0, 12)} in ${dir} failed (fetch first?): ${(err as Error).message.split("\n")[0]}`);
      }
      return repackZip(new Uint8Array(stdout as Buffer));
    },
    async resolve(spec) {
      for (const ref of spec.ref ? [`origin/${spec.ref}`, spec.ref] : ["HEAD"]) {
        try {
          const { stdout } = await git(["rev-parse", "--verify", `${ref}^{commit}`], "utf8");
          const sha = String(stdout).trim();
          if (/^[0-9a-f]{40}$/.test(sha)) return sha;
        } catch {
          // try the next candidate
        }
      }
      return undefined;
    },
  };
}

/** Per-repo routing: a `--source-dir` checkout when given (by owner/name or repo name), else GitHub. */
export function routingFetcher(sourceDirs: Record<string, string>, fallback: () => SourceFetcher, local = localGitFetcher): SourceFetcher {
  const pick = (spec: RepoSpec): SourceFetcher => {
    const dir = sourceDirs[spec.repo] ?? sourceDirs[spec.repo.split("/")[1]!] ?? (spec.path ? sourceDirs[spec.path] : undefined);
    return dir ? local(dir) : fallback();
  };
  return {
    fetch: (spec, sha) => pick(spec).fetch(spec, sha),
    resolve: async (spec) => pick(spec).resolve?.(spec),
  };
}

/** The real factory wired by bin.ts. */
export function defaultSourceFetcherFactory(): SourceFetcherFactory {
  const token = githubTokenSource();
  let gh: SourceFetcher | undefined;
  return (dirs) => routingFetcher(dirs, () => (gh ??= githubZipballFetcher({ token })));
}

/** Parse repeated `--source-dir repo=path` values. */
export function parseSourceDirs(values: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf("=");
    if (i <= 0 || i === v.length - 1) throw new Error(`--source-dir expects repo=path (got "${v}")`);
    out[v.slice(0, i)] = v.slice(i + 1);
  }
  return out;
}

/**
 * Reserved keys in BuildRef.repoShas recording how an image was built.
 * Providers persist repoShas opaquely, so this needs no provider change.
 * Repo keys are always owner/name, so these cannot collide.
 */
export const BUILD_FLAGS = {
  source: "pylot:source",
  bakeSecrets: "pylot:bake-secrets",
} as const;

export function splitBuildFlags(shas: Record<string, string> | undefined): { shas: Record<string, string> | undefined; baked: boolean; bakeSecrets: boolean } {
  if (!shas) return { shas, baked: false, bakeSecrets: false };
  const rest = Object.fromEntries(Object.entries(shas).filter(([k]) => !k.startsWith("pylot:")));
  return { shas: rest, baked: shas[BUILD_FLAGS.source] === "bake", bakeSecrets: shas[BUILD_FLAGS.bakeSecrets] === "true" };
}
