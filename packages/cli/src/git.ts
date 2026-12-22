import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RepoSpec } from "@pylot-devboxes/core";

/** Commit SHA a repo ref points at, for build history. Undefined when unresolvable. */
export type ShaResolver = (spec: RepoSpec) => Promise<string | undefined>;

/** `git ls-remote` against GitHub using the operator's own git credentials. */
export function gitLsRemoteResolver(run = promisify(execFile)): ShaResolver {
  return async (spec) => {
    try {
      const { stdout } = await run("git", ["ls-remote", `https://github.com/${spec.repo}.git`, spec.ref ?? "HEAD"], {
        timeout: 20_000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const sha = String(stdout).split(/\s+/)[0];
      return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined;
    } catch {
      return undefined;
    }
  };
}
