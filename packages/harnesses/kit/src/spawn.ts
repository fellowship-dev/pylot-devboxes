import { spawn as spawnChild } from "node:child_process";
import { constants } from "node:os";
import type { SpawnedProcess, Spawner } from "@pylot-devboxes/core";

export interface SpawnIdentity {
  /** Run the CLI as this user and group (requires a root parent). */
  uid?: number;
  gid?: number;
}

/**
 * Spawner over node:child_process. The child gets exactly `env` (nothing
 * inherited). Stdin is ignored by default; native maintenance may request a pipe.
 */
export function createNodeSpawner(identity: SpawnIdentity = {}): Spawner {
  return (command, args, options): SpawnedProcess => {
    const child = spawnChild(command, args, { cwd: options.cwd, env: options.env, stdio: [options.stdin ?? "ignore", "pipe", "pipe"], ...identity });
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    // A closed input pipe is reported through child close/protocol failure, never an uncaught error.
    child.stdin?.on("error", () => {});

    let spawnError: Error | undefined;
    const exit = new Promise<number>((resolve) => {
      child.once("error", (err) => {
        spawnError = err;
        // Node emits close after error; persistence must wait for that boundary.
      });
      child.once("close", (code, signal) => {
        resolve(spawnError ? 127 : code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1));
      });
    });

    async function* stderr(): AsyncGenerator<string> {
      for await (const chunk of child.stderr!) yield chunk as string;
      await exit;
      if (spawnError) yield `\n${spawnError.message}`;
    }

    return {
      ...(child.stdin ? { stdin: { write: (data: string) => { child.stdin!.write(data); }, end: () => { child.stdin!.end(); } } } : {}),
      stdout: child.stdout as AsyncIterable<string>,
      stderr: stderr(),
      exit,
      kill: (signal) => {
        child.kill(signal ?? "SIGTERM");
      },
    };
  };
}

export const nodeSpawner: Spawner = createNodeSpawner();
