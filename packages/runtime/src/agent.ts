import { accessSync, constants, statSync } from "node:fs";
import type { AgentHarness, HarnessId, Spawner } from "@pylot-devboxes/core";
import { createNodeSpawner, type SpawnIdentity } from "@pylot-devboxes/harness-kit";
import { HARNESSES, type CodexProxyBackend } from "./harnesses.js";
import type { AgentUser, Exec } from "./system.js";

/**
 * The agent runs as a non-root user: Claude Code refuses
 * `--dangerously-skip-permissions` as root, and a separate user keeps the
 * runtime's own files out of the agent's reach.
 */
export const AGENT_USER = "devbox";
export const AGENT_HOME = `/home/${AGENT_USER}`;

/** uid/gid of `name` when the runtime is root; undefined otherwise (the CLI then runs as the runtime's user). */
export async function resolveAgentUser(exec: Exec, isRoot: boolean, name = AGENT_USER): Promise<AgentUser | undefined> {
  if (!isRoot) return undefined;
  const id = async (flag: string) => {
    const res = await exec("id", [flag, name]);
    const n = Number(res.stdout.trim());
    if (res.code !== 0 || !Number.isInteger(n)) throw new Error(`user "${name}" not found; the image must create it`);
    return n;
  };
  return { uid: await id("-u"), gid: await id("-g") };
}

/** The CLI each harness spawns (the harness packages' default `bin`). */
export const HARNESS_BINS: Record<HarnessId, string> = { claude: "claude", codex: "codex", opencode: "opencode" };

/**
 * Whether a harness's CLI is an executable on `path` (KTD12): an image
 * installs only its recipe's harness set. `isExecutable` defaults to an
 * X_OK access check.
 */
export function harnessCliInstalled(id: HarnessId, path: string | undefined, isExecutable: (file: string) => boolean = executable): boolean {
  const bin = Object.hasOwn(HARNESS_BINS, id) ? HARNESS_BINS[id] : undefined;
  if (!bin) return false;
  return (path ?? "").split(":").some((dir) => dir !== "" && isExecutable(`${dir.replace(/\/+$/, "")}/${bin}`));
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export interface HarnessOptions {
  spawnerFactory?: (identity: SpawnIdentity) => Spawner;
  codexProxyBackend?: CodexProxyBackend;
}

export function createHarness(id: HarnessId, user: AgentUser | undefined, opts: HarnessOptions = {}): AgentHarness {
  const spawn = (opts.spawnerFactory ?? createNodeSpawner)(user ? { uid: user.uid, gid: user.gid } : {});
  const factory = Object.hasOwn(HARNESSES, id) ? HARNESSES[id] : undefined;
  if (factory) return factory({ spawn, codexProxyBackend: opts.codexProxyBackend });
  throw new Error(`unknown harness "${id as string}"`);
}
