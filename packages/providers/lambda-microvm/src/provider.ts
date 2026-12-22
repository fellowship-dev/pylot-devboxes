import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  LambdaMicrovmsClient,
  CreateMicrovmAuthTokenCommand,
  CreateMicrovmImageCommand,
  DeleteMicrovmImageVersionCommand,
  GetMicrovmCommand,
  GetMicrovmImageVersionCommand,
  ListMicrovmImageVersionsCommand,
  ListMicrovmImagesCommand,
  ResumeMicrovmCommand,
  RunMicrovmCommand,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
  UpdateMicrovmImageCommand,
  type CreateMicrovmAuthTokenResponse,
  type CreateMicrovmImageRequest,
  type CreateMicrovmImageResponse,
  type GetMicrovmImageVersionOutput,
  type GetMicrovmResponse,
  type Hooks,
  type IdlePolicy,
  type ListMicrovmImageVersionsOutput,
  type ListMicrovmImagesResponse,
  type Logging,
  type MicrovmImageVersionSummary,
  type MicrovmItem,
  type RunMicrovmRequest,
  type RunMicrovmResponse,
  type UpdateMicrovmImageResponse,
} from "@aws-sdk/client-lambda-microvms";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ServiceQuotasClient } from "@aws-sdk/client-service-quotas";
import {
  BuildNotFoundError,
  DevboxNotFoundError,
  DevboxProviderError,
  RUNTIME_PORT,
  TAGS,
  type BuildRef,
  type BuildUse,
  type CreateDevboxConfig,
  type DevboxEndpoint,
  type DevboxInfo,
  type DevboxProvider,
  type HarnessId,
  type ImageBuildSpec,
  type ProviderCapabilities,
  type ProviderFactory,
  type TerminateResult,
  createZip,
  bakedSecretNames,
  defaultWorkloadSecretPrefix,
  workloadDeclaration,
  type BuildSecrets,
  workloadSecretPrefixSchema,
  readZip,
  repoPath,
} from "@pylot-devboxes/core";
import { classifyError, isConflict, isNotFound, toProviderError } from "./errors.js";
import { baselineMiBFor, decodeBuildMeta, encodeBuildMeta, mapMicrovmState, mapVersionState, snapMemoryMiB } from "./mapping.js";
import { BUNDLE_DIR, CONTEXT_DEVBOX_DIR, SOURCES_DIR, assertSafePath, renderDockerfile, type RenderDockerfileOptions } from "./dockerfile.js";
import { createMetadataStore, type DevboxMetadata } from "./state.js";
import { createQuotaReader, fileQuotaCache, listMicrovmsWithRetry, memoryQuotaCache } from "./quota.js";

/** Anything with an SDK v3 `send`. The real LambdaMicrovmsClient / S3Client satisfy it; tests pass fakes. */
export interface CommandSender {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any, options?: { abortSignal?: AbortSignal }): Promise<any>;
}

export interface LambdaMicrovmProviderOptions {
  region: string;
  /** Bucket for build code artifacts (written under builds/). */
  bucket: string;
  /** Bucket for devbox metadata (written under devboxes/). Default: `bucket`. */
  stateBucket?: string;
  /** Role the MicroVM assumes at runtime (also runs /run, /resume, /suspend, /terminate hooks). */
  executionRoleArn: string;
  /** Role Lambda assumes to read the code artifact during builds (and, for bake.secrets, the recipe's workload secret). Defaults to executionRoleArn. */
  buildRoleArn?: string;
  /** Image name prefix and secret namespace; must match the infra stack (its IAM is scoped to `<namespace>-*`). Default "pylot-devboxes". */
  namespace?: string;
  /**
   * The stack's workload secret prefix (its WorkloadSecretPrefix output), for bake.secrets.
   * Any root of two or more segments clear of every installation's platform secrets (core's workloadSecretPrefixSchema). Default `<namespace>/workloads/recipes/`.
   */
  workloadSecretPrefix?: string;
  /** Defaults to a LambdaMicrovmsClient for `region`. */
  client?: CommandSender;
  /** Defaults to an S3Client for `region`. */
  s3?: CommandSender;
  /** Service Quotas client for the memory quota (KTD10). Defaults to a ServiceQuotasClient for `region`, made on first use. */
  serviceQuotas?: CommandSender;
  /** The region's memory quota when Service Quotas cannot be read (the profile's memoryQuotaMiB). Default 8192. */
  memoryQuotaMiB?: number;
  /** Where the quota and image-memory cache is kept (`quota.json`). Default: in memory only. */
  quotaCacheDir?: string;
  /** Default base image, node image and harness CLI pins for the rendered Dockerfile. */
  dockerfile?: RenderDockerfileOptions;
  /** Lambda-managed MicroVM base image. Defaults to arn:aws:lambda:<region>:aws:microvm-image:al2023-1. */
  baseImageArn?: string;
  baseImageVersion?: string;
  /** Override the lifecycle hook configuration written into every image version. */
  hooks?: Hooks;
  logging?: Logging;
  ingressNetworkConnectors?: string[];
  egressNetworkConnectors?: string[];
  /** Lifetime of endpoint auth tokens, 1–60 minutes. Default 60. */
  authTokenMinutes?: number;
  /** Concurrency for metadata reads during list(). Default 8. */
  listConcurrency?: number;
  onWarning?: (message: string) => void;
  now?: () => Date;
  /** Delay between native suspension status reads. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1) for retry and polling backoff. */
  random?: () => number;
  uuid?: () => string;
}

/**
 * Where a devbox's or build's CloudWatch logs live. The CLI reads them; the
 * provider only knows the naming (verified live): one group per image,
 * `/aws/lambda-microvms/<image name>`; build streams `<imageVersion>/<uuid>`;
 * runtime streams `<date>/[<imageVersion>]<microvmId>`.
 */
export interface CloudWatchLogSource {
  region: string;
  logGroupName: string;
  /** Only streams starting with this (builds). */
  logStreamNamePrefix?: string;
  /** Only streams whose name contains this (a devbox's MicroVM id). */
  streamContains?: string;
  /** Epoch ms; no events before this matter. */
  startTime?: number;
}

/** The provider plus Lambda-specific extras. */
export interface LambdaMicrovmProvider extends DevboxProvider {
  hostSuffix(): string;
  /** Endpoint for any port the devbox listens on (recipe.ports), with an auth token scoped to that port. */
  endpointForPort(devboxId: string, port: number): Promise<DevboxEndpoint>;
  /** CloudWatch location of a devbox's runtime logs (boot, hooks, runtime stdout/stderr). */
  logSource(devboxId: string): Promise<CloudWatchLogSource>;
  /** CloudWatch location of an image build's logs (Dockerfile steps, bake). */
  buildLogSource(buildId: string): Promise<CloudWatchLogSource>;
}

/** CloudWatch log group Lambda writes an image's build and MicroVM logs to. */
export function microvmLogGroup(imageNameOrArn: string): string {
  return `/aws/lambda-microvms/${imageNameFromArn(imageNameOrArn) ?? imageNameOrArn}`;
}

export const DEFAULT_NAMESPACE = "pylot-devboxes";
export const MAX_DURATION_SECONDS = 28_800;
export const MAX_RUN_HOOK_PAYLOAD_BYTES = 16_384;
/** Readiness timeout for clone images: the runtime only has to start listening. */
export const READY_TIMEOUT_SECONDS = 900;
/** Readiness timeout for bake images: services start and bake.script runs before /ready. */
export const BAKE_READY_TIMEOUT_SECONDS = 3600;
/** Marks a MicroVM from one of our images that has no metadata object (ADR 0006). */
export const UNMANAGED_TAG = "pylot-devboxes:unmanaged";

/** All six lifecycle hooks, served by the runtime on RUNTIME_PORT under LIFECYCLE_HOOK_PREFIX. */
export const DEFAULT_HOOKS: Hooks = {
  port: RUNTIME_PORT,
  microvmHooks: {
    run: "ENABLED", runTimeoutInSeconds: 60,
    resume: "ENABLED", resumeTimeoutInSeconds: 60,
    suspend: "ENABLED", suspendTimeoutInSeconds: 60,
    terminate: "ENABLED", terminateTimeoutInSeconds: 60,
  },
  microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: READY_TIMEOUT_SECONDS, validate: "ENABLED", validateTimeoutInSeconds: 300 },
};

/** terminate(): request retries (full jitter, base 500 ms, cap 8 s) and the floor of their budget. */
const TERMINATE_ATTEMPTS = 8;
const TERMINATE_RETRY_BASE_MS = 500;
const TERMINATE_RETRY_CAP_MS = 8_000;
const TERMINATE_REQUEST_BUDGET_MS = 10_000;
/** ListMicrovms retries live in quota.ts (listMicrovmsWithRetry), shared with the quota reader. */
export { LIST_ATTEMPTS } from "./quota.js";
/** terminate(): status polling backoff (equal jitter), 0.5 s growing x1.5 to 5 s. */
const TERMINATE_POLL_BASE_MS = 500;
const TERMINATE_POLL_CAP_MS = 5_000;

export const CAPABILITIES: ProviderCapabilities = {
  suspendResume: true,
  explicitStop: true,
  maxLifetimeSeconds: MAX_DURATION_SECONDS,
  arch: "arm64",
};

export function imageName(recipe: string, namespace = DEFAULT_NAMESPACE): string {
  return `${namespace}-${recipe}`;
}

/** Endpoint host suffix for a region, e.g. ".lambda-microvm.us-east-1.on.aws" (verified live). */
export function hostSuffixFor(region: string): string {
  return `.lambda-microvm.${region}.on.aws`;
}

/** imageRef = "<imageArn>@<imageVersion>"; ARNs contain ':' so '@' separates. */
export function formatImageRef(imageArn: string, imageVersion: string): string {
  return `${imageArn}@${imageVersion}`;
}

export function parseImageRef(ref: string): { imageArn: string; imageVersion?: string } {
  const at = ref.lastIndexOf("@");
  if (at <= 0) return { imageArn: ref };
  return { imageArn: ref.slice(0, at), imageVersion: ref.slice(at + 1) };
}

/** Image name from an image ARN (`arn:...:microvm-image:<name>`). */
export function imageNameFromArn(arn: string | undefined): string | undefined {
  if (!arn) return undefined;
  const m = /:microvm-image:([^:/@]+)/.exec(arn);
  return m?.[1];
}

/** buildId = "<recipe>@<imageVersion>". Lambda builds are per-chipset fan-outs of a version; the version is the unit of history. */
export function formatBuildId(recipe: string, imageVersion: string): string {
  return `${recipe}@${imageVersion}`;
}

export function parseBuildId(buildId: string): { recipe: string; imageVersion: string } {
  const at = buildId.lastIndexOf("@");
  if (at <= 0 || at === buildId.length - 1) throw new BuildNotFoundError(buildId);
  return { recipe: buildId.slice(0, at), imageVersion: buildId.slice(at + 1) };
}

async function paginate<T>(page: (nextToken?: string) => Promise<{ items?: T[] | undefined; nextToken?: string | undefined }>): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  for (let i = 0; i < 10_000; i++) {
    const res = await page(token);
    out.push(...(res.items ?? []));
    token = res.nextToken ?? undefined;
    if (!token) return out;
  }
  throw new DevboxProviderError("pagination did not terminate", "transient");
}

function iso(d: Date | string | undefined, fallback: Date): string {
  if (d === undefined) return fallback.toISOString();
  return (d instanceof Date ? d : new Date(d)).toISOString();
}

function compareVersionsDesc(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true });
}

function hostOf(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  return endpoint.replace(/^https?:\/\//, "").replace(/[/:].*$/, "") || undefined;
}

export interface CodeArtifactOptions {
  dockerfile?: RenderDockerfileOptions;
  /** For bake.secrets: the deployment's workload secret prefix (DockerfileInput.workloadSecretPrefix). */
  workloadSecretPrefix?: string;
  /** Region of the image; sets DEVBOX_HOST_SUFFIX for bake builds. */
  region?: string;
}

/**
 * Build the code artifact (the Docker build context) Lambda expects:
 *   Dockerfile            rendered by renderDockerfile
 *   runtime/...           the runtime bundle
 *   devbox/recipe.json    the parsed recipe (secret names only)
 *   sources/<path>/...    source: bake only, one git archive per repo
 */
export function codeArtifact(spec: ImageBuildSpec, opts: CodeArtifactOptions = {}): Uint8Array {
  const { recipe } = spec;
  const bundle = readZip(spec.runtimeBundle);
  if (!bundle.some((f) => f.path === "main.js")) throw new DevboxProviderError("runtime bundle has no main.js at its root", "permanent");
  const sources: { path: string; data: Uint8Array; mode?: number }[] = [];
  if (recipe.source === "bake") {
    for (const r of recipe.repos) {
      const p = assertSafePath(repoPath(r));
      const zip = spec.sources?.[p];
      if (!zip) throw new DevboxProviderError(`source: bake needs a source archive for repo path "${p}"`, "permanent");
      const files = readZip(zip);
      if (files.length === 0) throw new DevboxProviderError(`source archive for "${p}" is empty`, "permanent");
      sources.push(...files.map((f) => ({ path: `${SOURCES_DIR}/${p}/${f.path}`, data: f.data, mode: f.mode })));
    }
  }
  const dockerfile = renderDockerfile(
    {
      recipe,
      ...(spec.dockerfile !== undefined ? { dockerfile: spec.dockerfile } : {}),
      ...(recipe.bake.secrets && opts.workloadSecretPrefix !== undefined ? { workloadSecretPrefix: opts.workloadSecretPrefix } : {}),
      ...(recipe.bake.secrets && spec.bakeSecrets ? { workloadSecretVersion: spec.bakeSecrets.versionId } : {}),
      ...(opts.region ? { hostSuffix: hostSuffixFor(opts.region) } : {}),
    },
    opts.dockerfile,
  );
  return createZip([
    { path: "Dockerfile", data: dockerfile },
    ...bundle.map((f) => ({ path: `${BUNDLE_DIR}/${f.path}`, data: f.data, mode: f.mode })),
    { path: `${CONTEXT_DEVBOX_DIR}/recipe.json`, data: JSON.stringify(recipe, null, 2) + "\n" },
    ...sources,
  ]);
}

export function createLambdaMicrovmProvider(opts: LambdaMicrovmProviderOptions): LambdaMicrovmProvider {
  const now = opts.now ?? (() => new Date());
  const sleep = opts.sleep ?? delay;
  const random = opts.random ?? Math.random;
  const uuid = opts.uuid ?? randomUUID;
  const warn = opts.onWarning ?? ((m: string) => console.warn(`[provider-lambda-microvm] ${m}`));
  const partition = opts.executionRoleArn.split(":")[1] || "aws";
  const baseImageArn = opts.baseImageArn ?? `arn:${partition}:lambda:${opts.region}:aws:microvm-image:al2023-1`;
  const buildRoleArn = opts.buildRoleArn ?? opts.executionRoleArn;
  const tokenMinutes = Math.min(60, Math.max(1, opts.authTokenMinutes ?? 60));
  const namespace = opts.namespace ?? DEFAULT_NAMESPACE;
  const prefix = `${namespace}-`;
  const parsedPrefix = workloadSecretPrefixSchema(namespace).safeParse(opts.workloadSecretPrefix ?? defaultWorkloadSecretPrefix(namespace));
  if (!parsedPrefix.success) throw new DevboxProviderError(parsedPrefix.error.issues.map((i) => i.message).join("; "), "permanent");
  const workloadSecretPrefix = parsedPrefix.data;
  const client = opts.client ?? new LambdaMicrovmsClient({ region: opts.region });
  const s3 = opts.s3 ?? new S3Client({ region: opts.region });
  const store = createMetadataStore(s3, opts.stateBucket ?? opts.bucket, opts.listConcurrency ?? 8, warn);

  const send = <T>(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<T> => client.send(command, options) as Promise<T>;
  /** Every MicroVM in the account and region. Read-only, so transient errors (throttling) are retried with jitter. */
  const listMicrovms = () => listMicrovmsWithRetry(client, { sleep, random });
  const imageArnCache = new Map<string, string>();
  let serviceQuotas = opts.serviceQuotas;
  const quota = createQuotaReader({
    region: opts.region,
    namespace,
    client,
    quotas: () => (serviceQuotas ??= new ServiceQuotasClient({ region: opts.region })),
    cache: opts.quotaCacheDir ? fileQuotaCache(join(opts.quotaCacheDir, "quota.json")) : memoryQuotaCache(),
    ...(opts.memoryQuotaMiB ? { fallbackMiB: opts.memoryQuotaMiB } : {}),
    now,
    sleep,
    random,
  });
  /** Quota notes are said once per process (a long-lived MCP server checks often). */
  const noted = new Set<string>();

  async function findImageArn(recipe: string): Promise<string | undefined> {
    const cached = imageArnCache.get(recipe);
    if (cached) return cached;
    const name = imageName(recipe, namespace);
    const images = await paginate((nextToken) =>
      send<ListMicrovmImagesResponse>(new ListMicrovmImagesCommand({ nameFilter: name, ...(nextToken ? { nextToken } : {}) })),
    );
    const hit = images.find((i) => i.name === name && i.state !== "DELETED" && i.state !== "DELETING");
    if (hit?.imageArn) imageArnCache.set(recipe, hit.imageArn);
    return hit?.imageArn;
  }

  /** The image APIs reject bare names (verified live); resolve `<namespace>-<recipe>` or `<recipe>` to its ARN. */
  async function toImageArn(identifier: string): Promise<string> {
    if (identifier.startsWith("arn:")) return identifier;
    const recipe = identifier.startsWith(prefix) ? identifier.slice(prefix.length) : identifier;
    const arn = await findImageArn(recipe);
    if (!arn) throw new DevboxProviderError(`no MicroVM image named "${imageName(recipe, namespace)}"`, "permanent");
    return arn;
  }

  /** Recipe name for an image of ours, else undefined. */
  function recipeOfImage(arn: string | undefined): string | undefined {
    const name = imageNameFromArn(arn);
    return name?.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  }

  function toBuildRef(recipe: string, v: Pick<MicrovmImageVersionSummary, "imageArn" | "imageVersion" | "state" | "createdAt" | "description" | "stateReason">): BuildRef {
    const meta = decodeBuildMeta(v.description);
    const status = mapVersionState(v.state, warn);
    const ref: BuildRef = {
      buildId: formatBuildId(recipe, v.imageVersion ?? "?"),
      recipe,
      imageRef: formatImageRef(v.imageArn ?? "", v.imageVersion ?? ""),
      status,
      createdAt: iso(v.createdAt, now()),
    };
    if (meta) ref.repoShas = meta.repoShas;
    if (meta?.runtimeVersion) ref.runtimeVersion = meta.runtimeVersion;
    if (meta?.harnesses) ref.harnesses = meta.harnesses;
    if (meta?.secrets) ref.secrets = meta.secrets;
    if (status === "failed") ref.error = v.stateReason ?? (v.state === "FAILED" ? "build failed" : `image version ${v.state?.toLowerCase()}`);
    if (v.state === "DELETING" || v.state === "DELETED") ref.removed = true;
    ref.providerState = v.state ?? "(none)";
    return ref;
  }

  function infoTags(meta: DevboxMetadata): Record<string, string> {
    const tags: Record<string, string> = {
      ...(meta.tags ?? {}),
      [TAGS.managed]: "true",
      [TAGS.devboxId]: meta.devboxId,
      [TAGS.recipe]: meta.recipe,
      [TAGS.harness]: meta.harness,
    };
    if (meta.harnessAccess) tags[TAGS.harnessAccess] = meta.harnessAccess;
    if (meta.model) tags[TAGS.model] = meta.model;
    if (meta.restoreFrom) tags[TAGS.restoreFrom] = meta.restoreFrom;
    return tags;
  }

  /**
   * Join metadata with live state; no VM (or a terminated one) reads as
   * terminated. stateReason is the live one when GetMicrovm reported it,
   * else the one persisted in metadata.
   */
  function managedInfo(meta: DevboxMetadata, vm: { state?: string | undefined; endpoint?: string | undefined } | undefined, liveReason?: string): DevboxInfo {
    const info: DevboxInfo = {
      devboxId: meta.devboxId,
      providerId: meta.providerId,
      recipe: meta.recipe,
      harness: meta.harness,
      ...(meta.harnessAccess ? { harnessAccess: meta.harnessAccess } : {}),
      state: vm ? mapMicrovmState(vm.state, (m) => warn(`${meta.providerId}: ${m}`)) : "terminated",
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      tags: infoTags(meta),
    };
    const host = hostOf(vm?.endpoint) ?? meta.endpointHost;
    if (host && info.state !== "terminated") info.endpointHost = host;
    if (meta.model) info.model = meta.model;
    if (meta.restoreFrom) info.restoreFrom = meta.restoreFrom;
    if (meta.region) info.region = meta.region;
    if (meta.runtime !== undefined) info.runtime = meta.runtime;
    const stateReason = liveReason ?? meta.stateReason;
    if (stateReason) info.stateReason = stateReason;
    return info;
  }

  /** A VM from one of our images with no metadata object: report it, keyed by its MicroVM id. */
  function unmanagedInfo(
    vm: Pick<MicrovmItem, "microvmId" | "state" | "imageArn" | "startedAt"> & { endpoint?: string | undefined; maximumDurationInSeconds?: number | undefined; stateReason?: string | undefined },
    recipe: string,
  ): DevboxInfo {
    const createdAt = iso(vm.startedAt, now());
    const info: DevboxInfo = {
      devboxId: vm.microvmId!,
      providerId: vm.microvmId!,
      recipe,
      harness: "claude" as HarnessId,
      state: mapMicrovmState(vm.state, (m) => warn(`${vm.microvmId}: ${m}`)),
      createdAt,
      tags: { [UNMANAGED_TAG]: "true", [TAGS.recipe]: recipe },
    };
    if (vm.maximumDurationInSeconds) info.expiresAt = new Date(Date.parse(createdAt) + vm.maximumDurationInSeconds * 1000).toISOString();
    const host = hostOf(vm.endpoint);
    if (host) info.endpointHost = host;
    if (vm.stateReason) info.stateReason = vm.stateReason;
    return info;
  }

  async function getVm(microvmId: string, abortSignal?: AbortSignal): Promise<GetMicrovmResponse | undefined> {
    try {
      return await send<GetMicrovmResponse>(new GetMicrovmCommand({ microvmIdentifier: microvmId }), abortSignal ? { abortSignal } : undefined);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  const isMicrovmId = (id: string) => id.startsWith("microvm-");

  /**
   * Resolve a devbox id or a MicroVM id to its metadata (if any) and MicroVM
   * id. Returns undefined when neither is known.
   */
  async function resolve(id: string): Promise<{ meta?: DevboxMetadata; microvmId: string } | undefined> {
    if (!isMicrovmId(id)) {
      const meta = await store.read(id);
      return meta ? { meta, microvmId: meta.providerId } : undefined;
    }
    const meta = (await store.list()).find((m) => m.providerId === id);
    return meta ? { meta, microvmId: id } : { microvmId: id };
  }

  async function requireLive(devboxId: string): Promise<{ meta?: DevboxMetadata; microvmId: string; vm: GetMicrovmResponse }> {
    const r = await resolve(devboxId);
    if (!r) throw new DevboxNotFoundError(devboxId);
    const vm = await getVm(r.microvmId);
    if (!vm || vm.state === "TERMINATED" || vm.state === "TERMINATING") throw new DevboxNotFoundError(devboxId);
    if (!r.meta && !recipeOfImage(vm.imageArn)) throw new DevboxNotFoundError(devboxId);
    return { ...r, vm };
  }

  async function endpointFor(devboxId: string, port: number): Promise<DevboxEndpoint> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DevboxProviderError(`invalid port ${port}`, "permanent");
    try {
      const { microvmId, vm, meta } = await requireLive(devboxId);
      if (!vm.endpoint) throw new DevboxProviderError(`MicroVM ${microvmId} has no endpoint yet`, "transient");
      const baseUrl = /^https?:\/\//.test(vm.endpoint) ? vm.endpoint.replace(/\/+$/, "") : `https://${vm.endpoint.replace(/\/+$/, "")}`;
      if (port === RUNTIME_PORT && meta?.runtimeControlToken) {
        const target = new URL(baseUrl);
        const suffix = hostSuffixFor(opts.region);
        if (target.protocol !== "https:" || target.username || target.password || target.port || target.pathname !== "/" || target.search || target.hash || !target.hostname.endsWith(suffix) || target.hostname.length <= suffix.length || meta.providerId !== microvmId || (vm.microvmId !== undefined && vm.microvmId !== microvmId)) {
          throw new DevboxProviderError("runtime control endpoint is not bound to the trusted regional MicroVM", "permanent");
        }
      }
      const issuedAt = now();
      const res = await send<CreateMicrovmAuthTokenResponse>(
        new CreateMicrovmAuthTokenCommand({ microvmIdentifier: microvmId, expirationInMinutes: tokenMinutes, allowedPorts: [{ port }] }),
      );
      const token = res.authToken?.["X-aws-proxy-auth"];
      if (!token) throw new DevboxProviderError("CreateMicrovmAuthToken returned no X-aws-proxy-auth value", "permanent");
      return {
        baseUrl,
        headers: { "X-aws-proxy-auth": token, "X-aws-proxy-port": String(port), ...(port === RUNTIME_PORT && meta?.runtimeControlToken ? { "X-pylot-runtime-control": meta.runtimeControlToken } : {}) },
        // Re-request a minute early to absorb clock skew.
        expiresAt: new Date(issuedAt.getTime() + (tokenMinutes * 60 - 60) * 1000).toISOString(),
      };
    } catch (err) {
      throw toProviderError(err, "endpoint", devboxId);
    }
  }

  const provider: LambdaMicrovmProvider = {
    name: "lambda-microvm",
    capabilities: CAPABILITIES,

    hostSuffix: () => hostSuffixFor(opts.region),

    async buildImage(spec) {
      const recipe = spec.recipe.name;
      try {
        let baselineMiB: number;
        let zip: Uint8Array;
        try {
          baselineMiB = baselineMiBFor(spec.recipe.resources);
          if (baselineMiB > snapMemoryMiB(spec.recipe.resources.memoryMiB)) {
            warn(`${recipe}: diskGiB ${spec.recipe.resources.diskGiB} raises the baseline to ${baselineMiB} MiB (disk follows the memory tier)`);
          }
          // An image that will hold recipe secrets is built only with the artifact the broker recorded for it.
          if (bakedSecretNames(workloadDeclaration(spec.recipe)).length > 0 && !spec.bakeSecrets?.versionId) {
            throw new Error("the bake copies recipe secrets into the image, but no secret artifact was recorded for it (pylot devbox build records one through the broker)");
          }
          zip = codeArtifact(spec, { workloadSecretPrefix, region: opts.region, ...(opts.dockerfile ? { dockerfile: opts.dockerfile } : {}) });
        } catch (err) {
          throw new DevboxProviderError(`invalid build input: ${(err as Error).message}`, "permanent", err);
        }
        const secrets: BuildSecrets = spec.bakeSecrets && bakedSecretNames(workloadDeclaration(spec.recipe)).length > 0 ? { kind: "baked", artifactId: spec.bakeSecrets.artifactId } : { kind: "none" };
        const token = uuid();
        const key = `builds/${recipe}/${token}.zip`;
        await s3.send(new PutObjectCommand({ Bucket: opts.bucket, Key: key, Body: zip, ContentType: "application/zip" }));

        let hooks = opts.hooks ?? DEFAULT_HOOKS;
        if (!opts.hooks && spec.recipe.source === "bake") {
          hooks = { ...hooks, microvmImageHooks: { ...hooks.microvmImageHooks, readyTimeoutInSeconds: BAKE_READY_TIMEOUT_SECONDS } };
        }
        const common = {
          baseImageArn,
          ...(opts.baseImageVersion ? { baseImageVersion: opts.baseImageVersion } : {}),
          buildRoleArn,
          description: encodeBuildMeta({ recipe, repoShas: spec.repoShas, ...(spec.runtimeVersion ? { runtimeVersion: spec.runtimeVersion } : {}), harnesses: spec.recipe.harness.install, secrets }),
          codeArtifact: { uri: `s3://${opts.bucket}/${key}` },
          cpuConfigurations: [{ architecture: "ARM_64" as const }],
          resources: [{ minimumMemoryInMiB: baselineMiB }],
          hooks,
          ...(opts.logging ? { logging: opts.logging } : {}),
          ...(opts.egressNetworkConnectors ? { egressNetworkConnectors: opts.egressNetworkConnectors } : {}),
          clientToken: token,
        } satisfies Partial<CreateMicrovmImageRequest>;

        const existing = await findImageArn(recipe);
        let res: CreateMicrovmImageResponse | UpdateMicrovmImageResponse;
        if (existing) {
          res = await send<UpdateMicrovmImageResponse>(new UpdateMicrovmImageCommand({ ...common, imageIdentifier: existing }));
        } else {
          res = await send<CreateMicrovmImageResponse>(
            new CreateMicrovmImageCommand({
              ...common,
              name: imageName(recipe, namespace),
              tags: { [TAGS.managed]: "true", [TAGS.recipe]: recipe },
            }),
          );
        }
        if (!res.imageArn || !res.imageVersion) throw new DevboxProviderError("image build response lacked imageArn/imageVersion", "permanent");
        imageArnCache.set(recipe, res.imageArn);
        return {
          buildId: formatBuildId(recipe, res.imageVersion),
          recipe,
          imageRef: formatImageRef(res.imageArn, res.imageVersion),
          status: "pending",
          createdAt: iso(existing ? (res.updatedAt ?? undefined) : res.createdAt, now()),
          repoShas: spec.repoShas,
          ...(spec.runtimeVersion ? { runtimeVersion: spec.runtimeVersion } : {}),
          harnesses: spec.recipe.harness.install,
          secrets,
        };
      } catch (err) {
        throw toProviderError(err, "buildImage");
      }
    },

    async getBuild(buildId) {
      const { recipe, imageVersion } = parseBuildId(buildId);
      try {
        const arn = await findImageArn(recipe);
        if (!arn) throw new BuildNotFoundError(buildId);
        const v = await send<GetMicrovmImageVersionOutput>(new GetMicrovmImageVersionCommand({ imageIdentifier: arn, imageVersion }));
        return toBuildRef(recipe, v);
      } catch (err) {
        if (isNotFound(err)) throw new BuildNotFoundError(buildId);
        throw toProviderError(err, "getBuild");
      }
    },

    async listBuilds(recipe) {
      try {
        let images: { recipe: string; arn: string }[];
        if (recipe) {
          const arn = await findImageArn(recipe);
          images = arn ? [{ recipe, arn }] : [];
        } else {
          const all = await paginate((nextToken) =>
            send<ListMicrovmImagesResponse>(new ListMicrovmImagesCommand({ nameFilter: prefix, ...(nextToken ? { nextToken } : {}) })),
          );
          images = all
            .filter((i) => i.name?.startsWith(prefix) && i.imageArn && i.state !== "DELETED")
            .map((i) => ({ recipe: i.name!.slice(prefix.length), arn: i.imageArn! }));
        }
        const refs: BuildRef[] = [];
        for (const img of images) {
          const versions = await paginate((nextToken) =>
            send<ListMicrovmImageVersionsOutput>(new ListMicrovmImageVersionsCommand({ imageIdentifier: img.arn, ...(nextToken ? { nextToken } : {}) })),
          );
          refs.push(...versions.map((v) => toBuildRef(img.recipe, v)));
        }
        return refs.sort((a, b) => {
          const byTime = Date.parse(b.createdAt) - Date.parse(a.createdAt);
          return byTime !== 0 ? byTime : compareVersionsDesc(a.buildId, b.buildId);
        });
      } catch (err) {
        throw toProviderError(err, "listBuilds");
      }
    },

    async buildsInUse() {
      try {
        const vms = await listMicrovms();
        const out: BuildUse[] = [];
        for (const vm of vms) {
          const recipe = recipeOfImage(vm.imageArn);
          if (!vm.microvmId || !recipe || vm.state === "TERMINATED") continue;
          out.push({ recipe, ...(vm.imageVersion ? { buildId: formatBuildId(recipe, vm.imageVersion) } : {}), providerId: vm.microvmId, state: vm.state ?? "UNKNOWN" });
        }
        return out;
      } catch (err) {
        throw toProviderError(err, "buildsInUse");
      }
    },

    async deleteBuild(buildId) {
      const { recipe, imageVersion } = parseBuildId(buildId);
      try {
        const arn = await findImageArn(recipe);
        if (!arn) return { deleted: false, reason: `already gone (no image for recipe ${recipe})` };
        await send(new DeleteMicrovmImageVersionCommand({ imageIdentifier: arn, imageVersion }));
        return { deleted: true };
      } catch (err) {
        const why = `${(err as { name?: string }).name ?? "Error"}: ${(err as Error).message}`;
        if (isConflict(err)) return { deleted: false, reason: why };
        if (isNotFound(err)) return { deleted: false, reason: `already gone (${why})` };
        throw toProviderError(err, "deleteBuild");
      }
    },

    async create(config) {
      const payloadBytes = Buffer.byteLength(config.bootPayload, "utf8");
      if (payloadBytes > MAX_RUN_HOOK_PAYLOAD_BYTES) {
        throw new DevboxProviderError(`boot payload is ${payloadBytes} bytes; Lambda allows ${MAX_RUN_HOOK_PAYLOAD_BYTES}`, "permanent");
      }
      if (isMicrovmId(config.devboxId) || config.devboxId.length > 64) {
        throw new DevboxProviderError(`devbox id "${config.devboxId}" must not look like a MicroVM id and must be at most 64 characters`, "permanent");
      }
      try {
        // Idempotent per devbox id: a retry after a lost response returns the same devbox.
        const existing = await store.read(config.devboxId);
        if (existing?.terminatedAt) throw new DevboxProviderError(`devbox ${config.devboxId} was terminated; use a new id`, "permanent");
        if (existing) return managedInfo(existing, await getVm(existing.providerId));
      } catch (err) {
        throw toProviderError(err, "create");
      }
      let runtimeControlToken: string | undefined;
      try {
        const payload = JSON.parse(config.bootPayload) as { runtimeControlToken?: unknown };
        if (payload.runtimeControlToken !== undefined) {
          if (typeof payload.runtimeControlToken !== "string" || !/^[a-f0-9]{64}$/.test(payload.runtimeControlToken)) {
            throw new DevboxProviderError("invalid runtime control capability", "permanent");
          }
          runtimeControlToken = payload.runtimeControlToken;
        }
      } catch (err) {
        if (err instanceof DevboxProviderError) throw err;
        throw new DevboxProviderError("boot payload is not valid JSON", "permanent");
      }
      const maxDuration = Math.min(Math.max(1, Math.floor(config.maxLifetimeSeconds)), MAX_DURATION_SECONDS);

      let vm: RunMicrovmResponse;
      let imageArn: string;
      let imageVersion: string | undefined;
      try {
        const ref = parseImageRef(config.imageRef);
        imageArn = await toImageArn(ref.imageArn);
        imageVersion = ref.imageVersion;
        const input: RunMicrovmRequest = {
          imageIdentifier: imageArn,
          ...(imageVersion ? { imageVersion } : {}),
          executionRoleArn: opts.executionRoleArn,
          maximumDurationInSeconds: maxDuration,
          runHookPayload: config.bootPayload,
          clientToken: config.devboxId,
          ...(opts.ingressNetworkConnectors ? { ingressNetworkConnectors: opts.ingressNetworkConnectors } : {}),
          ...(opts.egressNetworkConnectors ? { egressNetworkConnectors: opts.egressNetworkConnectors } : {}),
          ...(opts.logging ? { logging: opts.logging } : {}),
        };
        if (config.idleSuspendSeconds > 0) {
          const idle: IdlePolicy = {
            maxIdleDurationSeconds: Math.min(config.idleSuspendSeconds, MAX_DURATION_SECONDS),
            // The lifetime cap terminates first anyway; never auto-terminate earlier than it.
            suspendedDurationSeconds: maxDuration,
            autoResumeEnabled: true,
          };
          input.idlePolicy = idle;
        }
        vm = await send<RunMicrovmResponse>(new RunMicrovmCommand(input));
      } catch (err) {
        throw toProviderError(err, "create");
      }
      if (!vm.microvmId) throw new DevboxProviderError("RunMicrovm returned no microvmId", "permanent");

      const createdAt = iso(vm.startedAt, now());
      const meta: DevboxMetadata = {
        devboxId: config.devboxId,
        providerId: vm.microvmId,
        ...(runtimeControlToken ? { runtimeControlToken } : {}),
        recipe: config.recipe.name,
        harness: config.harness,
        ...(config.harnessAccess ? { harnessAccess: config.harnessAccess } : {}),
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + (vm.maximumDurationInSeconds ?? maxDuration) * 1000).toISOString(),
        imageArn: vm.imageArn ?? imageArn,
        region: opts.region,
        ...((vm.imageVersion ?? imageVersion) ? { imageVersion: vm.imageVersion ?? imageVersion } : {}),
        ...(hostOf(vm.endpoint) ? { endpointHost: hostOf(vm.endpoint) } : {}),
        ...(config.model ? { model: config.model } : {}),
        ...(config.restoreFrom ? { restoreFrom: config.restoreFrom } : {}),
        ...(config.tags && Object.keys(config.tags).length ? { tags: config.tags } : {}),
      };
      // RunMicrovm takes no tags and running VMs cannot be tagged (ADR 0006).
      // Without metadata the VM would only show as unmanaged; terminate it
      // rather than leak it.
      try {
        await store.write(meta);
      } catch (err) {
        try {
          await send(new TerminateMicrovmCommand({ microvmIdentifier: vm.microvmId }));
        } catch (cleanupErr) {
          warn(`could not terminate MicroVM ${vm.microvmId} after its metadata write failed: ${(cleanupErr as Error).message}`);
        }
        throw toProviderError(err, `write metadata for MicroVM ${vm.microvmId}`);
      }
      return managedInfo(meta, vm);
    },

    async get(devboxId) {
      try {
        const r = await resolve(devboxId);
        if (!r) return undefined;
        const vm = await getVm(r.microvmId);
        if (r.meta) return managedInfo(r.meta, vm && vm.state !== "TERMINATED" ? vm : undefined, vm?.stateReason ?? undefined);
        const recipe = vm ? recipeOfImage(vm.imageArn) : undefined;
        return vm && recipe ? unmanagedInfo(vm, recipe) : undefined;
      } catch (err) {
        throw toProviderError(err, "get");
      }
    },

    async list() {
      try {
        const [metas, vms] = await Promise.all([
          store.list(),
          listMicrovms(),
        ]);
        const byId = new Map(vms.filter((v) => v.microvmId).map((v) => [v.microvmId!, v]));
        const out: DevboxInfo[] = [];
        const claimed = new Set<string>();
        // History survives (ADR 0006): terminated and vanished devboxes are
        // listed as terminated; callers filter with isLiveDevbox.
        for (const meta of metas) {
          claimed.add(meta.providerId);
          const vm = byId.get(meta.providerId);
          out.push(managedInfo(meta, vm && vm.state !== "TERMINATED" && !meta.terminatedAt ? vm : undefined));
        }
        for (const vm of vms) {
          if (!vm.microvmId || claimed.has(vm.microvmId) || vm.state === "TERMINATED") continue;
          const recipe = recipeOfImage(vm.imageArn);
          if (recipe) out.push(unmanagedInfo(vm, recipe));
        }
        return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      } catch (err) {
        throw toProviderError(err, "list");
      }
    },

    async memoryHeadroom(input) {
      try {
        const ref = parseImageRef(input.imageRef);
        const h = await quota.headroom({ imageArn: ref.imageArn, ...(ref.imageVersion ? { imageVersion: ref.imageVersion } : {}), ...(input.refresh ? { refresh: true } : {}) });
        for (const n of h.notes) {
          if (noted.has(n)) continue;
          noted.add(n);
          warn(n);
        }
        if (input.detail && h.consumers.length) {
          const byVm = new Map((await store.list()).map((m) => [m.providerId, m]));
          h.consumers = h.consumers.map((c) => {
            const m = byVm.get(c.providerId);
            if (m) return { ...c, devboxId: m.devboxId, recipe: m.recipe };
            // An unmanaged VM of ours still names its recipe through its image.
            const recipe = c.imageArn ? recipeOfImage(c.imageArn) : undefined;
            return recipe ? { ...c, recipe } : c;
          });
        }
        return h;
      } catch (err) {
        throw toProviderError(err, "memoryHeadroom");
      }
    },

    async recentlyTerminated(withinMs) {
      try {
        return await quota.recentlyTerminated(withinMs);
      } catch (err) {
        throw toProviderError(err, "recentlyTerminated");
      }
    },

    async logSource(devboxId) {
      try {
        const r = await resolve(devboxId);
        if (!r) throw new DevboxNotFoundError(devboxId);
        const imageArn = r.meta?.imageArn ?? (await getVm(r.microvmId))?.imageArn;
        if (!imageArn) throw new DevboxNotFoundError(devboxId);
        const since = r.meta ? Date.parse(r.meta.createdAt) - 60_000 : undefined;
        return {
          region: opts.region,
          logGroupName: opts.logging?.cloudWatch?.logGroup ?? microvmLogGroup(imageArn),
          streamContains: r.microvmId,
          ...(since && Number.isFinite(since) ? { startTime: since } : {}),
        };
      } catch (err) {
        throw toProviderError(err, "logSource", devboxId);
      }
    },

    async buildLogSource(buildId) {
      const { recipe, imageVersion } = parseBuildId(buildId);
      return {
        region: opts.region,
        logGroupName: opts.logging?.cloudWatch?.logGroup ?? microvmLogGroup(imageName(recipe, namespace)),
        logStreamNamePrefix: `${imageVersion}/`,
      };
    },

    endpoint: (devboxId) => endpointFor(devboxId, RUNTIME_PORT),
    endpointForPort: endpointFor,

    async suspend(devboxId) {
      try {
        const r = await resolve(devboxId);
        if (!r) throw new DevboxNotFoundError(devboxId);
        await send(new SuspendMicrovmCommand({ microvmIdentifier: r.microvmId }));
        // Suspend acknowledges the request before the hook and native snapshot finish.
        // Observe this same VM only; a timeout must never trigger a replacement or retry.
        const deadline = now().getTime() + 90_000;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 90_000);
        timer.unref();
        let lastState: string | undefined;
        const timeout = () => new DevboxProviderError(`timed out waiting for SUSPENDED; ${r.microvmId} last observed ${lastState ?? "unknown"}; preserve custody and reconcile status`, "transient");
        try {
          for (;;) {
            if (controller.signal.aborted || now().getTime() >= deadline) throw timeout();
            const vm = await getVm(r.microvmId, controller.signal);
            if (!vm) throw new DevboxNotFoundError(devboxId);
            lastState = vm.state;
            if (controller.signal.aborted || now().getTime() >= deadline) throw timeout();
            if (vm.state === "SUSPENDED") return;
            if (vm.state === "TERMINATING" || vm.state === "TERMINATED") {
              throw new DevboxProviderError(`native suspend ended in ${vm.state}${vm.stateReason ? `: ${vm.stateReason}` : ""}`, "permanent");
            }
            await sleep(Math.min(1000, deadline - now().getTime()));
          }
        } catch (err) {
          if (controller.signal.aborted) throw timeout();
          throw err;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        throw toProviderError(err, "suspend", devboxId);
      }
    },

    async resume(devboxId) {
      try {
        const r = await resolve(devboxId);
        if (!r) throw new DevboxNotFoundError(devboxId);
        await send(new ResumeMicrovmCommand({ microvmIdentifier: r.microvmId }));
      } catch (err) {
        throw toProviderError(err, "resume", devboxId);
      }
    },

    async recordRuntime(devboxId, runtime) {
      try {
        // Metadata only: no MicroVM call, so recording never touches the VM.
        const id = isMicrovmId(devboxId) ? (await resolve(devboxId))?.meta?.devboxId : devboxId;
        if (!id) return;
        // Conditional write (If-Match): a concurrent writer such as terminate()
        // is never clobbered. Best-effort: on a persistent conflict the next
        // ready observation records it. A terminated box needs no record.
        const same = (a: unknown) => JSON.stringify(a) === JSON.stringify(runtime);
        await store.update(id, (meta) => (meta.terminatedAt || (meta.runtime !== undefined && same(meta.runtime)) ? undefined : { ...meta, runtime }));
      } catch (err) {
        throw toProviderError(err, "recordRuntime", devboxId);
      }
    },

    async recordStateReason(devboxId, stateReason) {
      try {
        const id = isMicrovmId(devboxId) ? (await resolve(devboxId))?.meta?.devboxId : devboxId;
        if (!id || !stateReason) return;
        // Conditional write (If-Match), like recordRuntime: never clobbers a concurrent writer.
        await store.update(id, (meta) => (meta.stateReason === stateReason ? undefined : { ...meta, stateReason }));
      } catch (err) {
        throw toProviderError(err, "recordStateReason", devboxId);
      }
    },

    async recordTerminated(devboxId) {
      try {
        const r = await resolve(devboxId);
        if (!r?.meta) return;
        if (r.meta.terminatedAt && r.meta.stateReason) return;
        // Confirm with the substrate first: only a TERMINATED or vanished VM is marked.
        const vm = await getVm(r.microvmId);
        if (vm && vm.state !== "TERMINATED") return;
        const stateReason = vm?.stateReason ?? undefined;
        const at = now().toISOString();
        // Conditional write (If-Match), as terminate() marks it: never clobbers a concurrent writer.
        await store.update(r.meta.devboxId, (meta) => {
          if (meta.terminatedAt && (!stateReason || meta.stateReason === stateReason)) return undefined;
          return { ...meta, terminatedAt: meta.terminatedAt ?? at, ...(stateReason ? { stateReason } : {}) };
        });
      } catch (err) {
        throw toProviderError(err, "recordTerminated", devboxId);
      }
    },

    async terminate(devboxId, topts = {}) {
      const waitMs = Math.max(0, topts.waitMs ?? 0);
      const start = now().getTime();
      const deadline = start + waitMs;
      try {
        // A devbox id is one metadata read; only a MicroVM id lists metadata.
        const r = await resolve(devboxId);
        if (!r) return { verified: true, state: "terminated" };
        let gone = false;
        // TerminateMicrovm is idempotent, so throttling, 5xx and conflicts are retried.
        const requestDeadline = Math.max(deadline, start + TERMINATE_REQUEST_BUDGET_MS);
        for (let attempt = 0; ; attempt++) {
          try {
            await send(new TerminateMicrovmCommand({ microvmIdentifier: r.microvmId }));
            break;
          } catch (err) {
            if (isNotFound(err)) {
              gone = true;
              break;
            }
            const backoff = Math.floor(random() * Math.min(TERMINATE_RETRY_CAP_MS, TERMINATE_RETRY_BASE_MS * 2 ** attempt));
            if (classifyError(err) !== "transient" || attempt + 1 >= TERMINATE_ATTEMPTS || now().getTime() + backoff > requestDeadline) throw err;
            await sleep(backoff);
          }
        }
        // Verify: GetMicrovm until TERMINATED or not found, or the deadline.
        // A read in flight at the deadline is abandoned after a short grace.
        let lastState: string | undefined;
        let stateReason: string | undefined;
        let pollMs = TERMINATE_POLL_BASE_MS;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - now().getTime()) + 2_000);
        timer.unref();
        try {
          while (!gone) {
            try {
              const vm = await getVm(r.microvmId, controller.signal);
              if (!vm) gone = true;
              else {
                lastState = vm.state;
                if (vm.stateReason) stateReason = vm.stateReason;
                if (vm.state === "TERMINATED") gone = true;
              }
            } catch (err) {
              // A throttled or failed read proves nothing either way; keep polling.
              if (controller.signal.aborted) break;
              if (classifyError(err) !== "transient") throw err;
            }
            if (gone) break;
            const remaining = deadline - now().getTime();
            if (remaining <= 0) break;
            await sleep(Math.min(remaining, Math.floor(pollMs / 2 + (random() * pollMs) / 2)));
            pollMs = Math.min(TERMINATE_POLL_CAP_MS, pollMs * 1.5);
          }
        } finally {
          clearTimeout(timer);
        }
        if (!gone) {
          return {
            verified: false,
            ...(lastState ? { state: mapMicrovmState(lastState, (m) => warn(`${r.microvmId}: ${m}`)) } : {}),
            ...(stateReason ? { stateReason } : {}),
          };
        }
        // Only a confirmed termination marks metadata: an unverified one stays visible.
        if (r.meta) {
          const at = now().toISOString();
          const landed = await store.update(r.meta.devboxId, (meta) => {
            if (meta.terminatedAt && (!stateReason || meta.stateReason === stateReason)) return undefined;
            return { ...meta, terminatedAt: meta.terminatedAt ?? at, ...(stateReason ? { stateReason } : {}) };
          });
          if (!landed && !(await store.read(r.meta.devboxId))?.terminatedAt) warn(`${r.meta.devboxId}: terminated, but its metadata could not be marked (concurrent writer); it still lists as terminated`);
        }
        const result: TerminateResult = { verified: true, state: "terminated" };
        if (stateReason) result.stateReason = stateReason;
        return result;
      } catch (err) {
        throw toProviderError(err, "terminate", devboxId);
      }
    },
  };
  return provider;
}

/** The package's ProviderFactory entry point. */
export const createProvider: ProviderFactory<LambdaMicrovmProviderOptions> = createLambdaMicrovmProvider;

// Compile-time proof that the real SDK clients satisfy CommandSender.
type Satisfies<T extends CommandSender> = T;
export type _RealClientsSatisfyCommandSender = [Satisfies<LambdaMicrovmsClient>, Satisfies<S3Client>];
