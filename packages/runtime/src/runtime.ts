import {
  localCredential,
  localOutputRedactor,
  LOCAL_CREDENTIAL_HINT,
  type LocalWorkspaceAgent,
  EXEC_CAPABILITY,
  EXEC_DEFAULT_TIMEOUT_SECONDS,
  type LocalWorkspaceBoot,
  RUNTIME_CAPABILITIES,
  type AbortReason,
  type AgentHarness,
  type BootFailure,
  type ExecRequest,
  type BootPayload,
  type ContextBundle,
  type DebugBundle,
  type HarnessEvent,
  type HarnessId,
  type PersistResult,
  type PromptRequest,
  type PromptResponse,
  type Recipe,
  type RerunStage,
  type RerunStatus,
  type RuntimeCapability,
  type RuntimeInfo,
  type RuntimeStatus,
  type TraceEventV2,
  type TraceOnlyEvent,
  type Turn,
} from "@pylot-devboxes/core";
import { DEV_RUNTIME_VERSION } from "./build-info.js";
import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { Baker, type BakeStatus } from "./bake.js";
import { redact, redactLocalEvent } from "./diagnosis.js";
import { ExecRegistry, sanitizedPath, type ExecSpawner } from "./exec.js";
import type { CredentialProxyLike } from "./credential-proxy.js";
import { Persister } from "./persist.js";
import type { ObjectStore } from "./store.js";
import { Supervisor, defaultSupervisorConfig, type BootResult, type BrokerLike, type SupervisorConfig } from "./supervisor.js";
import { buildTurnRecord, emitTurnRecord, type TurnTelemetry } from "./telemetry.js";
import { nodeSkillFs, readSkillEvidence, SkillRoots, type SkillEvidenceResult } from "./skills.js";
import { effectiveCapture, TurnTracer } from "./trace.js";
import { StreamRing, type StreamRingOptions } from "./stream.js";
import { diskUsage, nodeDiskProbe, type DiskProbe } from "./status.js";
import { TurnQueue, type TurnListener } from "./turns.js";
import { silentLogger, type AgentUser, type Exec, type Fs, type Logger } from "./system.js";

/**
 * Coordinates one devbox: boot (Supervisor), prompts (TurnQueue) and
 * checkpoints (Persister). The HTTP server and lifecycle hooks are thin
 * adapters over this class.
 */

export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

/** GET /v1/status: RuntimeStatus plus the bake progress and boot warnings when there are any. */
export type RuntimeStatusJson = RuntimeStatus & { bake?: BakeStatus; warnings?: string[] };

export interface BakeOptions {
  secrets?: (recipe: Recipe) => Promise<Record<string, string>>;
  hostSuffix?: string;
  budgetMs?: number;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RuntimeDeps {
  exec: Exec;
  fs: Fs;
  logger?: Logger;
  /** Builds the harness; `user` is the non-root user its CLI must run as, when there is one. */
  harnessFactory: (id: HarnessId, user: AgentUser | undefined, payload?: BootPayload) => AgentHarness | Promise<AgentHarness>;
  brokerFactory: (payload: BootPayload) => BrokerLike;
  /** The in-VM credential proxy for this boot (holds the full-scope session token; see credential-proxy.ts). */
  proxyFactory: (payload: BootPayload) => CredentialProxyLike;
  storeFactory: (payload: BootPayload) => ObjectStore;
  config?: Partial<SupervisorConfig>;
  /** Checkpoint after the queue has been idle this long. 0 disables. Default 5 minutes. */
  idlePersistMs?: number;
  timers?: Timers;
  now?: () => number;
  /** Where finished turns are logged and reported (docs/adr/0008-telemetry.md). Absent: no turn telemetry. */
  turnTelemetry?: (payload: BootPayload) => TurnTelemetry;
  /** Delivers only skill observations and their closing summaries to the provider. */
  skillSubmitter?: (payload: BootPayload) => (events: TraceEventV2[]) => Promise<void>;
  /** Stores one private context bundle (the broker, in the VM). Used only when the boot payload enables context or debug capture. */
  contextSubmitter?: (payload: BootPayload) => (bundle: ContextBundle) => Promise<{ stored: boolean; reason?: string }>;
  /** Stores one debug bundle (targeted tool input/output excerpts) under debug/, a separate grant from context. */
  debugSubmitter?: (payload: BootPayload) => (bundle: DebugBundle) => Promise<{ stored: boolean; reason?: string }>;
  /** Reads a skill's definition for version evidence. Defaults to the skill roots on the real filesystem. */
  skillEvidence?: (roots: SkillRoots) => (skill: string, path?: string) => SkillEvidenceResult | undefined;
  /** Where trace events go (stdout in the VM). Used only when the boot payload enables capture (or the legacy telemetry: true). */
  traceWriter?: (line: string) => void;
  /** This runtime build's version (main.ts reads it from build-info.json). Default DEV_RUNTIME_VERSION. */
  version?: string;
  /** Spawns operator execs (KTD6). Default: child_process in a new process group. */
  execSpawner?: ExecSpawner;
  /** This process's uid; exec is offered only when the agent runs as another. Default process.getuid(). */
  runtimeUid?: number;
  /** Bounds of the /v1/stream replay ring (KTD7). */
  stream?: Omit<StreamRingOptions, "now">;
  /** Reads disk use for /v1/status (U13). Default: statfs. */
  diskProbe?: DiskProbe;
  /**
   * Whether the image installs a harness's CLI (KTD12). An older pylot CLI
   * ignores a build's harness set and can boot a Claude-only image with
   * `--harness codex`; boot then fails at once with a clear status error
   * instead of at the first turn. Absent: not checked.
   */
  harnessInstalled?: (id: HarnessId) => boolean | Promise<boolean>;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class DevboxRuntime {
  payload?: BootPayload;
  private localWorkspace?: LocalWorkspaceBoot;
  private localAgentActivating = false;
  private localAgentSecrets: readonly string[] = [];
  private supervisor?: Supervisor;
  private harness?: AgentHarness;
  private queue?: TurnQueue;
  private tracer?: TurnTracer;
  private persister?: Persister;
  private bootPromise?: Promise<void>;
  private bootSettled = false;
  private bootError?: string;
  /** A failure before the supervisor existed (e.g. the harness is not installed): the control runtime never came up. */
  private bootFailure?: BootFailure;
  private lastPersist?: PersistResult;
  private idleTimer: unknown;
  private dirtySincePersist = false;
  private checkpointing = false;
  private baker?: Baker;
  private rerunPromise?: Promise<unknown>;
  private bakePromise?: Promise<unknown>;
  private readonly logger: Logger;
  private readonly config: SupervisorConfig;
  private readonly timers: Timers;
  private readonly execs: ExecRegistry;
  /** Every turn and exec, devbox-wide, for GET /v1/stream (KTD7). */
  readonly stream: StreamRing;
  /** A suspend/terminate hook is stopping execs: new ones are refused. */
  private stoppingExecs = false;

  constructor(private readonly deps: RuntimeDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.config = defaultSupervisorConfig(deps.config);
    this.timers = deps.timers ?? realTimers;
    this.stream = new StreamRing({ ...deps.stream });
    this.execs = new ExecRegistry({
      ...(deps.execSpawner ? { spawner: deps.execSpawner } : {}),
      logger: this.logger,
      observe: this.stream.observe,
      onEvict: (id) => this.stream.forget(id),
      onEnd: () => {
        // The exec may have written files after the last checkpoint: dirty again, and re-arm the idle checkpoint.
        this.dirtySincePersist = true;
        if (!this.queue?.busy) this.onIdle();
      },
    });
  }

  /**
   * Exec runs commands as the agent user, so it is offered only when that is
   * a different uid from this process (a root runtime with a non-root agent).
   * A runtime that is the agent's uid would hand the operator channel to the agent.
   */
  get execAvailable(): boolean {
    const user = this.config.user;
    return user !== undefined && user.uid !== (this.deps.runtimeUid ?? process.getuid?.());
  }

  get ready(): boolean {
    return !!this.localWorkspace || (this.supervisor?.phase === "ready" && this.queue !== undefined);
  }

  /**
   * Prompt and exec work: the boot is ready, or it failed after the repos
   * were in place (a setup, start hook or readiness failure: diagnosable), or
   * a rerun is repairing it.
   */
  get controlAvailable(): boolean {
    return !!this.localWorkspace || this.queue !== undefined;
  }

  startLocalWorkspace(payload: LocalWorkspaceBoot): void {
    if (this.payload || this.baker || this.localWorkspace) throw new RuntimeError("runtime already started", 409);
    if (!this.execAvailable) throw new RuntimeError("local workspace requires a non-root workspace user", 409);
    this.localWorkspace = payload;
  }

  async activateLocalAgent(value: unknown): Promise<{ accepted: true }> {
    const agent = this.localWorkspace?.agent;
    if (!agent) throw new RuntimeError("local agent was not enabled", 404);
    if (this.queue || this.localAgentActivating) throw new RuntimeError("local agent credential handoff already started", 409);
    const credential = localCredential(agent, value);
    if (!credential || typeof value !== "string") throw new RuntimeError(LOCAL_CREDENTIAL_HINT[agent], 400);
    this.localAgentActivating = true;
    const secrets = credential.secrets;
    this.localAgentSecrets = secrets;
    try {
      if (this.deps.harnessInstalled && !(await this.deps.harnessInstalled(agent))) {
        throw new RuntimeError(`${agent} is missing from the local agent image`, 409);
      }
      const harness = await this.deps.harnessFactory(agent, this.config.user);
      const home = this.config.home;
      const base = { ...this.config.baseEnv, PATH: sanitizedPath(this.config.baseEnv.PATH) };
      const env = credential.kind === "claude"
        ? harness.environment({ mode: "direct", credentials: { claudeOauthToken: value } }, { home, base })
        : { ...base, HOME: home };

      if (credential.kind === "access-token") {
        const login = await this.deps.exec("codex", ["login", "--with-access-token"], {
          ...this.config.user, cwd: this.config.workspace, env, input: value + "\n", timeoutMs: 30_000,
        });
        if (login.code !== 0) {
          if (login.stderr.includes("Error logging in with access token:")) throw new RuntimeError(LOCAL_LOGIN_FAILURE.codex, 422);
          throw new RuntimeError("The guest could not run Codex login. " + LOCAL_CREDENTIAL_HINT.codex, 503);
        }
      } else if (credential.kind === "auth-json") {
        await this.deps.fs.writeFile(join(home, ".codex", "auth.json"), value, 0o600, this.config.user);
      }
      this.queue = new TurnQueue({
        harness: protectLocalAgentOutput(harness, agent, secrets, async () => {
          if (agent !== "codex") return;
          try {
            const raw = Buffer.from(await this.deps.fs.readFile(join(home, ".codex", "auth.json"))).toString("utf8");
            for (const secret of localCredential("codex", raw)?.secrets ?? []) {
              if (!secrets.includes(secret)) secrets.push(secret);
            }
          } catch {
            // Login may not have written a file yet, or may be replacing it.
          }
        }),
        env: () => env,
        observe: this.stream.observe,
        onActivity: () => this.onActivity(),
        onIdle: () => this.onIdle(),
      });
      return { accepted: true };
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError("Could not initialize the local agent. " + LOCAL_CREDENTIAL_HINT[agent], 500);
    } finally {
      this.localAgentActivating = false;
    }
  }

  /**
   * Accept a boot payload and start booting in the background. Idempotent for
   * the same devbox id; a different payload after boot started is a conflict.
   */
  start(payload: BootPayload): void {
    if (this.localWorkspace) throw new RuntimeError("local workspaces cannot receive a broker payload", 409);
    if (this.payload) {
      if (this.payload.devboxId === payload.devboxId) return;
      throw new RuntimeError(`already booted as ${this.payload.devboxId}`, 409);
    }
    this.payload = payload;
    this.bootPromise = this.boot(payload);
  }

  /**
   * Image build (DEVBOX_BAKE=1): start services and run the bake script in the
   * background so `/ready` can answer 503 until it is done. Once only.
   */
  bake(recipe: Recipe | (() => Promise<Recipe>), opts: BakeOptions = {}): void {
    if (this.baker) throw new RuntimeError("bake already started", 409);
    if (this.payload || this.localWorkspace) throw new RuntimeError("cannot bake after a boot payload", 409);
    this.baker = new Baker(recipe, { exec: this.deps.exec, fs: this.deps.fs, logger: this.logger, config: this.config, now: this.deps.now, ...opts });
    this.bakePromise = this.baker.run();
  }

  /** Resolves when the bake settles. */
  whenBaked(): Promise<unknown> {
    return this.bakePromise ?? Promise.resolve();
  }

  /** `/ready` answer: 200 with no bake or once baked, 503 while baking, 500 with the error if it failed. */
  readyCheck(): { status: number; body: unknown } {
    const b = this.baker?.status;
    if (!b || b.state === "baked") return { status: 200, body: { ready: true, ...(b ? { bake: b } : {}) } };
    if (b.state === "baking") return { status: 503, body: { ready: false, bake: b } };
    return { status: 500, body: { ready: false, error: b.error, bake: b } };
  }

  /** Resolves when boot settles (ready or failed). */
  whenBooted(): Promise<void> {
    return this.bootPromise ?? Promise.resolve();
  }

  private async boot(payload: BootPayload): Promise<void> {
    try {
      await this.bootSteps(payload);
    } finally {
      this.bootSettled = true;
    }
  }

  private async bootSteps(payload: BootPayload): Promise<void> {
    try {
      if (this.deps.harnessInstalled && !(await this.deps.harnessInstalled(payload.harness))) {
        throw new Error(`harness ${payload.harness} is not installed in this image; rebuild with harness.install including ${payload.harness}`);
      }
      const store = this.deps.storeFactory(payload);
      const harness = await this.deps.harnessFactory(payload.harness, this.config.user, payload);
      this.harness = harness;
      const supervisor = new Supervisor({
        exec: this.deps.exec,
        fs: this.deps.fs,
        logger: this.logger,
        broker: this.deps.brokerFactory(payload),
        proxy: this.deps.proxyFactory(payload),
        harness,
        store,
        config: this.config,
        now: this.deps.now,
      });
      this.supervisor = supervisor;
      this.persister = new Persister({ exec: this.deps.exec, fs: this.deps.fs, logger: this.logger, store, runDir: this.config.runDir, user: this.config.user });
      const result = await supervisor.boot(payload).catch((err: unknown) => {
        // Setup, start hook or readiness failed with the repos and control runtime in place:
        // keep prompt and exec so the box can be diagnosed and repaired (then rerun).
        if (supervisor.failure?.diagnosable && supervisor.result) {
          this.startQueue(payload, supervisor, harness, supervisor.result);
          this.logger.error("boot failed; prompt, exec and rerun stay available for diagnosis", { stage: supervisor.failure.stage });
        }
        throw err;
      });
      this.startQueue(payload, supervisor, harness, result);
    } catch (err) {
      if (!this.supervisor) {
        this.bootError = redact((err as Error).message, [payload.sessionToken, payload.llmToken, payload.runtimeControlToken ?? ""]);
        this.bootFailure = {
          kind: "control",
          stage: "credentials",
          at: new Date((this.deps.now ?? Date.now)()).toISOString(),
          message: this.bootError,
          diagnosable: false,
          identity: {
            recipe: payload.recipe,
            ...(payload.build?.buildId ? { build: payload.build.buildId } : {}),
            ...(payload.build?.imageRef ? { image: payload.build.imageRef } : {}),
            repos: payload.repos.map((r) => ({ repo: r.repo, ...(r.ref ? { ref: r.ref } : {}) })),
          },
        };
      }
      this.logger.error("boot aborted", { error: this.supervisor ? this.supervisor.redact((err as Error).message) : redact((err as Error).message, [payload.sessionToken, payload.llmToken, payload.runtimeControlToken ?? ""]) });
    }
  }

  private startQueue(payload: BootPayload, supervisor: Supervisor, harness: AgentHarness, result: BootResult): void {
    if (this.queue) return;
    const telemetry = this.deps.turnTelemetry?.(payload);
    const report = async (turn: Turn, { model }: { model?: string }) => {
      if (!telemetry) return;
      const record = buildTurnRecord(turn, { devboxId: payload.devboxId, recipe: payload.recipe, harness: payload.harness, ...(model ? { model } : {}) });
      if (record) await emitTurnRecord(record, telemetry, this.logger);
    };
    // Cloudflare uses the same detector as stdout tracing, but keeps only skill evidence and its summary.
    const capture = effectiveCapture(payload);
    const submitSkills = payload.skillTelemetry && this.deps.skillSubmitter?.(payload);
    const skillEvents = new Map<string, { events: TraceEventV2[]; bytes: number }>();
    const writeSkills = (line: string, event: TraceEventV2) => {
      if (event.event !== "skill.load" && event.event !== "trace.end") return;
      const batch = skillEvents.get(event.turnId) ?? { events: [], bytes: 0 };
      const bytes = batch.bytes + Buffer.byteLength(line);
      // The broker accepts 256 KiB. Reserve the final 16 KiB for the summary and JSON framing.
      if (event.event === "skill.load" && bytes > 240 * 1024) throw new Error("skill telemetry limit");
      batch.events.push(event);
      batch.bytes = bytes;
      skillEvents.set(event.turnId, batch);
    };
    const writeTrace = payload.skillTelemetry ? (submitSkills ? writeSkills : undefined) : this.deps.traceWriter;
    const skillRoots = new SkillRoots({ repoDirs: result.repos.map((r) => r.dir), home: this.config.home, ...(capture?.skillRoots ? { extra: capture.skillRoots } : {}) });
    const tracer =
      capture && writeTrace
        ? new TurnTracer({
            harness: payload.harness,
            devboxId: payload.devboxId,
            recipe: payload.recipe,
            ...(capture.region ? { region: capture.region } : {}),
            ...(capture.namespace ? { namespace: capture.namespace } : {}),
            ...(payload.restoreFrom ? { restoredFrom: payload.restoreFrom } : {}),
            pylotVersion: this.deps.version ?? DEV_RUNTIME_VERSION,
            ...(payload.model ? { model: payload.model } : {}),
            capture,
            write: writeTrace,
            ...(this.deps.contextSubmitter && capture.context ? { submitContext: this.deps.contextSubmitter(payload) } : {}),
            ...(this.deps.debugSubmitter && capture.debug ? { submitDebug: this.deps.debugSubmitter(payload) } : {}),
            skillRoots,
            redact: (text) => supervisor.redact(text),
            resumed: () => Boolean(this.queue?.sessionId),
            sessionId: () => this.queue?.sessionId,
            ...(result.restoredSessionId ? { restoredSessionId: result.restoredSessionId } : {}),
            skills: (this.deps.skillEvidence ?? defaultSkillEvidence)(skillRoots),
          })
        : undefined;
    this.tracer = tracer;
    const flushSkills = async (turn: Turn, { model }: { model?: string }) => {
      if (!submitSkills || !tracer) return;
      tracer.observe(turn, { kind: "end", turn, ...(model ? { model } : {}) });
      const batch = skillEvents.get(turn.id);
      skillEvents.delete(turn.id);
      if (batch?.events.at(-1)?.event !== "trace.end") {
        this.logger.error("skill telemetry summary missing", { turnId: turn.id });
        return;
      }
      try {
        await submitSkills(batch.events);
      } catch {
        this.logger.error("skill telemetry delivery unconfirmed", { turnId: turn.id });
      }
    };
    const observeStream = this.stream.observe;
    this.queue = new TurnQueue({
      harness,
      env: () => supervisor.harnessEnv(),
      initialSessionId: result.restoredSessionId,
      ...(result.restoredSessionUsage ? { initialSessionUsage: result.restoredSessionUsage } : {}),
      defaultModel: payload.model,
      onActivity: () => this.onActivity(),
      onIdle: () => this.onIdle(),
      observe: tracer
        ? (turn, update) => {
            observeStream(turn, update);
            if (!submitSkills || update.kind !== "end") tracer.observe(turn, update);
          }
        : observeStream,
      // Trace-only events (model_call, child-agent tool events) go to the tracer alone (never the stream), and nowhere when capture is off.
      ...(tracer ? { traceOnly: (turn: Turn, event: TraceOnlyEvent) => tracer.observeTraceOnly(turn, event) } : {}),
      beforeFinish: () => supervisor.persistNativeAuth(),
      renewAuth: (request, env) => supervisor.renewNativeAuth(request, env),
      ...(submitSkills
        ? { flushTurn: async (turn, info) => {
            await Promise.all([flushSkills(turn, info), report(turn, info)]);
          } }
        : telemetry?.durable ? { flushTurn: report } : { onTurnEnd: report }),
    });
  }

  /** The capability report on /v1/status (KTD4). */
  get runtimeInfo(): RuntimeInfo {
    const capabilities: RuntimeCapability[] = this.localWorkspace ? ["status.runtime", "turn.sse.resume", "stream"] : [...RUNTIME_CAPABILITIES];
    if (this.execAvailable) capabilities.push(EXEC_CAPABILITY);
    return { version: this.deps.version ?? DEV_RUNTIME_VERSION, capabilities };
  }

  /** `/` and the workspace, one entry per device; nothing when neither could be read. */
  private get disk(): { disk?: RuntimeStatusJson["disk"] } {
    const disk = diskUsage(["/", this.config.workspace], this.deps.diskProbe ?? nodeDiskProbe);
    return disk.length ? { disk } : {};
  }

  status(): RuntimeStatusJson {
    const p = this.payload;
    const bake = this.baker ? { bake: this.baker.status } : {};
    const runtime = this.runtimeInfo;
    if (this.localWorkspace) {
      return { phase: "ready", devboxId: this.localWorkspace.devboxId, ...(this.queue ? { harness: this.localWorkspace.agent! } : {}), busy: this.queue?.busy ?? false, turns: this.execs.size + (this.queue?.size ?? 0), phases: [], runtime, ...this.disk };
    }
    if (!p) {
      const failed = this.baker?.status.state === "failed";
      return { phase: failed ? "failed" : "waiting", busy: false, turns: 0, phases: [], ...bake, ...(failed ? { error: `bake ${this.baker!.status.error}` } : {}), runtime, ...this.disk };
    }
    const phase = this.bootError ? "failed" : (this.supervisor?.phase ?? "credentials");
    const error = this.bootError ?? this.supervisor?.error;
    const failure = this.bootFailure ?? this.supervisor?.failure;
    const rerun = this.supervisor?.rerunStatus;
    const app = this.supervisor?.app;
    return {
      phase: phase === "ready" && !this.queue ? "start-hook" : phase,
      devboxId: p.devboxId,
      harness: p.harness,
      sessionId: this.queue?.sessionId,
      busy: this.checkpointing || this.rerunning || (this.queue?.busy ?? false),
      turns: (this.queue?.size ?? 0) + this.execs.size,
      phases: this.supervisor?.phases ?? [],
      ...(this.lastPersist ? { lastPersist: this.lastPersist } : {}),
      // A running exec can write at any time, so the box is never reported clean while one runs.
      dirtySincePersist: this.dirtySincePersist || this.execs.active > 0,
      ...(error ? { error } : {}),
      ...(failure ? { failure } : {}),
      ...(rerun ? { rerun } : {}),
      ...(app ? { app } : {}),
      ...(this.supervisor?.warnings.length ? { warnings: [...this.supervisor.warnings] } : {}),
      ...bake,
      runtime,
      ...this.disk,
    };
  }

  prompt(req: PromptRequest): PromptResponse {
    const queue = this.localWorkspace ? this.queue : this.requireReady();
    if (!queue) {
      const next = this.localWorkspace?.agent
        ? "Wait for up to finish handing off the agent credential."
        : "Start a new box with pylot devbox up local-workspace --claude or --codex and supply the agent credential on stdin.";
      throw new RuntimeError(`This local workspace has no agent login. ${next} Use pylot devbox exec to run commands.`, 409);
    }
    if (this.checkpointing || queue.renewing) throw new RuntimeError("native maintenance or checkpoint in progress", 409);
    const turn = queue.enqueue({ prompt: req.prompt, cwd: this.repoDir(req.cwd), model: req.model });
    return { turnId: turn.id, status: turn.status };
  }

  /**
   * Operator exec (KTD6): starts at once beside any agent turn, outside the
   * queue, so it never makes the box busy or blocks a checkpoint. Refused
   * while a checkpoint, auth renewal or lifecycle stop is in progress.
   */
  exec(req: ExecRequest): PromptResponse {
    const queue = this.localWorkspace ? undefined : this.requireReady();
    if (this.localAgentActivating) throw new RuntimeError("Wait for up to finish handing off the agent credential.", 409);
    if (!this.execAvailable) throw new RuntimeError("exec unavailable: this runtime runs as the agent's uid; rebuild the image with a current pylot", 409);
    if (this.checkpointing || queue?.renewing || this.stoppingExecs) throw new RuntimeError("exec refused: a checkpoint, native maintenance or lifecycle transition is in progress; retry after it", 409);
    const turn = this.execs.start({
      argv: req.argv,
      cwd: this.repoDir(req.cwd),
      timeoutMs: (req.timeoutSeconds ?? EXEC_DEFAULT_TIMEOUT_SECONDS) * 1000,
      env: this.localWorkspace
        ? { ...this.config.baseEnv, HOME: this.config.home, PATH: sanitizedPath(this.config.baseEnv.PATH) }
        : this.supervisor!.commandEnv(),
      user: this.config.user!,
      redactions: this.localAgentSecrets,
    });
    this.onActivity();
    return { turnId: turn.id, status: turn.status };
  }

  /**
   * Before a suspend or terminate checkpoint (KTD6): terminate kills running
   * execs at once; suspend lets them finish for graceMs first. Never longer.
   */
  async stopExecs(hook: "suspend" | "terminate", graceMs: number): Promise<void> {
    this.stoppingExecs = true;
    try {
      await this.execs.stopAll(hook === "terminate" ? 0 : graceMs, hook === "terminate" ? "devbox terminating" : "devbox suspending");
    } finally {
      this.stoppingExecs = false;
    }
  }

  private repoDir(cwd: string | undefined): string {
    if (this.localWorkspace) {
      const workspace = this.config.workspace;
      if (cwd === undefined || cwd === workspace) return workspace;
      if (!this.localWorkspace.agent) throw new RuntimeError(`local workspace cwd is ${workspace}`, 400);
      try {
        const root = realpathSync(workspace);
        const target = realpathSync(resolve(root, cwd));
        if (target === root || target.startsWith(root + sep)) return target;
      } catch {
        // A missing or inaccessible path cannot be a working directory.
      }
      throw new RuntimeError(`cwd must be an existing path inside ${workspace}`, 400);
    }
    const repos = this.supervisor!.result!.repos;
    if (cwd === undefined) return repos[0]!.dir;
    const repo = repos.find((r) => r.path === cwd || r.dir === cwd);
    if (!repo) throw new RuntimeError(`unknown cwd "${cwd}"; expected one of ${repos.map((r) => r.path).join(", ")}`, 400);
    return repo.dir;
  }

  renewAuth(): PromptResponse {
    const queue = this.requireReady();
    if (this.payload?.harness !== "codex" || this.payload.harnessAccess !== "direct" || !this.harness?.renewAuth) {
      throw new RuntimeError("native auth renewal requires direct Codex", 409);
    }
    if (this.checkpointing || queue.busy) throw new RuntimeError("native auth renewal requires writer quiescence", 409);
    const turn = queue.enqueue({ prompt: "Native auth renewal", cwd: this.supervisor!.result!.repos[0]!.dir, kind: "auth-renew" });
    return { turnId: turn.id, status: turn.status };
  }

  authorizeRenewal(capability: unknown): boolean {
    const expected = this.payload?.runtimeControlToken;
    if (!expected || typeof capability !== "string") return false;
    const a = Buffer.from(expected), b = Buffer.from(capability);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** A turn or exec is running or queued: the devbox stream stays worth holding. */
  get active(): boolean {
    return (this.queue?.busy ?? false) || this.execs.active > 0 || this.rerunning;
  }

  /** A rerun (POST /v1/rerun) is running hooks: no checkpoint, suspend or terminate checkpoint until it ends. */
  get rerunning(): boolean {
    return this.supervisor?.rerunStatus?.state === "running";
  }

  /** Agent turns and exec records, oldest first. */
  turns(): Turn[] {
    return [...(this.queue?.list() ?? []), ...this.execs.list()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  turn(id: string): Turn | undefined {
    return this.queue?.get(id) ?? this.execs.get(id);
  }

  abort(id: string, reason?: AbortReason): Turn | undefined {
    return this.execs.get(id) ? this.execs.abort(id, reason) : this.queue?.abort(id, reason);
  }

  subscribe(id: string, listener: TurnListener): () => void {
    if (this.execs.get(id)) return this.execs.subscribe(id, listener);
    return this.queue?.subscribe(id, listener) ?? (() => {});
  }

  /** Never throws. Returns undefined when there is nothing to persist yet (not booted past clone). */
  /**
   * Waits up to `ms` for private-bundle submissions still in flight, so a checkpoint, suspend or shutdown right
   * after a turn does not lose them; whatever did not make it is recorded as lost (`pending_lost`). Never rejects.
   */
  async flushTelemetry(ms: number): Promise<{ pending: number }> {
    return (await this.tracer?.flush(ms)) ?? { pending: 0 };
  }

  async checkpoint(reason: string): Promise<PersistResult | undefined> {
    await this.flushTelemetry(3_000);
    const p = this.payload;
    const result = this.supervisor?.result;
    if (!p || !result || !this.persister || !this.harness) return undefined;
    if (this.checkpointing || this.queue?.busy || this.rerunning) return undefined;
    this.checkpointing = true;
    try {
      if (this.queue?.busy) throw new Error("checkpoint requires native writer quiescence");
      await this.supervisor!.persistNativeAuth();
      const persisted = await this.persister.checkpoint(
        {
          devboxId: p.devboxId,
          restoreFrom: p.restoreFrom,
          harness: p.harness,
          repos: result.repos.map((r) => ({ repo: r.spec.repo, dir: r.dir, path: r.path, baseSha: r.baseSha, sparse: Boolean(r.spec.clone?.sparse) })),
          home: this.config.home,
          sessionDirs: this.harness.sessionDirs(this.config.home),
          sessionId: this.queue?.sessionId,
          sessionUsage: this.queue?.sessionUsageTotals,
          gitEnv: result.gitEnv,
        },
        reason,
      );
      this.lastPersist = persisted;
      if (persisted.ok) this.dirtySincePersist = false;
      return persisted;
    } catch (err) {
      // Persister never throws by contract; belt and braces for hook handlers.
      this.logger.error("checkpoint crashed", { reason, error: (err as Error).message });
      return undefined;
    } finally {
      this.checkpointing = false;
    }
  }

  /**
   * Operator rerun (POST /v1/rerun): repeat a setup stage, the start hook or
   * the readiness check in place, without a rebuild, after the operator
   * repaired the box (through exec or a prompt). Runs in the background;
   * GET /v1/status shows the phase and `rerun`. Only once the boot settled
   * with the repos in place; never during a checkpoint or another rerun.
   */
  rerun(stage: RerunStage): RerunStatus {
    if (!this.payload) throw new RuntimeError("devbox has not received its boot payload", 409);
    if (!this.bootSettled) throw new RuntimeError(`rerun refused: the boot is still running (phase ${this.status().phase}); wait for it to finish`, 409);
    const sup = this.supervisor;
    if (!sup?.result || !this.queue) {
      throw new RuntimeError(`rerun refused: the boot failed before the repos and control runtime were in place (${this.status().error ?? "unknown"}); boot a new devbox`, 409);
    }
    if (sup.rerunStatus?.state === "running") throw new RuntimeError(`rerun refused: a rerun of ${sup.rerunStatus.stage} is already running`, 409);
    if (this.checkpointing || this.queue.renewing || this.stoppingExecs) throw new RuntimeError("rerun refused: a checkpoint, native maintenance or lifecycle transition is in progress; retry after it", 409);
    this.onActivity();
    const run = sup.rerun(stage).finally(() => {
      this.dirtySincePersist = true;
      if (!this.active) this.onIdle();
    });
    this.rerunPromise = run;
    return sup.rerunStatus!;
  }

  /** Resolves when the latest rerun settles (tests). */
  whenRerun(): Promise<unknown> {
    return this.rerunPromise ?? Promise.resolve();
  }

  /** Native resume: re-run the start hook; conflicting native maintenance returns 409. */
  async onResume(timeoutMs: number): Promise<void> {
    if (!this.supervisor || this.supervisor.phase !== "ready") return;
    this.assertMaintenanceIdle();
    this.checkpointing = true;
    try { await this.supervisor.rerunStartHook(timeoutMs); }
    finally { this.checkpointing = false; }
  }

  /** Lifecycle hooks must not acknowledge suspension/termination over a native auth writer. */
  assertMaintenanceIdle(): void {
    if (this.checkpointing || this.queue?.renewing) throw new RuntimeError("native maintenance or checkpoint in progress", 409);
    if (this.rerunning) throw new RuntimeError("a rerun is in progress; retry after it ends", 409);
  }

  /** Prompt, exec and renewal: the box is ready, or a diagnosable failure (or rerun) left the control runtime up. */
  private requireReady(): TurnQueue {
    if (this.localWorkspace) throw new RuntimeError("This local workspace has no agent login. Use pylot devbox exec to run commands.", 409);
    if (!this.payload) throw new RuntimeError("devbox has not received its boot payload", 409);
    if (!this.controlAvailable) {
      const st = this.status();
      throw new RuntimeError(`devbox is not ready (phase ${st.phase})${st.phase === "failed" && st.failure && !st.failure.diagnosable ? `: the ${st.failure.kind === "control" ? "control runtime" : "repository setup"} failed before diagnosis was possible` : ""}`, 409);
    }
    return this.queue!;
  }

  private onActivity(): void {
    this.dirtySincePersist = true;
    if (this.idleTimer !== undefined) this.timers.clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private onIdle(): void {
    if (!this.active) this.stream.idle();
    const ms = this.deps.idlePersistMs ?? 5 * 60 * 1000;
    if (this.localWorkspace || ms <= 0 || !this.dirtySincePersist) return;
    // An exec ending while the idle checkpoint is already armed restarts it rather than arming a second one.
    if (this.idleTimer !== undefined) this.timers.clearTimeout(this.idleTimer);
    this.idleTimer = this.timers.setTimeout(() => {
      this.idleTimer = undefined;
      void this.checkpoint("idle");
    }, ms);
  }
}

/** A skill's definition as found on disk when its load completed: the exact file that was read, else the roots by name. */
function defaultSkillEvidence(roots: SkillRoots): (skill: string, path?: string) => SkillEvidenceResult | undefined {
  const fs = nodeSkillFs();
  return (skill, path) => readSkillEvidence(skill, { roots, fs, ...(path ? { exactPath: path } : {}) });
}

const LOCAL_LOGIN_FAILURE = {
  claude: "Claude Code login failed. Run claude setup-token to get a fresh token, then start a new local workspace with --claude and pass the token on stdin.",
  codex: "Codex login failed. Start a new local workspace with --codex. " + LOCAL_CREDENTIAL_HINT.codex,
};
const LOCAL_AUTH_ERROR = /\b401\b|invalid (?:api key|oauth|token|credentials)|authentication|unauthorized|not logged in|please run \/login|oauth (?:access )?token (?:has been |is )?(?:expired|revoked)/i;

function protectLocalAgentOutput(harness: AgentHarness, agent: LocalWorkspaceAgent, secrets: readonly string[], refresh: () => Promise<void>): AgentHarness {
  const safe = (value: string) => redact(value, secrets);
  return {
    ...harness,
    async *runTurn(request, env) {
      const stderr = localOutputRedactor(() => secrets);
      const text = localOutputRedactor(() => secrets);
      try {
        for await (const event of harness.runTurn({ ...request, filterStderr: async (chunk, flush) => {
          await refresh();
          return stderr(chunk, flush);
        } }, env)) {
          await refresh();
          if (event.type === "text") {
            const output = text(event.text);
            if (output) yield { ...event, text: output };
            continue;
          }
          if (event.type === "done") {
            const tail = text("", true);
            if (tail) yield { type: "text", text: tail };
          }
          const clean: HarnessEvent = redactLocalEvent(event, secrets);
          if (clean.type === "error" && LOCAL_AUTH_ERROR.test(clean.message)) clean.message = LOCAL_LOGIN_FAILURE[agent];
          yield clean;
        }
      } catch (error) {
        await refresh();
        const message = safe(error instanceof Error ? error.message : "Local agent failed.");
        throw new Error(LOCAL_AUTH_ERROR.test(message) ? LOCAL_LOGIN_FAILURE[agent] : message);
      }
    },
  };
}
