import { join } from "node:path";

/** Where the CLI keeps its own files: PYLOT_DEVBOXES_STATE_DIR, else $XDG_STATE_HOME/pylot-devboxes, else ~/.local/state/pylot-devboxes. */
export function defaultStateDir(env: Record<string, string | undefined>, home: string): string {
  if (env.PYLOT_DEVBOXES_STATE_DIR) return env.PYLOT_DEVBOXES_STATE_DIR;
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "pylot-devboxes");
}
