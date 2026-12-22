import { cloneFilter, sparseCheckout, type RepoSpec } from "@pylot-devboxes/core";

/**
 * The git commands that clone one recipe repo (RepoSpec.clone). Pure, so the
 * exact argv for each option combination is unit-tested.
 *
 *  - filter: `--filter=blob:none` by default (partial clone; blobs are fetched
 *    lazily through the same credential proxy), `tree:0`, or none.
 *  - depth: `--depth N` on the clone and on a frozen-SHA fetch.
 *  - sparse: clone with `--no-checkout`, `git sparse-checkout set --cone` (a
 *    directory list) or `--no-cone` (patterns), then check out, so only the
 *    matching blobs are ever fetched.
 *
 * A 40-hex `ref` cannot be a `--branch`, so it is cloned without a checkout,
 * fetched by SHA and checked out detached.
 */

export interface GitStep {
  args: string[];
  /** Run inside the clone (cwd = dir) rather than the parent. */
  inRepo: boolean;
}

export function isFrozenSha(ref: string | undefined): ref is string {
  return Boolean(ref && /^[a-f0-9]{40}$/i.test(ref));
}

export function githubUrl(spec: RepoSpec): string {
  return `https://github.com/${spec.repo}.git`;
}

/** `--filter` and `--depth` flags shared by clone and fetch. */
export function transferFlags(spec: RepoSpec): string[] {
  const filter = cloneFilter(spec);
  const depth = spec.clone?.depth;
  return [...(filter ? [`--filter=${filter}`] : []), ...(depth ? ["--depth", String(depth)] : [])];
}

/** `git sparse-checkout set`, when the repo is sparse. Runs in the repo. */
export function sparseStep(spec: RepoSpec): GitStep[] {
  const sparse = sparseCheckout(spec);
  return sparse ? [{ args: ["sparse-checkout", "set", sparse.cone ? "--cone" : "--no-cone", "--", ...sparse.paths], inRepo: true }] : [];
}

export function cloneSteps(spec: RepoSpec, dir: string): GitStep[] {
  const url = githubUrl(spec);
  const sparse = sparseStep(spec);
  if (isFrozenSha(spec.ref)) {
    const depth = spec.clone?.depth;
    return [
      { args: ["clone", "--no-checkout", ...transferFlags(spec), "--", url, dir], inRepo: false },
      ...sparse,
      { args: ["fetch", "--quiet", ...(depth ? ["--depth", String(depth)] : []), "origin", spec.ref], inRepo: true },
      { args: ["checkout", "--quiet", "--detach", "FETCH_HEAD"], inRepo: true },
    ];
  }
  const branch = spec.ref ? ["--branch", spec.ref] : [];
  if (!sparse.length) return [{ args: ["clone", ...transferFlags(spec), ...branch, "--", url, dir], inRepo: false }];
  return [
    { args: ["clone", "--no-checkout", ...transferFlags(spec), ...branch, "--", url, dir], inRepo: false },
    ...sparse,
    // HEAD is already the branch (or the detached tag); this fills the index and the matching files.
    { args: ["checkout", "--quiet"], inRepo: true },
  ];
}
