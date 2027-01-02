import { randomBytes } from "node:crypto";
import {
  buildHasHarness,
  HarnessIdSchema,
  TAGS,
  isLiveDevbox,
  QuotaExceededError,
  resolveModel,
  secretNames,
  workloadDeclaration,
  type BootFailure,
  type BootPayload,
  LOCAL_WORKSPACE_MODE,
  isLocalWorkspaceRecipe,
  LOCAL_CLAUDE_RECIPE,
  type LocalWorkspaceBoot,
  CAPTURE_CAPABILITY,
  TRACE_CAPABILITY,
  BOOT_FAILURE_CAPABILITY,
  type BuildRef,
  type CreateDevboxConfig,
  type DevboxProvider,
  type DevboxState,
  type HarnessId,
  type MemoryHeadroom,
  type Recipe,
} from "@pylot-devboxes/core";
import { checkBrokerVersion, REDEPLOY } from "../broker-version.js";
import { captureSettingsFor, parseDebugRequest } from "../capture.js";
import { DEFAULT_MAX_CONCURRENT } from "../config.js";
import { shortId, table } from "../format.js";
import { resolveDevbox } from "./devbox.js";
import { down } from "./down.js";
import { observeRuntime } from "./runtime-info.js";
import { UsageError, UserError, newest, type EventSink, type OpsContext } from "./context.js";

const READY_POLL_MS = 2_000;
const READY_TIMEOUT_MS = 15 * 60_000;

export interface UpOptions {
  harness?: string;
  model?: string;
  build?: string;
  restoreFrom?: string;
  direct?: boolean;
  codexBackend?: "openai" | "chatgpt";
  wait?: boolean;
  force?: boolean;
  /** Re-read the region's memory quota instead of the 24 h cache (KTD10). */
  refresh?: boolean;
  /** Targeted debug capture for this boot only: comma-separated tool names, with captureDebugHours (always expiring). */
  captureDebug?: string;
  captureDebugHours?: string;
  /** Who booted it, recorded in metadata (KTD15): the MCP clientInfo, and the caller's label. */
  client?: string;
  label?: string;
  /**
   * What up --region auto's chooser already read in this region: the build
   * it resolved and the quota read for that build. Reused instead of read
   * again; absent on every other path, which resolves and reads itself.
   */
  resolved?: { build?: BuildRef; memory?: MemoryHeadroom };
}

/** How waiting for a booted runtime ended. */
export type ReadyResult =
  /** capabilities: the ready runtime's report (absent from a legacy runtime), for unsupportedHooksWarning. */
  | { status: "ready"; capabilities?: string[] }
  /**
   * The provider reports the devbox is no longer live: a provider/VM boot
   * failure when it never got that far. stateReason is the provider's own
   * (e.g. "Run lifecycle hook timed out"); runtimeSeen is false when the
   * runtime never answered.
   */
  | { status: "not-live"; state: DevboxState; stateReason?: string; runtimeSeen?: boolean }
  /**
   * The runtime reported a failed boot. failure (runtimes with
   * BOOT_FAILURE_CAPABILITY) says which stage, and whether the box stays
   * diagnosable (prompt, exec, rerun) because only setup or app readiness failed.
   */
  | { status: "failed"; error?: string; failure?: BootFailure }
  | { status: "timeout" };

export interface UpResult {
  devboxId: string;
  buildId: string;
  harness: HarnessId;
  model?: string;
  /** Present when opts.wait was set. */
  ready?: ReadyResult;
  /** Endpoint host once ready (wait only). */
  endpointHost?: string;
  /** A first boot the provider terminated before it started, replaced once by this boot (wait only). */
  retriedFrom?: { devboxId: string; stateReason?: string; downError?: string };
}

/**
 * A VM the provider terminated before it ever started (#7): transient on
 * Lambda MicroVMs right after a build, and an identical boot works. Only this
 * reason, and only when the runtime never answered, is retried.
 */
const TERMINATED_BEFORE_START = /terminated before (it )?(was )?start/i;

export function retryableBootFailure(r: ReadyResult): boolean {
  return r.status === "not-live" && (r.state === "failed" || r.state === "terminated") && !r.runtimeSeen && TERMINATED_BEFORE_START.test(r.stateReason ?? "");
}

export function lifetime(provider: DevboxProvider, recipe?: Recipe): number {
  const cap = provider.capabilities.maxLifetimeSeconds ?? Number.POSITIVE_INFINITY;
  return Math.min(recipe?.maxLifetimeSeconds ?? cap, cap);
}

function parseHarness(v: string | undefined, recipe: Recipe): HarnessId {
  if (v === undefined) return recipe.harness.default;
  const r = HarnessIdSchema.safeParse(v);
  if (!r.success) throw new UserError(`unknown harness "${v}" (expected ${HarnessIdSchema.options.join(" or ")})`);
  return r.data;
}

export async function resolveBuild(provider: DevboxProvider, recipe: Recipe, which: string): Promise<BuildRef> {
  const builds = newest(await provider.listBuilds(recipe.name));
  let build: BuildRef | undefined;
  if (which === "latest") {
    build = builds.find((b) => b.status === "succeeded");
    if (!build) throw new UserError(`no succeeded build for recipe "${recipe.name}"; run: pylot devbox build ${recipe.name}`);
  } else {
    const matches = builds.filter((b) => b.buildId.startsWith(which));
    // The operator's prefix to fix (exit 2), as up --region auto refuses it.
    if (matches.length > 1) throw new UsageError(`build "${which}" is ambiguous (${matches.map((b) => b.buildId).join(", ")}); pass a longer build id`);
    build = matches[0] ?? (await provider.getBuild(which));
    if (build.recipe !== recipe.name) throw new UserError(`build ${build.buildId} is for recipe "${build.recipe}", not "${recipe.name}"`);
    if (build.status !== "succeeded") throw new UserError(`build ${build.buildId} is ${build.status}`);
  }
  return build;
}

/**
 * KTD12: refuse, before any quota read, broker session or boot, a harness
 * the build does not install. A build without the marker holds both.
 */
export function refuseMissingHarness(build: BuildRef, harness: HarnessId, recipe: Pick<Recipe, "name">): void {
  if (buildHasHarness(build, harness)) return;
  throw new UsageError(
    `build ${build.buildId} installs [${build.harnesses!.join(", ")}], not ${harness}; add ${harness} to harness.install in recipe ${recipe.name} and rebuild (pylot devbox build ${recipe.name}), or pick another --build`,
  );
}

/**
 * Stateless guardrail: refuse past maxConcurrent live devboxes unless forced.
 * With region profiles it counts every region (the limit is the operator's,
 * not one region's). A region that cannot be listed is warned about and
 * counted as zero: maxConcurrent is a cost guardrail with --force as its
 * override, and KTD11 makes one unreadable region unavailable, never a
 * global refusal. This region's own listing failing still refuses.
 */
export async function checkConcurrency(ctx: Pick<OpsContext, "provider" | "config" | "peers">, force?: boolean, onEvent?: EventSink): Promise<void> {
  const max = ctx.config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  if (force || max <= 0) return;
  const own = (await (await ctx.provider()).list()).filter((d) => isLiveDevbox(d.state));
  const others = await Promise.all(
    (ctx.peers?.() ?? []).map(async (peer) => {
      try {
        return (await (await peer.provider()).list()).filter((d) => isLiveDevbox(d.state));
      } catch (err) {
        onEvent?.({ type: "devbox.notice", message: `warning: maxConcurrent could not count region ${peer.name}: ${(err as Error).message}` });
        return [];
      }
    }),
  );
  const live = [...own, ...others.flat()];
  if (live.length < max) return;
  throw new UserError(
    `${live.length} devbox(es) are already live (maxConcurrent ${max}). Stop some (pylot devbox ls; pylot devbox down <id>), pass --force, or raise maxConcurrent (PYLOT_DEVBOXES_MAX_CONCURRENT).`,
  );
}

// ---- quota (KTD10) ------------------------------------------------------

/** A boot refused within this long after a termination is retried once: the quota may still be releasing. */
export const QUOTA_RETRY_WINDOW_MS = 120_000;
export const QUOTA_RETRY_DELAY_MS = 30_000;
const QUOTA_RETRY_JITTER_MS = 5_000;

/**
 * up refused for memory (KTD10): by the preflight (atBoot false, nothing
 * was booted) or by the substrate at boot (atBoot true). `up --region auto`
 * tries the next region on either; --restore-from never moves.
 */
export class NoHeadroom extends UserError {
  constructor(
    message: string,
    readonly atBoot: boolean,
    readonly headroom?: MemoryHeadroom,
  ) {
    super(message);
  }
}

/** "4096 MiB in use + 8192 MiB needed > 8192 MiB quota". */
export function headroomSummary(h: MemoryHeadroom): string {
  return `${h.usedMiB} MiB in use + ${h.needMiB} MiB needed ${h.ok ? "<=" : ">"} ${h.limitMiB} MiB quota${h.limitSource === "config" ? " (configured memoryQuotaMiB)" : ""}`;
}

/** The consumers as a table: box, recipe, state, MiB. */
export function consumerTable(h: MemoryHeadroom): string {
  const rows = [...h.consumers]
    .sort((a, b) => b.memoryMiB - a.memoryMiB)
    .map((c) => [c.devboxId ? shortId(c.devboxId) : c.providerId, c.recipe ?? (c.foreign ? "(foreign image)" : "-"), c.state, String(c.memoryMiB)]);
  return table(["BOX", "RECIPE", "STATE", "MIB"], rows);
}

function regionName(ctx: Pick<OpsContext, "config">): string {
  return ctx.config.region ? `region ${ctx.config.region}` : "this region";
}

/** Refuse before any session or boot when the build does not fit the region's memory quota. */
async function quotaPreflight(ctx: OpsContext, provider: DevboxProvider, build: BuildRef, opts: UpOptions): Promise<void> {
  if (!provider.memoryHeadroom || opts.force) return;
  const reused = opts.resolved?.memory && opts.resolved.build?.imageRef === build.imageRef ? opts.resolved.memory : undefined;
  const h = reused ?? (await provider.memoryHeadroom({ imageRef: build.imageRef, ...(opts.refresh ? { refresh: true } : {}) }));
  if (h.ok) return;
  // Name each consumer's box for the table (one metadata listing, only when refusing).
  const d = await provider.memoryHeadroom({ imageRef: build.imageRef, detail: true }).catch(() => h);
  const hint = opts.restoreFrom
    ? "A restore stays in its predecessor's region. Suspended boxes still hold memory: free some with pylot devbox down <id>, or pass --force to try anyway."
    : "Suspended boxes still hold memory: free some with pylot devbox down <id>, pick another --region (or --region auto), or pass --force to try anyway.";
  throw new NoHeadroom(`${regionName(ctx)} has no memory headroom: ${headroomSummary(d)}\n${consumerTable(d)}${hint}`, false, d);
}

/**
 * RunMicrovm, with KTD10's one retry: a quota refusal within two minutes of
 * a termination waits ~30 s (jittered) and tries once more. Any other quota
 * refusal, or a second one, is NoHeadroom.
 */
async function createWithQuotaRetry(ctx: OpsContext, provider: DevboxProvider, create: CreateDevboxConfig, onEvent: EventSink) {
  const refused = (err: unknown) =>
    new NoHeadroom(`${regionName(ctx)} refused the boot for its memory quota (a concurrent boot may have taken the headroom): ${(err as Error).message}`, true);
  try {
    return await provider.create(create);
  } catch (err) {
    if (!(err instanceof QuotaExceededError)) throw err;
    const recent = provider.recentlyTerminated ? await provider.recentlyTerminated(QUOTA_RETRY_WINDOW_MS).catch(() => false) : false;
    if (!recent) throw refused(err);
    const wait = QUOTA_RETRY_DELAY_MS + Math.round((Math.random() * 2 - 1) * QUOTA_RETRY_JITTER_MS);
    onEvent({ type: "devbox.notice", message: `quota refused the boot right after a termination; retrying once in ${Math.round(wait / 1000)}s` });
    await ctx.clock.sleep(wait);
  }
  try {
    return await provider.create(create);
  } catch (err) {
    if (err instanceof QuotaExceededError) throw refused(err);
    throw err;
  }
}

export interface WaitReadyOptions {
  /** Stop with "timeout" once this aborts (a caller's own deadline). */
  signal?: AbortSignal;
  /**
   * Default true: the caller is waking the box on purpose (after up or
   * resume), so a provider still reporting it asleep is polled anyway. false:
   * never wake (KTD3); a box asleep is "not-live".
   */
  wake?: boolean;
}

const ASLEEP_STATES: ReadonlySet<DevboxState> = new Set(["suspending", "suspended"]);

/** Poll provider state and runtime status until the runtime reports ready, fails or times out. */
export async function waitReady(ctx: OpsContext, id: string, onEvent: EventSink, opts: WaitReadyOptions = {}): Promise<ReadyResult> {
  const provider = await ctx.provider();
  const start = ctx.clock.now().getTime();
  const wake = opts.wake ?? true;
  let last = "";
  let runtimeSeen = false;
  for (;;) {
    if (opts.signal?.aborted) return { status: "timeout" };
    const info = await provider.get(id);
    if (info && (!isLiveDevbox(info.state) || (!wake && ASLEEP_STATES.has(info.state)))) {
      return { status: "not-live", state: info.state, ...(info.stateReason ? { stateReason: info.stateReason } : {}), runtimeSeen };
    }
    try {
      // Waking on purpose (after up or resume): the provider may still report the box asleep.
      const s = await (await ctx.client(id, wake ? { allowWake: true } : info ? { info } : {})).status();
      runtimeSeen = true;
      // "waiting" = runtime up, boot payload not delivered yet: still booting.
      const phase = s.phase === "waiting" ? "booting" : s.phase;
      if (phase !== last) {
        onEvent({ type: "devbox.phase", devboxId: id, phase });
        last = phase;
      }
      if (s.phase === "ready") {
        await observeRuntime(ctx, info, s);
        const caps = s.runtime?.capabilities;
        return { status: "ready", ...(Array.isArray(caps) ? { capabilities: [...caps] } : {}) };
      }
      // A rerun the operator just started: in progress, not the failure it is repairing.
      if (s.phase === "failed" && s.rerun?.state !== "running") {
        // After a failed rerun, its own failure is the current one (status keeps the first as `failure`).
        const failure = (s.rerun?.state === "failed" ? s.rerun.failure : undefined) ?? s.failure;
        return { status: "failed", ...(s.error ? { error: s.error } : {}), ...(failure ? { failure } : {}) };
      }
    } catch {
      // Runtime not reachable yet while the VM boots.
    }
    if (ctx.clock.now().getTime() - start > READY_TIMEOUT_MS || opts.signal?.aborted) return { status: "timeout" };
    await ctx.clock.sleep(READY_POLL_MS, opts.signal).catch(() => undefined);
  }
}

/** Capture is on but the image's runtime predates agent traces (or capture settings): say so instead of staying silent. Best-effort. */
async function warnWithoutTraces(ctx: OpsContext, devboxId: string, onEvent: EventSink, wantsContent: boolean): Promise<void> {
  try {
    const caps = (await (await ctx.client(devboxId)).status()).runtime?.capabilities as readonly string[] | undefined;
    if (caps && !caps.includes(TRACE_CAPABILITY)) {
      onEvent({ type: "devbox.notice", message: `warning: telemetry is on, but this image's runtime predates agent traces; rebuild the image (pylot devbox build <recipe>) to get them` });
    } else if (caps && !caps.includes(CAPTURE_CAPABILITY)) {
      onEvent({
        type: "devbox.notice",
        message: wantsContent
          ? `warning: context or debug capture was requested, but this image's runtime predates capture settings, so no private context will be captured (older traces keep collapsed names); rebuild the image (pylot devbox build <recipe>)`
          : `warning: this image's runtime predates capture settings, so it writes the older traces (collapsed skill names, no identities, no skill outcomes); rebuild the image (pylot devbox build <recipe>) to get named metadata`,
      });
    }
  } catch {
    // Telemetry never fails up.
  }
}

/**
 * Mint a broker session and create a devbox from the recipe's build;
 * optionally wait for ready. With wait, a VM the provider terminated before it
 * started is replaced once by a fresh boot (retryableBootFailure).
 */
export async function up(ctx: OpsContext, recipe: Recipe, opts: UpOptions, onEvent: EventSink): Promise<UpResult> {
  const first = await upOnce(ctx, recipe, opts, onEvent);
  if (!first.ready || !retryableBootFailure(first.ready)) return first;
  const reason = first.ready.status === "not-live" ? first.ready.stateReason : undefined;
  onEvent({ type: "devbox.notice", message: `devbox ${first.devboxId} was terminated before it started${reason ? ` (${reason})` : ""}; booting a replacement once` });
  // A VM left in "failed" still has a record: terminate it before the replacement, and say so if that fails.
  let downError: string | undefined;
  if (first.ready.status === "not-live" && first.ready.state === "failed") {
    try {
      const d = await down(ctx, first.devboxId);
      if (!d.verified) downError = `termination requested, not verified (last ${d.state ?? "unknown"})`;
    } catch (err) {
      downError = (err as Error).message;
    }
    if (downError) onEvent({ type: "devbox.notice", message: `warning: could not confirm devbox ${first.devboxId} terminated: ${downError}. Check it: pylot devbox down ${first.devboxId}` });
  }
  // The replacement goes through the same concurrency and quota preflight as any boot (the failed box is not live).
  const second = await upOnce(ctx, recipe, { ...opts, build: first.buildId, resolved: undefined }, onEvent);
  return { ...second, retriedFrom: { devboxId: first.devboxId, ...(reason ? { stateReason: reason } : {}), ...(downError ? { downError } : {}) } };
}

/** Recipe hook fields an older runtime ignores (it predates BOOT_FAILURE_CAPABILITY). */
export function newHookFields(recipe: Recipe): string[] {
  const h = recipe.hooks;
  return [
    ...(h.setupRun ? ["hooks.setupRun"] : []),
    ...(h.startRun ? ["hooks.startRun"] : []),
    ...(h.ready !== ".devbox/ready.sh" ? ["hooks.ready"] : []),
    ...(h.readyRun ? ["hooks.readyRun"] : []),
  ];
}

/**
 * A ready box whose runtime predates inline hooks and readiness checks ran
 * none of the recipe's new hook fields: say so, and never let "ready" read as
 * a verified app. undefined when nothing was skipped.
 */
export function unsupportedHooksWarning(recipe: Recipe, ready: ReadyResult): string | undefined {
  if (ready.status !== "ready" || ready.capabilities?.includes(BOOT_FAILURE_CAPABILITY)) return undefined;
  const fields = newHookFields(recipe);
  if (!fields.length) return undefined;
  const check = fields.some((f) => f.startsWith("hooks.ready")) ? "; the readiness check did not run, so the app is unchecked, not verified" : "";
  return `warning: this image's runtime predates ${fields.join(", ")}, so they were not run${check}. Rebuild the image with this pylot (pylot devbox build ${recipe.name})`;
}

async function upOnce(ctx: OpsContext, recipe: Recipe, opts: UpOptions, onEvent: EventSink): Promise<UpResult> {
  const config = ctx.config;
  const localClaude = recipe === LOCAL_CLAUDE_RECIPE;
  const local = isLocalWorkspaceRecipe(recipe) && config.provider === "microsandbox" && !config.brokerOperatorUrl && !config.brokerDevboxUrl;
  // Refuse a bad debug request before a broker session is minted.
  const debug = opts.captureDebug === undefined && opts.captureDebugHours === undefined ? undefined : parseDebugRequest({ tools: opts.captureDebug, forHours: opts.captureDebugHours }, ctx.clock.now());
  // Debug capture rides on metadata capture: asking for it with telemetry off must not be dropped silently.
  if (debug && config.telemetry === false) throw new UsageError("--capture-debug needs metadata capture, which is off (telemetry is false): turn it on with `pylot devbox config set telemetry true`, or drop --capture-debug");
  const capture = captureSettingsFor(config, { now: ctx.clock.now(), ...(debug ? { debug } : {}) });
  if (opts.codexBackend === "openai" || opts.direct === false) throw new UserError("first release supports Claude/Codex native direct subscriptions only; API-key and proxy routes are unavailable");
  const provider = await ctx.provider();
  const harness = parseHarness(opts.harness, recipe);
  const build = opts.resolved?.build ?? (await resolveBuild(provider, recipe, opts.build ?? "latest"));
  if (!local) refuseMissingHarness(build, harness, recipe);
  const restoreFrom = opts.restoreFrom ? (await resolveDevbox(ctx, opts.restoreFrom, { allowUnknown: true })).id : undefined;
  if (restoreFrom) {
    const previous = await provider.get(restoreFrom);
    if (previous?.harnessAccess !== "direct") throw new UserError(`cannot restore ${restoreFrom}: route metadata is missing or unsupported; migrate explicitly to a new subscription-native devbox and reauthenticate`);
    if (previous.harness !== harness) throw new UserError("restore harness must match the predecessor subscription route");
    if (previous.state !== "terminated") throw new UserError(`cannot restore ${restoreFrom}: predecessor must be confirmed terminated before native login custody transfers; terminate it first`);
  }
  if (!local && !config.brokerDevboxUrl) throw new UserError("brokerDevboxUrl is not configured (see: pylot devbox config)");
  await checkConcurrency(ctx, opts.force, onEvent);
  await quotaPreflight(ctx, provider, build, opts);

  const devboxId = ctx.newId();
  const ttlSeconds = lifetime(provider, recipe);
  const model = local ? undefined : resolveModel(recipe, harness, opts.model);
  const payload: BootPayload | LocalWorkspaceBoot = local
    ? { mode: LOCAL_WORKSPACE_MODE, devboxId, ...(localClaude ? { claude: true } : {}) }
    : await brokerPayload(ctx, recipe, config.brokerDevboxUrl!, { devboxId, harness, build, ttlSeconds, capture, model, restoreFrom, hostSuffix: provider.hostSuffix?.() }, onEvent);
  const tags: Record<string, string> = {
    ...(localClaude ? { [TAGS.localClaude]: "true" } : {}),
    [TAGS.devboxId]: devboxId,
    [TAGS.recipe]: recipe.name,
    [TAGS.harness]: harness,
    ...(local ? { [TAGS.localWorkspace]: "true" } : { [TAGS.harnessAccess]: "direct" }),
    [TAGS.managed]: "true",
    ...(model ? { [TAGS.model]: model } : {}),
    ...(restoreFrom ? { [TAGS.restoreFrom]: restoreFrom } : {}),
    ...(opts.client ? { [TAGS.client]: opts.client } : {}),
    ...(opts.label ? { [TAGS.label]: opts.label } : {}),
  };
  const create: CreateDevboxConfig = {
    devboxId,
    recipe,
    imageRef: build.imageRef,
    harness,
    ...(local ? {} : { harnessAccess: "direct" as const }),
    ...(model ? { model } : {}),
    resources: recipe.resources,
    maxLifetimeSeconds: ttlSeconds,
    idleSuspendSeconds: recipe.idleSuspendSeconds,
    bootPayload: JSON.stringify(payload),
    ...(restoreFrom ? { restoreFrom } : {}),
    tags,
  };
  const created = await createWithQuotaRetry(ctx, provider, create, onEvent);
  const result: UpResult = { devboxId, buildId: build.buildId, harness, ...(model ? { model } : {}) };
  onEvent({ type: "devbox.created", ...result, ...(local && !localClaude ? { localWorkspace: true } : {}) });
  if (!opts.wait) return result;
  const ready = await waitReady(ctx, devboxId, onEvent);
  if (ready.status !== "ready") return { ...result, ready };
  const skipped = unsupportedHooksWarning(recipe, ready);
  if (skipped) onEvent({ type: "devbox.notice", message: skipped });
  if (!local && capture.metadata) await warnWithoutTraces(ctx, devboxId, onEvent, capture.context || capture.debug !== undefined);
  const host = (await provider.get(devboxId))?.endpointHost ?? created.endpointHost;
  return { ...result, ready, ...(host ? { endpointHost: host } : {}) };
}

async function brokerPayload(
  ctx: OpsContext,
  recipe: Recipe,
  brokerUrl: string,
  input: {
    devboxId: string;
    harness: HarnessId;
    build: BuildRef;
    ttlSeconds: number;
    capture: ReturnType<typeof captureSettingsFor>;
    model?: string;
    restoreFrom?: string;
    hostSuffix?: string;
  },
  onEvent: EventSink,
): Promise<BootPayload> {
  const { devboxId, harness, build, ttlSeconds, capture, model, restoreFrom, hostSuffix } = input;
  const broker = await ctx.broker();
  const probe = await checkBrokerVersion(broker, (message) => new UserError(message));
  // Private capture needs the route on the deployed broker; an older one answers 404 and nothing would be stored.
  if ((capture.context || capture.debug) && probe.kind === "ok" && !probe.info.features.includes("telemetry-context")) {
    onEvent({ type: "devbox.notice", message: `warning: context capture is on, but the deployed broker does not serve it (no telemetry-context feature), so no private context or debug payload will be stored; ${REDEPLOY}` });
  }
  const session = await broker
    .createSession({
      devboxId,
      recipe: recipe.name,
      repos: recipe.repos.map((r) => r.repo),
      harness,
      harnessAccess: "direct",
      ...(restoreFrom ? { predecessorTerminated: true } : {}),
      secrets: secretNames(recipe),
      // The broker grants the session only when this matches the registered declaration (pylot devbox recipe sync), and records it.
      declaration: workloadDeclaration(recipe),
      ...(restoreFrom ? { restoreFrom } : {}),
      ttlSeconds,
      // What the operator authorised, signed into the session: the broker stores private bundles only for these.
      capture: { context: capture.context, debug: capture.debug !== undefined, ...(capture.debug ? { debugUntil: Math.floor(Date.parse(capture.debug.until) / 1000), debugTools: capture.debug.tools } : {}) },
    });
  return {
    devboxId,
    recipe: recipe.name,
    harness,
    ...(model ? { model } : {}),
    repos: recipe.repos,
    ...(recipe.git.author ? { gitAuthor: recipe.git.author } : {}),
    services: recipe.services,
    setupHook: recipe.hooks.setup,
    startHook: recipe.hooks.start,
    ...(recipe.hooks.setupRun ? { setupRun: recipe.hooks.setupRun } : {}),
    ...(recipe.hooks.startRun ? { startRun: recipe.hooks.startRun } : {}),
    readyHook: recipe.hooks.ready,
    ...(recipe.hooks.readyRun ? { readyRun: recipe.hooks.readyRun } : {}),
    readyTimeoutSeconds: recipe.hooks.readyTimeoutSeconds,
    build: { buildId: build.buildId, ...(build.imageRef ? { imageRef: build.imageRef } : {}) },
    brokerUrl,
    sessionToken: session.sessionToken,
    runtimeControlToken: randomBytes(32).toString("hex"),
    llmToken: session.llmToken,
    ...(Object.keys(recipe.secrets).length ? { secrets: recipe.secrets } : {}),
    github: recipe.github,
    harnessAccess: "direct",
    ...(harness === "codex" ? { codexBackend: "chatgpt" as const } : {}),
    source: recipe.source,
    ...(Object.keys(recipe.env).length ? { env: recipe.env } : {}),
    ...(hostSuffix ? { hostSuffix } : {}),
    ...(restoreFrom ? { restoreFrom } : {}),
    // Capture settings (ADR 0008, Amendment 2026-10-24): metadata is on unless telemetry is false; context and debug are explicit.
    // `telemetry` is kept for runtimes from before `capture`, which read only it (and write the older v1 trace format).
    capture,
    ...(capture.metadata ? { telemetry: true } : {}),
  };
}
