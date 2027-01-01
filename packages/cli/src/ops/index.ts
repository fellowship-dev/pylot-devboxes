import type { DevboxInfo, Recipe, RerunStage, RerunStatus, RuntimeStatus, Turn, WorkloadDeclarationsSyncResponse, WorkloadSecretListRequest, WorkloadSecretSetRequest, WorkloadSecretSetResponse } from "@pylot-devboxes/core";
import type { RecipeStore } from "../recipes.js";
import type { RuntimeClient } from "../runtime-client.js";
import { writeTurnFile, type TurnFileSummary } from "../turn-file.js";
import type { ClientOptions, EventSink, OpsContext, OpsDeps } from "./context.js";
import { resolveDevbox, type ResolvedDevbox } from "./devbox.js";
import { down, observeStateReason, observeTerminated, type DownOptions, type DownResult } from "./down.js";
import { awaitExec, startExec, type ExecOptions, type ExecResult } from "./exec.js";
export { execOutcome, RuntimeRefused, type ExecExit, type ExecOutcomeInput } from "./exec.js";
export { hookAuthOf, type HookAuth } from "./runtime-info.js";
import { ensureAwake, runtimeClients, type AwakeOptions } from "./guard.js";
import { observeRuntime } from "./runtime-info.js";
import { streamTurn, type StreamTurnOptions, type TurnOutcome } from "./stream-turn.js";
import { checkConcurrency, up, waitReady, type ReadyResult, type UpOptions, type UpResult, type WaitReadyOptions } from "./up.js";
import { watch, type WatchOptions, type WatchRecord, type WatchResult } from "./watch.js";
import { startRerun } from "./rerun.js";
import { secretInventory, setWorkloadSecret, syncRecipes, type SecretInventory } from "./secrets.js";
export { prepareBuild, secretInventory, SecretSetRefused, SecretSetUnsettled, setWorkloadSecret, syncRecipes, type InventoryRegion, type RuntimeCoverage, type SecretArtifactRef, type SecretAssignmentRef, type SecretInventory, type SecretUsageRow } from "./secrets.js";
import { abortTurn, type AbortOptions, type AbortResult } from "./abort.js";
export { ABORT_SETTLE_MS, type AbortKind, type AbortOptions, type AbortResult } from "./abort.js";
export { failureClass, rerunStageFor } from "./rerun.js";

export * from "./context.js";
export { consumerTable, headroomSummary, lifetime, NoHeadroom, QUOTA_RETRY_DELAY_MS, QUOTA_RETRY_WINDOW_MS, resolveBuild, retryableBootFailure, TooManyLive, unsupportedHooksWarning, type ReadyResult, type UpOptions, type UpResult, type WaitReadyOptions } from "./up.js";
export type { ResolvedDevbox } from "./devbox.js";
export { applyPrune, planPrune, PRUNE_MIN_AGE_MS, readPrunePlan, type PruneAction, type PruneOutcome, type PruneRow } from "./prune.js";
export { DOWN_DEFAULT_TIMEOUT_MS, displayStateReason, type DownOptions, type DownResult } from "./down.js";
export type { StreamTurnOptions, TurnOutcome } from "./stream-turn.js";
export type { ExecOptions, ExecResult } from "./exec.js";
export { DevboxUnavailable, ResumeFailed, type AwakeOptions } from "./guard.js";
export { idleProbeMs, WATCH_SCHEMA, WATCH_SCHEMA_VERSION, type WatchKind, type WatchOptions, type WatchRecord, type WatchResult } from "./watch.js";

/** The devbox operations bound to one context; one endpoint/token cache per Ops. */
export interface Ops {
  resolveDevbox(prefix: string, opts?: { allowUnknown?: boolean }): Promise<ResolvedDevbox>;
  /**
   * A runtime client for the devbox, using the cached endpoint while it is
   * fresh. Never wakes (KTD3): a box that is not awake is refused with
   * DevboxUnavailable before any endpoint or runtime call, unless allowWake.
   */
  client(devboxId: string, opts?: ClientOptions): Promise<RuntimeClient>;
  checkConcurrency(force?: boolean, onEvent?: EventSink): Promise<void>;
  waitReady(devboxId: string, onEvent: EventSink, opts?: WaitReadyOptions): Promise<ReadyResult>;
  up(recipe: Recipe, opts: UpOptions, onEvent: EventSink): Promise<UpResult>;
  /**
   * Stream a turn until it ends, reconnecting through drops and token expiry;
   * DevboxUnavailable (exit 3) if the box goes away or to sleep meanwhile.
   */
  streamTurn(devboxId: string, turnId: string, onEvent: EventSink, opts?: StreamTurnOptions): Promise<TurnOutcome>;
  /**
   * The never-wake guard (KTD3): a runtime client only for a box that is awake,
   * else DevboxUnavailable before any runtime call. `observe` also reads
   * /v1/status once to record capabilities the box has not reported yet.
   */
  awakeClient(devboxId: string, opts?: AwakeOptions & { observe?: boolean }): Promise<{ rc: RuntimeClient; info: DevboxInfo }>;
  /** The guard alone, for paths that reach the box without a runtime client (forward). */
  ensureAwake(devboxId: string, opts?: AwakeOptions): Promise<DevboxInfo>;
  /** Record a ready runtime's capability report into metadata, once (KTD4). */
  observeRuntime(info: DevboxInfo | undefined, status: RuntimeStatus): Promise<void>;
  /** Persist a terminated box's provider stateReason into metadata (status only; ls displays). */
  observeStateReason(info: DevboxInfo | undefined): Promise<void>;
  /** down found the box terminated already: mark its metadata terminated (terminatedAt, stateReason). Best effort. */
  observeTerminated(info: DevboxInfo | undefined): Promise<void>;
  /**
   * Terminate and confirm within opts.timeoutMs (KTD5, default 40 s);
   * verified false when the deadline passed first (exit 5).
   */
  down(devboxId: string, opts?: DownOptions): Promise<DownResult>;
  /**
   * Write a turn file (R2) from the stored turn, behind the never-wake guard.
   * Without force an existing path is a UsageError and is left untouched.
   */
  saveTurn(devboxId: string, turnId: string, path: string, opts?: { force?: boolean; info?: DevboxInfo }): Promise<TurnFileSummary & { turn: Turn }>;
  /**
   * Start an operator exec (R5) behind the never-wake guard; returns its id at
   * once. UsageError (exit 2) when the runtime has no exec capability.
   */
  startExec(devboxId: string, opts: ExecOptions, awake?: AwakeOptions): Promise<{ devboxId: string; execId: string }>;
  /**
   * Rerun a setup stage, the start hook or the readiness check in place (#17),
   * behind the never-wake guard; returns once the runtime accepted it. Then
   * waitReady(..., { wake: false }) until ready or failed. UsageError (exit 2)
   * on a runtime without rerun; RuntimeRefused when the runtime refuses.
   */
  rerun(devboxId: string, stage: RerunStage, awake?: AwakeOptions): Promise<RerunStatus>;
  /**
   * Abort the running agent turn, or the turn or exec named (id or unique
   * prefix), behind the never-wake guard, and wait up to opts.settleMs for it
   * to stop. UserError when nothing is running or the named one already ended.
   */
  abort(devboxId: string, turnPrefix: string | undefined, opts?: AbortOptions): Promise<AbortResult>;
  /** Stream an exec (output as turn.event) to its end; the KTD2 exit and the command's own exit code. */
  awaitExec(devboxId: string, execId: string, onEvent: EventSink, opts?: StreamTurnOptions): Promise<ExecResult>;
  /**
   * Watch a devbox's turns, execs and provider state (R3): records reach
   * onRecord as they happen. Never wakes it (KTD3), and holds the runtime
   * stream only while something runs. Without follow it ends at the next turn
   * end; with follow, at opts.signal (exit 0) or when the box is gone.
   */
  watch(devboxId: string, onRecord: (record: WatchRecord) => void, opts?: WatchOptions): Promise<WatchResult>;
  /**
   * The workload secret inventory with a usage verdict per row: this
   * region's broker, and the devboxes and builds of every region it serves.
   * Read-only.
   */
  secretInventory(req: WorkloadSecretListRequest): Promise<SecretInventory>;
  /** One key update through this region's broker (setWorkloadSecret): sent once, SecretSetUnsettled when its outcome is unknown. */
  setWorkloadSecret(req: WorkloadSecretSetRequest): Promise<WorkloadSecretSetResponse>;
  /** Publish the recipes directory as this region's broker's declarations (syncRecipes). */
  syncRecipes(recipes: RecipeStore, opts?: { clientVersion?: string }): Promise<WorkloadDeclarationsSyncResponse>;
}

export function createOps(deps: OpsDeps): Ops {
  const ctx: OpsContext = { ...deps, client: runtimeClients(deps) };
  return {
    resolveDevbox: (prefix, opts) => resolveDevbox(ctx, prefix, opts),
    client: ctx.client,
    checkConcurrency: (force, onEvent) => checkConcurrency(ctx, force, onEvent),
    waitReady: (id, onEvent, opts) => waitReady(ctx, id, onEvent, opts),
    up: (recipe, opts, onEvent) => up(ctx, recipe, opts, onEvent),
    streamTurn: (id, turnId, onEvent, opts) => streamTurn(ctx, id, turnId, onEvent, opts),
    async awakeClient(id, opts = {}) {
      const info = await ensureAwake(ctx, id, opts);
      const rc = await ctx.client(id, { info });
      if (opts.observe && info.runtime === undefined && info.state === "ready") {
        try {
          await observeRuntime(ctx, info, await rc.status());
        } catch {
          // The verb's own runtime call reports reachability.
        }
      }
      return { rc, info };
    },
    ensureAwake: (id, opts) => ensureAwake(ctx, id, opts),
    observeRuntime: (info, status) => observeRuntime(ctx, info, status),
    observeStateReason: (info) => observeStateReason(ctx, info),
    observeTerminated: (info) => observeTerminated(ctx, info),
    down: (id, opts) => down(ctx, id, opts),
    startExec: (id, opts, awake) => startExec(ctx, id, opts, awake),
    rerun: (id, stage, awake) => startRerun(ctx, id, stage, awake),
    abort: (id, turnPrefix, opts) => abortTurn(ctx, id, turnPrefix, opts),
    awaitExec: (id, execId, onEvent, opts) => awaitExec(ctx, id, execId, onEvent, opts),
    watch: (id, onRecord, opts) => watch(ctx, id, onRecord, opts),
    secretInventory: async (req) =>
      secretInventory(
        { broker: await ctx.broker(), regions: [{ name: ctx.config.region ?? "default", ...(ctx.config.region ? { region: ctx.config.region } : {}), provider: ctx.provider }, ...(ctx.peers?.() ?? []).filter((p) => p.sharesBroker)], now: () => ctx.clock.now() },
        req,
      ),
    setWorkloadSecret: async (req) => setWorkloadSecret(await ctx.broker(), req),
    syncRecipes: async (recipes, opts = {}) => syncRecipes(await ctx.broker(), recipes, opts),
    async saveTurn(id, turnId, path, opts = {}) {
      const turn = await (await ctx.client(id, opts.info ? { info: opts.info } : {})).turn(turnId);
      return { ...(await writeTurnFile(path, turn, { devboxId: id, region: ctx.config.region ?? null }, opts)), turn };
    },
  };
}
