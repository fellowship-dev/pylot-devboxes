import { join } from "node:path";
import {
  expandEnv,
  proxyHeader,
  repoPath,
  type AgentHarness,
  type AppReadiness,
  type BootFailure,
  type BootFailureStage,
  type BootPayload,
  type BootPhase,
  type EnvContext,
  type HarnessAccess,
  type HarnessCredentials,
  type PhaseTiming,
  type RepoSpec,
  type RerunStage,
  type RerunStatus,
} from "@pylot-devboxes/core";
import { commandLine, outputTail, redact, StageError } from "./diagnosis.js";
import type { CredentialProxyLike, ProxiedSecret } from "./credential-proxy.js";
import { loginSecrets, NativeAuth } from "./native-auth.js";
import { PROXY_URL_FILE } from "./devbox-pr.js";
import { syncBakedRepo } from "./baked-sync.js";
import { cloneSteps, githubUrl } from "./clone.js";
import { readRestoreState, restoreSession, wipBranch } from "./persist.js";
import { DEFAULT_SERVICES, type ServiceTable } from "./services.js";
import type { SessionUsage } from "./session-usage.js";
import type { ObjectStore } from "./store.js";
import { sanitizedPath } from "./exec.js";
import { run, ExecError, type AgentUser, type Exec, type ExecResult, type Fs, type Logger } from "./system.js";

/**
 * Boot supervisor: credentials → clone → services → start-hook →
 * [ready-check] → ready, or failed with the phase and reason. A failure is
 * also recorded as a BootFailure (stage, command, exit code, redacted log
 * tail, image/build/ref identity); one after the clone (services, hooks, the
 * readiness check) leaves the repos and the control runtime usable for
 * diagnosis, and `rerun` repeats a stage without a rebuild. With `source: "bake"` the clone phase
 * fast-forwards the repos already in the image instead of cloning, and the
 * setup hook never runs (the bake script replaced it). The whole boot runs under one budget;
 * every external effect goes through injected Exec/Fs/broker. Repo work (git,
 * hooks, session archives) runs as the agent user; services run as root.
 *
 * Credentials (ADR 0003): the full-scope session token stays in this
 * process's memory (broker client and credential proxy). The harness gets the
 * llm-scoped token only. git reaches GitHub through the credential proxy
 * (url.<proxy>/github.com/.insteadOf), and proxied recipe secrets become
 * `<baseUrlEnv>=<proxy>/s/<NAME>`; neither value is ever written to a file or
 * environment the agent can read.
 */

export const DEFAULT_BOOT_BUDGET_MS = 20 * 60 * 1000;
export const SETUP_MARKER = "setup-done";
export const DEFAULT_READY_TIMEOUT_SECONDS = 120;
/** PATH for service start commands (run as root): system directories only, never the recipe's or the image's additions. */
export const SERVICE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Pause between readiness check attempts. */
export const READY_RETRY_MS = 2_000;
/** One readiness check attempt is killed after this long. */
export const READY_ATTEMPT_MAX_MS = 60_000;

export interface BrokerLike {
  harnessCredentials(nativeAuth?: { streamId: string; from: string; accountId: string }): Promise<HarnessCredentials & { expiresAt?: string }>;
  env(): Promise<Record<string, string>>;
}

export interface SupervisorConfig {
  workspace: string;
  /** The agent's home: harness files, session directories, git config. */
  home: string;
  /** Memory-backed scratch for checkpoints and restores (agent-owned, 0700). Holds no credentials. */
  runDir: string;
  /** Persistent per-VM state (the setup-hook marker). */
  stateDir: string;
  /**
   * Legacy `github: helper` only: shell command for the git credential helper,
   * e.g. `'/usr/bin/node' '/opt/devbox/git-credential-devbox.js'`. The supervisor
   * prefixes `!DEVBOX_PROXY_URL=<proxy>` when it configures git.
   */
  credentialHelper: string;
  bootBudgetMs: number;
  services: ServiceTable;
  /** Non-secret base environment (PATH, LANG, ...). Never the runtime's own env wholesale. */
  baseEnv: Record<string, string>;
  hookTimeoutMs: number;
  /** Non-root user for the agent, its git and hooks. Unset when the runtime itself is not root. */
  user?: AgentUser;
}

export function defaultSupervisorConfig(overrides: Partial<SupervisorConfig> = {}): SupervisorConfig {
  return {
    workspace: "/workspace",
    home: "/home/devbox",
    runDir: "/run/devbox",
    stateDir: "/var/lib/devbox",
    credentialHelper: "git-credential-devbox",
    bootBudgetMs: DEFAULT_BOOT_BUDGET_MS,
    services: DEFAULT_SERVICES,
    baseEnv: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
    hookTimeoutMs: 10 * 60 * 1000,
    ...overrides,
    ...(overrides.services ? { services: { ...DEFAULT_SERVICES, ...overrides.services } } : {}),
  };
}

export interface BootedRepo {
  spec: RepoSpec;
  path: string;
  dir: string;
  baseSha?: string;
  restoredBranch?: string;
}

/** PhaseTiming plus non-fatal warnings (a superset; extra JSON fields are allowed in status). */
export interface RuntimePhaseTiming extends PhaseTiming {
  warnings?: string[];
}

/** Variables for `${...}` in recipe env. DEVBOX_HOST only when the payload carries a `host`. */
export function envContext(payload: BootPayload): EnvContext {
  const host = (payload as BootPayload & { host?: unknown }).host;
  return {
    DEVBOX_ID: payload.devboxId,
    ...(typeof host === "string" && host ? { DEVBOX_HOST: host } : {}),
    ...(payload.hostSuffix ? { DEVBOX_HOST_SUFFIX: payload.hostSuffix } : {}),
  };
}

/**
 * Claimed secret values → what hooks, services and the agent see (`env`) and
 * what only the credential proxy holds (`proxied`). No visibility map: all env.
 */
export function splitSecrets(values: Record<string, string>, visibility: BootPayload["secrets"]): { env: Record<string, string>; proxied: Record<string, ProxiedSecret> } {
  const env: Record<string, string> = {};
  const proxied: Record<string, ProxiedSecret> = {};
  for (const [name, value] of Object.entries(values)) {
    const vis = visibility?.[name] ?? "env";
    if (vis === "env") env[name] = value;
    else proxied[name] = { host: vis.proxy.host, ...proxyHeader(vis.proxy), value };
  }
  return { env, proxied };
}

export interface BootResult {
  /** Environment for services, hooks and user processes: base + expanded recipe env + recipe secrets, never harness access. */
  processEnv: Record<string, string>;
  gitEnv: Record<string, string>;
  repos: BootedRepo[];
  restoredSessionId?: string;
  /** The restored session's last running cost total (state.json), when it was kept. */
  restoredSessionUsage?: SessionUsage;
}

export interface SupervisorDeps {
  exec: Exec;
  fs: Fs;
  logger: Logger;
  broker: BrokerLike;
  /** The in-VM credential proxy (credential-proxy.ts), already holding the session token and claims. */
  proxy: CredentialProxyLike;
  harness: AgentHarness;
  store: ObjectStore;
  config: SupervisorConfig;
  now?: () => number;
  /** Waits between readiness check attempts. Default: a timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const realSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const STAGE_PHASE: Record<BootFailureStage, BootPhase> = {
  credentials: "credentials",
  clone: "clone",
  services: "services",
  "setup-hook": "start-hook",
  "start-hook": "start-hook",
  "ready-check": "ready-check",
};

/** Shell single-quoting for git's `!command` helper form. */
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class BootBudgetError extends Error {
  constructor(budgetMs: number, phase: BootPhase) {
    super(`boot budget of ${Math.round(budgetMs / 1000)}s exceeded during ${phase}`);
    this.name = "BootBudgetError";
  }
}

export class Supervisor {
  phase: BootPhase = "credentials";
  error?: string;
  /** The first stage that failed (boot or rerun), kept after a successful rerun. */
  failure?: BootFailure;
  /** The latest rerun. */
  rerunStatus?: RerunStatus;
  /** Set once the boot got past the start hook (or a rerun did). */
  app?: AppReadiness;
  readonly phases: RuntimePhaseTiming[] = [];
  /** Non-fatal problems, e.g. a baked repo reset to its ref. Also attached to the phase they happened in. */
  readonly warnings: string[] = [];
  result?: BootResult;
  private payload?: BootPayload;
  private nativeAuth?: NativeAuth;
  private directCredentials?: HarnessCredentials;
  private processEnv: Record<string, string> = {};
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The stage running now, for the failure record. */
  private stage: BootFailureStage = "credentials";
  /** The stage command running now (set before it runs, so a budget timeout can still name it). */
  private running?: string;
  /** Values never to appear in a failure record or log: claimed secrets, the runtime's tokens and every model login seen. */
  private secretValues = new Set<string>();
  private readonly deps: SupervisorDeps;

  constructor(deps: SupervisorDeps) {
    this.deps = { ...deps, exec: async (...call) => this.recordable(await deps.exec(...call)) };
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? realSleep;
  }

  /** Runs the boot. Resolves with the result, or rejects after recording phase=failed and error. */
  async boot(payload: BootPayload): Promise<BootResult> {
    if (payload.harnessAccess !== "direct") {
      const endpoint = new URL(payload.brokerUrl);
      if (payload.harnessAccess !== "proxy" || payload.harness !== "claude" ||
          !payload.env?.PYLOT_INFERENCE_MODEL || !payload.llmToken || payload.llmToken === payload.sessionToken ||
          endpoint.protocol !== "https:" || payload.brokerUrl !== endpoint.origin + "/__broker/" + payload.devboxId) {
        throw new Error("requires native direct access or an explicit box-scoped Claude inference grant");
      }
    }
    this.payload = payload;
    this.secretValues = new Set([payload.sessionToken, payload.llmToken, ...(payload.runtimeControlToken ? [payload.runtimeControlToken] : [])]);
    if (payload.harnessAccess === "direct" && payload.harness === "codex") this.nativeAuth = new NativeAuth({fs:this.deps.fs,store:this.deps.store,broker:this.deps.broker,home:this.deps.config.home,devboxId:payload.devboxId,restoreFrom:payload.restoreFrom,user:this.deps.config.user,onLogin:(login)=>this.hide(loginSecrets(login))});
    const budget = this.deps.config.bootBudgetMs;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new BootBudgetError(budget, this.phase));
      }, budget);
    });
    try {
      this.result = await Promise.race([this.steps(payload, ctrl.signal), timeout]);
      this.enter("ready");
      return this.result;
    } catch (err) {
      const message = redact((err as Error).message, this.secretValues);
      this.error = `${this.phase}: ${message}`;
      const failure = this.recordFailure(err);
      this.enter("failed", message);
      this.deps.logger.error("boot failed", { error: this.error, failure });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Build the failure record for the stage running now and keep it if it is
   * the first. A failure after the clone leaves the repos and the control
   * runtime in place, so it is diagnosable.
   */
  private recordFailure(err: unknown): BootFailure {
    const stage = this.stage;
    const r = err instanceof StageError || err instanceof ExecError ? err.result : undefined;
    const command = err instanceof StageError ? err.command : (this.running ?? (err instanceof ExecError ? err.command : undefined));
    const p = this.payload!;
    const failure: BootFailure = {
      kind: stage === "credentials" ? "control" : stage === "ready-check" ? "app" : "setup",
      stage,
      at: new Date(this.now()).toISOString(),
      message: redact((err as Error).message, this.secretValues),
      ...(command ? { command: redact(command, this.secretValues) } : {}),
      ...(r ? { exitCode: r.code } : {}),
      ...(r && (r.stdout.trim() || r.stderr.trim()) ? { logTail: redact(outputTail(r), this.secretValues) } : {}),
      diagnosable: this.result !== undefined && stage !== "credentials" && stage !== "clone",
      identity: {
        recipe: p.recipe,
        ...(p.build?.buildId ? { build: p.build.buildId } : {}),
        ...(p.build?.imageRef ? { image: p.build.imageRef } : {}),
        repos: p.repos.map((spec) => {
          const booted = this.result?.repos.find((b) => b.spec === spec);
          return { repo: spec.repo, ...(spec.ref ? { ref: spec.ref } : {}), ...(booted?.baseSha ? { sha: booted.baseSha } : {}) };
        }),
      },
    };
    this.failure ??= failure;
    this.running = undefined;
    return failure;
  }

  /**
   * Prepare native access and per-turn configuration. Auth bootstrap is consumed
   * once; the native harness owns subsequent refreshes.
   */
  async harnessEnv(): Promise<Record<string, string>> {
    const { harness, fs, config } = this.deps;
    await this.nativeAuth?.prepare();
    const access = await this.access();
    const ctx = { base: this.processEnv, home: config.home };
    for (const [path, contents] of Object.entries(harness.files(access, ctx))) {
      if (this.nativeAuth && path === join(config.home, ".codex", "auth.json")) continue;
      await fs.writeFile(path, contents, 0o600, config.user);
    }
    return harness.environment(access, ctx);
  }

  async persistNativeAuth(): Promise<void> { await this.nativeAuth?.persist(); }

  /**
   * Environment for an operator exec (KTD6): the hook environment, which is
   * exactly what the agent's own tools see (no harness login, no runtime
   * tokens, proxied secrets only as base URLs), with the image's PATH reduced
   * to absolute entries so a recipe or repo cannot shadow commands.
   */
  commandEnv(): Record<string, string> {
    if (!this.result) throw new Error("devbox has not booted");
    return { ...this.result.processEnv, PATH: sanitizedPath(this.deps.config.baseEnv.PATH) };
  }

  async renewNativeAuth(request: { cwd: string; signal: AbortSignal }, env: Record<string, string>) {
    if (!this.nativeAuth || !this.deps.harness.renewAuth) throw new Error("native auth renewal unsupported");
    return this.nativeAuth.renew(() => this.deps.harness.renewAuth!(request, env));
  }

  private async access(): Promise<HarnessAccess> {
    const p = this.payload!;
    if (p.harnessAccess === "direct") {
      if (this.nativeAuth) return {mode:"direct",credentials:await this.nativeAuth.credentials()};
      this.directCredentials ??= await this.deps.broker.harnessCredentials();
      this.hide(loginSecrets(this.directCredentials));
      return { mode: "direct", credentials:this.directCredentials };
    }
    // The llm-scoped token: accepted on the LLM proxy routes only, never on credentials or persistence.
    return { mode: "proxy", baseUrl: p.brokerUrl, token: p.llmToken };
  }

  private enter(phase: BootPhase, error?: string): void {
    const at = new Date(this.now()).toISOString();
    const prev = this.phases.at(-1);
    if (prev && !prev.finishedAt) {
      prev.finishedAt = at;
      if (error) prev.error = error;
    }
    const terminal = phase === "ready" || phase === "failed";
    this.phases.push({ phase, startedAt: at, ...(terminal ? { finishedAt: at } : {}) });
    this.phase = phase;
    this.deps.logger.info("boot phase", { phase });
  }

  private as(): AgentUser | Record<string, never> {
    return this.deps.config.user ?? {};
  }

  private async steps(payload: BootPayload, signal: AbortSignal): Promise<BootResult> {
    const { exec, fs, config } = this.deps;
    const user = this.as();

    this.enter("credentials");
    this.stage = "credentials";
    const baseEnv = { ...config.baseEnv };
    delete baseEnv.RUNTIME_API_TOKEN;
    // Scratch for checkpoints/restores, used by git and tar as the agent user. No credentials live here.
    await run(exec, "install", ["-d", "-m", "0700", ...(config.user ? ["-o", String(config.user.uid), "-g", String(config.user.gid)] : []), config.runDir], { signal });
    const recipeEnv = expandEnv(payload.env ?? {}, envContext(payload));
    const { env: secretEnv, proxied } = splitSecrets(await this.deps.broker.env(), payload.secrets);
    this.hide([...Object.values(secretEnv), ...Object.values(proxied).map((p) => p.value)]);
    // Proxied values stay in this process: the proxy injects them; the agent and hooks get only base URLs.
    const proxyUrl = await this.deps.proxy.start({ secrets: proxied });
    const proxyEnv: Record<string, string> = { DEVBOX_PROXY_URL: proxyUrl };
    for (const [name, vis] of Object.entries(payload.secrets ?? {})) if (vis !== "env" && name in proxied) proxyEnv[vis.proxy.baseUrlEnv] = `${proxyUrl}/s/${name}`;
    this.processEnv = { ...baseEnv, ...recipeEnv, ...secretEnv, ...proxyEnv, HOME: config.home };
    delete this.processEnv.RUNTIME_API_TOKEN; // Runtime operator bearer never reaches services, hooks, git or native children.
    // For shells that do not inherit the agent's environment (devbox-pr falls back to it). Not a secret.
    await fs.writeFile(join(config.home, PROXY_URL_FILE), `${proxyUrl}\n`, 0o644, config.user);
    const restoreState = payload.restoreFrom ? await readRestoreState(this.deps.store, payload.restoreFrom, payload.harness) : undefined;
    if (restoreState && Object.keys(restoreState.commits).some(path => !payload.repos.some(spec => repoPath(spec) === path))) {
      throw new Error("restore recipe omits a checkpointed repository; explicit recovery required");
    }
    await this.harnessEnv(); // fail the boot early if harness access is broken
    const gitEnv: Record<string, string> = { ...baseEnv, HOME: config.home, GIT_TERMINAL_PROMPT: "0" };
    const git = (args: string[], cwd?: string) => run(exec, "git", args, { cwd, env: gitEnv, signal, ...user });
    if (payload.gitAuthor) {
      await git(["config", "--global", "user.name", payload.gitAuthor.name]);
      await git(["config", "--global", "user.email", payload.gitAuthor.email]);
    }
    if ((payload.github ?? "proxy") === "proxy") {
      // Global config in the agent's HOME: the agent's git and the runtime's (clone, fetch,
      // checkpoint pushes) both go through the proxy, which adds the token. SSH-style remotes too.
      const key = `url.${proxyUrl}/github.com/.insteadOf`;
      await git(["config", "--global", "--replace-all", key, "https://github.com/"]);
      await git(["config", "--global", "--add", key, "git@github.com:"]);
      await git(["config", "--global", "--add", key, "ssh://git@github.com/"]);
    } else {
      // Legacy: the helper asks the proxy for the token and hands it to git (the agent can read it).
      await git(["config", "--global", "credential.https://github.com.helper", `!DEVBOX_PROXY_URL=${shellQuote(proxyUrl)} ${config.credentialHelper}`]);
      await git(["config", "--global", "credential.https://github.com.useHttpPath", "true"]);
    }
    if (config.user) {
      const { uid, gid } = config.user;
      await run(exec, "install", ["-d", "-o", String(uid), "-g", String(gid), config.workspace], { signal });
    }

    this.enter("clone");
    this.stage = "clone";
    const baked = payload.source === "bake";
    const repos: BootedRepo[] = [];
    for (const spec of payload.repos) {
      const path = repoPath(spec);
      const dir = join(config.workspace, path);
      if (baked) await this.syncBakedRepo(spec, path, dir, gitEnv, signal);
      else for (const step of cloneSteps(spec, dir)) await git(step.args, step.inRepo ? dir : undefined);
      const repo: BootedRepo = { spec, path, dir };
      if (payload.restoreFrom) {
        const branch = wipBranch(payload.restoreFrom);
        const probe = await exec("git", ["ls-remote", "--exit-code", "--heads", "origin", branch], { cwd: dir, env: gitEnv, signal, ...user });
        if (probe.code === 0) {
          await git(["fetch", "--quiet", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`], dir);
          await git(["checkout", "--quiet", "-B", branch, `origin/${branch}`], dir);
          repo.restoredBranch = branch;
        } else if (probe.code === 2 && restoreState?.commits[path]) {
          throw new Error(`required WIP branch missing in ${path}; explicit recovery required`);
        } else if (probe.code !== 2) {
          throw new Error(`git ls-remote failed in ${path} (exit ${probe.code})`);
        }
      }
      repo.baseSha = (await git(["rev-parse", "HEAD"], dir)).stdout.trim();
      if (restoreState?.commits[path] && restoreState.commits[path] !== repo.baseSha) {
        throw new Error(`restored WIP commit mismatch in ${path}; explicit recovery required`);
      }
      repos.push(repo);
    }
    let restoredSessionId: string | undefined;
    let restoredSessionUsage: SessionUsage | undefined;
    if (payload.restoreFrom) {
      const restored = await restoreSession(
        { exec, fs, store: this.deps.store, runDir: config.runDir, user: config.user },
        { restoreFrom: payload.restoreFrom, home: config.home, harness: payload.harness, state: restoreState },
      );
      restoredSessionId = restored.sessionId;
      if (restored.sessionId && restored.sessionUsage) restoredSessionUsage = { sessionId: restored.sessionId, totals: restored.sessionUsage };
    }

    // The repos are in place: from here on a failure leaves something to diagnose in.
    this.result = { processEnv: this.processEnv, gitEnv, repos, restoredSessionId, ...(restoredSessionUsage ? { restoredSessionUsage } : {}) };

    this.enter("services");
    await this.startServices(signal);

    this.enter("start-hook");
    await this.setupAndStart(true, signal);
    await this.readyCheck(signal);
    return this.result;
  }

  private commandLabel(step: { command: string; args: string[] }): string {
    // Quoting or shortening a value can prevent an exact match.
    return commandLine(this.redact(step.command), step.args.map((arg) => this.redact(arg)));
  }

  private hide(values: string[]): void {
    for (const value of values) this.secretValues.add(value);
  }

  /**
   * A failed command's output, redacted before anything keeps only its end: a
   * token cut in two no longer equals its value. auth.json is read again first,
   * for a login that Codex refreshed since the runtime last saw it.
   */
  private async recordable(result: ExecResult): Promise<ExecResult> {
    if (result.code === 0) return result;
    await this.nativeAuth?.read().catch(() => undefined);
    return { ...result, stdout: this.redact(result.stdout), stderr: this.redact(result.stderr) };
  }

  /** Text redacted of every secret value and token this boot knows, for logs and records. */
  redact(text: string): string {
    return redact(text, this.secretValues);
  }

  /**
   * The environment service start commands run with (as root): the hook
   * environment, but a fixed system PATH and root's HOME, so nothing the agent
   * can write (its home, a repo's bin directory, a PATH the recipe adds) can
   * shadow a command root runs, at boot or on a rerun after the agent worked.
   */
  serviceEnv(): Record<string, string> {
    return { ...this.processEnv, PATH: SERVICE_PATH, ...(this.deps.config.user ? { HOME: "/root" } : {}) };
  }

  /** Start the recipe's services as root; every start command checks first, so running ones are left alone. */
  private async startServices(signal?: AbortSignal): Promise<void> {
    const { exec, config } = this.deps;
    this.stage = "services";
    for (const name of this.payload!.services) {
      const def = config.services[name];
      if (!def) throw new Error(`unknown service "${name}" (known: ${Object.keys(config.services).join(", ")})`);
      this.running = `service ${name}: sh -c ${def.start}`;
      await run(exec, "sh", ["-c", def.start], { env: this.serviceEnv(), timeoutMs: def.timeoutMs, signal });
    }
    this.running = undefined;
  }

  /** The setup hook (once per VM, never for a baked image, unless forced by a rerun) and the start hook. */
  private async setupAndStart(withSetup: boolean, signal?: AbortSignal, forceSetup = false): Promise<void> {
    const payload = this.payload!;
    const { fs, config } = this.deps;
    const marker = join(config.stateDir, SETUP_MARKER);
    // Bake images: the bake script already did the one-time work, inside the snapshot.
    const baked = payload.source === "bake";
    if (withSetup && !baked && (payload.setupHook || payload.setupRun) && (forceSetup || !(await fs.exists(marker)))) {
      this.stage = "setup-hook";
      await this.runHook(payload.setupHook, payload.setupRun, signal);
      await fs.writeFile(marker, `${payload.devboxId}\n`, 0o644);
    }
    this.stage = "start-hook";
    await this.runHook(payload.startHook, payload.startRun, signal);
  }

  /**
   * The application readiness check (hooks.ready / hooks.readyRun), retried
   * until it exits 0 or its timeout runs out. No check configured: the app is
   * "unchecked" and nothing runs.
   */
  private async readyCheck(signal?: AbortSignal): Promise<void> {
    const payload = this.payload!;
    const first = this.result!.repos[0]!;
    const script = payload.readyHook && (await this.deps.fs.exists(join(first.dir, payload.readyHook))) ? payload.readyHook : undefined;
    if (!script && !payload.readyRun) {
      this.app = "unchecked";
      return;
    }
    if (this.phase !== "ready-check") this.enter("ready-check");
    this.stage = "ready-check";
    const timeoutS = payload.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
    const deadline = this.now() + timeoutS * 1000;
    const steps: { command: string; args: string[] }[] = [
      ...(script ? [{ command: "bash", args: [join(first.dir, script)] }] : []),
      ...(payload.readyRun ? [{ command: "bash", args: ["-ec", payload.readyRun] }] : []),
    ];
    let attempts = 0;
    for (;;) {
      attempts++;
      let failed: StageError | undefined;
      for (const step of steps) {
        const label = this.commandLabel(step);
        this.running = label;
        const left = Math.max(1_000, deadline - this.now());
        const r = await this.deps.exec(step.command, step.args, { cwd: first.dir, env: this.processEnv, timeoutMs: Math.min(left, READY_ATTEMPT_MAX_MS), signal, ...this.as() });
        if (r.code !== 0) {
          failed = new StageError(label, r);
          break;
        }
      }
      this.running = undefined;
      if (!failed) {
        this.app = "verified";
        return;
      }
      if (this.now() >= deadline) {
        this.app = "failed";
        throw new StageError(failed.command, failed.result, `readiness check did not pass within ${timeoutS}s (${attempts} attempt${attempts === 1 ? "" : "s"}); last: ${failed.message}`);
      }
      await this.sleep(Math.min(READY_RETRY_MS, Math.max(0, deadline - this.now())), signal);
    }
  }

  /**
   * Operator rerun (POST /v1/rerun): the stage and every stage after it, then
   * the readiness check; phase ends ready or failed. "setup" and "start"
   * start the services again first (each start command checks first);
   * "setup" reruns the setup hook even when its marker exists (never for a
   * baked image, whose bake script replaced it). Only after a boot reached
   * the repos. Never throws; the outcome is in rerunStatus (and failure, if it
   * is the first). Each hook keeps its own timeout; no boot budget applies.
   */
  async rerun(stage: RerunStage): Promise<RerunStatus> {
    const status: RerunStatus = { stage, state: "running", startedAt: new Date(this.now()).toISOString() };
    this.rerunStatus = status;
    if (!this.payload || !this.result) {
      status.state = "failed";
      status.finishedAt = status.startedAt;
      return status;
    }
    this.deps.logger.info("rerun started", { stage });
    // Synchronously, so a status read right after POST /v1/rerun already shows the rerun in progress.
    this.enter(stage === "ready" ? "ready-check" : "start-hook");
    try {
      if (stage !== "ready") {
        // Services first (idempotent), so a service that died or never started is part of the repair.
        await this.startServices();
        await this.setupAndStart(stage === "setup", undefined, stage === "setup");
      }
      this.app = undefined;
      await this.readyCheck();
      this.error = undefined;
      this.enter("ready");
      status.state = "succeeded";
      this.deps.logger.info("rerun succeeded", { stage, app: this.app });
    } catch (err) {
      const message = redact((err as Error).message, this.secretValues);
      const failure = this.recordFailure(err);
      if (this.stage === "ready-check") this.app = "failed";
      this.error = `${STAGE_PHASE[this.stage]}: ${message}`;
      this.enter("failed", message);
      status.state = "failed";
      status.failure = failure;
      this.deps.logger.error("rerun failed", { stage, failure });
    }
    status.finishedAt = new Date(this.now()).toISOString();
    return status;
  }

  private warn(message: string): void {
    this.warnings.push(message);
    const current = this.phases.at(-1);
    if (current) (current.warnings ??= []).push(message);
    this.deps.logger.info("boot warning", { warning: message });
  }

  /** A repo baked into the image: fetch the ref and make the tree match it (see baked-sync.ts). */
  private async syncBakedRepo(spec: RepoSpec, path: string, dir: string, gitEnv: Record<string, string>, signal: AbortSignal): Promise<void> {
    await syncBakedRepo(this.deps, { spec, path, dir, url: githubUrl(spec), exec: { env: gitEnv, signal, ...this.as() }, warn: (m) => this.warn(m) });
  }

  /**
   * Run a hook script (relative to the first repo, if it exists), then its
   * inline bash, as the agent user. A non-zero exit is a StageError carrying
   * the command and output for the failure record.
   */
  private async runHook(relPath: string, inline: string | undefined, signal?: AbortSignal, timeoutMs = this.deps.config.hookTimeoutMs): Promise<void> {
    const first = this.result?.repos[0];
    if (!first) return;
    const steps: { command: string; args: string[] }[] = [];
    if (relPath && (await this.deps.fs.exists(join(first.dir, relPath)))) steps.push({ command: "bash", args: [join(first.dir, relPath)] });
    if (inline) steps.push({ command: "bash", args: ["-ec", inline] });
    for (const step of steps) {
      const label = this.commandLabel(step);
      this.running = label;
      const r = await this.deps.exec(step.command, step.args, { cwd: first.dir, env: this.result!.processEnv, timeoutMs, signal, ...this.as() });
      if (r.code !== 0) throw new StageError(label, r);
    }
    this.running = undefined;
  }

  /** Re-run the start hook (on native resume). Never throws; returns the error message if any. */
  async rerunStartHook(timeoutMs: number): Promise<string | undefined> {
    if (!this.payload) return undefined;
    try {
      await this.runHook(this.payload.startHook, this.payload.startRun, undefined, timeoutMs);
      return undefined;
    } catch (err) {
      const message = this.redact((err as Error).message);
      this.deps.logger.error("start hook on resume failed", { error: message });
      return message;
    }
  }
}
