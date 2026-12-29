import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { microsandboxErrorMessage, prepareStorage } from "./storage.js";

/**
 * The slice of microsandbox the local provider needs, behind an interface so
 * tests (and other local VMMs) can stand in. `createMicrosandboxClient` is the
 * real adapter; it imports `microsandbox` lazily because the native addon
 * throws on import on unsupported platforms.
 */

export const LOCAL_SANDBOX_STATUSES = ["created", "starting", "running", "draining", "paused", "stopped", "crashed"] as const;
export type LocalSandboxStatus = (typeof LOCAL_SANDBOX_STATUSES)[number];

// Compile-time check that our status list matches microsandbox's SandboxStatus exactly.
type MsbStatus = import("microsandbox").SandboxHandle["status"];
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export const _statusesMatchMicrosandbox: Same<LocalSandboxStatus, MsbStatus> = true;

export interface LocalSandboxSpec {
  name: string;
  /** Image reference already present in the microsandbox image cache. */
  image: string;
  cpus: number;
  memoryMiB: number;
  /** Host-enforced lifetime, including time in resident pause. */
  maxLifetimeSeconds?: number;
  env: Record<string, string>;
  labels: Record<string, string>;
  /** Published TCP port. `bind` keeps it on loopback. */
  port: { bind: string; host: number; guest: number };
  /** Command started detached after boot. Undefined = image ENTRYPOINT + CMD. */
  command?: string[];
}

export interface LocalSandboxSummary {
  name: string;
  id?: string;
  status: LocalSandboxStatus | (string & {});
  createdAt?: Date | null;
  labels?: Record<string, string>;
}

export interface LocalSandboxClient {
  checkInstalled?(): Promise<void>;
  storageIdentity?(): Promise<string | undefined>;
  hasImage?(tag: string): Promise<boolean>;
  /** Import a `docker save` tarball / OCI layout into the image cache under `tag`. */
  loadImage(archivePath: string, tag: string): Promise<void>;
  create(spec: LocalSandboxSpec): Promise<LocalSandboxSummary>;
  /** Undefined when no sandbox has that name. */
  get(name: string): Promise<LocalSandboxSummary | undefined>;
  /** Sandboxes carrying all of `labels`. */
  list(labels: Record<string, string>): Promise<LocalSandboxSummary[]>;
  pause(name: string): Promise<void>;
  resume(name: string): Promise<void>;
  /** Stop and remove. Throws a not-found error (name "SandboxNotFoundError") when absent. */
  destroy(name: string): Promise<void>;
}

type Microsandbox = typeof import("microsandbox");

function labelsOf(configJson: string | undefined): Record<string, string> | undefined {
  if (!configJson) return undefined;
  try {
    const cfg = JSON.parse(configJson) as { labels?: unknown };
    return cfg.labels && typeof cfg.labels === "object" ? (cfg.labels as Record<string, string>) : undefined;
  } catch {
    return undefined;
  }
}

/** Real adapter over the `microsandbox` npm SDK (v0.7.x). Not exercised by the unit suite. */
export function createMicrosandboxClient(load: () => Promise<Microsandbox> = () => import("microsandbox"), defaultHome?: string): LocalSandboxClient {
  const summary = (h: { name: string; id: string; status: string; createdAt: Date | null; configJson: string }): LocalSandboxSummary => {
    const s: LocalSandboxSummary = { name: h.name, id: h.id, status: h.status, createdAt: h.createdAt };
    const labels = labelsOf(h.configJson);
    if (labels) s.labels = labels;
    return s;
  };

  let storage: Promise<void> | undefined;
  async function sdk(): Promise<Microsandbox> {
    await (storage ??= prepareStorage(defaultHome));
    try {
      return await load();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`Microsandbox could not load: ${message}. Install pylot-cli with npm --include=optional on a supported host.`, { cause });
    }
  }
  return {
    async checkInstalled() { await sdk(); },
    async storageIdentity() {
      await sdk();
      const home = await realpath(process.env.MSB_HOME!);
      try {
        const db = await stat(join(home, "db", "msb.db"), { bigint: true });
        return JSON.stringify([home, String(db.dev), String(db.ino)]);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      }
    },

    async hasImage(tag) {
      const m = await sdk();
      try {
        await m.Image.inspect(tag);
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "ImageNotFoundError") return false;
        throw error;
      }
    },

    async loadImage(archivePath, tag) {
      const m = await sdk();
      await m.Image.load(archivePath, { tag });
    },

    async create(spec) {
      const m = await sdk();
      let command = spec.command;
      if (!command) {
        const detail = await m.Image.inspect(spec.image);
        command = [...(detail.config?.entrypoint ?? []), ...(detail.config?.cmd ?? [])];
      }
      if (command.length === 0) throw new Error(`image ${spec.image} has no ENTRYPOINT/CMD and no command was given`);
      const { RUNTIME_API_TOKEN: runtimeBearer, ...sandboxEnv } = spec.env;
      const builder = m.Sandbox.builder(spec.name)
        .image(spec.image)
        .pullPolicy("never")
        .cpus(spec.cpus)
        .memory(spec.memoryMiB)
        .detached(true)
        .portBind(spec.port.bind, spec.port.host, spec.port.guest)
        .envs(sandboxEnv)
        .labels(spec.labels);
      if (spec.maxLifetimeSeconds !== undefined) builder.maxDuration(spec.maxLifetimeSeconds);
      const sandbox = await builder.create();
      try {
        if (runtimeBearer === undefined) {
          await sandbox.execDetached(command[0]!, command.slice(1));
        } else {
          // Keep the bearer out of the SDK's persisted sandbox configuration.
          await sandbox.execDetachedWith(command[0]!, (exec) =>
            exec.args(command.slice(1)).env("RUNTIME_API_TOKEN", runtimeBearer));
        }
        await sandbox.detach();
      } catch (error) {
        try {
          await sandbox.destroy({ force: true });
        } catch (cleanupError) {
          throw new Error(`${microsandboxErrorMessage(error)}; could not remove ${spec.name}: ${microsandboxErrorMessage(cleanupError)}`, { cause: error });
        }
        throw error;
      }
      return { name: spec.name, id: sandbox.id, status: "running", labels: spec.labels };
    },

    async get(name) {
      const m = await sdk();
      try {
        return summary(await m.Sandbox.get(name));
      } catch (err) {
        if (err instanceof m.SandboxNotFoundError) return undefined;
        throw err;
      }
    },

    async list(labels) {
      const m = await sdk();
      const out: LocalSandboxSummary[] = [];
      let cursor: string | undefined;
      do {
        const page = await m.Sandbox.listWith((l) => {
          const b = l.labels(labels);
          return cursor ? b.cursor(cursor) : b;
        });
        out.push(...page.sandboxes.map(summary));
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },

    async pause(name) {
      const m = await sdk();
      await (await m.Sandbox.get(name)).pause();
    },

    async resume(name) {
      const m = await sdk();
      await (await m.Sandbox.get(name)).resume();
    },

    async destroy(name) {
      const m = await sdk();
      await (await m.Sandbox.get(name)).destroy({ force: true });
    },
  };
}
