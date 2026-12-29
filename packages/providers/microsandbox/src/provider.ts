import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  BuildNotFoundError,
  DevboxNotFoundError,
  DevboxProviderError,
  RUNTIME_PORT,
  LOCAL_AGENT_PACKAGES,
  RUNTIME_ROUTES,
  isLocalWorkspaceRecipe,
  localWorkspaceAgent,
  TAGS,
  type BuildRef,
  type DevboxEndpoint,
  type DevboxInfo,
  type DevboxProvider,
  type DevboxState,
  type HarnessId,
  type ProviderCapabilities,
  type ProviderErrorKind,
  type ProviderFactory,
  type ImageBuildSpec,
  type Recipe,
  readZip,
  repoPath,
} from "@pylot-devboxes/core";
import { createMicrosandboxClient, type LocalSandboxClient, type LocalSandboxSummary } from "./client.js";

import { microsandboxErrorMessage } from "./storage.js";
import { checkMicrosandboxHost, defaultExec, findBuilder } from "./host.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

export interface MicrosandboxProviderOptions {
  /** Defaults to the real microsandbox adapter. */
  client?: LocalSandboxClient;
  /** Runs the OCI builder. Defaults to child_process.spawn. */
  exec?: Exec;
  /** OCI builder CLI with docker-compatible `build` and `save`. Default "docker". */
  builder?: string;
  /** Used when the recipe sets neither image.dockerfile nor image.base. Must run on the host architecture. Default DEFAULT_BASE_IMAGE. */
  baseImage?: string;
  /** Build history and devbox state live here. Default ~/.pylot-devboxes. */
  stateDir?: string;
  /** Host address the runtime port is published on. Default 127.0.0.1. */
  bindAddress?: string;
  /** Lambda auto-resumes on traffic; mirror that by resuming a paused devbox in endpoint(). Default true. */
  autoResumeOnEndpoint?: boolean;
  /** Command to start in the VM. Default: the image's ENTRYPOINT + CMD. */
  command?: string[];
  allocatePort?: () => Promise<number>;
  randomToken?: () => string;
  uuid?: () => string;
  now?: () => Date;
  onWarning?: (message: string) => void;
}

/** Local operator state. Retained history has no runtime bearer. */
export interface LocalDevboxRecord {
  devboxId: string;
  sandboxName: string;
  recipe: string;
  harness: HarnessId;
  harnessAccess?: "direct" | "proxy";
  hostPort: number;
  token?: string;
  storageIdentity?: string;
  createdAt: string;
  expiresAt?: string;
  restoreFrom?: string;
  imageRef?: string;
  /** Set by terminate(); the record stays so history survives (ADR 0006). */
  terminatedAt?: string;
  tags: Record<string, string>;
}

export const CAPABILITIES: ProviderCapabilities = {
  // microsandbox pause/resume keeps the VM resident (memory + disk) while the host is up.
  suspendResume: true,
  explicitStop: true,
  arch: "native",
};

export const SANDBOX_PREFIX = "pylot-devbox-";

/** Full AL2023 (has dnf), multi-arch, so it builds natively on arm64 and x86_64 hosts. */
export const DEFAULT_BASE_IMAGE = "public.ecr.aws/amazonlinux/amazonlinux:2023";
/** Image the devbox layer copies node from; glibc-based, multi-arch. */
export const DEFAULT_NODE_IMAGE = "node:22-bookworm-slim";
export const RUNTIME_DIR = "/opt/devbox/runtime";

const SAFE_PATH = /^[A-Za-z0-9_.-]+$/;
function safePath(p: string): string {
  if (!SAFE_PATH.test(p) || p === "." || p === "..") throw new DevboxProviderError(`unsafe repo path "${p}"`, "permanent");
  return p;
}

export interface LocalDockerfileInput {
  recipe: Recipe;
  /** Contents of recipe.image.dockerfile. */
  dockerfile?: string;
}

/**
 * Local image: the recipe's first stage (its Dockerfile verbatim, or FROM
 * base + steps), then the same distro-agnostic devbox layer as the Lambda
 * provider (kept as a small duplicate; providers do not depend on each
 * other): Git, tar, CA certs and a `devbox` user when missing, plus Python 3
 * for the built-in workspace. Agent images get Node copied from
 * a glibc node image, latest harness CLIs, the runtime, recipe.json and, for
 * `source: bake`, the repo sources. No Lambda hooks: the runtime boots from
 * DEVBOX_BOOT_PAYLOAD. There is no build snapshot locally, so bake.script
 * does not run at build time.
 */
export function renderMicrosandboxDockerfile(input: LocalDockerfileInput, baseImage = DEFAULT_BASE_IMAGE, nodeImage = DEFAULT_NODE_IMAGE): string {
  const { recipe } = input;
  const workspace = isLocalWorkspaceRecipe(recipe);
  const agent = localWorkspaceAgent(recipe);
  let first: string[];
  if (recipe.image.dockerfile) {
    if (input.dockerfile === undefined) throw new DevboxProviderError(`recipe sets image.dockerfile "${recipe.image.dockerfile}" but its contents were not provided`, "permanent");
    first = [input.dockerfile.replace(/\s+$/, "")];
  } else {
    if (recipe.image.steps.some((l) => /^\s*FROM\s/i.test(l))) throw new DevboxProviderError("recipe image.steps may not contain FROM", "permanent");
    first = [`FROM ${recipe.image.base ?? (workspace ? nodeImage : baseImage)}`, ...recipe.image.steps];
  }
  const sources = recipe.source === "bake" ? recipe.repos.map((r) => safePath(repoPath(r))).map((p) => `COPY --chown=devbox:devbox sources/${p}/ /workspace/${p}/`) : [];
  return [
    `# Generated by @pylot-devboxes/provider-microsandbox for recipe "${recipe.name}". Do not edit.`,
    ...first,
    "USER root",
    "RUN set -e; \\",
    "  need=''; \\",
    "  command -v git >/dev/null 2>&1 || need=\"$need git\"; \\",
    "  command -v tar >/dev/null 2>&1 || need=\"$need tar\"; \\",
    ...(workspace ? ["  command -v python3 >/dev/null 2>&1 || need=\"$need python3\"; \\"] : []),
    "  [ -e /etc/ssl/certs/ca-certificates.crt ] || [ -e /etc/pki/tls/certs/ca-bundle.crt ] || need=\"$need ca-certificates\"; \\",
    "  id devbox >/dev/null 2>&1 || command -v useradd >/dev/null 2>&1 || command -v adduser >/dev/null 2>&1 || need=\"$need @useradd\"; \\",
    "  if [ -n \"$need\" ]; then \\",
    "    if command -v apt-get >/dev/null 2>&1; then apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $(echo $need | sed 's/@useradd/passwd/') && rm -rf /var/lib/apt/lists/*; \\",
    "    elif PM=\"$(command -v dnf || command -v microdnf || command -v yum)\"; then \"$PM\" install -y $(echo $need | sed 's/@useradd/shadow-utils/') && \"$PM\" clean all; \\",
    "    else echo \"devbox layer: missing$need\" >&2; exit 1; fi; \\",
    "  fi; \\",
    "  id devbox >/dev/null 2>&1 || useradd --create-home devbox 2>/dev/null || adduser --disabled-password --gecos '' devbox; \\",
    "  mkdir -p /workspace /opt/devbox/bin && chown devbox:devbox /workspace",
    ...(!workspace ? [
      `COPY --from=${nodeImage} /usr/local/bin/node /opt/devbox/bin/node`,
      `COPY --from=${nodeImage} /usr/local/lib/node_modules/npm /opt/devbox/lib/node_modules/npm`,
      "ENV PATH=/opt/devbox/bin:$PATH",
      "RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /opt/devbox/bin/npm \\",
      " && npm install -g --prefix /opt/devbox @anthropic-ai/claude-code @openai/codex && npm cache clean --force",
    ] : []),
    ...(agent ? [
      "ENV PATH=/opt/devbox/bin:$PATH",
      `RUN npm install -g --prefix /opt/devbox ${LOCAL_AGENT_PACKAGES[agent]} && npm cache clean --force`,
    ] : []),
    `COPY runtime/ ${RUNTIME_DIR}/`,
    "COPY devbox/recipe.json /opt/devbox/recipe.json",
    ...sources,
    "ENV DEVBOX_WORKSPACE=/workspace",
    "WORKDIR /workspace",
    `EXPOSE ${RUNTIME_PORT}`,
    `CMD ["${workspace ? "/usr/local/bin/node" : "/opt/devbox/bin/node"}", "${RUNTIME_DIR}/main.js"]`,
    "",
  ].join("\n");
}

async function writeFiles(root: string, files: { path: string; data: Uint8Array; mode?: number }[]): Promise<void> {
  for (const f of files) {
    const target = join(root, f.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, f.data, f.mode !== undefined ? { mode: f.mode } : {});
  }
}

/** Build context: Dockerfile, runtime/, devbox/recipe.json and (bake) sources/<path>/. readZip rejects escaping paths. */
async function writeContext(ctx: string, spec: ImageBuildSpec, dockerfile: string): Promise<void> {
  const files = readZip(spec.runtimeBundle);
  if (!files.some((f) => f.path === "main.js")) throw new DevboxProviderError("runtime bundle has no main.js at its root", "permanent");
  await writeFiles(join(ctx, "runtime"), files);
  if (spec.recipe.source === "bake") {
    for (const r of spec.recipe.repos) {
      const p = safePath(repoPath(r));
      const zip = spec.sources?.[p];
      if (!zip) throw new DevboxProviderError(`source: bake needs a source archive for repo path "${p}"`, "permanent");
      await writeFiles(join(ctx, "sources", p), readZip(zip));
    }
  }
  await mkdir(join(ctx, "devbox"), { recursive: true });
  await writeFile(join(ctx, "devbox", "recipe.json"), JSON.stringify(spec.recipe, null, 2) + "\n");
  await writeFile(join(ctx, "Dockerfile"), dockerfile);
}

export const SANDBOX_STATUS_MAP: Readonly<Record<string, DevboxState>> = {
  created: "booting",
  starting: "booting",
  running: "ready",
  draining: "terminating",
  paused: "suspended",
  // A stopped handle still owns its image overlay. CLI and MCP down skip terminated boxes.
  stopped: "terminating",
  crashed: "failed",
};

const NOT_FOUND_NAMES = new Set(["SandboxNotFoundError", "ImageNotFoundError"]);
const TRANSIENT_NAMES = new Set(["DatabaseError", "IoError", "HttpError", "SandboxStopTimedOutError", "StopTimeoutError", "ProtocolError", "SandboxStillRunningError"]);

function errName(err: unknown): string {
  return typeof err === "object" && err !== null && "name" in err ? String((err as { name: unknown }).name) : "";
}

export function classifyMicrosandboxError(err: unknown): ProviderErrorKind {
  if (err instanceof DevboxProviderError) return err.kind;
  if (TRANSIENT_NAMES.has(errName(err))) return "transient";
  const code = (err as { code?: string } | null)?.code;
  if (code === "EBUSY" || code === "EAGAIN" || code === "EADDRINUSE") return "transient";
  return "permanent";
}

function wrap(err: unknown, action: string, devboxId?: string): DevboxProviderError {
  if (err instanceof DevboxProviderError) return err;
  if (devboxId && errName(err) === "SandboxNotFoundError") return new DevboxNotFoundError(devboxId);
  const msg = microsandboxErrorMessage(err);
  return new DevboxProviderError(`local ${action} failed: ${msg}`, classifyMicrosandboxError(err), err);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === "object" && addr ? resolve(addr.port) : reject(new Error("no port"))));
    });
  });
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function tail(s: string, n = 2000): string {
  return s.length > n ? "…" + s.slice(-n) : s;
}

export function createMicrosandboxProvider(opts: MicrosandboxProviderOptions = {}): DevboxProvider {
  const stateDir = opts.stateDir ?? join(homedir(), ".pylot-devboxes");
  const client = opts.client ?? createMicrosandboxClient(undefined, join(stateDir, "m"));
  const exec = opts.exec ?? defaultExec();
  let buildHost: Promise<string> | undefined;
  const builderFor = () => buildHost ??= (async () => {
    const builder = opts.client
      ? opts.exec ? (opts.builder ?? "docker") : await findBuilder(exec, opts.builder)
      : await checkMicrosandboxHost(opts.builder, exec);
    await client.checkInstalled?.();
    return builder;
  })();
  const buildsFile = join(stateDir, "builds.json");
  const devboxesFile = join(stateDir, "devboxes.json");
  const bind = opts.bindAddress ?? "127.0.0.1";
  const autoResume = opts.autoResumeOnEndpoint ?? true;
  const allocatePort = opts.allocatePort ?? freePort;
  const randomToken = opts.randomToken ?? (() => randomBytes(32).toString("hex"));
  const uuid = opts.uuid ?? randomUUID;
  const now = opts.now ?? (() => new Date());
  const warn = opts.onWarning ?? ((m: string) => console.warn(`[provider-microsandbox] ${m}`));

  // Build history retains its existing process-local write queue.
  let lock: Promise<unknown> = Promise.resolve();
  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  }
  const ensureDir = () => mkdir(stateDir, { recursive: true, mode: 0o700 });
  const readBuilds = () => readJson<BuildRef[]>(buildsFile, []);
  const readDevboxesFile = () => readJson<Record<string, LocalDevboxRecord>>(devboxesFile, {});

  async function lockedCatalog<T>(fn: () => Promise<T>): Promise<T> {
    await ensureDir();
    const directory = join(stateDir, "devboxes.json.lock");
    const deadline = Date.now() + 5_000;
    for (;;) {
      try {
        await mkdir(directory, { mode: 0o700 });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() >= deadline) {
          throw new Error("Local devbox catalog is locked. Retry after other Pylot commands finish. See Inspect local state safely for recovery.");
        }
        await delay(25);
      }
    }
    try {
      return await fn();
    } finally {
      await rmdir(directory);
    }
  }

  function scrubTerminated(records: Record<string, LocalDevboxRecord>): boolean {
    let changed = false;
    for (const rec of Object.values(records)) {
      if (rec.terminatedAt && Object.hasOwn(rec, "token")) {
        delete rec.token;
        changed = true;
      }
    }
    return changed;
  }

  async function readDevboxes(): Promise<Record<string, LocalDevboxRecord>> {
    const records = await readDevboxesFile();
    if (!Object.values(records).some((rec) => rec.terminatedAt && Object.hasOwn(rec, "token"))) return records;
    return lockedCatalog(async () => {
      const current = await readDevboxesFile();
      if (scrubTerminated(current)) await writeJson(devboxesFile, current);
      return current;
    });
  }

  function upsertBuild(ref: BuildRef): Promise<void> {
    return locked(async () => {
      await ensureDir();
      const builds = (await readBuilds()).filter((b) => b.buildId !== ref.buildId);
      builds.push(ref);
      await writeJson(buildsFile, builds);
    });
  }

  function mutateDevboxes(fn: (all: Record<string, LocalDevboxRecord>) => void): Promise<void> {
    return lockedCatalog(async () => {
      const all = await readDevboxesFile();
      fn(all);
      scrubTerminated(all);
      await writeJson(devboxesFile, all);
    });
  }

  function mapStatus(s: LocalSandboxSummary | undefined, devboxId: string): DevboxState {
    if (!s) return "terminated";
    const mapped = SANDBOX_STATUS_MAP[s.status];
    if (mapped) return mapped;
    warn(`${devboxId}: unknown sandbox status ${JSON.stringify(s.status)}; reporting "failed"`);
    return "failed";
  }

  function infoFromRecord(r: LocalDevboxRecord, s: LocalSandboxSummary | undefined): DevboxInfo {
    const info: DevboxInfo = {
      devboxId: r.devboxId,
      providerId: s?.id ?? r.sandboxName,
      recipe: r.recipe,
      harness: r.harness,
      ...(r.harnessAccess ? { harnessAccess: r.harnessAccess } : {}),
      state: r.terminatedAt ? "terminated" : mapStatus(s, r.devboxId),
      ...(!r.terminatedAt && s?.status === "stopped" ? { stateReason: "VM stopped. Run devbox down to remove its storage." } : {}),
      createdAt: r.createdAt,
      ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}),
      tags: r.tags,
    };
    if (r.tags[TAGS.model]) info.model = r.tags[TAGS.model];
    if (r.restoreFrom) info.restoreFrom = r.restoreFrom;
    return info;
  }

  /** A managed sandbox with no local record (state file lost): reconstruct from labels. */
  function infoFromLabels(s: LocalSandboxSummary): DevboxInfo | undefined {
    const tags = s.labels ?? {};
    const devboxId = tags[TAGS.devboxId];
    if (!devboxId) return undefined;
    const info: DevboxInfo = {
      devboxId,
      providerId: s.id ?? s.name,
      recipe: tags[TAGS.recipe] ?? "",
      harness: (tags[TAGS.harness] ?? "claude") as HarnessId,
      state: mapStatus(s, devboxId),
      createdAt: (s.createdAt ?? now()).toISOString(),
      tags,
    };
    const harnessAccess = tags[TAGS.harnessAccess];
    if (harnessAccess === "direct" || harnessAccess === "proxy") info.harnessAccess = harnessAccess;
    if (tags[TAGS.model]) info.model = tags[TAGS.model];
    if (tags[TAGS.restoreFrom]) info.restoreFrom = tags[TAGS.restoreFrom];
    return info;
  }

  async function record(devboxId: string): Promise<LocalDevboxRecord | undefined> {
    return (await readDevboxes())[devboxId];
  }

  async function retainTermination(rec: LocalDevboxRecord): Promise<void> {
    if (rec.terminatedAt) return;
    const at = now().toISOString();
    await mutateDevboxes((all) => {
      const current = all[rec.devboxId];
      if (current && current.token === rec.token && current.createdAt === rec.createdAt) {
        current.terminatedAt ??= at;
      }
    });
  }

  const provider: DevboxProvider = {
    name: "microsandbox",
    capabilities: CAPABILITIES,

    /** Loopback endpoints have no shared public host suffix. */
    hostSuffix: () => undefined,

    async checkBuildHost() { await builderFor(); },

    async buildImage(spec) {
      const builder = await builderFor();
      const recipe = spec.recipe.name;
      const buildId = uuid();
      const tag = `pylot-devboxes/${recipe}:${buildId.replace(/-/g, "").slice(0, 12)}`;
      // Local images never fetch recipe secrets at build time (no bake snapshot), so none is ever baked in.
      const workspace = isLocalWorkspaceRecipe(spec.recipe);
      const agent = localWorkspaceAgent(spec.recipe);
      const ref: BuildRef = {
        buildId, recipe, imageRef: tag, status: "building", createdAt: now().toISOString(),
        repoShas: spec.repoShas, secrets: { kind: "none" },
        ...(workspace ? { harnesses: agent ? [agent] : [] } : {}),
        ...(agent ? { localAgentCredentialRoute: RUNTIME_ROUTES.localAgentCredential } : {}),
        ...(spec.runtimeVersion ? { runtimeVersion: spec.runtimeVersion } : {}),
      };
      let work: string | undefined;
      let builtImage = false;
      try {
        await upsertBuild(ref);
        await mkdir(join(stateDir, "tmp"), { recursive: true, mode: 0o700 });
        work = await mkdtemp(join(stateDir, "tmp", "build-"));
        const ctx = join(work, "context");
        const df = renderMicrosandboxDockerfile({ recipe: spec.recipe, ...(spec.dockerfile !== undefined ? { dockerfile: spec.dockerfile } : {}) }, opts.baseImage);
        await writeContext(ctx, spec, df);

        const built = await exec(builder, ["build", "-t", tag, "-f", join(ctx, "Dockerfile"), ctx]);
        if (built.code !== 0) throw new DevboxProviderError(`${builder} build exited ${built.code}: ${tail(built.stderr || built.stdout)}`, "permanent");
        builtImage = true;
        const archive = join(work, "image.tar");
        const saved = await exec(builder, ["save", "-o", archive, tag]);
        if (saved.code !== 0) throw new DevboxProviderError(`${builder} save exited ${saved.code}: ${tail(saved.stderr || saved.stdout)}`, "permanent");
        await client.loadImage(archive, tag);

        const done: BuildRef = { ...ref, status: "succeeded" };
        await upsertBuild(done);
        return done;
      } catch (err) {
        const failed: BuildRef = { ...ref, status: "failed", error: microsandboxErrorMessage(err) };
        await upsertBuild(failed).catch(() => undefined);
        return failed;
      } finally {
        if (work) await rm(work, { recursive: true, force: true }).catch(() => undefined);
        if (workspace && builtImage) {
          try {
            if ((await exec(builder, ["image", "rm", tag])).code !== 0) warn(`Run ${builder} image rm ${tag} to remove the intermediate image.`);
          } catch {
            warn(`Run ${builder} image rm ${tag} to remove the intermediate image.`);
          }
        }
      }
    },

    async hasBuildImage(imageRef) {
      try {
        return (await client.hasImage?.(imageRef)) ?? true;
      } catch (error) {
        throw wrap(error, "image lookup");
      }
    },

    async getBuild(buildId) {
      const found = (await readBuilds()).find((b) => b.buildId === buildId);
      if (!found) throw new BuildNotFoundError(buildId);
      return found;
    },

    async listBuilds(recipe) {
      const builds = (await readBuilds()).filter((b) => !recipe || b.recipe === recipe);
      return builds.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    },

    async create(config) {
      try {
        const existing = await record(config.devboxId);
        if (existing && !existing.terminatedAt) {
          const s = await client.get(existing.sandboxName);
          if (s) return infoFromRecord(existing, s);
          throw new Error("This workspace still has a recovery record. Restore its original MSB_HOME and run down before reusing its ID.");
        }
        const sandboxName = `${SANDBOX_PREFIX}${config.devboxId}`;
        const tags: Record<string, string> = {
          ...(config.tags ?? {}),
          [TAGS.managed]: "true",
          [TAGS.devboxId]: config.devboxId,
          [TAGS.recipe]: config.recipe.name,
          [TAGS.harness]: config.harness,
        };
        if (config.harnessAccess) tags[TAGS.harnessAccess] = config.harnessAccess;
        if (config.model) tags[TAGS.model] = config.model;
        if (config.restoreFrom) tags[TAGS.restoreFrom] = config.restoreFrom;
        const ttl = config.maxLifetimeSeconds;
        const limit = config.recipe.maxLifetimeSeconds;
        if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(ttl) || ttl <= 0 || ttl > limit) {
          throw new DevboxProviderError("Invalid microsandbox lifetime for this recipe", "permanent");
        }
        if (config.idleSuspendSeconds > 0) {
          warn("Microsandbox cannot auto-suspend on idle. Suspend manually. The lifetime timer continues while paused.");
        }
        const created = now();
        const token = randomToken();
        const rec: LocalDevboxRecord = {
          devboxId: config.devboxId,
          sandboxName,
          recipe: config.recipe.name,
          harness: config.harness,
          ...(config.harnessAccess ? { harnessAccess: config.harnessAccess } : {}),
          hostPort: await allocatePort(),
          token,
          createdAt: created.toISOString(),
          expiresAt: new Date(created.getTime() + ttl * 1000).toISOString(),
          imageRef: config.imageRef,
          tags,
        };
        if (config.restoreFrom) rec.restoreFrom = config.restoreFrom;

        const summary = await client.create({
          name: sandboxName,
          image: config.imageRef,
          cpus: config.resources.vcpu,
          memoryMiB: config.resources.memoryMiB,
          maxLifetimeSeconds: ttl,
          env: { DEVBOX_ID: config.devboxId, DEVBOX_BOOT_PAYLOAD: config.bootPayload, RUNTIME_API_TOKEN: token },
          labels: tags,
          port: { bind, host: rec.hostPort, guest: RUNTIME_PORT },
          ...(opts.command ? { command: opts.command } : {}),
        });
        try {
          const identity = await client.storageIdentity?.();
          if (client.storageIdentity && identity === undefined) throw new Error("Could not identify the Microsandbox catalog for this workspace.");
          if (identity !== undefined) rec.storageIdentity = identity;
          await mutateDevboxes((all) => {
            all[config.devboxId] = rec;
          });
        } catch (error) {
          try {
            await client.destroy(sandboxName);
          } catch (cleanupError) {
            throw new Error(`${microsandboxErrorMessage(error)}; could not remove ${sandboxName}: ${microsandboxErrorMessage(cleanupError)}. Run pylot devbox down ${config.devboxId}.`, { cause: error });
          }
          throw error;
        }
        return infoFromRecord(rec, summary);
      } catch (err) {
        throw wrap(err, "create");
      }
    },

    async get(devboxId) {
      try {
        const rec = await record(devboxId);
        if (rec) {
          const s = await client.get(rec.sandboxName);
          if (!s && !rec.terminatedAt) {
            return { ...infoFromRecord(rec, s), state: "failed", stateReason: "Guest absent from this Microsandbox catalog. Check MSB_HOME before running down." };
          }
          return infoFromRecord(rec, s);
        }
        const s = (await client.list({ [TAGS.managed]: "true", [TAGS.devboxId]: devboxId }))[0];
        return s ? infoFromLabels(s) : undefined;
      } catch (err) {
        throw wrap(err, "get");
      }
    },

    async list() {
      try {
        const [records, sandboxes] = await Promise.all([readDevboxes(), client.list({ [TAGS.managed]: "true" })]);
        const byName = new Map(sandboxes.map((s) => [s.name, s]));
        const out: DevboxInfo[] = [];
        const seen = new Set<string>();
        for (const rec of Object.values(records)) {
          const s = byName.get(rec.sandboxName);
          seen.add(rec.sandboxName);
          if (!s) continue;
          out.push(infoFromRecord(rec, s));
        }
        for (const s of sandboxes) {
          if (seen.has(s.name)) continue;
          const info = infoFromLabels(s);
          if (info) out.push(info);
        }
        return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt)); // terminated kept for history (ADR 0006)
      } catch (err) {
        throw wrap(err, "list");
      }
    },

    async endpoint(devboxId) {
      try {
        const rec = await record(devboxId);
        if (!rec || rec.terminatedAt) throw new DevboxNotFoundError(devboxId);
        const s = await client.get(rec.sandboxName);
        const state = mapStatus(s, devboxId);
        if (state === "terminated" || state === "terminating") throw new DevboxNotFoundError(devboxId);
        if (state === "suspended" && autoResume) await client.resume(rec.sandboxName);
        if (!rec.token) throw new DevboxNotFoundError(devboxId);
        const ep: DevboxEndpoint = {
          baseUrl: `http://${bind.includes(":") ? `[${bind}]` : bind}:${rec.hostPort}`,
          headers: { Authorization: `Bearer ${rec.token}` },
        };
        return ep;
      } catch (err) {
        throw wrap(err, "endpoint", devboxId);
      }
    },

    async suspend(devboxId) {
      try {
        const rec = await record(devboxId);
        if (!rec || rec.terminatedAt) throw new DevboxNotFoundError(devboxId);
        await client.pause(rec.sandboxName);
      } catch (err) {
        throw wrap(err, "suspend", devboxId);
      }
    },

    async resume(devboxId) {
      try {
        const rec = await record(devboxId);
        if (!rec || rec.terminatedAt) throw new DevboxNotFoundError(devboxId);
        await client.resume(rec.sandboxName);
      } catch (err) {
        throw wrap(err, "resume", devboxId);
      }
    },

    async terminate(devboxId) {
      try {
        const rec = await record(devboxId);
        if (rec?.terminatedAt) return;
        const name = rec?.sandboxName ?? `${SANDBOX_PREFIX}${devboxId}`;
        const identity = rec?.storageIdentity === undefined ? undefined : await client.storageIdentity?.();
        if (rec?.storageIdentity !== undefined && identity !== rec.storageIdentity) {
          throw new Error("Microsandbox catalog does not match this workspace. Restore its original MSB_HOME before running down.");
        }
        try {
          await client.destroy(name);
        } catch (err) {
          if (!NOT_FOUND_NAMES.has(errName(err))) throw err;
          if (rec && identity === undefined) {
            throw new Error("Teardown is unconfirmed for this older workspace. Restore its original MSB_HOME and retry down.");
          }
        }
        if (rec) await retainTermination(rec);
      } catch (err) {
        throw wrap(err, "terminate", devboxId);
      }
    },
  };
  return provider;
}

/** The package's ProviderFactory entry point. */
export const createProvider: ProviderFactory<MicrosandboxProviderOptions> = createMicrosandboxProvider;
