import { join } from "node:path";
import { expandEnv, repoPath, type Recipe } from "@pylot-devboxes/core";
import type { SupervisorConfig } from "./supervisor.js";
import { commandLine, logChunks, outputTail, redact, StageError } from "./diagnosis.js";
import { ExecError, run, type Exec, type ExecResult, type Fs, type Logger } from "./system.js";

/**
 * Bake mode (ADR 0007): runs inside the image build, before `/ready`. Lambda
 * snapshots memory and disk after `/ready` returns 200, so the services
 * started here and the data the bake script writes are in every devbox booted
 * from the image.
 *
 * Steps: secrets (only with `bake.secrets`) → services → script. `/ready`
 * answers 503 while baking, 200 once baked, 500 with the error if a step failed.
 */

export const BAKE_DEVBOX_ID = "bake";

/** Secrets with `env` visibility: the only ones hooks and bake scripts may see. */
export function envSecretNames(recipe: Pick<Recipe, "secrets">): string[] {
  return Object.entries(recipe.secrets).flatMap(([n, v]) => (v === "env" ? [n] : []));
}
export const BAKE_MARKER = "baked.json";
export const DEFAULT_BAKE_BUDGET_MS = 55 * 60 * 1000;

export type BakeState = "baking" | "baked" | "failed";
export type BakeStep = "secrets" | "services" | "script";

export interface BakeStepTiming {
  step: BakeStep;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

/** Where a bake failed: the step, the command, its exit code and a redacted tail of its output. */
export interface BakeFailure {
  step: BakeStep | "recipe";
  command?: string;
  exitCode?: number;
  logTail?: string;
}

/** The `bake` field of GET /v1/status (an extension of RuntimeStatus). */
export interface BakeStatus {
  state: BakeState;
  /** Absent until the recipe has loaded. */
  recipe?: string;
  steps: BakeStepTiming[];
  error?: string;
  /** Set when the bake failed. */
  failure?: BakeFailure;
  /**
   * A redacted tail of the bake script's output, failed or not. The output
   * itself (up to BAKE_OUTPUT_LOG_MAX per command) goes to the build log as
   * "bake output" lines.
   */
  outputTail?: string;
}

export interface BakerDeps {
  exec: Exec;
  fs: Fs;
  logger: Logger;
  config: SupervisorConfig;
  /** Recipe secrets for the bake script; only called when `recipe.bake.secrets` is true. Fetch only `envSecretNames(recipe)`. */
  secrets?: (recipe: Recipe) => Promise<Record<string, string>>;
  /** DEVBOX_HOST_SUFFIX for env expansion, when the build knows it. */
  hostSuffix?: string;
  budgetMs?: number;
  now?: () => number;
}

export class Baker {
  readonly status: BakeStatus = { state: "baking", steps: [] };
  private readonly now: () => number;
  /** Secret values the bake fetched: never in status or logs. */
  private secretValues: string[] = [];
  private running?: string;

  /** `recipe` may be a loader, so a missing or invalid recipe file fails the bake (500 on `/ready`) instead of the process. */
  constructor(
    private readonly recipe: Recipe | (() => Promise<Recipe>),
    private readonly deps: BakerDeps,
  ) {
    this.now = deps.now ?? Date.now;
  }

  /** Never rejects: the outcome is in `status`. */
  async run(): Promise<BakeStatus> {
    const budget = this.deps.budgetMs ?? DEFAULT_BAKE_BUDGET_MS;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error(`bake budget of ${Math.round(budget / 1000)}s exceeded`));
      }, budget);
    });
    try {
      await Promise.race([this.steps(ctrl.signal), timeout]);
      this.finishStep();
      this.status.state = "baked";
      this.deps.logger.info("bake done", { recipe: this.status.recipe });
    } catch (err) {
      const message = redact((err as Error).message, this.secretValues);
      const step = this.status.steps.at(-1)?.step;
      this.finishStep(message);
      this.status.state = "failed";
      this.status.error = step ? `${step}: ${message}` : message;
      const r = err instanceof StageError || err instanceof ExecError ? err.result : undefined;
      const command = err instanceof StageError ? err.command : this.running;
      this.status.failure = {
        step: step ?? "recipe",
        ...(command ? { command } : {}),
        ...(r ? { exitCode: r.code } : {}),
        ...(r && (r.stdout.trim() || r.stderr.trim()) ? { logTail: redact(outputTail(r), this.secretValues) } : {}),
      };
      this.deps.logger.error("bake failed", { error: this.status.error, failure: this.status.failure });
    } finally {
      clearTimeout(timer);
    }
    return this.status;
  }

  /** Write a command's output to the build log (redacted, the last BAKE_OUTPUT_LOG_MAX per stream), so a failure's cause outlives the build. */
  private logOutput(command: string, res: ExecResult): void {
    for (const stream of ["stdout", "stderr"] as const) {
      const text = redact(res[stream], this.secretValues);
      if (!text.trim()) continue;
      const { chunks, truncated } = logChunks(text);
      chunks.forEach((chunk, i) => this.deps.logger.info("bake output", { command, stream, part: i + 1, parts: chunks.length, ...(truncated && i === 0 ? { truncated: true } : {}), text: chunk }));
    }
    this.deps.logger.info("bake command finished", { command, exitCode: res.code });
  }

  private enter(step: BakeStep): void {
    this.finishStep();
    this.status.steps.push({ step, startedAt: new Date(this.now()).toISOString() });
    this.deps.logger.info("bake step", { step });
  }

  private finishStep(error?: string): void {
    const cur = this.status.steps.at(-1);
    if (!cur || cur.finishedAt) return;
    cur.finishedAt = new Date(this.now()).toISOString();
    if (error) cur.error = error;
  }

  private async steps(signal: AbortSignal): Promise<void> {
    const { exec, fs, config } = this.deps;
    let r: Recipe;
    try {
      r = typeof this.recipe === "function" ? await this.recipe() : this.recipe;
    } catch (err) {
      throw new Error(`recipe: ${(err as Error).message}`);
    }
    this.status.recipe = r.name;
    let secrets: Record<string, string> = {};
    // Same view as hooks and the agent: only `env` secrets; proxied ones never reach a script.
    if (r.bake.secrets && envSecretNames(r).length > 0) {
      this.enter("secrets");
      if (!this.deps.secrets) throw new Error("bake.secrets is set but no secret source is configured (DEVBOX_BAKE_SECRET_ID)");
      const names = envSecretNames(r);
      const fetched = await this.deps.secrets(r);
      secrets = Object.fromEntries(Object.entries(fetched).filter(([n]) => names.includes(n)));
      this.secretValues = Object.values(secrets);
    }
    const recipeEnv = expandEnv(r.env, { DEVBOX_ID: BAKE_DEVBOX_ID, ...(this.deps.hostSuffix ? { DEVBOX_HOST_SUFFIX: this.deps.hostSuffix } : {}) });
    const env = { ...config.baseEnv, ...recipeEnv, ...secrets, HOME: config.home };

    this.enter("services");
    for (const name of r.services) {
      const def = config.services[name];
      if (!def) throw new Error(`unknown service "${name}" (known: ${Object.keys(config.services).join(", ")})`);
      this.running = `service ${name}: sh -c ${def.start}`;
      await run(exec, "sh", ["-c", def.start], { env, timeoutMs: def.timeoutMs, signal });
    }
    this.running = undefined;

    if (r.bake.script || r.bake.run) {
      this.enter("script");
      const dir = join(config.workspace, repoPath(r.repos[0]!));
      const outputs: ExecResult[] = [];
      const script = async (args: string[]) => {
        const label = commandLine("bash", args);
        this.running = label;
        const res = await exec("bash", args, { cwd: dir, env, signal, ...(config.user ?? {}) });
        outputs.push(res);
        this.logOutput(label, res);
        this.status.outputTail = redact(outputs.map((o) => outputTail(o)).filter(Boolean).join("\n"), this.secretValues).slice(-4096);
        if (res.code !== 0) throw new StageError(label, res);
        this.running = undefined;
      };
      if (r.bake.script) {
        const path = join(dir, r.bake.script);
        if (!(await fs.exists(path))) throw new Error(`bake script ${r.bake.script} not found in ${dir}`);
        await script([path]);
      }
      if (r.bake.run) await script(["-ec", r.bake.run]);
    }
    await fs.writeFile(join(config.stateDir, BAKE_MARKER), `${JSON.stringify({ recipe: r.name, bakedAt: new Date(this.now()).toISOString() })}\n`, 0o644);
  }
}
