import type { HarnessId, Recipe, Resources } from "./recipe.js";
import type { RuntimeInfo } from "./runtime-api.js";

/**
 * The provider contract. Its shape follows Open-Inspect's `SandboxProvider`
 * (capability flags, optional lifecycle verbs, typed transient/permanent
 * errors) so a provider written here can be adapted to Open-Inspect without
 * redesign. See docs/adr/0001-provider-contract.md.
 */

export type DevboxState = "booting" | "ready" | "suspending" | "suspended" | "resuming" | "terminating" | "terminated" | "failed";

export interface ProviderCapabilities {
  /** Native suspend/resume that keeps memory and disk. */
  suspendResume: boolean;
  /** Explicit terminate is supported (vs. only timeout). */
  explicitStop: boolean;
  /** Hard lifetime cap enforced by the substrate, including suspended time. Undefined = none. */
  maxLifetimeSeconds?: number;
  /** CPU architecture images must target. */
  arch: "arm64" | "x86_64" | "native";
}

/**
 * Input to an image build. The provider renders its own Dockerfile (arch,
 * base image and init are substrate-specific); repos are cloned at boot, not
 * baked in, so images stay generic per recipe.
 */
export interface ImageBuildSpec {
  recipe: Recipe;
  /** Zip of the runtime bundle (dist + production node_modules), unpacked to /opt/devbox/runtime. */
  runtimeBundle: Uint8Array;
  /** Contents of recipe.image.dockerfile, already read by the caller. */
  dockerfile?: string;
  /** source: bake only. Zip per repo path (a git archive at repoShas), unpacked to /workspace/<path>. */
  sources?: Record<string, Uint8Array>;
  /** Commit SHAs of each repo at build time, recorded in build history. */
  repoShas: Record<string, string>;
  /** Version stamped into runtimeBundle, recorded in build history when known. */
  runtimeVersion?: string;
  /**
   * Required when the bake copies recipe secrets into the image
   * (bakedSecretNames): the artifact the broker recorded for this build, and
   * the bundle version the bake reads, exactly.
   */
  bakeSecrets?: { artifactId: string; versionId: string };
}

/**
 * Whether an image holds recipe secret values: "none" (nothing baked), or
 * "baked" with the broker-recorded artifact that names them. A build without
 * the marker predates it, so what it holds is unknown, never "none".
 */
export type BuildSecrets = { kind: "none" } | { kind: "baked"; artifactId: string };

export type BuildStatus = "pending" | "building" | "succeeded" | "failed";

export interface BuildRef {
  buildId: string;
  recipe: string;
  /** Provider-specific image identifier usable by `create`. */
  imageRef: string;
  status: BuildStatus;
  createdAt: string;
  repoShas?: Record<string, string>;
  /** Runtime version the image was built with, when recorded. */
  runtimeVersion?: string;
  /** Harness CLIs the image installs (KTD12). Absent on builds that predate the marker: they hold both. */
  harnesses?: HarnessId[];
  /** Endpoint supported by an opt-in local agent image. */
  localAgentCredentialRoute?: string;
  /** Absent: not recorded (see BuildSecrets). */
  secrets?: BuildSecrets;
  error?: string;
  /** The substrate has deleted this version or is deleting it; it can never run again. */
  removed?: boolean;
  /**
   * The substrate's own state name (e.g. SUCCESSFUL, FAILED), when it reports
   * one. `builds prune` deletes only FAILED, or SUCCESSFUL beyond its keep
   * rules; any other state is kept, since `status` may be a fallback guess.
   */
  providerState?: string;
}

/**
 * A VM that still references a build: any state but terminated. `builds
 * prune` never deletes a build in use (KTD13). `buildId` is unset when the
 * substrate does not say which version the VM runs.
 */
export interface BuildUse {
  recipe: string;
  buildId?: string;
  providerId: string;
  /** The substrate's own state name, e.g. RUNNING or SUSPENDED. */
  state: string;
}

/** deleteBuild's answer: deleted, or skipped with the substrate's reason (a conflict, or already gone). */
export type DeleteBuildResult = { deleted: true } | { deleted: false; reason: string };

export interface CreateDevboxConfig {
  devboxId: string;
  recipe: Recipe;
  imageRef: string;
  harness: HarnessId;
  /** Missing on legacy metadata; restore must require an explicit migration. */
  harnessAccess?: "direct" | "proxy";
  model?: string;
  resources: Resources;
  maxLifetimeSeconds: number;
  idleSuspendSeconds: number;
  /** Opaque JSON handed to the in-VM runtime at boot (broker URL, session token, repos). */
  bootPayload: string;
  /** Present when this devbox continues an expired one. */
  restoreFrom?: string;
  tags?: Record<string, string>;
}

export interface DevboxInfo {
  devboxId: string;
  /** Substrate id (e.g. the MicroVM id). */
  providerId: string;
  /** Public endpoint hostname, when the substrate has one. */
  endpointHost?: string;
  recipe: string;
  harness: HarnessId;
  /** Missing on legacy metadata; restore must require an explicit migration. */
  harnessAccess?: "direct" | "proxy";
  model?: string;
  state: DevboxState;
  createdAt: string;
  expiresAt?: string;
  restoreFrom?: string;
  /** The region the devbox runs in, from its metadata (KTD11). Absent for devboxes created before regions were recorded. */
  region?: string;
  tags: Record<string, string>;
  /**
   * The runtime's capability report, recorded the first time a ready runtime
   * was observed. null: observed, and the runtime is legacy (no report).
   * Absent: never observed. Lets callers decide without waking the box.
   */
  runtime?: RuntimeInfo | null;
  /**
   * The substrate's own short explanation of the box's state, e.g. why it
   * terminated ("Run lifecycle hook timed out. ..."). Generated by the
   * provider (AWS), never by the devbox. Kept once persisted, since the
   * substrate forgets terminated boxes.
   */
  stateReason?: string;
}

export interface TerminateOptions {
  /**
   * How long to wait, after the termination request, for the substrate to
   * confirm the box is gone. 0 (the default) checks once without waiting.
   */
  waitMs?: number;
}

/** What terminate() could confirm. */
export interface TerminateResult {
  /** The substrate confirmed the box is terminated or no longer known. */
  verified: boolean;
  /** The last state observed; "terminated" when verified. */
  state?: DevboxState;
  stateReason?: string;
}

/** How to reach the in-VM runtime API. Headers carry substrate auth (e.g. MicroVM proxy tokens). */
export interface DevboxEndpoint {
  baseUrl: string;
  headers: Record<string, string>;
  /** When these credentials stop working; callers re-request after this. */
  expiresAt?: string;
}

export interface DevboxProvider {
  readonly name: string;
  readonly capabilities: ProviderCapabilities;

  /** Check host virtualization and the OCI builder before preparing build inputs. */
  checkBuildHost?(): Promise<void>;
  buildImage(spec: ImageBuildSpec): Promise<BuildRef>;
  /** Whether an image still exists in a provider cache that can be cleared independently. */
  hasBuildImage?(imageRef: string): Promise<boolean>;
  getBuild(buildId: string): Promise<BuildRef>;
  listBuilds(recipe?: string): Promise<BuildRef[]>;

  create(config: CreateDevboxConfig): Promise<DevboxInfo>;
  get(devboxId: string): Promise<DevboxInfo | undefined>;
  list(): Promise<DevboxInfo[]>;
  endpoint(devboxId: string): Promise<DevboxEndpoint>;
  /**
   * Request termination (idempotent), then confirm it within opts.waitMs.
   * A provider that cannot confirm returns void; callers then poll get().
   */
  terminate(devboxId: string, opts?: TerminateOptions): Promise<TerminateResult | void>;

  /** Hostname suffix shared by this provider's endpoints (DEVBOX_HOST_SUFFIX), if fixed. */
  hostSuffix?(): string | undefined;

  /** Required when capabilities.suspendResume is true. */
  suspend?(devboxId: string): Promise<void>;
  resume?(devboxId: string): Promise<void>;

  /** Persist a ready runtime's capability report (null: legacy runtime) into devbox metadata. Unknown ids are ignored. */
  recordRuntime?(devboxId: string, runtime: RuntimeInfo | null): Promise<void>;

  /** Persist an observed terminal stateReason into devbox metadata, so it outlives the substrate's record. Unknown ids are ignored. */
  recordStateReason?(devboxId: string, stateReason: string): Promise<void>;

  /**
   * Mark a devbox terminated in its metadata (terminatedAt and the substrate's
   * stateReason) when the substrate confirms it is TERMINATED or gone: the
   * idempotent follow-up of a down whose termination was not verified in time.
   * A live or unknown box is left untouched.
   */
  recordTerminated?(devboxId: string): Promise<void>;

  /**
   * Quota preflight (KTD10): whether booting `imageRef` fits the region's
   * memory quota now. Providers without a memory quota omit it.
   */
  memoryHeadroom?(input: MemoryHeadroomInput): Promise<MemoryHeadroom>;

  /** Whether any box in this region terminated within the last `withinMs` (a quota release may still be settling). */
  recentlyTerminated?(withinMs: number): Promise<boolean>;

  /** Builds referenced by this region's VMs that are not terminated (`builds prune`). */
  buildsInUse?(): Promise<BuildUse[]>;

  /**
   * Delete one build (image version). A conflict (the version is busy, or
   * already gone) is a skip, never an error; anything else throws.
   */
  deleteBuild?(buildId: string): Promise<DeleteBuildResult>;
}

export interface MemoryHeadroomInput {
  /** The build's imageRef, as `create` takes it. */
  imageRef: string;
  /** Re-read the quota instead of using the cached value. */
  refresh?: boolean;
  /** Name each consumer's devbox and recipe (one metadata listing); for a refusal table. */
  detail?: boolean;
}

/** One quota consumer: a VM in a state that holds memory. */
export interface MemoryConsumer {
  providerId: string;
  /** Unset for a VM pylot does not manage. */
  devboxId?: string;
  recipe?: string;
  /** The substrate's own state name, e.g. RUNNING or SUSPENDED. */
  state: string;
  /** The image it runs, as the substrate names it (an ARN for Lambda), and its version. */
  imageArn?: string;
  imageVersion?: string;
  memoryMiB: number;
  /** Its image is outside this namespace, or unreadable: counted at the conservative default. */
  foreign?: boolean;
}

export interface MemoryHeadroom {
  ok: boolean;
  needMiB: number;
  usedMiB: number;
  limitMiB: number;
  /** Where limitMiB came from: the substrate's quota service, or the profile's configured value. */
  limitSource: "service-quotas" | "config";
  consumers: MemoryConsumer[];
  /** One-line notes, e.g. why the configured value stands in for the quota. */
  notes: string[];
}

export type ProviderErrorKind = "transient" | "permanent";

export class DevboxProviderError extends Error {
  constructor(
    message: string,
    readonly kind: ProviderErrorKind,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "DevboxProviderError";
  }
}

const ACCESS_DENIED = /AccessDenied|UnauthorizedOperation|NotAuthorized/i;

/**
 * Whether an AWS error code or HTTP status means "this identity may not do
 * that": AccessDenied(Exception), UnauthorizedOperation, NotAuthorized, or a
 * 403 that is not an expired token. The one classification `init` and
 * per-region commands (`builds prune`) share.
 */
export function isAccessDeniedCode(code: string | undefined, httpStatus?: number): boolean {
  if (code === "ExpiredToken") return false;
  return (code !== undefined && ACCESS_DENIED.test(code)) || httpStatus === 403;
}

/** isAccessDeniedCode anywhere in an error or its causes (providers wrap SDK errors), by name, code, HTTP status or message. */
export function isAccessDenied(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && typeof e === "object" && i < 5; e = (e as { cause?: unknown }).cause, i++) {
    const { name, code, message, $metadata } = e as { name?: unknown; code?: unknown; message?: unknown; $metadata?: { httpStatusCode?: unknown } };
    const status = typeof $metadata?.httpStatusCode === "number" ? $metadata.httpStatusCode : undefined;
    if (name === "ExpiredToken" || code === "ExpiredToken") continue;
    if (isAccessDeniedCode(typeof name === "string" ? name : undefined, status) || isAccessDeniedCode(typeof code === "string" ? code : undefined)) return true;
    if (typeof message === "string" && /\b(AccessDenied(Exception)?|UnauthorizedOperation)\b/.test(message)) return true;
  }
  return false;
}

export class DevboxNotFoundError extends DevboxProviderError {
  constructor(readonly devboxId: string) {
    super(`devbox ${devboxId} not found`, "permanent");
    this.name = "DevboxNotFoundError";
  }
}

export class BuildNotFoundError extends DevboxProviderError {
  constructor(readonly buildId: string) {
    super(`build ${buildId} not found`, "permanent");
    this.name = "BuildNotFoundError";
  }
}

/**
 * The substrate refused a boot for its memory quota (KTD10). Transient: a
 * box terminated moments ago may still be releasing its memory.
 */
export class QuotaExceededError extends DevboxProviderError {
  constructor(message: string, cause?: unknown) {
    super(message, "transient", cause);
    this.name = "QuotaExceededError";
  }
}

export class CapabilityError extends DevboxProviderError {
  constructor(provider: string, capability: string) {
    super(`provider ${provider} does not support ${capability}`, "permanent");
    this.name = "CapabilityError";
  }
}

/**
 * Tag keys for images and other taggable substrate resources. Running devboxes
 * are not taggable on every substrate (Lambda MicroVMs are not), so providers
 * keep per-devbox metadata in their own store (ADR 0006).
 */
export const TAGS = {
  devboxId: "pylot-devboxes:id",
  recipe: "pylot-devboxes:recipe",
  harness: "pylot-devboxes:harness",
  harnessAccess: "pylot-devboxes:harness-access",
  localWorkspace: "pylot-devboxes:local-workspace",
  localAgent: "pylot-devboxes:local-agent",
  localClaude: "pylot-devboxes:local-claude",
  model: "pylot-devboxes:model",
  restoreFrom: "pylot-devboxes:restore-from",
  managed: "pylot-devboxes:managed",
  /** The MCP client (clientInfo name/version) that booted the devbox through `pylot mcp` (KTD15). */
  client: "pylot-devboxes:client",
  /** An optional caller label, set through `pylot mcp` up (KTD15). */
  label: "pylot-devboxes:label",
} as const;

/**
 * Every provider package exports `createProvider(options)`. Options are
 * provider-specific and come from the operator's config file.
 */
export type ProviderFactory<Options = Record<string, unknown>> = (options: Options) => DevboxProvider;
