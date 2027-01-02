// The broker package's own GET /v1/version answer: fixtures report the capabilities this tree's broker really serves.
import { versionInfo } from "@pylot-devboxes/broker";
import { PREFIX, operatorFetch, world } from "@pylot-devboxes/broker/test-support/aws-fakes";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  createZip,
  DevboxNotFoundError,
  DevboxProviderError,
  parseRecipe,
  QuotaExceededError,
  readZip,
  TAGS,
  type BootPayload,
  type BuildRef,
  type BuildUse,
  type CreateDevboxConfig,
  type DeleteBuildResult,
  type CreateSessionRequest,
  type DevboxInfo,
  type DevboxProvider,
  type ExecRequest,
  type HarnessEvent,
  type ImageBuildSpec,
  type MemoryHeadroom,
  type MemoryHeadroomInput,
  type PromptRequest,
  type Recipe,
  type RuntimeInfo,
  type RuntimeStatus,
  type TerminateOptions,
  type TerminateResult,
  type Turn,
  type TurnEnd,
} from "@pylot-devboxes/core";
import { Counts } from "./analytics.js";
import { run, UNMANAGED_TAG, type Deps } from "./app.js";
import { BrokerError as BrokerClientError } from "./broker-client.js";
import { LogsError, type FilterLogEventsRequest, type LogEvent, type LogsClient, type LogSource } from "./cloudwatch.js";
import type { LoadedConfig, RegionProfile } from "./config.js";
import { memoryRegionCache } from "./regions.js";
import { sigv4BrokerClient, type BrokerClient } from "./broker-client.js";
import { syncRecipes } from "./ops/secrets.js";
import { fsRecipeStore, type RecipeStore } from "./recipes.js";
import { httpRuntimeClient, RuntimeHttpError, type RuntimeClient, type TurnStreamItem } from "./runtime-client.js";

const NOW = new Date("2026-10-11T12:00:00Z");
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();

const recipeWeb = parseRecipe({
  name: "web",
  repos: [{ repo: "acme/web" }, { repo: "acme/infra", ref: "main", path: "ops" }],
  services: ["postgres"],
  secrets: ["DATABASE_URL", "STRIPE_KEY"],
  harness: { default: "claude", models: { codex: "gpt-5-codex" } },
  git: { author: { name: "Dev Bot", email: "bot@example.com" } },
  maxLifetimeSeconds: 4 * 3600,
});

const ID_A = "aaaaaaaa-1111-4111-8111-111111111111";
const ID_A2 = "aaaabbbb-2222-4222-8222-222222222222";
const ID_B = "bbbbbbbb-3333-4333-8333-333333333333";
const NEW_ID = "cccccccc-4444-4444-8444-444444444444";

function box(id: string, over: Partial<DevboxInfo> = {}): DevboxInfo {
  return {
    devboxId: id,
    providerId: `vm-${id.slice(0, 4)}`,
    recipe: "web",
    harness: "claude",
    harnessAccess: "direct",
    state: "ready",
    createdAt: ago(600),
    tags: { [TAGS.harness]: "claude" },
    ...over,
  };
}

class FakeProvider implements DevboxProvider {
  readonly name = "fake";
  capabilities = { suspendResume: true, explicitStop: true, maxLifetimeSeconds: 8 * 3600, arch: "arm64" as const };
  boxes: DevboxInfo[] = [];
  builds: BuildRef[] = [];
  created: CreateDevboxConfig[] = [];
  calls: string[] = [];
  buildPolls: BuildRef["status"][] = [];

  specs: ImageBuildSpec[] = [];
  async buildImage(spec: ImageBuildSpec): Promise<BuildRef> {
    this.specs.push(spec);
    this.calls.push(`buildImage:${spec.recipe.name}`);
    return { buildId: "b-new", recipe: spec.recipe.name, imageRef: "img", status: "pending", createdAt: NOW.toISOString() };
  }
  async getBuild(id: string): Promise<BuildRef> {
    const status = this.buildPolls.shift() ?? "succeeded";
    const known = this.builds.find((b) => b.buildId === id);
    return { ...(known ?? { buildId: id, recipe: "web", imageRef: "img", createdAt: NOW.toISOString() }), status, ...(status === "failed" ? { error: "boom" } : {}) };
  }
  async listBuilds(recipe?: string) {
    return this.builds.filter((b) => !recipe || b.recipe === recipe);
  }
  /** builds prune: VMs per region read, and the delete answer (KTD13). */
  inUse: BuildUse[] = [];
  deleted: string[] = [];
  deleteResult: (id: string) => Promise<DeleteBuildResult> = async () => ({ deleted: true });
  async buildsInUse() {
    return this.inUse;
  }
  async deleteBuild(id: string) {
    const r = await this.deleteResult(id);
    if (r.deleted) this.deleted.push(id);
    return r;
  }
  /** Errors create() throws, in order, before succeeding. */
  createErrors: Error[] = [];
  memoryHeadroom?: (input: MemoryHeadroomInput) => Promise<MemoryHeadroom>;
  recentlyTerminated?: (withinMs: number) => Promise<boolean>;
  async create(c: CreateDevboxConfig) {
    this.calls.push("create");
    const err = this.createErrors.shift();
    if (err) throw err;
    this.created.push(c);
    const info = box(c.devboxId, { state: "booting", createdAt: NOW.toISOString() });
    this.boxes.push(info);
    return info;
  }
  async get(id: string) {
    return this.boxes.find((b) => b.devboxId === id);
  }
  async list() {
    return this.boxes;
  }
  endpoints: string[] = [];
  async endpoint(id: string) {
    this.endpoints.push(id);
    return { baseUrl: `https://${id}.example`, headers: { "x-proxy": "t" } };
  }
  recorded: [string, RuntimeInfo | null][] = [];
  async recordRuntime(id: string, runtime: RuntimeInfo | null) {
    this.recorded.push([id, runtime]);
    // Replace, never mutate: callers keep the snapshot they already read.
    this.boxes = this.boxes.map((b) => (b.devboxId === id ? { ...b, runtime } : b));
  }
  /** Results terminate() returns in order; when empty it terminates and returns void (an unverifying provider). */
  terminateResults: TerminateResult[] = [];
  terminateOpts: (TerminateOptions | undefined)[] = [];
  async terminate(id: string, opts?: TerminateOptions) {
    this.calls.push(`terminate:${id}`);
    this.terminateOpts.push(opts);
    if (!this.boxes.some((b) => b.devboxId === id)) throw new DevboxNotFoundError(id);
    const scripted = this.terminateResults.shift();
    if (scripted) return scripted;
    this.boxes = this.boxes.map((b) => (b.devboxId === id ? { ...b, state: "terminated" } : b));
  }
  reasons: [string, string][] = [];
  async recordStateReason(id: string, reason: string) {
    this.reasons.push([id, reason]);
  }
  /** Ids recordTerminated was asked to mark (kept out of calls: it never touches the VM). */
  terminatedRecords: string[] = [];
  async recordTerminated(id: string) {
    this.terminatedRecords.push(id);
  }
  async suspend(id: string) {
    this.calls.push(`suspend:${id}`);
  }
  async resume(id: string) {
    this.calls.push(`resume:${id}`);
    this.boxes = this.boxes.map((b) => (b.devboxId === id ? { ...b, state: "ready" } : b));
  }
}

class FakeRuntime implements RuntimeClient {
  /** Every runtime HTTP call, in order. */
  hits: string[] = [];
  persistResult = { at: NOW.toISOString(), ok: true, branches: [] as string[], sessionArchived: true };
  async persist() { this.hits.push("persist"); return this.persistResult; }
  statuses: Partial<RuntimeStatus>[] = [];
  prompts: PromptRequest[] = [];
  /** The id prompt() returns. */
  newTurnId = "t-new";
  renewals = 0;
  async renewAuth() {
    this.hits.push("renewAuth");
    this.renewals++;
    return { turnId: "t-renew", status: "queued" as const };
  }
  execs: ExecRequest[] = [];
  /** Thrown by exec() instead of starting one. */
  execError?: Error;
  async exec(req: ExecRequest) {
    this.hits.push("exec");
    if (this.execError) throw this.execError;
    this.execs.push(req);
    return { turnId: "x-new", status: "running" as const };
  }
  reruns: { stage: string }[] = [];
  /** Thrown by rerun() instead of starting one. */
  rerunError?: Error;
  async rerun(req: { stage: "setup" | "start" | "ready" }) {
    this.hits.push("rerun");
    if (this.rerunError) throw this.rerunError;
    this.reruns.push(req);
    return { stage: req.stage, state: "running" as const, startedAt: NOW.toISOString() };
  }
  aborts: string[] = [];
  /** Thrown by abort() (every attempt) instead of aborting. */
  abortError?: Error;
  /** What a running turn becomes after abort (the runtime answers "running" first); undefined leaves it running. */
  abortOutcome: Turn["status"] | undefined = "aborted";
  abortReason?: string;
  async abort(id: string, reason?: string) {
    if (reason) this.abortReason = reason;
    this.hits.push(`abort:${id}`);
    if (this.abortError) throw this.abortError;
    this.aborts.push(id);
    const t = this.turnList.find((x) => x.id === id);
    if (!t) throw new RuntimeHttpError(404, `/v1/turns/${id}/abort`, '{"error":"turn not found"}');
    if (t.status === "queued") t.status = "aborted";
    else if (t.status === "running") {
      if (this.abortOutcome) t.status = this.abortOutcome;
      return { turnId: id, status: "running" as const };
    }
    return { turnId: id, status: t.status };
  }
  turnList: Turn[] = [];
  streams: Record<string, HarnessEvent[]> = {};
  ends: Record<string, TurnEnd> = {};
  async status(): Promise<RuntimeStatus> {
    this.hits.push("status");
    const s = this.statuses.length > 1 ? this.statuses.shift()! : (this.statuses[0] ?? {});
    return { devboxId: "x", phase: "ready", harness: "claude", busy: false, turns: 0, phases: [], ...s };
  }
  async prompt(req: PromptRequest) {
    this.hits.push("prompt");
    this.prompts.push(req);
    return { turnId: this.newTurnId, status: "queued" as const };
  }
  async turns() {
    this.hits.push("turns");
    return this.turnList.map(({ events, ...t }) => ({ ...t, eventCount: events.length }));
  }
  async turn(id: string) {
    this.hits.push(`turn:${id}`);
    const t = this.turnList.find((x) => x.id === id);
    if (!t) throw new Error("no turn");
    return t;
  }
  /** Credential expiry of the endpoint this client was made for (set by tests that need it). */
  expiresAt?: string;
  /**
   * Per turn, how each successive events() connection behaves, consumed in
   * order: an Error fails the connection; {upTo, then} delivers events below
   * index upTo, then drops or hangs. Unscripted connections behave like the
   * real server: replay after Last-Event-ID, then the end frame.
   */
  connects: Record<string, Array<Error | { upTo: number; then: "drop" | "hang" }>> = {};
  async *events(id: string, opts: { signal?: AbortSignal; lastEventId?: number } = {}): AsyncGenerator<TurnStreamItem> {
    this.hits.push(opts.lastEventId === undefined ? `events:${id}` : `events:${id}@${opts.lastEventId}`);
    const { signal } = opts;
    const hang = () => new Promise<never>((_, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const script = this.connects[id]?.shift();
    if (script instanceof Error) throw script;
    if (signal?.aborted) throw signal.reason;
    const all = this.streams[id] ?? [];
    for (let i = (opts.lastEventId ?? -1) + 1; i < Math.min(script?.upTo ?? all.length, all.length); i++) yield { kind: "event", id: i, event: all[i]! };
    if (script?.then === "drop") throw new TypeError("terminated");
    if (script?.then === "hang") return void (await hang());
    // The server ends a turn once it is terminal; a turn that is still running streams on.
    const done = all.findLast((e) => e.type === "done");
    const stored = this.turnList.find((t) => t.id === id);
    const end: TurnEnd | undefined = this.ends[id]
      ?? (done?.type === "done" ? { turnId: id, status: done.exitCode === 0 ? "done" : "failed" } : undefined)
      ?? (stored && !["queued", "running"].includes(stored.status) ? { turnId: id, status: stored.status, ...(stored.error ? { error: stored.error } : {}) } : undefined);
    if (end) yield { kind: "end", end };
    else await hang();
  }
}

function turn(id: string, over: Partial<Turn> = {}): Turn {
  return { id, prompt: "do it", status: "done", createdAt: ago(100), events: [], ...over };
}

/**
 * `unsynced`: no recipe declaration is registered yet (otherwise the recipes are synced before the first build).
 * `realSessions`: sessions are minted by the real operator broker, which enforces the registered declaration.
 */
function setup(over: { config?: Partial<LoadedConfig["config"]>; unsynced?: boolean; realSessions?: boolean } = {}) {
  const provider = new FakeProvider();
  const runtime = new FakeRuntime();
  const sessions: CreateSessionRequest[] = [];
  const recipes: Record<string, Recipe> = { web: recipeWeb };
  const files: Record<string, string> = {};
  const fetched: string[] = [];
  const sourceDirsSeen: Record<string, string>[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sleeps: number[] = [];
  const store: RecipeStore = {
    async load(n) {
      const r = recipes[n];
      if (!r) throw new Error(`recipe file not found: ${n}`);
      return r;
    },
    async loadFile(f) {
      return this.load(f);
    },
    async list() {
      return Object.values(recipes).map((r) => ({ file: `/r/${r.name}.yaml`, recipe: r }));
    },
    async snapshot() {
      return Object.values(recipes);
    },
    async readRelative(n, rel) {
      const f = files[`${n}:${rel}`];
      if (f === undefined) throw new Error(`file not found: ${rel}`);
      return f;
    },
  };
  let now = NOW.getTime();
  // The operator broker, real, over faked Secrets Manager and S3.
  const w = world();
  w.asm.seed(PREFIX + "web", { DATABASE_URL: "synthetic-db", STRIPE_KEY: "synthetic-stripe" });
  const operator = sigv4BrokerClient({ url: "https://operator.lambda-url.us-east-1.on.aws", credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch: operatorFetch(w.operator) });
  let synced: Promise<unknown> | undefined = over.unsynced ? Promise.resolve() : undefined;
  const registered = () => (synced ??= syncRecipes(operator, store, {}));
  const deps: Deps = {
    config: {
      config: { provider: "microsandbox", recipesDir: "/r", brokerDevboxUrl: "https://broker.example", bucket: "my-bucket", ...over.config },
      sources: {} as LoadedConfig["sources"],
      file: "/home/u/.config/pylot-devboxes/config.yaml",
      fileFound: false,
    },
    provider: async () => provider,
    broker: {
      version: async () => ({ kind: "ok", info: versionInfo() }),
      async createSession(req) {
        sessions.push(req);
        if (over.realSessions) return operator.createSession(req);
        return { sessionToken: "fake-session-token", llmToken: "fake-llm-token", expiresAt: NOW.toISOString() };
      },
      declarations: () => operator.declarations(),
      syncDeclarations: (req) => operator.syncDeclarations(req),
      listWorkloadSecrets: (req) => operator.listWorkloadSecrets(req),
      setWorkloadSecret: (req) => operator.setWorkloadSecret(req),
      async prepareBuild(req) {
        await registered();
        return operator.prepareBuild(req);
      },
    },
    bundler: { bundle: async () => new Uint8Array([1, 2, 3]) },
    resolveSha: async (spec) => (spec.repo === "acme/web" ? "a".repeat(40) : undefined),
    runtimeClient: () => runtime,
    sourceFetcher: (dirs) => {
      sourceDirsSeen.push(dirs);
      return {
        async fetch(spec, sha) {
          fetched.push(`${spec.repo}@${sha}`);
          if (spec.clone?.sparse) return createZip(["README", "apps/web/a.ts", "apps/api/b.ts", "archive/x.tar.gz"].map((path) => ({ path, data: path })));
          return new TextEncoder().encode(`zip:${spec.repo}@${sha}`);
        },
        async resolve(spec) {
          return dirs[spec.repo] ? "d".repeat(40) : undefined;
        },
      };
    },
    recipes: store,
    clock: {
      now: () => new Date(now),
      sleep: async (ms, signal) => {
        // The turn stream's 45 s idle watchdog never fires on this clock; tests for it use a manual clock.
        if (ms === 45_000 && signal) return new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        sleeps.push(ms);
        now += ms;
      },
    },
    out: { write: (s) => void stdout.push(s), error: (s) => void stderr.push(s), color: false },
    newId: () => NEW_ID,
  };
  return {
    w,
    operator,
    provider,
    runtime,
    sessions,
    recipes,
    files,
    fetched,
    sourceDirsSeen,
    sleeps,
    deps,
    stdout: () => stdout.join(""),
    stderr: () => stderr.join(""),
    run: (...args: string[]) => run(deps, args),
  };
}

const succeeded = (id: string, createdAt: string): BuildRef => ({ buildId: id, recipe: "web", imageRef: `img-${id}`, status: "succeeded", createdAt });

describe("push and pull", () => {
  it.each(["push", "pull"])("%s refuses anything but a local workspace before reaching a runtime", async (verb) => {
    const t = setup();
    const id = "12345678-1234-4321-8123-123456789abc";
    t.provider.boxes = [box(id)];
    expect(await t.run("devbox", verb, id, "package.json", "copy")).toBe(2);
    Object.assign(t.provider, { name: "microsandbox" });
    expect(await t.run("devbox", verb, id, "package.json", "copy")).toBe(2);
    expect(t.stderr().match(new RegExp(`${verb} requires a local workspace`, "g"))).toHaveLength(2);
    expect(t.runtime.hits).toEqual([]);
  });
});

describe("up", () => {
  it("AWS never takes the local workspace path and still needs a broker", async () => {
    const t = setup({ config: { provider: "lambda-microvm", brokerDevboxUrl: undefined } });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "up", "local-workspace")).toBe(1);
    expect(t.stderr()).toContain("recipe file not found: local-workspace");
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stderr()).toContain("brokerDevboxUrl is not configured");
    expect([t.provider.specs, t.sessions, t.provider.created]).toEqual([[], [], []]);
  });

  it("refuses a stale same-name recipe before building or booting", async ({ onTestFinished }) => {
    const configured = await mkdtemp(join(tmpdir(), "pylot-configured-"));
    onTestFinished(() => rm(configured, { recursive: true, force: true }));
    const external = await mkdtemp(join(tmpdir(), "pylot-external-"));
    onTestFinished(() => rm(external, { recursive: true, force: true }));
    const externalFile = join(external, "web.yaml");
    const recipeAt = (ref: string) => `name: web\nrepos:\n  - repo: acme/web\n    ref: ${ref}\n`;
    await writeFile(join(configured, "web.yml"), recipeAt("develop"));
    await writeFile(externalFile, recipeAt("release/old"));
    const t = setup();
    t.deps.recipes = fsRecipeStore(configured);
    t.provider.builds = [succeeded("b1", ago(100))];

    expect(await t.run("devbox", "build", externalFile)).toBe(1);
    const buildErrors = t.stderr();
    expect(buildErrors).toContain("specify different repository checkouts");
    expect(await t.run("devbox", "up", externalFile)).toBe(1);
    expect(t.stderr().slice(buildErrors.length)).toContain("specify different repository checkouts");
    expect(t.provider.specs).toHaveLength(0);
    expect(t.sessions).toHaveLength(0);
    expect(t.provider.created).toHaveLength(0);

    expect(await t.run("devbox", "up", "web")).toBe(0);
    const payload = JSON.parse(t.provider.created[0]!.bootPayload) as BootPayload;
    expect(payload.repos).toEqual([{ repo: "acme/web", ref: "develop" }]);
    await writeFile(externalFile, recipeAt("develop"));
    expect(await t.run("devbox", "up", externalFile)).toBe(0);
  });

  it("mints a session and creates the devbox with the right boot payload", async () => {
    const t = setup();
    t.provider.builds = [
      succeeded("b-old", ago(9000)),
      succeeded("b-latest", ago(100)),
      { ...succeeded("b-failed", ago(10)), status: "failed" },
    ];
    expect(await t.run("devbox", "up", "web", "--harness", "codex")).toBe(0);
    expect(t.stdout()).toBe(`${NEW_ID}\n`);

    expect(t.sessions).toEqual([
      {
        devboxId: NEW_ID,
        recipe: "web",
        repos: ["acme/web", "acme/infra"],
        harness: "codex",
        harnessAccess: "direct",
        secrets: ["DATABASE_URL", "STRIPE_KEY"],
        // The recipe's credential declaration, which the broker checks against the registered one.
        declaration: { secrets: { DATABASE_URL: "env", STRIPE_KEY: "env" }, bakeSecrets: false },
        ttlSeconds: 4 * 3600,
        // What the operator authorised, signed by the broker into the session: nothing beyond metadata by default.
        capture: { context: false, debug: false },
      },
    ]);
    const c = t.provider.created[0]!;
    expect(c.imageRef).toBe("img-b-latest");
    expect(c.harness).toBe("codex");
    expect(c.model).toBe("gpt-5-codex");
    expect(c.maxLifetimeSeconds).toBe(4 * 3600);
    expect(c.idleSuspendSeconds).toBe(900);
    expect(c.tags).toMatchObject({ [TAGS.recipe]: "web", [TAGS.harness]: "codex", [TAGS.devboxId]: NEW_ID });
    const payload = JSON.parse(c.bootPayload) as BootPayload;
    expect(payload).toEqual({
      devboxId: NEW_ID,
      recipe: "web",
      harness: "codex",
      model: "gpt-5-codex",
      repos: recipeWeb.repos,
      gitAuthor: { name: "Dev Bot", email: "bot@example.com" },
      services: ["postgres"],
      setupHook: ".devbox/setup.sh",
      startHook: ".devbox/start.sh",
      readyHook: ".devbox/ready.sh",
      readyTimeoutSeconds: 120,
      build: { buildId: "b-latest", imageRef: "img-b-latest" },
      brokerUrl: "https://broker.example",
      sessionToken: "fake-session-token",
      runtimeControlToken: expect.stringMatching(/^[a-f0-9]{64}$/),
      llmToken: "fake-llm-token",
      secrets: { DATABASE_URL: "env", STRIPE_KEY: "env" },
      github: "proxy",
      harnessAccess: "direct",
      codexBackend: "chatgpt",
      source: "clone",
      // Ordinary metadata capture is off by default; private context and debug are not requested.
      capture: { v: 1, metadata: false, context: false, namespace: "pylot-devboxes" },
    });
    expect(c.tags![TAGS.model]).toBe("gpt-5-codex");
    expect(JSON.stringify(c.tags)).not.toContain(payload.runtimeControlToken);
    expect(t.stdout() + t.stderr()).not.toContain(payload.runtimeControlToken);
  });

  it("up against a broker without version reporting stops before any session or boot: it predates the workload secret prefix", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    (t.deps.broker as BrokerClient).version = async () => ({ kind: "legacy" });
    expect(await t.run("devbox", "up", "web")).not.toBe(0);
    expect(t.sessions).toHaveLength(0);
    expect(t.provider.created).toHaveLength(0);
    expect(t.stderr()).toMatch(/the broker does not report its version, so it predates the workload secret prefix this CLI needs: redeploy the stack.*cdk deploy/);
  });

  it("up refuses an unreadable broker version before any session: a transient probe failure cannot fall through to a pre-boundary broker", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    // Session creation would succeed, as an old API 1 broker accepts clientApi 2 and serves legacy recipe secrets.
    (t.deps.broker as BrokerClient).version = async () => ({ kind: "error", status: 503, message: "HTTP 503" });
    expect(await t.run("devbox", "up", "web")).not.toBe(0);
    expect([t.sessions, t.provider.created]).toEqual([[], []]);
    expect(t.stderr()).toMatch(/could not verify the broker's capabilities \(HTTP 503\).*retry/);
  });

  it("up refuses a broker client that cannot report the broker's version", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    delete (t.deps.broker as Partial<BrokerClient>).version;
    expect(await t.run("devbox", "up", "web")).not.toBe(0);
    expect([t.sessions, t.provider.created]).toEqual([[], []]);
    expect(t.stderr()).toMatch(/cannot report the broker's version/);
  });

  it("up stops before any session or boot when the broker lacks a feature this CLI needs (issue 9)", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    (t.deps.broker as BrokerClient).version = async () => ({ kind: "ok", info: { apiVersion: 1, features: ["version"], minClientApi: 1 } });
    expect(await t.run("devbox", "up", "web")).not.toBe(0);
    expect(t.sessions).toHaveLength(0);
    expect(t.provider.created).toHaveLength(0);
    expect(t.stderr()).toMatch(/broker is older than this CLI \(broker API 1, this CLI needs 3; missing native-direct, workload-secrets, workload-secret-declarations\): redeploy the stack.*cdk deploy/);
  });

  it("up stops before any session or boot when the broker lacks the workload secret boundary", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    (t.deps.broker as BrokerClient).version = async () => ({ kind: "ok", info: { apiVersion: 1, features: ["version", "native-direct", "telemetry-context"], minClientApi: 1 } });
    expect(await t.run("devbox", "up", "web")).not.toBe(0);
    expect([t.sessions, t.provider.created]).toEqual([[], []]);
    expect(t.stderr()).toMatch(/broker is older than this CLI \(broker API 1, this CLI needs 3; missing workload-secrets, workload-secret-declarations\): redeploy the stack/);
  });

  it("up: a compatible broker's 400 is passed through unchanged (issue 9)", async () => {
    for (const [probe, hinted] of [[{ kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct", "workload-secrets", "workload-secret-declarations"], minClientApi: 1 } }, false]] as const) {
      const t = setup();
      t.provider.builds = [succeeded("b1", ago(100))];
      const broker = t.deps.broker as BrokerClient;
      broker.version = async () => probe;
      broker.createSession = async () => {
        throw new BrokerClientError(400, 'broker POST /v1/sessions: HTTP 400: {"error":{"code":"bad_request","message":"ttlSeconds must be an integer"}}', "bad_request");
      };
      expect(await t.run("devbox", "up", "web")).not.toBe(0);
      expect(t.stderr()).toContain("HTTP 400");
      expect(/predates version reporting.*cdk deploy/.test(t.stderr())).toBe(hinted);
      expect(t.provider.created).toHaveLength(0);
    }
  });

  it("up --harness codex on a Claude-only build exits 2 before any quota read, broker session or boot (KTD12)", async () => {
    const t = setup();
    t.provider.builds = [{ ...succeeded("web@5", ago(10)), harnesses: ["claude"] }];
    let headroomReads = 0;
    t.provider.memoryHeadroom = async () => (headroomReads++, { ok: true, usedMiB: 0, needMiB: 4096, limitMiB: 8192, limitSource: "config" as const, consumers: [], notes: [] });
    expect(await t.run("devbox", "up", "web", "--harness", "codex")).toBe(2);
    expect(t.stderr()).toContain("build web@5 installs [claude], not codex; add codex to harness.install in recipe web and rebuild");
    expect(t.sessions).toEqual([]);
    expect(t.provider.calls).not.toContain("create");
    expect(headroomReads).toBe(0);
    expect(t.stdout()).toBe("");
  });

  it("a build without the harness marker (legacy) allows either harness", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b-legacy", ago(10))];
    expect(await t.run("devbox", "up", "web", "--harness", "codex")).toBe(0);
    expect(t.provider.created[0]!.harness).toBe("codex");
  });

  it("skips metadata capture by default; context and debug capture only when the operator chose them", async () => {
    const boot = async (config: Record<string, unknown>, ...flags: string[]) => {
      const t = setup({ config });
      t.provider.builds = [succeeded("b1", ago(10))];
      expect(await t.run("devbox", "up", "web", ...flags)).toBe(0);
      return JSON.parse(t.provider.created[0]!.bootPayload) as BootPayload;
    };
    const def = await boot({});
    expect(def.capture).toEqual({ v: 1, metadata: false, context: false, namespace: "pylot-devboxes" });
    expect(def).not.toHaveProperty("telemetry");
    expect(await boot({ telemetry: true })).toMatchObject({ telemetry: true, capture: { metadata: true, context: false } });
    const off = await boot({ telemetry: false });
    expect(off.capture).toEqual({ v: 1, metadata: false, context: false, namespace: "pylot-devboxes" });
    expect(off).not.toHaveProperty("telemetry");
    expect((await boot({ telemetry: true, captureContext: true })).capture).toEqual({ v: 1, metadata: true, context: true, namespace: "pylot-devboxes" });
    const debug = await boot({ telemetry: true }, "--capture-debug", "Bash,Read", "--capture-debug-hours", "2");
    expect(debug.capture).toMatchObject({ context: false, debug: { tools: ["Bash", "Read"], until: expect.any(String) } });
    // Neither setting is analytics: the boot payload has no analytics field at all.
    expect(JSON.stringify(debug)).not.toMatch(/analytics/i);
  });

  it("the session request carries exactly the authorised capture: context and debug grants the broker will enforce", async () => {
    const mint = async (config: Record<string, unknown>, ...flags: string[]) => {
      const t = setup({ config });
      t.provider.builds = [succeeded("b1", ago(10))];
      expect(await t.run("devbox", "up", "web", ...flags)).toBe(0);
      return t.sessions[0]!.capture as { context: boolean; debug: boolean; debugUntil?: number; debugTools?: string[] };
    };
    expect(await mint({ telemetry: true, captureContext: true })).toEqual({ context: true, debug: false });
    expect(await mint({ telemetry: false, captureContext: true })).toEqual({ context: false, debug: false });
    const d = await mint({ telemetry: true }, "--capture-debug", "Bash", "--capture-debug-hours", "2");
    expect(d).toMatchObject({ context: false, debug: true, debugTools: ["Bash"] });
    expect(d.debugUntil).toBe(Math.floor(NOW.getTime() / 1000) + 2 * 3600);
  });

  it("warns when metadata is enabled but the image's runtime predates capture settings (it writes the older traces)", async () => {
    const t = setup({ config: { telemetry: true } });
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ runtime: { version: "2.6.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace"] } }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.stderr()).toMatch(/predates capture settings.*older traces/);
  });

  it("warns when context capture is on and the deployed broker does not serve the context route", async () => {
    const t = setup({ config: { telemetry: true, captureContext: true } });
    t.provider.builds = [succeeded("b1", ago(10))];
    (t.deps.broker as BrokerClient).version = async () => ({ kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct", "workload-secrets", "workload-secret-declarations"], minClientApi: 1 } });
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(t.stderr()).toMatch(/context capture is on, but the deployed broker does not serve it.*cdk deploy/);
    const current = setup({ config: { telemetry: true, captureContext: true } });
    current.provider.builds = [succeeded("b1", ago(10))];
    (current.deps.broker as BrokerClient).version = async () => ({ kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct", "telemetry-context", "workload-secrets", "workload-secret-declarations"], minClientApi: 1 } });
    expect(await current.run("devbox", "up", "web")).toBe(0);
    expect(current.stderr()).not.toMatch(/does not serve it/);
  });

  it("a bad debug request is refused before a session is minted", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    expect(await t.run("devbox", "up", "web", "--capture-debug", "Bash")).toBe(2);
    expect(await t.run("devbox", "up", "web", "--capture-debug", "Bash", "--capture-debug-hours", "99")).toBe(2);
    expect(await t.run("devbox", "up", "web", "--capture-debug", "Bash", "--capture-debug-hours", "2")).toBe(2);
    expect(t.stderr()).toContain("config set telemetry true");
    expect(t.sessions).toEqual([]);
  });

  it("warns when telemetry is on but the image's runtime predates agent traces", async () => {
    const old = setup({ config: { telemetry: true } });
    old.provider.builds = [succeeded("b1", ago(10))];
    old.runtime.statuses = [{ runtime: { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] } }];
    expect(await old.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(old.stderr()).toMatch(/predates agent traces; rebuild the image/);
    const cur = setup({ config: { telemetry: true } });
    cur.provider.builds = [succeeded("b1", ago(10))];
    cur.runtime.statuses = [{ runtime: { version: "2.6.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace"] } }];
    expect(await cur.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(cur.stderr()).not.toMatch(/predates agent traces/);
    // Context capture was requested but the runtime only writes the older traces: say that no context will be captured.
    const ctx = setup({ config: { telemetry: true, captureContext: true } });
    ctx.provider.builds = [succeeded("b1", ago(10))];
    ctx.runtime.statuses = [{ runtime: { version: "2.6.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace"] } }];
    expect(await ctx.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(ctx.stderr()).toMatch(/predates capture settings, so no private context will be captured/);
    const capable = setup({ config: { telemetry: true, captureContext: true } });
    capable.provider.builds = [succeeded("b1", ago(10))];
    capable.runtime.statuses = [{ runtime: { version: "2.7.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace", "telemetry.capture"] } }];
    expect(await capable.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(capable.stderr()).not.toMatch(/predates/);
    const off = setup({ config: { telemetry: false } });
    off.provider.builds = [succeeded("b1", ago(10))];
    off.runtime.statuses = [{ runtime: { version: "2.1.0", capabilities: ["status.runtime"] } }];
    expect(await off.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(off.stderr()).not.toMatch(/predates agent traces/);
  });

  it("claims proxied secrets by name; their visibility (never a value) and github mode ride in the boot payload", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const stripe = { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_API_BASE" } };
    t.recipes.web = parseRecipe({ ...recipeWeb, secrets: { DATABASE_URL: "env", STRIPE_KEY: stripe }, github: "helper" });
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(t.sessions[0]!.secrets).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
    const payload = JSON.parse(t.provider.created[0]!.bootPayload) as BootPayload;
    expect(payload.secrets).toEqual({ DATABASE_URL: "env", STRIPE_KEY: stripe });
    expect(payload.github).toBe("helper");
    expect(payload.llmToken).toBe("fake-llm-token");
  });

  it("--direct asks for direct harness access", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    expect(await t.run("devbox", "up", "web", "--direct")).toBe(0);
    expect(JSON.parse(t.provider.created[0]!.bootPayload).harnessAccess).toBe("direct");
  });

  it("caps ttl at the provider's lifetime and honours --model and --build prefix", async () => {
    const t = setup();
    t.provider.capabilities.maxLifetimeSeconds = 3600;
    t.provider.builds = [succeeded("b-123456", ago(500)), succeeded("b-999", ago(10))];
    expect(await t.run("devbox", "up", "web", "--model", "opus", "--build", "b-12")).toBe(0);
    expect(t.sessions[0]!.ttlSeconds).toBe(3600);
    expect(t.sessions[0]!.harness).toBe("claude");
    const c = t.provider.created[0]!;
    expect(c.imageRef).toBe("img-b-123456");
    expect(JSON.parse(c.bootPayload).model).toBe("opus");
  });

  it("fails clearly without a succeeded build", async () => {
    const t = setup();
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stderr()).toContain("no succeeded build");
    expect(t.sessions).toHaveLength(0);
  });

  it("--wait polls runtime status until ready", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "waiting" }, { phase: "clone" }, { phase: "services" }, { phase: "ready" }];
    expect(await t.run("devboxes", "up", "web", "--wait")).toBe(0);
    expect(t.stderr()).toContain(": booting\n");
    expect(t.stderr()).not.toContain("waiting");
    expect(t.stderr()).toContain("clone");
    expect(t.stderr()).toContain("ready");
  });

  it("--wait exits 1 when boot fails", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed", error: "clone failed" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.stderr()).toContain("clone failed");
  });

  it("--wait terminates a box that failed to boot, verified as down verifies, and keeps exit 1 (#46)", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed", error: "credentials failed" }];
    t.provider.terminateResults = [{ verified: true, state: "terminated" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.provider.calls).toEqual(["create", `terminate:${NEW_ID}`]);
    expect(t.provider.terminateOpts).toEqual([{ waitMs: 40_000 }]);
    expect(t.stderr()).toContain(`boot failed; terminated devbox ${NEW_ID.slice(0, 8)}`);
    expect(t.stderr()).toContain(`pylot devbox logs ${NEW_ID}`);
    expect(t.stdout()).toBe(`${NEW_ID}\n`);
  });

  it("--wait terminates a box the provider reports failed (exit 3 stays)", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === c.devboxId ? { ...b, state: "failed" } : b));
      return info;
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(3);
    expect(t.provider.calls).toContain(`terminate:${NEW_ID}`);
    expect(t.stderr()).toContain("boot failed; terminated devbox");
  });

  it("--wait reports an unverified cleanup with the down command, exit 1", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed" }];
    t.provider.terminateResults = [{ verified: false, state: "terminating" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.stderr()).toContain(`termination of ${NEW_ID.slice(0, 8)} requested, not verified (last terminating); rerun pylot devbox down ${NEW_ID}`);
  });

  it("--wait reports a cleanup that throws with the down command, exit 1", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed" }];
    t.provider.terminate = async () => {
      throw new DevboxProviderError("throttled", "transient");
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.stderr()).toContain(`could not terminate ${NEW_ID.slice(0, 8)}: throttled. Terminate it: pylot devbox down ${NEW_ID}`);
  });

  it("--wait --keep-failed keeps the failed box and prints its down command and hourly cost", async () => {
    const t = setup({ config: { provider: "lambda-microvm" } });
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed", error: "clone failed" }];
    expect(await t.run("devbox", "up", "web", "--wait", "--keep-failed")).toBe(1);
    expect(t.provider.calls).toEqual(["create"]);
    expect(t.stderr()).toMatch(new RegExp(`--keep-failed; devbox ${NEW_ID.slice(0, 8)} was left running \\(~\\$[0-9.]+/h at baseline, us-east-1 list price, est\\.\\)\\. Terminate it: pylot devbox down ${NEW_ID}`));
  });

  it("--wait keeps a box that only ran out of time to become ready, with the down command", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "clone" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.provider.calls).toEqual(["create"]);
    expect(t.stderr()).toContain("timed out waiting");
    expect(t.stderr()).toContain(`it did not report ready in time; devbox ${NEW_ID.slice(0, 8)} was left running. Terminate it: pylot devbox down ${NEW_ID}`);
  });

  it("--wait leaves a box already terminated alone", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === c.devboxId ? { ...b, state: "terminated" } : b));
      return info;
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(3);
    expect(t.provider.calls).toEqual(["create"]);
    expect(t.stderr()).not.toContain("pylot devbox down");
  });

  it("--keep-failed without --wait is a usage error before any boot; up without --wait never terminates", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    expect(await t.run("devbox", "up", "web", "--keep-failed")).toBe(2);
    expect(t.provider.calls).toEqual([]);
    t.runtime.statuses = [{ phase: "failed" }];
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(t.provider.calls).toEqual(["create"]);
  });
});

describe("id prefixes", () => {
  it("persists an exact UUID despite an account-wide listing throttle, with one mutation", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    let lists = 0, persists = 0;
    const ids: string[] = [];
    t.provider.list = async () => { lists++; throw new DevboxProviderError("account inventory throttled", "transient"); };
    t.provider.get = async (id) => { ids.push(id); return box(ID_A); };
    t.runtime.persist = async () => { persists++; return t.runtime.persistResult; };
    expect(await t.run("devbox", "persist", ID_A.toUpperCase(), "--json")).toBe(0);
    expect(ids).toEqual([ID_A]);
    expect(lists).toBe(0);
    expect(persists).toBe(1);
    expect(t.runtime.prompts).toHaveLength(0);
    expect(t.provider.created).toHaveLength(0);
  });

  it("retries only transient exact-ID reads with bounded backoff before one persist", async () => {
    const t = setup();
    let gets = 0, persists = 0;
    t.provider.list = async () => { throw new Error("must not list for an exact UUID"); };
    t.provider.get = async () => { if (++gets < 3) throw new DevboxProviderError("read throttled", "transient"); return box(ID_A); };
    t.runtime.persist = async () => { persists++; return t.runtime.persistResult; };
    expect(await t.run("devbox", "persist", ID_A)).toBe(0);
    expect(gets).toBe(3);
    expect(t.sleeps).toEqual([250, 500]);
    expect(persists).toBe(1);
    expect(t.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
  });

  it.each(["persist", "prompt", "resume"])("exhausted exact-ID reads stop before %s mutation", async (command) => {
    const t = setup();
    let gets = 0, persists = 0;
    t.provider.get = async () => { gets++; throw new DevboxProviderError("target read throttled", "transient"); };
    t.runtime.persist = async () => { persists++; return t.runtime.persistResult; };
    expect(await t.run("devbox", command, ID_A, ...(command === "prompt" ? ["do work"] : []))).toBe(1);
    expect(gets).toBe(3);
    expect(t.sleeps).toEqual([250, 500]);
    expect(persists).toBe(0);
    expect(t.runtime.prompts).toHaveLength(0);
    expect(t.provider.created).toHaveLength(0);
    expect(t.sessions).toHaveLength(0);
    if (command === "persist") expect(t.stderr()).toContain('PYLOT_PRE_MUTATION_READ_FAILURE {"operation":"persist","stage":"resolve-devbox","code":"transient-read-exhausted"}');
    else expect(t.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
  });

  it("does not retry permanent reads, unknown errors, or failed persist mutations", async () => {
    for (const failure of [new DevboxProviderError("forbidden", "permanent"), new Error("unknown")]) {
      const t = setup(); let gets = 0;
      t.provider.get = async () => { gets++; throw failure; };
      expect(await t.run("devbox", "persist", ID_A)).toBe(1);
      expect(gets).toBe(1); expect(t.sleeps).toEqual([]);
      expect(t.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
    }
    const t = setup(); t.provider.boxes = [box(ID_A)]; let persists = 0;
    t.runtime.persist = async () => { persists++; throw new DevboxProviderError("unknown checkpoint outcome", "transient"); };
    expect(await t.run("devbox", "persist", ID_A)).toBe(1);
    expect(persists).toBe(1); expect(t.sleeps).toEqual([]);
    expect(t.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
  });

  it("keeps unknown full-ID allowUnknown and listed native-ID contracts", async () => {
    const t = setup(); let lists = 0;
    t.provider.list = async () => { lists++; return t.provider.boxes; };
    expect(await t.run("devbox", "persist", ID_B.toUpperCase())).toBe(1);
    expect(t.stderr()).toContain("no devbox matches");
    expect(await t.run("devbox", "down", ID_B.toUpperCase())).toBe(0);
    expect(lists).toBe(0);
    const native = "microvm-orphan1";
    t.provider.boxes = [box(native, { providerId: native, tags: { "pylot-devboxes:unmanaged": "true" } })];
    expect(await t.run("devbox", "down", native)).toBe(0);
    expect(lists).toBe(1);
    expect(t.provider.calls).toEqual([`terminate:${native}`]);
  });

  it("does not emit a resolution marker or replay calls for prefix-list or endpoint failures", async () => {
    const listed = setup(); let lists = 0;
    listed.provider.list = async () => { lists++; throw new DevboxProviderError("inventory throttled", "transient"); };
    expect(await listed.run("devbox", "persist", "aaaa")).toBe(1);
    expect(lists).toBe(1); expect(listed.sleeps).toEqual([]);
    expect(listed.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
    const targeted = setup(); targeted.provider.boxes = [box(ID_A)]; let endpoints = 0, persists = 0;
    targeted.provider.endpoint = async () => { endpoints++; throw new DevboxProviderError("endpoint read failed", "transient"); };
    targeted.runtime.persist = async () => { persists++; return targeted.runtime.persistResult; };
    expect(await targeted.run("devbox", "persist", ID_A)).toBe(1);
    expect(endpoints).toBe(1); expect(persists).toBe(0); expect(targeted.sleeps).toEqual([]);
    expect(targeted.stderr()).not.toContain("PYLOT_PRE_MUTATION_READ_FAILURE");
  });

  it("resolves unique prefixes and rejects ambiguous ones", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A), box(ID_A2), box(ID_B)];
    expect(await t.run("devbox", "down", "bbb")).toBe(0);
    expect(t.provider.calls).toContain(`terminate:${ID_B}`);
    expect(await t.run("devbox", "down", "aaaa")).toBe(1);
    expect(t.stderr()).toContain("ambiguous");
    expect(await t.run("devbox", "suspend", "aaaaaaaa")).toBe(0);
    expect(t.provider.calls).toContain(`suspend:${ID_A}`);
  });

  it("down is idempotent for unknown full ids", async () => {
    const t = setup();
    expect(await t.run("devbox", "down", ID_B)).toBe(0);
    expect(t.stderr()).toContain("already gone");
    expect(t.provider.calls).toEqual([]);
  });

  it("down whose lookup fails exits non-zero loudly, never 'already gone', and terminates nothing (issue 8)", async () => {
    // A full id whose targeted read stays throttled: exit 4 after the bounded retries.
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.provider.get = async () => { throw new DevboxProviderError("ThrottlingException: Rate exceeded", "transient"); };
    expect(await t.run("devbox", "down", ID_A)).toBe(4);
    expect(t.stderr()).not.toContain("already gone");
    expect(t.stderr()).toContain(`could not look up devbox ${ID_A}`);
    expect(t.stderr()).toContain("may still be running");
    expect(t.stderr()).toContain(`pylot devbox down ${ID_A}`);
    expect(t.provider.calls).not.toContain(`terminate:${ID_A}`);
    // A prefix whose listing is throttled: exit 4 too.
    const p = setup();
    p.provider.boxes = [box(ID_A)];
    p.provider.list = async () => { throw new DevboxProviderError("ThrottlingException: Rate exceeded", "transient"); };
    expect(await p.run("devbox", "down", ID_A.slice(0, 8))).toBe(4);
    expect(p.stderr()).toContain("may still be running");
    expect(p.provider.calls).not.toContain(`terminate:${ID_A}`);
    // A permanent failure (denied): exit 1, same message.
    const d = setup();
    d.provider.get = async () => { throw new DevboxProviderError("AccessDeniedException: not authorized", "permanent"); };
    expect(await d.run("devbox", "down", ID_A)).toBe(1);
    expect(d.stderr()).toContain("could not look up devbox");
    expect(d.stderr()).not.toContain("already gone");
  });

  it("down on a box already terminated (a rerun after an unverified down) marks it terminated in metadata, exit 0", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "terminated", stateReason: "Success." })];
    expect(await t.run("devbox", "down", ID_A)).toBe(0);
    expect(t.stderr()).toContain("already gone");
    expect(t.provider.calls).toEqual([]);
    expect(t.provider.terminatedRecords).toEqual([ID_A]);
  });
});

describe("down verifies termination (U12, KTD5)", () => {
  it("normal terminate: verified within the deadline, exit 0, empty stdout", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.provider.terminateResults = [{ verified: true, state: "terminated", stateReason: "Success." }];
    expect(await t.run("devbox", "down", ID_A)).toBe(0);
    expect(t.stdout()).toBe("");
    expect(t.stderr()).toContain(`terminated ${ID_A.slice(0, 8)}`);
    // Default 40 s deadline handed to the provider; a full id never lists.
    expect(t.provider.terminateOpts).toEqual([{ waitMs: 40_000 }]);
  });

  it("deadline passes while terminating: exit 5 with 'not verified', empty stdout", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.provider.terminateResults = [{ verified: false, state: "terminating", stateReason: "Success." }];
    expect(await t.run("devbox", "down", ID_A)).toBe(5);
    expect(t.stdout()).toBe("");
    expect(t.stderr()).toContain("termination requested, not verified");
    expect(t.stderr()).toContain("terminating");
    expect(t.stderr()).toContain(`pylot devbox down ${ID_A}`);
  });

  it("--timeout extends the deadline; a bad value is a usage error", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.provider.terminateResults = [{ verified: true, state: "terminated" }];
    expect(await t.run("devbox", "down", ID_A, "--timeout", "120")).toBe(0);
    expect(t.provider.terminateOpts).toEqual([{ waitMs: 120_000 }]);
    expect(await t.run("devbox", "down", ID_A, "--timeout", "0")).toBe(2);
  });

  it("an unverifying provider is polled through get() until gone, or exit 5 at the deadline", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    let reads = 0;
    t.provider.terminate = async (id: string) => {
      t.provider.calls.push(`terminate:${id}`);
    };
    const get = t.provider.get.bind(t.provider);
    t.provider.get = async (id: string) => {
      const b = await get(id);
      if (b && ++reads === 3) t.provider.boxes = [{ ...b, state: "terminated" }];
      return b && reads <= 3 ? { ...b, state: reads === 3 ? "terminated" : "terminating" } : b;
    };
    expect(await t.run("devbox", "down", ID_A)).toBe(0);
    const late = setup();
    late.provider.boxes = [box(ID_A)];
    late.provider.terminate = async () => undefined;
    expect(await late.run("devbox", "down", ID_A)).toBe(5);
    expect(late.sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(40_000);
    expect(late.stderr()).toContain("not verified");
  });

  it("status shows a terminated box's provider reason and persists it; --json carries it additively", async () => {
    const t = setup();
    const reason = "Run lifecycle hook timed out. Please check your hook endpoint and application logs for more details.";
    t.provider.boxes = [box(ID_A, { state: "terminated", stateReason: reason })];
    expect(await t.run("devbox", "status", ID_A)).toBe(0);
    expect(t.stdout()).toMatch(new RegExp(`reason\\s+${reason.slice(0, 30)}`));
    expect(t.provider.reasons).toEqual([[ID_A, reason]]);
    expect(await t.run("devbox", "status", ID_A, "--json")).toBe(0);
    expect(JSON.parse(t.stdout().split("\n").filter(Boolean).pop()!).provider.stateReason).toBe(reason);
    expect(t.provider.reasons).toHaveLength(2);
  });

  it("status of a live box neither shows a routine reason nor persists it", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { stateReason: "Success." })];
    expect(await t.run("devbox", "status", ID_A)).toBe(0);
    expect(t.stdout()).not.toMatch(/^reason/m);
    expect(t.provider.reasons).toEqual([]);
  });
});

describe("resume", () => {
  it("noop when already ready", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "ready" })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(0);
    expect(t.provider.calls).toEqual([]);
    expect(t.stderr()).toContain("already ready");
  });

  it("native resume inside the lifetime window", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "suspended", createdAt: ago(3600) })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(0);
    expect(t.provider.calls).toEqual([`resume:${ID_A}`]);
    expect(t.provider.created).toHaveLength(0);
  });

  it("restores into a new devbox past the recipe lifetime, keeping recipe, harness and model", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [
      box(ID_A, { state: "terminated", createdAt: ago(4 * 3600 - 60), harness: "codex", tags: { [TAGS.harness]: "codex", [TAGS.model]: "example-model" } }),
    ];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(0);
    expect(t.provider.calls).not.toContain(`resume:${ID_A}`);
    const c = t.provider.created[0]!;
    expect(c.restoreFrom).toBe(ID_A);
    expect(c.harness).toBe("codex");
    expect(c.tags![TAGS.restoreFrom]).toBe(ID_A);
    expect(JSON.parse(c.bootPayload).restoreFrom).toBe(ID_A);
    expect(c.model).toBe("example-model");
    expect(t.sessions[0]!.restoreFrom).toBe(ID_A);
    expect(t.sessions[0]).toMatchObject({ harnessAccess: "direct", predecessorTerminated: true });
    expect(c.harnessAccess).toBe("direct");
    expect(JSON.parse(c.bootPayload).harnessAccess).toBe("direct");
    expect(t.stdout()).toBe(`${NEW_ID}\n`);
  });

  it("resume --wait exits 3 (KTD2 box gone) when the box stops being live, as wait --resume does", async () => {
    for (const args of [["resume", "aaaa", "--wait"], ["wait", "aaaa", "--resume"]]) {
      const t = setup();
      t.provider.boxes = [box(ID_A, { state: "suspended", createdAt: ago(60) })];
      t.provider.resume = async (id: string) => {
        t.provider.calls.push(`resume:${id}`);
        t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === id ? { ...b, state: "terminated" } : b));
      };
      expect(await t.run("devbox", ...args)).toBe(3);
      expect(t.stderr()).toContain("terminated");
    }
  });

  it("resume --wait terminates a restored box that fails to boot; --keep-failed keeps it", async () => {
    for (const keep of [false, true]) {
      const t = setup();
      t.provider.builds = [succeeded("b1", ago(10))];
      t.provider.boxes = [box(ID_A, { state: "terminated", createdAt: ago(4 * 3600 - 60) })];
      t.runtime.statuses = [{ phase: "failed", error: "restore failed" }];
      expect(await t.run("devbox", "resume", "aaaa", "--wait", ...(keep ? ["--keep-failed"] : []))).toBe(1);
      expect(t.provider.created[0]!.restoreFrom).toBe(ID_A);
      if (keep) {
        expect(t.provider.calls).not.toContain(`terminate:${NEW_ID}`);
        expect(t.stderr()).toContain(`Terminate it: pylot devbox down ${NEW_ID}`);
      } else {
        expect(t.provider.calls).toContain(`terminate:${NEW_ID}`);
        expect(t.stderr()).toContain(`boot failed; terminated devbox ${NEW_ID.slice(0, 8)}`);
      }
    }
  });

  it("resume --keep-failed without --wait is a usage error", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "terminated", createdAt: ago(4 * 3600 - 60) })];
    expect(await t.run("devbox", "resume", "aaaa", "--keep-failed")).toBe(2);
    expect(t.provider.created).toHaveLength(0);
  });

  it("restores when the provider has no native suspend/resume", async () => {
    const t = setup();
    t.provider.capabilities.suspendResume = false;
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [box(ID_A, { state: "terminated", createdAt: ago(60) })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(0);
    expect(t.provider.created[0]!.restoreFrom).toBe(ID_A);
  });
});

describe("ls", () => {
  it("prints a table of live devboxes, newest first", async () => {
    const t = setup();
    t.provider.boxes = [
      box(ID_A, { createdAt: ago(3 * 3600 + 300), state: "suspended" }),
      box(ID_B, { createdAt: ago(90), harness: "codex", endpointHost: "b.lambda-microvm.us-east-1.on.aws", expiresAt: new Date(NOW.getTime() + 45 * 60_000).toISOString() }),
      box(ID_A2, { state: "terminated" }),
    ];
    expect(await t.run("devbox", "ls")).toBe(0);
    expect(t.stdout()).toBe(
      [
        "ID        RECIPE  HARNESS  STATE      AGE    EXPIRES  ENDPOINT",
        "bbbbbbbb  web     codex    ready      1m     45m      b.lambda-microvm.us-east-1.on.aws",
        "aaaaaaaa  web     claude   suspended  3h05m  4h55m    -",
        "",
      ].join("\n"),
    );
  });

  it("shows an OWNER column only when a box was booted through pylot mcp (KTD15), and status shows client and label", async () => {
    const t = setup();
    t.provider.boxes = [
      box(ID_A, { createdAt: ago(60) }),
      box(ID_B, { createdAt: ago(30), tags: { [TAGS.client]: "claude-code/2.1.285", [TAGS.label]: "fix-42" } }),
    ];
    expect(await t.run("devbox", "ls")).toBe(0);
    expect(t.stdout().split("\n")[0]).toMatch(/ENDPOINT\s+OWNER$/);
    expect(t.stdout()).toContain("fix-42 (claude-code/2.1.285)");
    expect(await t.run("devbox", "status", ID_B)).toBe(0);
    expect(t.stdout()).toMatch(/client\s+claude-code\/2\.1\.285\n/);
    expect(t.stdout()).toMatch(/label\s+fix-42\n/);
  });

  it("--all includes terminated devboxes", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A2, { state: "terminated" })];
    await t.run("devbox", "ls", "--all");
    expect(t.stdout()).toContain("terminated");
  });
});

describe("prompt and wait", () => {
  const ok: HarnessEvent[] = [
    { type: "session", sessionId: "s1" },
    { type: "text", text: "Looking at the issue." },
    { type: "tool_use", name: "Bash", input: { command: "ls" } },
    { type: "done", exitCode: 0 },
  ];

  it("prompt prints the turn id and passes options", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "prompt", "aaa", "fix", "issue", "#42", "--cwd", "web", "--model", "m1")).toBe(0);
    expect(t.stdout()).toBe("t-new\n");
    expect(t.runtime.prompts).toEqual([{ prompt: "fix issue #42", cwd: "web", model: "m1" }]);
  });

  it("prompt --wait streams the new turn", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.streams["t-new"] = ok;
    expect(await t.run("devbox", "prompt", "aaa", "go", "--wait")).toBe(0);
    expect(t.stdout()).toBe("t-new\nLooking at the issue.\n› tool Bash\n› done\n");
  });

  it("auth-renew prints the acknowledged maintenance id without starting model work", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "codex" })];
    expect(await t.run("devbox", "auth-renew", "aaa")).toBe(0);
    expect(t.stdout()).toBe("t-renew\n");
    expect(t.runtime.renewals).toBe(1);
    expect(t.runtime.prompts).toEqual([]);
  });

  it("auth-renew --wait accepts a terminal maintenance frame without model events", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "codex" })];
    t.runtime.ends["t-renew"] = { turnId: "t-renew", status: "done" };
    expect(await t.run("devbox", "auth-renew", "aaa", "--wait")).toBe(0);
    expect(t.stdout()).toBe("t-renew\n");
  });

  it("auth-renew --wait reports persistence failure and retains the acknowledged id", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "codex" })];
    t.runtime.ends["t-renew"] = { turnId: "t-renew", status: "failed", error: "protected persistence failed" };
    expect(await t.run("devbox", "auth-renew", "aaa", "--wait")).toBe(1);
    expect(t.stdout()).toBe("t-renew\n");
    expect(t.stderr()).toContain("protected persistence failed");
  });

  it("auth-renew refuses a devbox whose harness is not codex, before waking it (KTD12)", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "claude" })];
    expect(await t.run("devbox", "auth-renew", "aaa")).toBe(2);
    expect(t.stderr()).toContain("auth-renew renews native Codex login; devbox");
    expect(t.runtime.renewals).toBe(0);
    expect(t.provider.endpoints).toEqual([]);
  });

  it("auth-renew refuses an unmanaged devbox (its harness is unknown) without waking it, whatever harness it reports", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "codex", tags: { [UNMANAGED_TAG]: "true" } })];
    expect(await t.run("devbox", "auth-renew", ID_A)).toBe(2);
    expect(t.stderr()).toContain("is unmanaged (no pylot metadata), so its harness is unknown");
    expect(t.runtime.renewals).toBe(0);
    expect(t.provider.endpoints).toEqual([]);
    expect(t.provider.calls.filter((c) => c.startsWith("resume"))).toEqual([]);
  });

  it("auth-renew rejection does not fabricate an acknowledged id", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { harness: "codex" })];
    t.runtime.renewAuth = async () => { throw new Error("runtime HTTP 409: busy"); };
    expect(await t.run("devbox", "auth-renew", "aaa")).toBe(1);
    expect(t.stdout()).toBe("");
    expect(t.stderr()).toContain("busy");
  });

  it("wait defaults to the latest turn and exits 0 on success", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t-old", { createdAt: ago(500) }), turn("t-latest", { createdAt: ago(5) })];
    t.runtime.streams["t-latest"] = ok;
    t.runtime.streams["t-old"] = [{ type: "done", exitCode: 2 }];
    expect(await t.run("devbox", "wait", "aaa")).toBe(0);
    expect(t.stdout()).toContain("Looking at the issue.");
  });

  it("wait exits 1 on a non-zero done", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t-old", { createdAt: ago(500), status: "failed" })];
    t.runtime.streams["t-old"] = [{ type: "error", message: "rate limited" }, { type: "done", exitCode: 2 }];
    expect(await t.run("devbox", "wait", "aaa", "t-o")).toBe(1);
    expect(t.stdout()).toContain("error: rate limited");
    expect(t.stdout()).toContain("› done (exit 2)");
  });

  it("wait uses the stream's end frame for the exit code", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = [{ type: "text", text: "partial" }];
    t.runtime.ends["t1"] = { turnId: "t1", status: "failed", error: "harness crashed" };
    expect(await t.run("devbox", "wait", "aaa")).toBe(1);
    expect(t.stderr()).toContain("harness crashed");
  });

  it("an aborted turn exits 130 with its error", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "aborted", error: "aborted by operator" })];
    t.runtime.streams["t1"] = [{ type: "text", text: "partial" }];
    expect(await t.run("devbox", "wait", "aaa")).toBe(130);
    expect(t.stderr()).toBe("error: aborted by operator\n");
  });

  it("a failed turn exits 1 and a done turn exits 0 from the end frame", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.ends["t1"] = { turnId: "t1", status: "failed" };
    expect(await t.run("devbox", "wait", "aaa", "t1")).toBe(1);
    t.runtime.ends["t1"] = { turnId: "t1", status: "done" };
    expect(await t.run("devbox", "wait", "aaa", "t1")).toBe(0);
  });

  it("turns lists turns", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t-1234567890", { startedAt: ago(100), finishedAt: ago(40), prompt: "fix\nthe bug" })];
    expect(await t.run("devbox", "turns", "aaa")).toBe(0);
    expect(t.stdout()).toContain("t-123456  done    1m ago   1m    fix the bug");
  });
});

/** A local SSE runtime: each connection to /events is handed to `events` with its 1-based number. */
async function sseRuntime(events: (req: IncomingMessage, res: ServerResponse, n: number) => void) {
  let n = 0;
  const seen: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/v1/prompt") return void res.end(JSON.stringify({ turnId: "t1", status: "queued" }));
    seen.push(req);
    events(req, res, ++n);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** A transport failure as Node reports one (an error carrying a socket error code). */
const netErr = (message: string, code = "ECONNREFUSED") => Object.assign(new Error(message), { code });

const sse = (id: number, event: HarnessEvent) => `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`;
const sseEnd = (end: TurnEnd) => `event: end\ndata: ${JSON.stringify(end)}\n\n`;

describe("resilient turn streaming (U3)", () => {
  const events: HarnessEvent[] = [
    { type: "text", text: "one" },
    { type: "text", text: "two" },
    { type: "text", text: "three" },
    { type: "done", exitCode: 0 },
  ];

  /** Wire the CLI to a real HTTP runtime; each endpoint mint carries a new token. */
  function overHttp(t: ReturnType<typeof setup>, url: string) {
    let minted = 0;
    t.provider.endpoint = async (id: string) => {
      t.provider.endpoints.push(id);
      return { baseUrl: url, headers: { "x-aws-proxy-auth": `tok-${++minted}` } };
    };
    t.deps.runtimeClient = (ep) => httpRuntimeClient(ep);
  }

  it("a stream aborted mid-turn resumes from Last-Event-ID and prints no event twice", async () => {
    const rt = await sseRuntime((req, res, n) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (n === 1) {
        res.write(sse(0, events[0]!) + sse(1, events[1]!));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      // Replays one event too many: the client de-duplicates by id.
      const from = Number(req.headers["last-event-id"]);
      for (let i = from; i < events.length; i++) res.write(sse(i, events[i]!));
      res.end(sseEnd({ turnId: "t1", status: "done" }));
    });
    try {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      overHttp(t, rt.url);
      expect(await t.run("devbox", "prompt", "aaaa", "go", "--wait")).toBe(0);
      expect(t.stdout()).toBe("t1\none\ntwo\nthree\n› done\n");
      expect(rt.seen.map((r) => r.headers["last-event-id"])).toEqual([undefined, "1"]);
    } finally {
      await rt.close();
    }
  });

  it("a 403 on reconnect re-mints the token once and the stream continues", async () => {
    const rt = await sseRuntime((req, res, n) => {
      if (n === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse(0, events[0]!));
        setTimeout(() => res.destroy(), 20);
        return;
      }
      if (req.headers["x-aws-proxy-auth"] === "tok-1") return void res.writeHead(403).end("token expired");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const from = Number(req.headers["last-event-id"]) + 1;
      for (let i = from; i < events.length; i++) res.write(sse(i, events[i]!));
      res.end(sseEnd({ turnId: "t1", status: "done" }));
    });
    try {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      overHttp(t, rt.url);
      expect(await t.run("devbox", "prompt", "aaaa", "go", "--wait")).toBe(0);
      expect(t.stdout()).toBe("t1\none\ntwo\nthree\n› done\n");
      expect(rt.seen.map((r) => [r.headers["x-aws-proxy-auth"], r.headers["last-event-id"]])).toEqual([["tok-1", undefined], ["tok-1", "0"], ["tok-2", "0"]]);
      expect(t.provider.endpoints).toEqual([ID_A, ID_A]);
      expect(t.stderr()).toBe("");
    } finally {
      await rt.close();
    }
  });

  it("five consecutive connection failures in one gap exit 4 with the last error, after jittered doubling backoff", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }, ...[1, 2, 3, 4, 5].map((i) => netErr(`connect ECONNREFUSED #${i}`))];
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(4);
    expect(t.stdout()).toBe("one\n");
    expect(t.stderr()).toContain("connect ECONNREFUSED #5");
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toHaveLength(6);
    expect(t.sleeps).toHaveLength(5);
    [1000, 2000, 4000, 8000, 16000].forEach((base, i) => {
      expect(t.sleeps[i]).toBeGreaterThanOrEqual(base / 2);
      expect(t.sleeps[i]).toBeLessThanOrEqual(base);
    });
  });

  it("gaps are unlimited per turn: progress starts a new five-attempt budget", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    const four = () => [1, 2, 3, 4].map((i) => netErr(`flaky #${i}`, "ECONNRESET"));
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }, ...four(), { upTo: 2, then: "drop" }, ...four(), { upTo: 3, then: "drop" }, ...four()];
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(0);
    expect(t.stdout()).toBe("one\ntwo\nthree\n› done\n");
  });

  it.each(["terminated", "suspended"] as const)("a box %s during the gap exits 3, outcome unknown, without waking it", async (state) => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }];
    t.provider.get = async (id: string) => box(id, { state });
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(3);
    expect(t.stderr()).toContain(`is ${state}`);
    expect(t.stderr()).toContain("outcome of turn t1 is unknown");
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toEqual(["events:t1"]);
    expect(t.provider.calls).not.toContain(`resume:${ID_A}`);
  });

  it("a failed provider read before a reconnect counts as an attempt in the gap, not a turn failure", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }];
    const get = t.provider.get.bind(t.provider);
    let reads = 0;
    t.provider.get = async (id: string) => {
      if (++reads === 1) throw new DevboxProviderError("GetMicrovm throttled", "transient");
      return get(id);
    };
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(0);
    expect(t.stdout()).toBe("one\ntwo\nthree\n› done\n");
  });

  it("--timeout on a running turn exits 5 and leaves the turn running", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = [{ type: "text", text: "working" }];
    expect(await t.run("devbox", "wait", "aaaa", "t1", "--timeout", "5")).toBe(5);
    expect(t.stderr()).toContain("t1 is still running after 5s");
    expect(t.sleeps).toContain(5000);
    expect(t.runtime.hits.filter((h) => !h.startsWith("events") && h !== "turns" && h !== "status")).toEqual([]);
    expect(t.runtime.turnList[0]!.status).toBe("running");
  });

  it("prompt --wait --timeout exits 5 after printing the turn id", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t-new", { status: "running" })];
    expect(await t.run("devbox", "prompt", "aaaa", "go", "--wait", "--timeout", "5")).toBe(5);
    expect(t.stdout()).toBe("t-new\n");
  });

  it.each(["soon", "0", "-1", "Infinity", "2147484"])("rejects --timeout %s as a usage error (exit 2)", async (v) => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "wait", "aaaa", "--timeout", v)).toBe(2);
    expect(t.stderr()).toContain("--timeout");
    expect(t.runtime.hits).toEqual([]);
  });

  it("accepts the largest --timeout a timer can hold", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    expect(await t.run("devbox", "wait", "aaaa", "t1", "--timeout", "2147483")).toBe(5);
    expect(t.sleeps).toContain(2_147_483_000);
  });

  it("a 200 that closes before any turn event is not progress: exits 4 after five attempts", async () => {
    const rt = await sseRuntime((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(": keep-alive\n\n");
    });
    try {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      overHttp(t, rt.url);
      expect(await t.run("devbox", "prompt", "aaaa", "go", "--wait")).toBe(4);
      expect(rt.seen).toHaveLength(5);
      expect(t.stderr()).toContain("closed before the turn ended");
    } finally {
      await rt.close();
    }
  });

  it("re-delivered events already seen are not progress either", async () => {
    // A server that ignores Last-Event-ID: every connection replays the same two events and closes.
    const rt = await sseRuntime((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse(0, events[0]!) + sse(1, events[1]!));
    });
    try {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      overHttp(t, rt.url);
      expect(await t.run("devbox", "prompt", "aaaa", "go", "--wait")).toBe(4);
      expect(t.stdout()).toBe("t1\none\ntwo\n");
      // The first connection made progress; then a gap of five attempts with nothing new.
      expect(rt.seen).toHaveLength(6);
    } finally {
      await rt.close();
    }
  });

  it("a gap that starts at the first connection backs off 1, 2, 4, 8 s and gives up after five attempts", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [1, 2, 3, 4, 5].map((i) => netErr(`connect ECONNREFUSED #${i}`));
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(4);
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toHaveLength(5);
    expect(t.sleeps).toHaveLength(4);
    [1000, 2000, 4000, 8000].forEach((base, i) => {
      expect(t.sleeps[i]).toBeGreaterThanOrEqual(base / 2);
      expect(t.sleeps[i]).toBeLessThanOrEqual(base);
    });
  });

  it("a permanent provider error before a reconnect fails the wait with its own message (exit 1), without retrying", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }];
    const get = t.provider.get.bind(t.provider);
    let reads = 0;
    t.provider.get = async (id: string) => {
      if (++reads === 1) throw new DevboxProviderError("AccessDeniedException: not authorized to GetMicrovm", "permanent");
      return get(id);
    };
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(1);
    expect(t.stderr()).toContain("AccessDeniedException");
    expect(t.stderr()).not.toContain("unreachable");
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toEqual(["events:t1"]);
  });

  it("a programming error in the stream propagates (exit 1) instead of being retried as a transport failure", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.connects["t1"] = [new TypeError("Cannot read properties of undefined (reading 'id')")];
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(1);
    expect(t.stderr()).toContain("Cannot read properties of undefined");
    expect(t.stderr()).not.toContain("unreachable");
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toEqual(["events:t1"]);
  });

  it("undici transport errors (fetch failed, terminated) and 5xx are retried", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [
      new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }),
      new TypeError("terminated"),
      new RuntimeHttpError(502, "/v1/turns/t1/events", "bad gateway"),
    ];
    expect(await t.run("devbox", "wait", "aaaa", "t1")).toBe(0);
    expect(t.stdout()).toBe("one\ntwo\nthree\n› done\n");
  });

  it("a connection silent for 45 s (no event, no keep-alive) is dropped and resumed", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 1, then: "hang" }];
    const timers: { ms: number; signal?: AbortSignal; fire: () => void }[] = [];
    t.deps.clock = {
      now: () => NOW,
      sleep: (ms, signal) => new Promise<void>((fire) => void timers.push({ ms, ...(signal ? { signal } : {}), fire })),
    };
    const code = t.run("devbox", "wait", "aaaa", "t1");
    await vi.waitFor(() => expect(t.stdout()).toBe("one\n"));
    const idle = () => timers.filter((x) => x.ms === 45_000 && !x.signal?.aborted);
    await vi.waitFor(() => expect(idle()).toHaveLength(1));
    idle()[0]!.fire();
    // The idle drop starts a gap: reconnect after the first backoff.
    await vi.waitFor(() => expect(timers.some((x) => x.ms > 0 && x.ms <= 1000 && !x.signal?.aborted)).toBe(true));
    timers.find((x) => x.ms > 0 && x.ms <= 1000)!.fire();
    expect(await code).toBe(0);
    expect(t.stdout()).toBe("one\ntwo\nthree\n› done\n");
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toEqual(["events:t1", "events:t1@0"]);
  });

  it("keep-alive comments re-arm the idle watchdog", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    const timers: { ms: number; signal?: AbortSignal }[] = [];
    t.deps.clock = { now: () => NOW, sleep: (ms, signal) => new Promise<void>(() => void timers.push({ ms, ...(signal ? { signal } : {}) })) };
    let ping!: () => void;
    let end!: () => void;
    t.deps.runtimeClient = () => Object.assign(t.runtime, {
      async *events(): AsyncGenerator<TurnStreamItem> {
        yield { kind: "open" };
        await new Promise<void>((r) => (ping = r));
        yield { kind: "keepalive" } as TurnStreamItem;
        await new Promise<void>((r) => (end = r));
        yield { kind: "end", end: { turnId: "t1", status: "done" } };
      },
    });
    const code = t.run("devbox", "wait", "aaaa", "t1");
    const idle = () => timers.filter((x) => x.ms === 45_000);
    const armed = () => idle().filter((x) => !x.signal?.aborted);
    await vi.waitFor(() => expect(ping).toBeDefined());
    expect(armed()).toHaveLength(1);
    const beforePing = armed()[0]!;
    ping();
    await vi.waitFor(() => expect(end).toBeDefined());
    // The keep-alive disarmed the running watchdog and armed a fresh 45 s one.
    expect(beforePing.signal?.aborted).toBe(true);
    expect(armed()).toHaveLength(1);
    expect(armed()[0]).not.toBe(beforePing);
    end();
    expect(await code).toBe(0);
  });

  it("a missing or unparseable endpoint expiry re-mints on the 50-minute default; a far expiry is clamped to a valid timer", async () => {
    for (const [expiresAt, want] of [["not-a-date", 50 * 60_000], ["3026-01-01T00:00:00Z", 2 ** 31 - 1]] as const) {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      t.runtime.turnList = [turn("t1", { status: "running" })];
      t.runtime.streams["t1"] = events;
      t.runtime.connects["t1"] = [{ upTo: 2, then: "hang" }];
      const timers: number[] = [];
      t.deps.clock = { now: () => NOW, sleep: (ms) => new Promise<void>(() => void timers.push(ms)) };
      t.deps.runtimeClient = () => Object.assign(t.runtime, { expiresAt });
      void t.run("devbox", "wait", "aaaa", "t1");
      await vi.waitFor(() => expect(t.stdout()).toBe("one\ntwo\n"));
      expect(timers.filter((ms) => ms !== 45_000)).toEqual([want]);
    }
  });

  it("--resume on a provider without suspend/resume is unsupported (exit 2)", async () => {
    const t = setup();
    t.provider.capabilities.suspendResume = false;
    t.provider.boxes = [box(ID_A, { state: "suspended" })];
    expect(await t.run("devbox", "wait", "aaaa", "--resume")).toBe(2);
    expect(t.stderr()).toContain("does not support resume");
    expect(t.runtime.hits).toEqual([]);
  });

  it("commander usage errors exit 2; help still exits 0", async () => {
    const t = setup();
    expect(await t.run("devbox", "wait", "aaaa", "--bogus")).toBe(2);
    expect(t.stderr()).toContain("unknown option");
    expect(t.stderr()).not.toContain("Cloudflare");
    for (const args of [["--provider", "cloudflare", "recipes"], ["ls", "--provider=cloudflare"]]) {
      const cf = setup();
      expect(await cf.run("devbox", ...args)).toBe(2);
      expect(cf.stderr()).toMatch(/unknown option '--provider[^]*\n--provider cloudflare needs the Cloudflare selector first on PATH: https:\S+cloudflare\.md#setup\n$/);
    }
    expect(await t.run("devbox", "wait")).toBe(2);
    expect(await t.run("devbox", "wait", "--help")).toBe(0);
  });

  it("re-mints the endpoint proactively at ~50 min of a token's life and resumes the stream", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = events;
    t.runtime.connects["t1"] = [{ upTo: 2, then: "hang" }];
    let now = NOW.getTime();
    const timers: { ms: number; fire: () => void }[] = [];
    t.deps.clock = {
      now: () => new Date(now),
      sleep: (ms) => new Promise<void>((fire) => void timers.push({ ms, fire: () => { now += ms; fire(); } })),
    };
    t.provider.endpoint = async (id: string) => {
      t.provider.endpoints.push(id);
      return { baseUrl: "https://vm.example", headers: {}, expiresAt: new Date(now + 59 * 60_000).toISOString() };
    };
    t.deps.runtimeClient = (ep) => Object.assign(t.runtime, { expiresAt: ep.expiresAt });
    const code = t.run("devbox", "wait", "aaaa", "t1");
    const remint = () => timers.filter((x) => x.ms !== 45_000);
    await vi.waitFor(() => expect(remint()).toHaveLength(1));
    expect(remint()[0]!.ms).toBe(50 * 60_000);
    remint()[0]!.fire();
    expect(await code).toBe(0);
    expect(t.stdout()).toBe("one\ntwo\nthree\n› done\n");
    expect(t.provider.endpoints).toEqual([ID_A, ID_A]);
    expect(t.runtime.hits.filter((h) => h.startsWith("events"))).toEqual(["events:t1", "events:t1@1"]);
  });
});

describe("log retention (issue #4)", () => {
  /** A logs client recording PutRetentionPolicy calls; the group's current retention is `current`. */
  function withRetention(t: ReturnType<typeof setup>, opts: { current?: number | null; putError?: Error; describeError?: Error } = {}) {
    const puts: { region: string; logGroupName: string; retentionInDays: number }[] = [];
    const group = "/aws/lambda-microvms/ns-web";
    t.deps.logs = async () => (region) => ({
      describeLogStreams: async () => ({}),
      filterLogEvents: async () => ({}),
      async describeLogGroups() {
        if (opts.describeError) throw opts.describeError;
        if (opts.current === null) return { logGroups: [] };
        return { logGroups: [{ logGroupName: group, ...(opts.current !== undefined ? { retentionInDays: opts.current } : {}) }] };
      },
      async putRetentionPolicy(req) {
        if (opts.putError) throw opts.putError;
        puts.push({ region, ...req });
        return {};
      },
    });
    (t.provider as unknown as Record<string, unknown>).buildLogSource = async () => ({ region: "us-east-1", logGroupName: group, logStreamNamePrefix: "9/" });
    return puts;
  }

  it("build --wait sets the default 30 days on a log group that has no retention yet", async () => {
    const t = setup();
    const puts = withRetention(t);
    t.provider.buildPolls = ["building", "succeeded"];
    expect(await t.run("devbox", "build", "web", "--wait")).toBe(0);
    expect(puts).toEqual([{ region: "us-east-1", logGroupName: "/aws/lambda-microvms/ns-web", retentionInDays: 30 }]);
    expect(t.stderr()).not.toContain("retention");
  });

  it("the default never replaces a retention the group already has", async () => {
    const t = setup();
    const puts = withRetention(t, { current: 365 });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(puts).toEqual([]);
  });

  it("an explicit logRetentionDays is put on every build and up, whatever the group has", async () => {
    const t = setup({ config: { logRetentionDays: 7 } });
    const puts = withRetention(t, { current: 365 });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(puts.map((p) => p.retentionInDays)).toEqual([7, 7]);
  });

  it("logRetentionDays 0 leaves retention alone", async () => {
    const t = setup({ config: { logRetentionDays: 0 } });
    const puts = withRetention(t);
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(puts).toEqual([]);
  });

  it("a stack without logs:DescribeLogGroups: the default does nothing and warns once per command; an explicit value is still put", async () => {
    const denied = new LogsError(400, "AccessDeniedException", "CloudWatch Logs DescribeLogGroups: HTTP 400 AccessDeniedException: not authorized");
    const t = setup();
    const puts = withRetention(t, { describeError: denied });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(puts).toEqual([]);
    expect(t.stderr().split("\n").filter((l) => l.includes("retention"))).toEqual([expect.stringMatching(/^warning: could not read the log retention of \/aws\/lambda-microvms\/ns-web, so the default 30-day retention was not applied/)]);
    const e = setup({ config: { logRetentionDays: 14 } });
    const ePuts = withRetention(e, { describeError: denied });
    e.provider.builds = [succeeded("b1", ago(100))];
    expect(await e.run("devbox", "up", "web")).toBe(0);
    expect(ePuts.map((p) => p.retentionInDays)).toEqual([14]);
  });

  it("a failed put never fails build or up: one warning line each", async () => {
    const t = setup();
    withRetention(t, { putError: new LogsError(400, "AccessDeniedException", "CloudWatch Logs PutRetentionPolicy: HTTP 400 AccessDeniedException: not authorized\nsecond line") });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(await t.run("devbox", "up", "web")).toBe(0);
    const warnings = t.stderr().split("\n").filter((l) => l.includes("log retention"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^warning: could not set 30-day log retention on \/aws\/lambda-microvms\/ns-web: .*AccessDeniedException.*logRetentionDays 0/);
    expect(t.stderr()).not.toContain("second line");
  });

  it("a log group Lambda has not created yet is skipped quietly (the next up sets it)", async () => {
    const t = setup();
    const puts = withRetention(t, { current: null });
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(puts).toEqual([]);
    expect(t.stderr()).not.toContain("retention");
  });
});

describe("recipe declarations", () => {
  it("recipe sync publishes the recipes directory and prints the added and removed references", async () => {
    const t = setup({ unsynced: true });
    expect(await t.run("devbox", "recipe", "sync")).toBe(0);
    expect(t.stdout()).toContain("revision 1");
    expect(t.stdout()).toContain("+ web/DATABASE_URL");
    expect(t.stdout()).toContain("+ web/STRIPE_KEY");
    t.recipes.web = parseRecipe({ ...recipeWeb, secrets: ["DATABASE_URL"] });
    expect(await t.run("devbox", "recipe", "sync")).toBe(0);
    expect(t.stdout()).toContain("revision 2");
    expect(t.stdout()).toContain("- web/STRIPE_KEY");
    // Nothing was deleted: the bundle keeps the key.
    expect(JSON.parse(t.w.asm.current(PREFIX + "web")!)).toEqual({ DATABASE_URL: "synthetic-db", STRIPE_KEY: "synthetic-stripe" });
    expect((await t.operator.declarations()).revision).toBe(2);
  });

  it("recipe sync publishes nothing when the directory does not read completely", async () => {
    const t = setup({ unsynced: true });
    t.deps.recipes.snapshot = async () => {
      throw new Error("/r/broken.yaml: invalid YAML");
    };
    expect(await t.run("devbox", "recipe", "sync")).toBe(1);
    expect(t.stderr()).toContain("broken.yaml");
    expect((await t.operator.declarations()).revision).toBe(0);
  });

  it("up refuses a recipe whose declaration is not registered, before any boot, and boots once it is synced", async () => {
    const t = setup({ unsynced: true, realSessions: true });
    t.provider.builds = [succeeded("b1", ago(100))];
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stderr()).toContain("pylot devbox recipe sync");
    expect(t.provider.created).toHaveLength(0);
    expect(await t.run("devbox", "recipe", "sync")).toBe(0);
    expect(await t.run("devbox", "up", "web")).toBe(0);
    expect(t.provider.created).toHaveLength(1);
    // A local change the broker has not registered is stale.
    t.recipes.web = parseRecipe({ ...recipeWeb, secrets: { DATABASE_URL: "env", STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_URL" } } } });
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stderr()).toContain("pylot devbox recipe sync");
    expect(t.provider.created).toHaveLength(1);
    const l = await t.operator.listWorkloadSecrets({ recipe: "web" });
    expect(l.assignments).toEqual([expect.objectContaining({ devboxId: NEW_ID, recipe: "web", names: ["DATABASE_URL", "STRIPE_KEY"] })]);
  });

  it("a microsandbox build never bakes secrets, so it prepares nothing with the broker: no region, bundle or sync needed", async () => {
    const t = setup({ unsynced: true });
    t.recipes.web = parseRecipe({ ...recipeWeb, repos: [{ repo: "acme/web" }], source: "bake", bake: { secrets: true } });
    t.w.asm.secrets.delete(PREFIX + "web");
    const broker = t.deps.broker as BrokerClient;
    const asked: string[] = [];
    for (const m of ["prepareBuild", "declarations", "syncDeclarations", "version"] as const) {
      const real = broker[m] as (...a: unknown[]) => Promise<unknown>;
      (broker as unknown as Record<string, unknown>)[m] = (...a: unknown[]) => (asked.push(m), real(...a));
    }
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.provider.specs).toHaveLength(1);
    expect(t.provider.specs[0]!.bakeSecrets).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("U3-2: a secret-bearing build is refused before building while its bundle has no current version", async () => {
    // lambda-microvm, whose bakes can hold secrets, with its region: a secret-bearing build names it.
    const t = setup({ unsynced: true, config: { provider: "lambda-microvm", region: "us-east-1" } });
    t.recipes.web = parseRecipe({ ...recipeWeb, repos: [{ repo: "acme/web" }], source: "bake", bake: { secrets: true } });
    t.w.asm.secrets.delete(PREFIX + "web");
    expect(await t.run("devbox", "recipe", "sync")).toBe(0);
    expect(await t.run("devbox", "build", "web")).toBe(1);
    expect(t.stderr()).toMatch(/no current version/);
    expect(t.provider.specs).toHaveLength(0);
    expect((await t.operator.listWorkloadSecrets({ recipe: "web" })).artifacts).toEqual([]);
  });

  it("build refuses a stale declaration before building, and a secret-bearing bake carries its pinned artifact", async () => {
    const t = setup({ config: { provider: "lambda-microvm", region: "us-east-1" } });
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.provider.specs[0]!.bakeSecrets).toBeUndefined();
    t.recipes.web = parseRecipe({ ...recipeWeb, secrets: ["DATABASE_URL"] });
    expect(await t.run("devbox", "build", "web")).toBe(1);
    expect(t.stderr()).toContain("pylot devbox recipe sync");
    expect(t.provider.specs).toHaveLength(1);
    t.recipes.web = parseRecipe({ ...recipeWeb, repos: [{ repo: "acme/web" }], source: "bake", bake: { secrets: true } });
    expect(await t.run("devbox", "recipe", "sync")).toBe(0);
    expect(await t.run("devbox", "build", "web")).toBe(0);
    const pinned = t.w.asm.holder(PREFIX + "web");
    expect(t.provider.specs[1]!.bakeSecrets).toEqual({ artifactId: expect.stringMatching(/^[0-9a-f-]{36}$/), versionId: pinned });
    const l = await t.operator.listWorkloadSecrets({ recipe: "web" });
    expect(l.artifacts).toEqual([expect.objectContaining({ artifactId: t.provider.specs[1]!.bakeSecrets!.artifactId, names: ["DATABASE_URL", "STRIPE_KEY"], versionId: pinned, targetRegion: "us-east-1" })]);
  });
});

describe("build", () => {
  it("prints the build id and --wait polls with backoff", async () => {
    const t = setup();
    t.provider.buildPolls = ["building", "building", "building", "succeeded"];
    expect(await t.run("devbox", "build", "web", "--wait")).toBe(0);
    expect(t.stdout()).toBe("b-new\n");
    expect(t.provider.calls[0]).toBe("buildImage:web");
    expect(t.provider.specs[0]).toMatchObject({ runtimeBundle: new Uint8Array([1, 2, 3]), repoShas: { "acme/web": "a".repeat(40) } });
    expect(t.sleeps).toEqual([1000, 2000, 4000]);
  });

  it("prints the computed harness install set on stderr (KTD12)", async () => {
    const t = setup();
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.stdout()).toBe("b-new\n");
    expect(t.stderr()).toContain("harnesses: claude, codex\n");
    t.recipes.web = parseRecipe({ ...recipeWeb, harness: { default: "claude" } });
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.stderr()).toContain("harnesses: claude (codex not installed; up --harness codex will refuse this build)\n");
  });

  it("--wait exits 1 on a failed build", async () => {
    const t = setup();
    t.provider.buildPolls = ["failed"];
    expect(await t.run("devbox", "build", "web", "--wait")).toBe(1);
    expect(t.stderr()).toContain("boom");
  });

  it("builds shows history with short SHAs", async () => {
    const t = setup();
    t.provider.builds = [{ ...succeeded("b1", ago(7200)), repoShas: { "acme/web": "0123456789abcdef" } }];
    await t.run("devbox", "builds", "web");
    expect(t.stdout()).toContain("b1     web     succeeded  2h00m ago  clone   acme/web@0123456");
  });
});

describe("builds prune (KTD13)", () => {
  const D = 24 * 3600;
  const web = (v: number, ageDays: number, status: BuildRef["status"] = "succeeded"): BuildRef => ({ buildId: `web@${v}.0`, recipe: "web", imageRef: `img-web@${v}.0`, status, createdAt: ago(ageDays * D) });

  it("dry run by default: a table with KEEP/DELETE and the reasons, nothing deleted", async () => {
    const t = setup();
    t.provider.builds = [web(5, 1), web(4, 3), web(3, 10), web(2, 20, "failed"), web(1, 30)];
    t.provider.inUse = [{ recipe: "web", buildId: "web@3.0", providerId: "vm-1", state: "RUNNING" }];
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "1")).toBe(0);
    const rows = t.stdout().split("\n").filter(Boolean);
    expect(rows[0]).toMatch(/^BUILD\s+STATUS\s+CREATED\s+ACTION\s+REASON$/);
    expect(rows.slice(1).map((l) => l.split(/\s{2,}/))).toEqual([
      ["web@5.0", "succeeded", "1d0h ago", "KEEP", "latest succeeded; younger than 7 days"],
      ["web@4.0", "succeeded", "3d0h ago", "KEEP", "younger than 7 days"],
      ["web@3.0", "succeeded", "10d0h ago", "KEEP", "in use by vm-1 (RUNNING)"],
      ["web@2.0", "failed", "20d0h ago", "DELETE", "failed, older than 7 days"],
      ["web@1.0", "succeeded", "30d0h ago", "DELETE", "beyond the newest 1 succeeded, older than 7 days"],
    ]);
    expect(t.stderr()).toContain("5 builds: 2 to delete, 3 kept");
    expect(t.stderr()).toContain("dry run: nothing deleted; pass --yes to delete the DELETE rows");
    expect(t.provider.deleted).toEqual([]);
  });

  it("--yes deletes only the DELETE rows; a conflict is skipped with its reason", async () => {
    const t = setup();
    t.provider.builds = [web(5, 1), web(3, 10), web(2, 20), web(1, 30)];
    t.provider.deleteResult = async (id) => (id === "web@2.0" ? { deleted: false, reason: "ConflictException: version busy" } : { deleted: true });
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "2", "--yes")).toBe(0);
    expect(t.provider.deleted).toEqual(["web@1.0"]);
    expect(t.stdout()).toContain("deleted web@1.0\n");
    expect(t.stderr()).toContain("skipped web@2.0: ConflictException: version busy");
    expect(t.stdout()).not.toContain("deleted web@3.0");
  });

  it("--all prunes every recipe; a recipe or --all is required, not both, and --keep must be a whole number", async () => {
    const t = setup();
    t.provider.builds = [web(2, 20), web(1, 30), { ...web(1, 30), buildId: "api@1.0", recipe: "api" }, { ...web(2, 20), buildId: "api@2.0", recipe: "api" }];
    expect(await t.run("devbox", "builds", "prune", "--all", "--keep", "1", "--yes")).toBe(0);
    expect(t.provider.deleted.sort()).toEqual(["api@1.0", "web@1.0"]);
    expect(await t.run("devbox", "builds", "prune", "--keep", "1")).toBe(2);
    expect(await t.run("devbox", "builds", "prune", "web", "--all", "--keep", "1")).toBe(2);
    expect(await t.run("devbox", "builds", "prune", "web")).toBe(2);
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "-1")).toBe(2);
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "two")).toBe(2);
  });

  it("--keep must be a non-negative integer literal: empty, whitespace, decimals and other notations exit 2", async () => {
    const t = setup();
    t.provider.builds = [web(2, 20), web(1, 30)];
    for (const bad of ["", " ", "1.0", "1.5", "0x2", "1e1", "+1", " 1"]) {
      expect(await t.run("devbox", "builds", "prune", "web", "--keep", bad)).toBe(2);
      expect(t.stderr()).toContain("--keep must be a whole number");
    }
    expect(t.provider.deleted).toEqual([]);
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "0")).toBe(0);
  });

  it("plain builds still lists history, including a recipe argument", async () => {
    const t = setup();
    t.provider.builds = [web(1, 1)];
    expect(await t.run("devbox", "builds", "web")).toBe(0);
    expect(t.stdout()).toContain("web@1.0");
  });
});

describe("misc", () => {
  it("links Cloudflare setup for a missing live-trial profile and keeps the error for an invalid profile", async () => {
    const home = await mkdtemp(join(tmpdir(), "pylot-live-trial-"));
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PYLOT_CLOUDFLARE_CONFIG", undefined);
      const missing = setup();
      expect(await missing.run("try", "--live", "--yes")).toBe(1);
      expect(missing.stderr()).toBe("error: No Cloudflare profile on this machine. Set up Cloudflare: https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/cloudflare.md#setup\n");

      const profile = join(home, "profile.json");
      await writeFile(profile, "{");
      vi.stubEnv("PYLOT_CLOUDFLARE_CONFIG", profile);
      const invalid = setup();
      expect(await invalid.run("try", "--live", "--yes")).toBe(1);
      expect(invalid.stderr()).toBe("error: Live trial couldn't start. Check your Cloudflare profile and claude-openseo recipe.\n");
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("shell explains when the provider has no shell access", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "shell", "aaa")).toBe(0);
    expect(t.stdout()).toContain("does not expose interactive shells");
  });

  it("shell uses provider shellAccess when available", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    (t.provider as unknown as { shellAccess: (id: string) => Promise<string> }).shellAccess = async (id) => `ssh ${id}`;
    await t.run("devbox", "shell", "aaa");
    expect(t.stdout()).toBe(`ssh ${ID_A}\n`);
  });

  it("suspend fails on providers without suspend", async () => {
    const t = setup();
    t.provider.capabilities.suspendResume = false;
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "suspend", "aaa")).toBe(2); // KTD2: unsupported
    expect(t.stderr()).toContain("does not support suspend");
  });

  it("status shows provider and runtime info", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ phase: "ready", busy: true, turns: 3 }];
    expect(await t.run("devbox", "status", "aaa")).toBe(0);
    expect(t.stdout()).toMatch(/provider\s+fake \(vm-aaaa\)/);
    expect(t.stdout()).toMatch(/busy\s+true/);
  });

  it("help exits 0", async () => {
    const t = setup();
    expect(await t.run("devbox", "--help")).toBe(0);
    expect(t.stdout()).toContain("resume");
  });

  it("unknown commands exit non-zero", async () => {
    const t = setup();
    expect(await t.run("devbox", "nope")).not.toBe(0);
  });

  it("config prints effective values", async () => {
    const t = setup();
    await t.run("devbox", "config");
    expect(t.stdout()).toContain("(not found)");
    expect(t.stdout()).toMatch(/bucket\s+my-bucket/);
  });

  it("config shows telemetry off by default and captureContext off", async () => {
    const t = setup();
    await t.run("devbox", "config");
    expect(t.stdout()).toMatch(/telemetry\s+false\s+default/);
    expect(t.stdout()).toMatch(/captureContext\s+false\s+default/);
    const j = setup();
    await j.run("devbox", "config", "--json");
    const values = (JSON.parse(j.stdout()) as { values: Record<string, unknown> }).values;
    expect(values.telemetry).toEqual({ value: false, source: "default" });
    expect(values.captureContext).toEqual({ value: false, source: "default" });
    const off = setup({ config: { telemetry: false } });
    await off.run("devbox", "config");
    expect(off.stdout()).toMatch(/telemetry\s+false/);
  });

  it("config set writes one key to the config file, keeping the rest", async () => {
    const t = setup();
    const written: Record<string, string> = { "/home/u/.config/pylot-devboxes/config.yaml": "# mine\nregion: us-east-1\n" };
    t.deps.configFile = {
      read: (p) => written[p],
      write: (p, d) => void (written[p] = d),
      validate: () => undefined,
    };
    expect(await t.run("devbox", "config", "set", "telemetry", "true")).toBe(0);
    expect(written["/home/u/.config/pylot-devboxes/config.yaml"]).toBe("# mine\nregion: us-east-1\ntelemetry: true\n");
    expect(t.stdout()).toContain("telemetry set in");
    expect(await t.run("devbox", "config", "set", "telemetry", "false")).toBe(0);
    expect(written["/home/u/.config/pylot-devboxes/config.yaml"]).toContain("telemetry: false");
    expect(await t.run("devbox", "config", "set", "telemetry", "maybe")).toBe(2);
    expect(await t.run("devbox", "config", "set", "bucket", "x")).toBe(2);
    expect(t.stderr()).toMatch(/pylot devbox init/);
    expect(written["/home/u/.config/pylot-devboxes/config.yaml"]).not.toContain("bucket");
  });
});

describe("bake builds", () => {
  const baked = parseRecipe({
    name: "app",
    repos: [{ repo: "acme/web" }, { repo: "acme/infra", ref: "main", path: "ops" }],
    image: { dockerfile: "docker/app.Dockerfile" },
    source: "bake",
    bake: { script: ".devbox/bake.sh", secrets: true },
  });

  it("passes the Dockerfile contents read relative to the recipe", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, image: { dockerfile: "web.Dockerfile" } });
    t.files["web:web.Dockerfile"] = "FROM ruby:3.3-slim\n";
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.provider.specs[0]!.dockerfile).toBe("FROM ruby:3.3-slim\n");
    expect(t.provider.specs[0]!.sources).toBeUndefined();
    expect(t.fetched).toEqual([]);
  });

  it("fails clearly when the Dockerfile is missing", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, image: { dockerfile: "nope.Dockerfile" } });
    expect(await t.run("devbox", "build", "web")).toBe(1);
    expect(t.stderr()).toContain("nope.Dockerfile");
    expect(t.provider.specs).toHaveLength(0);
  });

  it("archives each repo at its SHA, keyed by repo path, and records bake flags", async () => {
    const t = setup();
    t.recipes.app = baked;
    t.files["app:docker/app.Dockerfile"] = "FROM debian\n";
    expect(await t.run("devbox", "build", "app", "--source-dir", "acme/infra=/src/infra")).toBe(0);
    expect(t.sourceDirsSeen).toEqual([{ "acme/infra": "/src/infra" }]);
    const spec = t.provider.specs[0]!;
    // acme/web resolves via ls-remote; acme/infra only through the local checkout.
    expect(t.fetched).toEqual([`acme/web@${"a".repeat(40)}`, `acme/infra@${"d".repeat(40)}`]);
    expect(Object.keys(spec.sources!)).toEqual(["web", "ops"]);
    expect(new TextDecoder().decode(spec.sources!.ops)).toBe(`zip:acme/infra@${"d".repeat(40)}`);
    expect(spec.repoShas).toEqual({
      "acme/web": "a".repeat(40),
      "acme/infra": "d".repeat(40),
      "pylot:source": "bake",
      "pylot:bake-secrets": "true",
    });
  });

  it("trims a cone-sparse repo's archive to the cone; patterns keep the full tree with a note", async () => {
    const t = setup();
    t.recipes.app = parseRecipe({
      name: "app",
      repos: [{ repo: "acme/web", clone: { sparse: ["apps/web"] } }, { repo: "acme/web2", path: "w2", clone: { sparse: { patterns: ["/*", "!/archive/"] } } }],
      source: "bake",
    });
    expect(await t.run("devbox", "build", "app", "--source-dir", "acme/web2=/src/w2")).toBe(0);
    const sources = t.provider.specs[0]!.sources!;
    expect(readZip(sources.web!).map((f) => f.path)).toEqual(["README", "apps/web/a.ts"]);
    expect(readZip(sources.w2!).map((f) => f.path)).toHaveLength(4);
    expect(t.stderr()).toContain("archiving acme/web@aaaaaaa (sparse: apps/web)");
    expect(t.stderr()).toContain("note: acme/web2 uses sparse patterns");
  });

  it("refuses to bake an unresolvable repo", async () => {
    const t = setup();
    t.recipes.app = baked;
    t.files["app:docker/app.Dockerfile"] = "FROM debian\n";
    expect(await t.run("devbox", "build", "app")).toBe(1);
    expect(t.stderr()).toContain("cannot resolve acme/infra@main");
    expect(t.provider.specs).toHaveLength(0);
  });

  it("rejects --source-dir on clone recipes and malformed values", async () => {
    const t = setup();
    expect(await t.run("devbox", "build", "web", "--source-dir", "acme/web=/x")).toBe(1);
    expect(t.stderr()).toContain("source: bake");
    expect(await t.run("devbox", "build", "web", "--source-dir", "nope")).toBe(1);
    expect(t.stderr()).toContain("repo=path");
  });

  it("builds shows bake and bake+secrets, hiding the flag keys", async () => {
    const t = setup();
    t.provider.builds = [
      { ...succeeded("b1", ago(60)), repoShas: { "acme/web": "0123456789", "pylot:source": "bake" } },
      { ...succeeded("b2", ago(30)), repoShas: { "acme/web": "0123456789", "pylot:source": "bake", "pylot:bake-secrets": "true" } },
    ];
    await t.run("devbox", "builds");
    expect(t.stdout()).toContain("b2     web     succeeded  30s ago  bake+secrets  acme/web@0123456\n");
    expect(t.stdout()).toContain("b1     web     succeeded  1m ago   bake          acme/web@0123456\n");
    expect(t.stdout()).not.toContain("pylot:");
  });
});

describe("up payload and endpoint", () => {
  it("carries source, unexpanded env and the provider host suffix", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, source: "bake", env: { APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}" } });
    (t.provider as unknown as { hostSuffix: () => string }).hostSuffix = () => ".lambda-microvm.us-east-1.on.aws";
    t.provider.builds = [succeeded("b1", ago(10))];
    expect(await t.run("devbox", "up", "web")).toBe(0);
    const p = JSON.parse(t.provider.created[0]!.bootPayload) as BootPayload;
    expect(p.source).toBe("bake");
    expect(p.env).toEqual({ APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}" });
    expect(p.hostSuffix).toBe(".lambda-microvm.us-east-1.on.aws");
  });

  it("--wait prints the endpoint host once ready; stdout stays the id", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "ready" }];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      info.endpointHost = "abc.lambda-microvm.us-east-1.on.aws";
      return info;
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.stdout()).toBe(`${NEW_ID}\n`);
    expect(t.stderr()).toContain("endpoint abc.lambda-microvm.us-east-1.on.aws\n");
  });

  it("status shows the endpoint host", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { endpointHost: "h.example.on.aws" })];
    await t.run("devbox", "status", "aaa");
    expect(t.stdout()).toMatch(/endpoint\s+h\.example\.on\.aws/);
  });
});

describe("ls --all", () => {
  it("hides unmanaged instances by default with a hint, shows them and terminated with --all", async () => {
    const t = setup();
    t.provider.boxes = [
      box(ID_A),
      box(ID_B, { tags: { "pylot-devboxes:unmanaged": "true" }, providerId: "vm-orphan" }),
      box(NEW_ID, { recipe: "" }),
      box(ID_A2, { state: "terminated" }),
    ];
    await t.run("devbox", "ls");
    expect(t.stdout()).not.toContain("unmanaged");
    expect(t.stdout()).not.toContain("terminated");
    expect(t.stderr()).toContain("2 unmanaged instance(s) not shown");
    await t.run("devbox", "ls", "--all");
    expect(t.stdout()).toContain("web (unmanaged)");
    expect(t.stdout()).toMatch(/cccccccc  \(unmanaged\)/);
    expect(t.stdout()).toContain("terminated");
  });
});

describe("forward command", () => {
  function withForward(t: ReturnType<typeof setup>) {
    const started: Array<{ localPort: number; endpoint: () => Promise<unknown> }> = [];
    t.deps.forward = async (o) => {
      started.push(o);
      if (o.localPort === 3000 && started.length === 1 && (t as { busy?: boolean }).busy) {
        throw Object.assign(new Error("in use"), { code: "EADDRINUSE" });
      }
      const port = o.localPort || 49152;
      return { server: undefined as never, port, url: `http://127.0.0.1:${port}`, close: async () => {} };
    };
    t.deps.untilInterrupted = async () => {};
    return started;
  }

  it("validates the port against recipe.ports and the runtime port", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, ports: [3000] });
    t.provider.boxes = [box(ID_A)];
    withForward(t);
    expect(await t.run("devbox", "forward", "aaa", "5432")).toBe(1);
    expect(t.stderr()).toContain("port 5432 is not forwardable");
    expect(t.stderr()).toContain("allowed 3000, 8080");
    expect(await t.run("devbox", "forward", "aaa", "http")).toBe(1);
    expect(t.stderr()).toContain("must be a port number");
  });

  it("uses endpointForPort when the provider has it and prints the local URL", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, ports: [3000] });
    t.provider.boxes = [box(ID_A)];
    const asked: number[] = [];
    (t.provider as unknown as { endpointForPort: (id: string, p: number) => Promise<unknown> }).endpointForPort = async (_id, p) => {
      asked.push(p);
      return { baseUrl: "https://x", headers: {} };
    };
    const started = withForward(t);
    expect(await t.run("devbox", "forward", "aaa", "3000")).toBe(0);
    expect(t.stdout()).toBe("http://127.0.0.1:3000\n");
    await started[0]!.endpoint();
    expect(asked).toEqual([3000]);
  });

  it("falls back to endpoint() for the runtime port only", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, ports: [3000] });
    t.provider.boxes = [box(ID_A)];
    const started = withForward(t);
    expect(await t.run("devbox", "forward", "aaa", "3000")).toBe(1);
    expect(t.stderr()).toContain("cannot forward port 3000");
    expect(await t.run("devbox", "forward", "aaa", "8080", "--local-port", "9000")).toBe(0);
    expect(started[0]!.localPort).toBe(9000);
    expect(await started[0]!.endpoint()).toEqual({ baseUrl: `https://${ID_A}.example`, headers: { "x-proxy": "t" } });
  });

  it("falls back to a free local port when the default one is busy", async () => {
    const t = setup();
    t.recipes.web = parseRecipe({ ...recipeWeb, ports: [3000] });
    t.provider.boxes = [box(ID_A)];
    (t.provider as unknown as { endpointForPort: () => Promise<unknown> }).endpointForPort = async () => ({ baseUrl: "https://x", headers: {} });
    (t as { busy?: boolean }).busy = true;
    const started = withForward(t);
    expect(await t.run("devbox", "forward", "aaa", "3000")).toBe(0);
    expect(started.map((s) => s.localPort)).toEqual([3000, 0]);
    expect(t.stdout()).toBe("http://127.0.0.1:49152\n");
  });

  it("refuses terminated devboxes with the gone code (KTD3)", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "terminated" })];
    withForward(t);
    expect(await t.run("devbox", "forward", "aaa", "8080")).toBe(3);
    expect(t.stderr()).toContain("is terminated");
  });
});

describe("logs", () => {
  const SOURCE: LogSource = { region: "us-east-1", logGroupName: "/aws/lambda-microvms/ns-web", streamContains: "vm-aaaa", startTime: 1000 };

  function withLogs(t: ReturnType<typeof setup>, pages: LogEvent[][]) {
    const filters: FilterLogEventsRequest[] = [];
    const client: LogsClient = {
      async describeLogStreams() {
        return { logStreams: [{ logStreamName: "2026/10/11/[3]vm-aaaa" }, { logStreamName: "2026/10/11/[3]vm-other" }] };
      },
      async filterLogEvents(req) {
        filters.push(req);
        return { events: pages.shift() ?? [] };
      },
    };
    const regions: string[] = [];
    t.deps.logs = async () => (region) => {
      regions.push(region);
      return client;
    };
    const p = t.provider as unknown as Record<string, unknown>;
    p.logSource = async (id: string) => ({ ...SOURCE, streamContains: `vm-${id.slice(0, 4)}` });
    p.buildLogSource = async (id: string) => ({ region: "us-east-1", logGroupName: "/aws/lambda-microvms/ns-web", logStreamNamePrefix: `${id.split("@")[1]}/` });
    return { filters, regions };
  }

  const ev = (ts: number, message: string, id = String(ts)): LogEvent => ({ timestamp: ts, message: `${message}\n`, eventId: id, logStreamName: "s" });

  it("prints the devbox's runtime stream events, oldest first", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const { filters, regions } = withLogs(t, [[ev(2000, "boot: clone"), ev(1500, "boot: credentials")]]);
    expect(await t.run("devbox", "logs", "aaa")).toBe(0);
    expect(t.stdout()).toBe("1970-01-01T00:00:01.500Z boot: credentials\n1970-01-01T00:00:02.000Z boot: clone\n");
    expect(regions).toEqual(["us-east-1"]);
    expect(filters[0]).toEqual({ logGroupName: "/aws/lambda-microvms/ns-web", logStreamNames: ["2026/10/11/[3]vm-aaaa"], startTime: 1000 });
  });

  it("--follow polls from the last timestamp, skipping events already printed, until interrupted", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const { filters } = withLogs(t, [[ev(2000, "one")], [ev(2000, "one"), ev(3000, "two")]]);
    let polls = 0;
    t.deps.untilInterrupted = () => new Promise<void>((resolve) => (t.deps.clock.sleep = async () => void (++polls === 3 && resolve())));
    expect(await t.run("devbox", "logs", "aaa", "--follow")).toBe(0);
    expect(t.stdout()).toBe("1970-01-01T00:00:02.000Z one\n1970-01-01T00:00:03.000Z two\n");
    expect(filters.map((f) => f.startTime)).toEqual([1000, 2000, 3000]);
  });

  it("explains when the provider has no logs", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "logs", "aaa")).toBe(1);
    expect(t.stderr()).toContain("does not expose logs");
  });

  it("builds --logs reads the build's streams by image version", async () => {
    const t = setup();
    t.provider.builds = [succeeded("web@3", ago(100)), succeeded("web@4", ago(10))];
    const { filters } = withLogs(t, [[ev(5000, "#5 RUN npm install")]]);
    expect(await t.run("devbox", "builds", "web", "--logs", "3")).toBe(0);
    expect(filters[0]).toEqual({ logGroupName: "/aws/lambda-microvms/ns-web", logStreamNamePrefix: "3/" });
    expect(t.stdout()).toContain("RUN npm install");
    expect(await t.run("devbox", "builds", "--logs", "web@")).toBe(1);
    expect(t.stderr()).toContain("ambiguous");
  });
});

describe("guardrails", () => {
  it("up refuses past maxConcurrent live devboxes unless --force; terminated and failed do not count", async () => {
    const t = setup({ config: { maxConcurrent: 2 } });
    t.provider.builds = [succeeded("b1", ago(100))];
    t.provider.boxes = [box(ID_A), box(ID_B, { state: "suspended" }), box(ID_A2, { state: "terminated" })];
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stderr()).toContain("2 devbox(es) are already live (maxConcurrent 2)");
    expect(t.sessions).toHaveLength(0);
    expect(await t.run("devbox", "up", "web", "--force")).toBe(0);
    expect(t.provider.created).toHaveLength(1);
  });

  it("defaults to 5 and 0 disables the check", async () => {
    const many = Array.from({ length: 5 }, (_, i) => box(`dddddddd-0000-4000-8000-00000000000${i}`));
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(100))];
    t.provider.boxes = [...many];
    expect(await t.run("devbox", "up", "web")).toBe(1);
    const off = setup({ config: { maxConcurrent: 0 } });
    off.provider.builds = [succeeded("b1", ago(100))];
    off.provider.boxes = [...many];
    expect(await off.run("devbox", "up", "web")).toBe(0);
  });

  it("down --orphans lists live unmanaged VMs and only terminates them with --yes", async () => {
    const t = setup();
    t.provider.boxes = [
      box(ID_A),
      box("microvm-orphan1", { providerId: "microvm-orphan1", tags: { "pylot-devboxes:unmanaged": "true" } }),
      box("microvm-orphan2", { providerId: "microvm-orphan2", tags: { "pylot-devboxes:unmanaged": "true" }, state: "terminated" }),
    ];
    expect(await t.run("devbox", "down", "--orphans")).toBe(0);
    expect(t.stderr()).toContain("microvm-orphan1");
    expect(t.stderr()).not.toContain("microvm-orphan2");
    expect(t.stderr()).toContain("1 unmanaged instance(s) would be terminated; rerun with --yes");
    expect(t.provider.calls).toEqual([]);
    expect(await t.run("devbox", "down", "--orphans", "--yes")).toBe(0);
    expect(t.provider.calls).toEqual(["terminate:microvm-orphan1"]);
    expect(await t.run("devbox", "down", ID_A, "--orphans")).toBe(1);
    expect(await t.run("devbox", "down")).toBe(1);
  });

  it("id prefixes prefer live devboxes over terminated history", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A), box(ID_A2, { state: "terminated" })];
    expect(await t.run("devbox", "suspend", "aaaa")).toBe(0);
    expect(t.provider.calls).toContain(`suspend:${ID_A}`);
    expect(await t.run("devbox", "status", "aaaabbbb")).toBe(0);
    expect(t.stdout()).toContain("terminated");
  });
});

describe("subscription-only routes", () => {
  it.each([["--codex-backend", "openai"], ["--no-direct"], ["--harness", "opencode"]])("rejects deferred route request %s before creating a session", async (...flags) => {
    const t = setup();
    // A refused --codex-backend/--harness choice is a commander usage error (2); --no-direct is refused by up itself (1).
    expect(await t.run("devbox", "up", "web", ...flags)).toBe(flags[0] === "--no-direct" ? 1 : 2);
    expect(t.sessions).toHaveLength(0);
  });
});

describe("restore route authority", () => {
  it.each([undefined, "proxy"] as const)("rejects missing or deferred predecessor route %s", async (harnessAccess) => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [box(ID_A, { state: "terminated", harnessAccess })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(1);
    expect(t.sessions).toHaveLength(0);
    expect(t.stderr()).toContain("migrate explicitly");
  });
  it("holds custody while the predecessor is still suspended", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [box(ID_A, { state: "suspended", createdAt: ago(4 * 3600) })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(1);
    expect(t.sessions).toHaveLength(0);
    expect(t.stderr()).toContain("confirmed terminated");
  });
});

describe("machine-readable native readbacks", () => {
  it("turn --json returns actual stored events", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const stored = turn("turn-actual", { events: [{ type: "done", exitCode: 0 }], sessionId: "native-session" });
    t.runtime.turnList = [stored];
    expect(await t.run("devbox", "turn", "aaaa", "turn-actual", "--json")).toBe(0);
    expect(JSON.parse(t.stdout())).toEqual(stored);
  });
  it("turns --json returns stored summaries with event counts", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("actual", { events: [{ type: "done", exitCode: 0 }] })];
    expect(await t.run("devbox", "turns", "aaaa", "--json")).toBe(0);
    expect(JSON.parse(t.stdout())).toEqual(await t.runtime.turns());
  });
  it("status --json returns authoritative provider metadata and runtime status", async () => {
    const t = setup();
    const info = box(ID_A);
    t.provider.boxes = [info];
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(JSON.parse(t.stdout())).toEqual({ providerName: "fake", provider: info, runtime: await t.runtime.status() });
  });
});


describe("repeated native route restore", () => {
  it("preserves Codex direct route A → B → C using provider metadata", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [box(ID_A, { state: "terminated", harness: "codex", model: "native-model", tags: { [TAGS.harness]: "claude" } })];
    expect(await t.run("devbox", "resume", "aaaa")).toBe(0);
    const b = t.provider.created[0]!;
    t.provider.boxes = [box(b.devboxId, { harness: b.harness, harnessAccess: b.harnessAccess, model: b.model, state: "terminated", tags: b.tags! })];
    t.deps.newId = () => "dddddddd-5555-4555-8555-555555555555";
    expect(await t.run("devbox", "resume", b.devboxId)).toBe(0);
    const c = t.provider.created[1]!;
    for (const created of [b, c]) {
      expect(created).toMatchObject({ harness: "codex", harnessAccess: "direct", model: "native-model" });
      expect(JSON.parse(created.bootPayload)).toMatchObject({ harnessAccess: "direct", codexBackend: "chatgpt" });
    }
    expect(c.devboxId).not.toBe(b.devboxId);
    expect(c.restoreFrom).toBe(b.devboxId);
  });
});


it("outside checkpoint command fails incomplete persistence and exports exact result", async () => {
  const s = setup();
  s.provider.boxes = [box(ID_A)];
  s.runtime.persistResult = { at: NOW.toISOString(), ok: true, branches: [], sessionArchived: false };
  expect(await s.run("devbox", "persist", ID_A, "--json")).toBe(1);
  expect(JSON.parse(s.stdout()).sessionArchived).toBe(false);
});

describe("operations layer characterization (exact CLI output)", () => {
  it("up --wait prints the id on stdout and the boot sequence on stderr, in order", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "waiting" }, { phase: "clone" }, { phase: "clone" }, { phase: "ready" }];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => ({ ...(await create(c)), endpointHost: "h.example" });
    expect(await t.run("devbox", "up", "web", "--harness", "codex", "--wait")).toBe(0);
    expect(t.stdout()).toBe(`${NEW_ID}\n`);
    expect(t.stderr()).toBe(
      "devbox cccccccc booting from build b1 (codex, gpt-5-codex)\ndevbox cccccccc: booting\ndevbox cccccccc: clone\ndevbox cccccccc: ready\nendpoint h.example\n",
    );
    expect(t.sleeps).toEqual([2000, 2000, 2000]);
  });

  it("up --wait reports a boot failure after its phase line", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed", error: "clone failed" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.stderr()).toBe("devbox cccccccc booting from build b1 (claude)\ndevbox cccccccc: failed\nerror: clone failed\n" +
        "boot failed; terminated devbox cccccccc (its logs stay readable: pylot devbox logs cccccccc-4444-4444-8444-444444444444; pass --keep-failed to keep a failed box)\n");
  });

  it("up --wait stops when the devbox is no longer live", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      info.state = "failed";
      return info;
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(3); // KTD2: the box is gone
    expect(t.stderr()).toBe("devbox cccccccc booting from build b1 (claude)\ndevbox cccccccc is failed\n" +
        "the VM stopped before its runtime answered (a provider/VM boot failure; there is no shell). Retained logs: pylot devbox logs cccccccc\n" +
        "boot failed; terminated devbox cccccccc (its logs stay readable: pylot devbox logs cccccccc-4444-4444-8444-444444444444; pass --keep-failed to keep a failed box)\n");
  });

  it("up --wait times out when the runtime never answers", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.status = async () => { throw new Error("connect refused"); };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.stderr()).toBe("devbox cccccccc booting from build b1 (claude)\ntimed out waiting for devbox cccccccc to be ready\n" +
        "it did not report ready in time; devbox cccccccc was left running. Terminate it: pylot devbox down cccccccc-4444-4444-8444-444444444444\n");
    expect(t.sleeps.every((s) => s === 2000)).toBe(true);
    expect(t.sleeps.length).toBe(451);
  });

  it("up refuses past maxConcurrent with the full guidance message", async () => {
    const t = setup({ config: { maxConcurrent: 1 } });
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "up", "web")).toBe(1);
    expect(t.stdout()).toBe("");
    expect(t.stderr()).toBe(
      "error: 1 devbox(es) are already live (maxConcurrent 1). Stop some (pylot devbox ls; pylot devbox down <id>), pass --force, or raise maxConcurrent (PYLOT_DEVBOXES_MAX_CONCURRENT).\n",
    );
  });

  it("wait prints events on stdout and the end error on stderr", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = [{ type: "text", text: "partial" }];
    t.runtime.ends["t1"] = { turnId: "t1", status: "failed", error: "harness crashed" };
    expect(await t.run("devbox", "wait", "aaa")).toBe(1);
    expect(t.stdout()).toBe("partial\n");
    expect(t.stderr()).toBe("error: harness crashed\n");
  });

  it("a stream that drops after done reconnects and takes the end frame's outcome, without asking for the turn", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = [{ type: "done", exitCode: 0 }];
    t.runtime.connects["t1"] = [{ upTo: 1, then: "drop" }];
    t.runtime.ends["t1"] = { turnId: "t1", status: "failed", error: "protected persistence failed" };
    expect(await t.run("devbox", "wait", "aaa")).toBe(1);
    expect(t.stdout()).toBe("› done\n");
    expect(t.stderr()).toBe("error: protected persistence failed\n");
    expect(t.runtime.hits.filter((h) => h.startsWith("events") || h.startsWith("turn:"))).toEqual(["events:t1", "events:t1@0"]);
  });

  it("an unknown prefix fails with the resolver message", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "wait", "zzz")).toBe(1);
    expect(t.stderr()).toBe('error: no devbox matches "zzz"\n');
  });
});

describe("never wake a suspended or gone devbox (KTD3)", () => {
  const CAPS: RuntimeInfo = { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] };
  const runtimeVerbs: [string, string[]][] = [
    ["wait", ["wait", "aaaa"]],
    ["wait <turn>", ["wait", "aaaa", "t1"]],
    ["prompt", ["prompt", "aaaa", "hello"]],
    ["prompt --wait", ["prompt", "aaaa", "hello", "--wait"]],
    ["turns", ["turns", "aaaa"]],
    ["turn --json", ["turn", "aaaa", "t1", "--json"]],
    ["persist", ["persist", "aaaa", "--json"]],
    ["abort", ["abort", "aaaa"]],
    ["abort <turn>", ["abort", "aaaa", "t1"]],
    ["auth-renew", ["auth-renew", "aaaa"]],
    ["forward", ["forward", "aaaa", "8080"]],
  ];

  function asleep(state: DevboxInfo["state"]) {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state, runtime: CAPS, harness: "codex" })];
    t.runtime.turnList = [turn("t1")];
    t.deps.forward = async () => {
      throw new Error("forward must not start");
    };
    t.deps.untilInterrupted = async () => {};
    return t;
  }

  for (const state of ["suspended", "suspending"] as const) {
    for (const [name, args] of runtimeVerbs) {
      it(`${name} on a ${state} box exits 3 with a resume hint and makes zero runtime calls`, async () => {
        const t = asleep(state);
        expect(await t.run("devbox", ...args)).toBe(3);
        expect(t.runtime.hits).toEqual([]);
        expect(t.provider.endpoints).toEqual([]);
        expect(t.provider.calls).toEqual([]);
        expect(t.stdout()).toBe("");
        expect(t.stderr()).toContain(`devbox aaaaaaaa is ${state}`);
        expect(t.stderr()).toContain("pylot devbox resume aaaaaaaa");
      });
    }
  }

  for (const state of ["terminated", "terminating", "failed"] as const) {
    it(`wait and prompt on a ${state} box exit 3 with the next step and no runtime calls`, async () => {
      for (const args of [["wait", "aaaa"], ["prompt", "aaaa", "x", "--resume"]]) {
        const t = asleep(state);
        expect(await t.run("devbox", ...args)).toBe(3);
        expect(t.runtime.hits).toEqual([]);
        expect(t.provider.endpoints).toEqual([]);
        expect(t.provider.calls).toEqual([]);
        expect(t.stderr()).toContain(`devbox aaaaaaaa is ${state}`);
        expect(t.stderr()).toMatch(/pylot devbox (resume|logs) aaaaaaaa/);
      }
    });
  }

  it("forward on a terminated box exits 3 instead of reaching the endpoint", async () => {
    const t = asleep("terminated");
    expect(await t.run("devbox", "forward", "aaaa", "8080")).toBe(3);
    expect(t.stderr()).toContain("is terminated");
  });

  it("wait --resume on a suspended box resumes it, waits for ready, then streams", async () => {
    const t = asleep("suspended");
    t.runtime.turnList = [turn("t1", { status: "running" })];
    t.runtime.streams["t1"] = [{ type: "text", text: "after resume" }];
    t.runtime.ends["t1"] = { turnId: "t1", status: "done" };
    expect(await t.run("devbox", "wait", "aaaa", "--resume")).toBe(0);
    expect(t.provider.calls).toEqual([`resume:${ID_A}`]);
    expect(t.stdout()).toBe("after resume\n");
    expect(t.stderr()).toBe("devbox aaaaaaaa: resuming\ndevbox aaaaaaaa: ready\n");
    expect(t.runtime.hits.at(-1)).toBe("events:t1");
  });

  it("prompt --resume on a suspended box resumes it before prompting", async () => {
    const t = asleep("suspended");
    expect(await t.run("devbox", "prompt", "aaaa", "go", "--resume")).toBe(0);
    expect(t.provider.calls).toEqual([`resume:${ID_A}`]);
    expect(t.runtime.prompts).toEqual([{ prompt: "go" }]);
    expect(t.stdout()).toBe("t-new\n");
  });

  it("--resume on a ready box changes nothing", async () => {
    const t = asleep("ready");
    expect(await t.run("devbox", "prompt", "aaaa", "go", "--resume")).toBe(0);
    expect(t.provider.calls).toEqual([]);
    expect(t.runtime.hits).toEqual(["prompt"]);
  });

  it("status on a suspended box reads provider state only and keeps exit 0", async () => {
    const t = asleep("suspended");
    const info = t.provider.boxes[0]!;
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(t.stdout()).toBe(JSON.stringify({ providerName: "fake", provider: info }) + "\n");
    expect(t.runtime.hits).toEqual([]);
    expect(t.provider.endpoints).toEqual([]);
  });
});

describe("runtime capabilities (KTD4)", () => {
  const CAPS: RuntimeInfo = { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] };

  it("status --json passes the capability report through and records it into metadata once", async () => {
    const t = setup();
    const info = box(ID_A);
    t.provider.boxes = [info];
    t.runtime.statuses = [{ runtime: CAPS }];
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(JSON.parse(t.stdout())).toEqual({ providerName: "fake", provider: info, runtime: await t.runtime.status() });
    expect(JSON.parse(t.stdout()).runtime.runtime).toEqual(CAPS);
    expect(t.provider.recorded).toEqual([[ID_A, CAPS]]);
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(t.provider.recorded).toHaveLength(1);
  });

  it("status --json on a legacy runtime is byte-identical to before and marks the box legacy", async () => {
    const t = setup();
    const info = box(ID_A);
    t.provider.boxes = [info];
    const legacy = { devboxId: "x", phase: "ready", harness: "claude", busy: false, turns: 0, phases: [] };
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(t.stdout()).toBe(JSON.stringify({ providerName: "fake", provider: info, runtime: legacy }) + "\n");
    expect(t.provider.recorded).toEqual([[ID_A, null]]);
  });

  it("status shows the hook authentication mode, warns when it is degraded, and --json passes it through", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const degraded = { ...CAPS, hookAuth: "degraded" } as RuntimeInfo;
    t.runtime.statuses = [{ runtime: degraded }];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout()).toMatch(/hook auth\s+degraded/);
    expect(t.stderr()).toMatch(/warning: .*hook/i);
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(JSON.parse(t.stdout().trimEnd().split("\n").at(-1)!).runtime.runtime.hookAuth).toBe("degraded");
  });

  it("status shows a uid hook mode without a warning, and nothing for a runtime without the field", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ runtime: { ...CAPS, hookAuth: "uid" } as RuntimeInfo }];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout()).toMatch(/hook auth\s+uid/);
    expect(t.stderr()).not.toMatch(/warning/i);
    const legacy = setup();
    legacy.provider.boxes = [box(ID_A)];
    legacy.runtime.statuses = [{ runtime: CAPS }];
    expect(await legacy.run("devbox", "status", "aaaa")).toBe(0);
    expect(legacy.stdout()).not.toMatch(/hook auth/i);
    expect(legacy.stderr()).not.toMatch(/warning/i);
  });

  it("does not record capabilities before the runtime is ready", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "booting" })];
    t.runtime.statuses = [{ phase: "clone", runtime: CAPS }];
    expect(await t.run("devbox", "status", "aaaa", "--json")).toBe(0);
    expect(t.provider.recorded).toEqual([]);
  });

  it("up --wait records the capability report at boot", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "clone" }, { phase: "ready", runtime: CAPS }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.stdout()).toBe(`${NEW_ID}\n`);
    expect(t.provider.recorded).toEqual([[NEW_ID, CAPS]]);
  });

  it("wait records the capability report the first time it reaches a ready box, and only then", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t1")];
    t.runtime.statuses = [{ runtime: CAPS }];
    expect(await t.run("devbox", "wait", "aaaa")).toBe(0);
    expect(t.provider.recorded).toEqual([[ID_A, CAPS]]);
    t.runtime.hits = [];
    expect(await t.run("devbox", "wait", "aaaa")).toBe(0);
    expect(t.provider.recorded).toHaveLength(1);
    expect(t.runtime.hits).not.toContain("status");
  });

  it("build stamps the bundler's runtime version into the build spec", async () => {
    const t = setup();
    t.deps.bundler = { version: "2.1.0", bundle: async () => new Uint8Array([1]) };
    expect(await t.run("devbox", "build", "web")).toBe(0);
    expect(t.provider.specs[0]!.runtimeVersion).toBe("2.1.0");
  });
});

describe("turn exit codes stay as today (release pin)", () => {
  for (const [status, code] of [["done", 0], ["running", 0], ["queued", 0], ["failed", 1], ["aborted", 1]] as const) {
    it(`turn --json exits ${code} for a ${status} turn`, async () => {
      const t = setup();
      t.provider.boxes = [box(ID_A)];
      t.runtime.turnList = [turn("t1", { status })];
      expect(await t.run("devbox", "turn", "aaaa", "t1", "--json")).toBe(code);
      expect(await t.run("devbox", "turn", "aaaa", "t1")).toBe(code);
    });
  }
});

describe("--out turn files (U4)", () => {
  const T = "dddddddd-5555-4555-8555-555555555555";
  const stored: HarnessEvent[] = [
    { type: "text", text: "one" },
    { type: "tool_use", id: "u1", name: "Bash", input: { command: "ls" } },
    { type: "tool_result", id: "u1", name: "Bash", output: "a" },
    { type: "usage", inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
    { type: "done", exitCode: 0, result: "all good" },
  ];
  const outDir = () => mkdtemp(join(tmpdir(), "cli-out-"));
  const jsonl = async (p: string) => (await readFile(p, "utf8")).trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("wait --out after a dropped stream writes every stored event and result done, printing only the summary line", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn(T, { events: stored, result: "all good", startedAt: ago(70), finishedAt: ago(10) })];
    t.runtime.streams[T] = stored;
    t.runtime.connects[T] = [{ upTo: 1, then: "drop" }];
    const path = join(await outDir(), "sub", "turn.jsonl");
    expect(await t.run("devbox", "wait", "aaaa", T, "--out", path)).toBe(0);
    const lines = await jsonl(path);
    expect(lines[0]).toMatchObject({ kind: "header", devbox: ID_A, turn: T, region: "us-east-1" });
    expect(lines.filter((l) => l.kind === "event").map((l) => l.event)).toEqual(stored);
    expect(lines.at(-1)).toMatchObject({ kind: "result", status: "done", exit: 0, finalMessage: "all good" });
    expect(t.stdout()).toBe(`turn ${T} done exit=0 tokens=100/20 cost=$0.0100 duration=1m out=${path}\n`);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("wait --out --timeout on a running turn writes status running and exits 5", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn(T, { status: "running", events: [{ type: "text", text: "working" }] })];
    t.runtime.streams[T] = [{ type: "text", text: "working" }];
    const path = join(await outDir(), "turn.jsonl");
    expect(await t.run("devbox", "wait", "aaaa", T, "--timeout", "5", "--out", path)).toBe(5);
    expect((await jsonl(path)).at(-1)).toMatchObject({ kind: "result", status: "running", exit: 5 });
    expect(t.stdout()).toContain(`turn ${T} running exit=5`);
  });

  it("prompt --out waits, then prints the turn id and the summary line; .md writes Markdown", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.newTurnId = T;
    t.runtime.turnList = [turn(T, { events: stored, result: "all good" })];
    t.runtime.streams[T] = stored;
    const path = join(await outDir(), "turn.md");
    expect(await t.run("devbox", "prompt", "aaaa", "go", "--out", path)).toBe(0);
    expect(t.stdout()).toMatch(new RegExp(`^${T}\nturn ${T} done exit=0 .* out=${path}\n$`));
    const md = await readFile(path, "utf8");
    expect(md).toContain("## Final message\n\nall good");
    expect(md).toContain("1. `Bash`");
  });

  it("an existing file without --force exits 2 before any remote call and stays untouched; --force replaces it", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.newTurnId = T;
    t.runtime.turnList = [turn(T, { events: stored })];
    t.runtime.streams[T] = stored;
    const path = join(await outDir(), "turn.jsonl");
    await writeFile(path, "keep\n");
    for (const args of [["wait", "aaaa", T], ["prompt", "aaaa", "go"], ["turn", "aaaa", T]]) {
      expect(await t.run("devbox", ...args, "--out", path)).toBe(2);
    }
    expect(t.stderr()).toContain("already exists; pass --force");
    expect(t.runtime.hits).toEqual([]);
    expect(t.runtime.prompts).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("keep\n");
    expect(await t.run("devbox", "wait", "aaaa", T, "--out", path, "--force")).toBe(0);
    expect((await jsonl(path)).at(-1)).toMatchObject({ kind: "result", status: "done" });
  });

  it("turn --out writes the stored turn and keeps turn's pinned exit codes", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn(T, { status: "running", events: [] })];
    const path = join(await outDir(), "turn.jsonl");
    expect(await t.run("devbox", "turn", "aaaa", T, "--out", path)).toBe(0);
    expect((await jsonl(path)).at(-1)).toMatchObject({ status: "running", exit: 5 });
    expect(t.stdout()).toBe(`turn ${T} running exit=5 tokens=- cost=- duration=- out=${path}\n`);
  });

  it("--out with --json is a usage error", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "turn", "aaaa", T, "--json", "--out", join(await outDir(), "x.jsonl"))).toBe(2);
  });
});

describe("--json with region (U5)", () => {
  const json = (s: string) => JSON.parse(s) as unknown;

  it("ls --json with zero boxes prints []", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    expect(await t.run("devbox", "ls", "--json")).toBe(0);
    expect(t.stdout()).toBe("[]\n");
  });

  it("ls --json prints live managed boxes newest first, each with region; --all adds the rest flagged unmanaged", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    t.provider.boxes = [box(ID_A, { createdAt: ago(900) }), box(ID_B, { createdAt: ago(60) }), box(ID_A2, { state: "terminated" }), box(NEW_ID, { recipe: "" })];
    expect(await t.run("devbox", "ls", "--json")).toBe(0);
    const live = json(t.stdout()) as Record<string, unknown>[];
    expect(live.map((d) => d.devboxId)).toEqual([ID_B, ID_A]);
    expect(live[0]).toMatchObject({ region: "us-east-1", state: "ready", recipe: "web", harness: "claude", unmanaged: false });
    const t2 = setup({ config: { region: "us-east-1" } });
    t2.provider.boxes = t.provider.boxes;
    await t2.run("devbox", "ls", "--all", "--json");
    const all = json(t2.stdout()) as Record<string, unknown>[];
    expect(all).toHaveLength(4);
    expect(all.find((d) => d.devboxId === NEW_ID)).toMatchObject({ unmanaged: true, region: "us-east-1" });
  });

  it("a malformed-metadata warning goes to stderr and stdout still parses as JSON", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    t.provider.boxes = [box(ID_A)];
    const list = t.provider.list.bind(t.provider);
    t.provider.list = async () => {
      t.deps.out.error("warning: ignoring malformed devbox metadata s3://b/devboxes/x.json\n");
      return list();
    };
    expect(await t.run("devbox", "ls", "--json")).toBe(0);
    expect(json(t.stdout())).toHaveLength(1);
    expect(t.stderr()).toContain("malformed devbox metadata");
  });

  it("builds --json includes region, status and buildId per item; [] when empty", async () => {
    const t = setup({ config: { region: "us-east-2" } });
    expect(await t.run("devbox", "builds", "--json")).toBe(0);
    expect(t.stdout()).toBe("[]\n");
    const t2 = setup({ config: { region: "us-east-2" } });
    t2.provider.builds = [
      { ...succeeded("web@1", ago(7200)), repoShas: { "acme/web": "0123456789abcdef", "pylot:source": "bake" } },
      { ...succeeded("web@2", ago(60)), status: "failed", error: "boom" },
    ];
    expect(await t2.run("devbox", "builds", "web", "--json")).toBe(0);
    const builds = json(t2.stdout()) as Record<string, unknown>[];
    expect(builds.map((b) => [b.buildId, b.status, b.region])).toEqual([["web@2", "failed", "us-east-2"], ["web@1", "succeeded", "us-east-2"]]);
    expect(builds[1]).toMatchObject({ recipe: "web", source: "bake", repoShas: { "acme/web": "0123456789abcdef" } });
    expect(builds[0]).toMatchObject({ error: "boom" });
  });

  it("builds --json with --logs is a usage error", async () => {
    const t = setup();
    expect(await t.run("devbox", "builds", "--json", "--logs", "web@1")).toBe(2);
  });

  it("recipe ls --json lists recipes with region; [] when there are none", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    expect(await t.run("devbox", "recipe", "ls", "--json")).toBe(0);
    const recipes = json(t.stdout()) as Record<string, unknown>[];
    expect(recipes).toEqual([expect.objectContaining({ region: "us-east-1", file: "/r/web.yaml", name: "web", valid: true, error: null })]);
    expect(recipes[0]!.recipe).toMatchObject({ name: "web", harness: { default: "claude" } });
    const t2 = setup();
    delete t2.recipes.web;
    expect(await t2.run("devbox", "recipe", "ls", "--json")).toBe(0);
    expect(t2.stdout()).toBe("[]\n");
  });

  it("config --json prints values, sources and region; region is null when none is set", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    expect(await t.run("devbox", "config", "--json")).toBe(0);
    const c = json(t.stdout()) as Record<string, any>;
    expect(c).toMatchObject({ region: "us-east-1", file: "/home/u/.config/pylot-devboxes/config.yaml", fileFound: false });
    expect(c.values).toMatchObject({ bucket: { value: "my-bucket", source: "default" }, runtimeDir: { value: null, source: null } });
    const t2 = setup();
    await t2.run("devbox", "config", "--json");
    expect((json(t2.stdout()) as Record<string, unknown>).region).toBeNull();
  });
});

describe("abort (#4)", () => {
  function abortSetup(turns: Turn[]) {
    const t = setup();
    t.provider.boxes.push(box(ID_A));
    t.runtime.turnList = turns;
    return t;
  }

  it("passes a fixed abort reason and refuses unknown reasons before contact", async () => {
    const t = abortSetup([turn("t-run", { status: "running" })]);
    expect(await t.run("devbox", "abort", "aaaa", "--reason", "superseded")).toBe(0);
    expect(t.runtime.abortReason).toBe("superseded");
    const bad = abortSetup([turn("t-run", { status: "running" })]);
    expect(await bad.run("devbox", "abort", "aaaa", "--reason", "unspecified")).not.toBe(0);
    expect(bad.runtime.hits).toEqual([]);
  });

  it("aborts the running agent turn by default, waits until it has stopped and exits 0", async () => {
    const t = abortSetup([turn("t-old", { status: "done" }), turn("x-1", { kind: "exec", status: "running" }), turn("t-run", { status: "running" }), turn("t-next", { status: "queued" })]);
    expect(await t.run("devbox", "abort", "aaaa")).toBe(0);
    expect(t.runtime.aborts).toEqual(["t-run"]);
    expect(t.runtime.hits).toEqual(["turns", "abort:t-run", "turn:t-run"]);
    expect(t.stderr()).toBe("aborted turn t-run on devbox aaaaaaaa\n");
  });

  it("aborts a queued turn or a running exec named by prefix, and prints --json", async () => {
    const t = abortSetup([turn("t-run", { status: "running" }), turn("t-next", { status: "queued" }), turn("x-1", { kind: "exec", status: "running" })]);
    expect(await t.run("devbox", "abort", "aaaa", "t-ne", "--json")).toBe(0);
    expect(JSON.parse(t.stdout())).toEqual({ exit: 0, result: "aborted", status: "aborted", requested: true, kind: "turn", turn: "t-next", devbox: ID_A, region: null });
    const e = abortSetup([turn("x-1", { kind: "exec", status: "running" })]);
    expect(await e.run("devbox", "abort", "aaaa", "x-")).toBe(0);
    expect(e.stderr()).toBe("aborted exec x-1 on devbox aaaaaaaa\n");
  });

  it("refuses with exit 1 when nothing is running, naming what is queued, and sends no abort", async () => {
    const t = abortSetup([turn("t-done"), turn("t-q", { status: "queued" })]);
    expect(await t.run("devbox", "abort", "aaaa")).toBe(1);
    expect(t.runtime.aborts).toEqual([]);
    expect(t.stderr()).toContain("nothing is running on devbox aaaaaaaa; 1 queued turn(s): abort one by id (pylot devbox turns aaaaaaaa)");
    const done = abortSetup([turn("t-done")]);
    expect(await done.run("devbox", "abort", "aaaa", "t-done")).toBe(1);
    expect(done.stderr()).toContain("turn t-done already ended (done); nothing to abort");
    expect(done.runtime.aborts).toEqual([]);
  });

  it("a turn that finished on its own before the abort took effect exits 1", async () => {
    const t = abortSetup([turn("t-run", { status: "running" })]);
    t.runtime.abortOutcome = "done";
    expect(await t.run("devbox", "abort", "aaaa")).toBe(1);
    expect(t.stderr()).toBe("turn t-run on devbox aaaaaaaa finished first (done); nothing was aborted\n");
  });

  it("exits 5 when the turn is still stopping at the deadline", async () => {
    const t = abortSetup([turn("t-run", { status: "running" })]);
    t.runtime.abortOutcome = undefined;
    expect(await t.run("devbox", "abort", "aaaa")).toBe(5);
    expect(t.stderr()).toContain("abort of turn t-run on devbox aaaaaaaa accepted; it is still stopping. Check it: pylot devbox turn aaaaaaaa t-run");
  });

  it("stops polling with exit 3, without waking it, when the box is suspended while the turn stops", async () => {
    const t = abortSetup([turn("t-run", { status: "running" })]);
    t.runtime.abortOutcome = undefined;
    const abort = t.runtime.abort.bind(t.runtime);
    t.runtime.abort = async (id: string) => {
      const r = await abort(id);
      t.provider.boxes[0]!.state = "suspended";
      return r;
    };
    expect(await t.run("devbox", "abort", "aaaa")).toBe(3);
    expect(t.runtime.hits).toEqual(["turns", "abort:t-run"]);
    expect(t.provider.calls).toEqual([]);
    expect(t.stderr()).toContain("devbox aaaaaaaa became suspended while turn t-run was stopping; the abort was accepted but its outcome is unknown, and the box was not woken");
  });

  it("exits 4 when the runtime stays unreachable, saying whether the abort was delivered", async () => {
    const t = abortSetup([turn("t-run", { status: "running" })]);
    t.runtime.abortError = netErr("connect ECONNREFUSED");
    expect(await t.run("devbox", "abort", "aaaa", "--json")).toBe(4);
    expect(t.runtime.hits.filter((h) => h.startsWith("abort:"))).toHaveLength(3);
    expect(JSON.parse(t.stdout())).toMatchObject({ exit: 4, result: "unreachable", requested: false, turn: "t-run" });
    expect(t.stderr()).toContain("runtime unreachable; turn t-run on devbox aaaaaaaa was not aborted: connect ECONNREFUSED");
  });
});

describe("exec (U7)", () => {
  const EXEC_RUNTIME: RuntimeInfo = { version: "2.2.0", capabilities: ["status.runtime", "turn.sse.resume", "exec"] };
  const out = (name: "stdout" | "stderr", output: string): HarnessEvent => ({ type: "tool_result", id: "x-new", name, output });
  const use: HarnessEvent = { type: "tool_use", id: "x-new", name: "exec", input: {} };

  /** A ready exec-capable box whose next exec, x-new, produces these events and ends with this status. */
  function execSetup(events: HarnessEvent[], status: Turn["status"], exec: Turn["exec"], error?: string) {
    const s = setup();
    s.provider.boxes.push(box(ID_A, { runtime: EXEC_RUNTIME }));
    s.runtime.streams["x-new"] = events;
    s.runtime.ends["x-new"] = { turnId: "x-new", status, ...(error ? { error } : {}) };
    s.runtime.turnList.push(turn("x-new", { kind: "exec", prompt: "$ cmd", status, events, startedAt: ago(10), finishedAt: ago(8), ...(exec ? { exec } : {}), ...(error ? { error } : {}) }));
    return s;
  }

  it("runs argv in the box, streams stdout and stderr live and exits 0", async () => {
    const s = execSetup([use, out("stdout", "devbox\n"), out("stderr", "note\n"), { type: "done", exitCode: 0 }], "done", { exitCode: 0, truncated: false, durationMs: 12 });
    expect(await s.run("devbox", "exec", "aaaa", "--", "id", "-un")).toBe(0);
    expect(s.runtime.execs).toEqual([{ argv: ["id", "-un"], timeoutSeconds: 600 }]);
    expect(s.stdout()).toBe("devbox\n");
    expect(s.stderr()).toBe("note\n");
  });

  it("exits with the command's exit code only when the exec itself completed", async () => {
    const s = execSetup([use, out("stdout", "x\n"), { type: "done", exitCode: 4 }], "done", { exitCode: 4, truncated: false, durationMs: 7 });
    expect(await s.run("devbox", "exec", ID_A, "--cwd", "backend", "--timeout", "30", "--json", "--", "sh", "-c", "exit 4")).toBe(4);
    expect(s.runtime.execs).toEqual([{ argv: ["sh", "-c", "exit 4"], cwd: "backend", timeoutSeconds: 30 }]);
    expect(JSON.parse(s.stdout())).toEqual({ exit: 4, command_exit: 4, stdout: "x\n", stderr: "", truncated: false, durationMs: 7, execId: "x-new", devbox: ID_A, region: null });
  });

  it("an unreachable runtime exits 4 with no command_exit, so --json tells it apart from a command's 4", async () => {
    const s = execSetup([use, out("stdout", "partial\n")], "running", undefined);
    s.runtime.connects["x-new"] = Array.from({ length: 5 }, () => netErr("connect ECONNREFUSED"));
    expect(await s.run("devbox", "exec", ID_A, "--json", "--", "sleep", "60")).toBe(4);
    expect(JSON.parse(s.stdout())).toMatchObject({ exit: 4, command_exit: null, durationMs: null });
    expect(s.stderr()).toMatch(/unreachable.*x-new/s);
  });

  it("a timed-out command exits 124 with no command_exit", async () => {
    const s = execSetup([use, { type: "done", exitCode: 124 }], "failed", { timedOut: true, truncated: false, durationMs: 2000 }, "exec timed out after 2s; its process group was killed");
    expect(await s.run("devbox", "exec", ID_A, "--timeout", "2", "--json", "--", "sleep", "30")).toBe(124);
    expect(JSON.parse(s.stdout())).toMatchObject({ exit: 124, command_exit: null, durationMs: 2000 });
    expect(s.stderr()).toMatch(/timed out after 2s/);
  });

  it("reports truncated output and an aborted exec (130)", async () => {
    const s = execSetup([use, out("stdout", "a"), { type: "warning", message: "exec output truncated at 1048576 bytes; the rest was dropped" }, { type: "done", exitCode: 130 }], "aborted", { truncated: true, durationMs: 5 }, "aborted: devbox suspending");
    expect(await s.run("devbox", "exec", ID_A, "--json", "--", "yes")).toBe(130);
    expect(JSON.parse(s.stdout())).toMatchObject({ exit: 130, command_exit: null, truncated: true, stdout: "a" });
  });

  it("refuses a legacy runtime or one without exec with exit 2: rebuild the image", async () => {
    for (const runtime of [null, { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] }]) {
      const s = setup();
      s.provider.boxes.push(box(ID_A, { runtime }));
      expect(await s.run("devbox", "exec", ID_A, "--", "true")).toBe(2);
      expect(s.stderr()).toMatch(/rebuild the image/);
      expect(s.runtime.hits).not.toContain("exec");
    }
  });

  it("asks a never-observed runtime for its capabilities first, and records them", async () => {
    const s = setup();
    s.provider.boxes.push(box(ID_A));
    s.runtime.statuses.push({ runtime: EXEC_RUNTIME });
    s.runtime.streams["x-new"] = [use, { type: "done", exitCode: 0 }];
    s.runtime.ends["x-new"] = { turnId: "x-new", status: "done" };
    s.runtime.turnList.push(turn("x-new", { kind: "exec", events: s.runtime.streams["x-new"], exec: { exitCode: 0, truncated: false, durationMs: 1 } }));
    expect(await s.run("devbox", "exec", ID_A, "--", "true")).toBe(0);
    expect(s.runtime.hits.slice(0, 2)).toEqual(["status", "exec"]);
    expect(s.provider.recorded).toEqual([[ID_A, EXEC_RUNTIME]]);

    const legacy = setup();
    legacy.provider.boxes.push(box(ID_A));
    expect(await legacy.run("devbox", "exec", ID_A, "--", "true")).toBe(2);
    expect(legacy.provider.recorded).toEqual([[ID_A, null]]);
  });

  it("never wakes a suspended box (exit 3) and rejects bad usage (exit 2)", async () => {
    const s = setup();
    s.provider.boxes.push(box(ID_A, { state: "suspended", runtime: EXEC_RUNTIME }));
    expect(await s.run("devbox", "exec", ID_A, "--", "true")).toBe(3);
    expect(s.runtime.hits).toEqual([]);
    for (const t of ["0", "3601", "1.5", "x"]) expect(await s.run("devbox", "exec", ID_A, "--timeout", t, "--", "true")).toBe(2);
    expect(await s.run("devbox", "exec", ID_A)).toBe(2);
  });

  it("explains a refusal during a checkpoint", async () => {
    const s = setup();
    s.provider.boxes.push(box(ID_A, { runtime: EXEC_RUNTIME }));
    s.runtime.execError = new RuntimeHttpError(409, "/v1/exec", JSON.stringify({ error: "exec refused: a checkpoint, native maintenance or lifecycle transition is in progress; retry after it" }));
    expect(await s.run("devbox", "exec", ID_A, "--", "true")).toBe(1);
    expect(s.stderr()).toMatch(/error: exec refused: a checkpoint.*retry after it\n$/);
  });
});

describe("watch (U6)", () => {
  const LEGACY: RuntimeInfo = { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] };
  const lines = (s: string) => s.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);

  it("prints a schema line, then JSONL records until the next turn ends, and exits with its outcome", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { runtime: LEGACY })];
    t.runtime.turnList = [turn("t-old"), turn("t1", { status: "running", startedAt: ago(5) })];
    t.runtime.streams.t1 = [{ type: "text", text: "hi" }, { type: "done", exitCode: 0 }];
    expect(await t.run("devbox", "watch", "aaaa")).toBe(0);
    const out = lines(t.stdout());
    expect(out[0]).toEqual({ schema: "pylot.devbox.watch", version: 1, devbox: ID_A, region: null });
    expect(out.slice(1).map((r) => `${r.type} ${r.turn ?? r.state}${r.index !== undefined ? ` #${r.index}` : ""}`)).toEqual([
      "devbox.state ready",
      "turn.start t1",
      "turn.event t1 #0",
      "turn.event t1 #1",
      "turn.end t1",
    ]);
    expect(out[2]).toEqual({ type: "turn.start", devbox: ID_A, turn: "t1", kind: "turn", seq: null, at: ago(5) });
    expect(t.stderr()).toBe("");
  });

  it("on a suspended box: the state record and exit 3, without a runtime call or an endpoint", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "suspended", runtime: LEGACY })];
    expect(await t.run("devbox", "watch", "aaaa")).toBe(3);
    expect(lines(t.stdout()).map((r) => r.type ?? r.schema)).toEqual(["pylot.devbox.watch", "devbox.state"]);
    expect(t.runtime.hits).toEqual([]);
    expect(t.provider.endpoints).toEqual([]);
    expect(t.stderr()).toContain("pylot devbox watch aaaaaaaa --follow");
    expect(await t.run("devbox", "watch", "aaaa", "--timeout", "0")).toBe(2);
  });
});

describe("region profiles (U11)", () => {
  const E1: RegionProfile = { name: "us-east-1", region: "us-east-1", bucket: "b1", executionRoleArn: "arn:e1", brokerDevboxUrl: "https://dev1", harnesses: ["claude", "codex"] };
  const E2: RegionProfile = { name: "us-east-2", region: "us-east-2", bucket: "b2", executionRoleArn: "arn:e2", brokerDevboxUrl: "https://dev2", harnesses: ["claude"] };

  /** Two regions, each with its own fake provider; us-east-1 is the default. */
  function regions(cache: Record<string, string> = {}) {
    const t = setup();
    const east1 = t.provider;
    const east2 = new FakeProvider();
    const byName: Record<string, FakeProvider> = { "us-east-1": east1, "us-east-2": east2 };
    const used: string[] = [];
    t.deps.config = { ...t.deps.config, config: { provider: "lambda-microvm", recipesDir: "/r", region: "us-east-1", bucket: "b1", brokerDevboxUrl: "https://dev1" }, profiles: [E1, E2], defaultRegion: "us-east-1" };
    t.deps.regional = {
      provider: async (p) => {
        used.push(p.name);
        return byName[p.name]!;
      },
      broker: async () => t.deps.broker as BrokerClient,
    };
    const rc = memoryRegionCache(cache);
    t.deps.regionCache = rc;
    return { ...t, east1, east2, used, cache: rc.entries };
  }

  it("a legacy flat config: --region naming its own region works, another region is a clear error", async () => {
    const t = setup({ config: { region: "us-east-1" } });
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "ls", "--region", "us-east-1", "--json")).toBe(0);
    expect((JSON.parse(t.stdout()) as { region: string }[])[0]!.region).toBe("us-east-1");
    expect(await t.run("devbox", "ls", "--region", "us-east-2")).toBe(1);
    expect(t.stderr()).toContain('no region profile "us-east-2"');
  });

  it("--region us-east-2 with a Codex recipe is refused (exit 2): the profile lacks codex", async () => {
    const t = regions();
    t.east2.builds = [succeeded("web@1", ago(100))];
    expect(await t.run("devbox", "up", "web", "--harness", "codex", "--region", "us-east-2")).toBe(2);
    expect(t.stderr()).toContain("region us-east-2 does not offer harness codex");
    expect(t.east2.created).toEqual([]);
    expect(t.sessions).toEqual([]);
  });

  it("--region us-east-2 boots there with that region's broker URL, and caches the id's region", async () => {
    const t = regions();
    t.east2.builds = [succeeded("web@1", ago(100))];
    expect(await t.run("devbox", "--region", "us-east-2", "up", "web")).toBe(0);
    expect(t.east1.created).toEqual([]);
    expect(JSON.parse(t.east2.created[0]!.bootPayload).brokerUrl).toBe("https://dev2");
    expect(t.cache[NEW_ID]).toBe("us-east-2");
  });

  it("auto with us-east-1 full and a Claude recipe picks us-east-2 and says why", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@3", ago(100))];
    t.east2.builds = [succeeded("web@1", ago(100))];
    t.deps.headroom = async ({ profile }) => (profile.name === "us-east-1" ? { ok: false, reason: "quota full: 8192 of 8192 MiB in use" } : { ok: true });
    expect(await t.run("devbox", "up", "web", "--region", "auto")).toBe(0);
    expect(t.east1.created).toEqual([]);
    expect(t.east2.created).toHaveLength(1);
    expect(t.stderr()).toContain("region auto: us-east-2");
    expect(t.stderr()).toContain("us-east-1: quota full: 8192 of 8192 MiB in use");
    expect(t.cache[NEW_ID]).toBe("us-east-2");
  });

  it("auto skips a region without the harness or without a succeeded build", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@3", ago(100))];
    t.east2.builds = [succeeded("web@1", ago(100))];
    expect(await t.run("devbox", "up", "web", "--harness", "codex", "--region", "auto")).toBe(0);
    expect(t.east1.created).toHaveLength(1);
    const u = regions();
    u.east2.builds = [succeeded("web@1", ago(100))];
    expect(await u.run("devbox", "up", "web", "--region", "auto")).toBe(0);
    expect(u.east2.created).toHaveLength(1);
    expect(u.stderr()).toContain("us-east-1: no succeeded build of web");
  });

  it("auto with every region full is refused with a reason per region", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@3", ago(100))];
    t.east2.builds = [succeeded("web@1", ago(100))];
    t.deps.headroom = async ({ profile }) => ({ ok: false, reason: `quota full in ${profile.name}` });
    expect(await t.run("devbox", "up", "web", "--region", "auto")).toBe(1);
    expect(t.stderr()).toContain("no region can boot web (claude) now");
    expect(t.stderr()).toContain("us-east-1: quota full in us-east-1");
    expect(t.stderr()).toContain("us-east-2: quota full in us-east-2");
    expect([...t.east1.created, ...t.east2.created]).toEqual([]);
    // No region offers the harness at all: unsupported, exit 2.
    const u = regions();
    u.deps.config = { ...u.deps.config, profiles: [{ ...E1, harnesses: ["claude"] }, E2] };
    expect(await u.run("devbox", "up", "web", "--harness", "codex", "--region", "auto")).toBe(2);
  });

  it("an id prefix matching in two regions exits 2 asking for --region; --region picks one", async () => {
    const t = regions();
    t.east1.boxes = [box(ID_A)];
    t.east2.boxes = [box(ID_A2)];
    expect(await t.run("devbox", "status", "aaaa")).toBe(2);
    expect(t.stderr()).toContain("matches devboxes in more than one region");
    expect(t.stderr()).toContain("--region");
    expect(await t.run("devbox", "status", "aaaa", "--region", "us-east-2")).toBe(0);
    expect(t.stdout()).toContain(ID_A2);
  });

  it("down <id> finds a box in another region without --region, and the cache skips the probe next time", async () => {
    const t = regions();
    t.east2.boxes = [box(ID_B)];
    expect(await t.run("devbox", "down", ID_B)).toBe(0);
    expect(t.east2.calls).toContain(`terminate:${ID_B}`);
    expect(t.east1.calls).toEqual([]);
    expect(t.cache[ID_B]).toBe("us-east-2");
    const u = regions({ [ID_B]: "us-east-2" });
    u.east2.boxes = [box(ID_B)];
    expect(await u.run("devbox", "down", ID_B)).toBe(0);
    expect(u.used).not.toContain("us-east-1");
  });

  it("down <id> whose cached region cannot be read exits 4 naming the region, never 'already gone' (other regions not-found)", async () => {
    const t = regions({ [ID_B]: "us-east-2" });
    t.east2.boxes = [box(ID_B)];
    t.east2.get = async () => {
      throw new DevboxProviderError("ThrottlingException: Rate exceeded", "transient");
    };
    expect(await t.run("devbox", "down", ID_B)).toBe(4);
    expect(t.stderr()).not.toContain("already gone");
    expect(t.stderr()).toContain("us-east-2");
    expect([...t.east1.calls, ...t.east2.calls]).not.toContain(`terminate:${ID_B}`);
    // A probed (uncached) region that cannot be read, non-transient: exit 1, still never gone.
    const u = regions();
    u.east2.boxes = [box(ID_B)];
    u.east2.get = async () => {
      throw new DevboxProviderError("AccessDeniedException: not authorized", "permanent");
    };
    expect(await u.run("devbox", "down", ID_B)).toBe(1);
    expect(u.stderr()).not.toContain("already gone");
    expect(u.stderr()).toContain("us-east-2");
  });

  it("ls lists every region with a REGION column; --json reports each record's own region; a failing region only warns", async () => {
    const t = regions();
    t.east1.boxes = [box(ID_A, { createdAt: ago(900) })];
    t.east2.boxes = [box(ID_B, { createdAt: ago(60) })];
    expect(await t.run("devbox", "ls")).toBe(0);
    expect(t.stdout()).toMatch(/REGION/);
    expect(t.stdout()).toMatch(/bbbbbbbb.*us-east-2/);
    expect(t.cache).toMatchObject({ [ID_A]: "us-east-1", [ID_B]: "us-east-2" });
    const j = regions();
    j.east1.boxes = [box(ID_A)];
    j.east2.boxes = [box(ID_B, { region: "us-east-2" })];
    expect(await j.run("devbox", "ls", "--json")).toBe(0);
    expect((JSON.parse(j.stdout()) as { devboxId: string; region: string }[]).map((d) => [d.devboxId, d.region]).sort()).toEqual([[ID_A, "us-east-1"], [ID_B, "us-east-2"]]);
    const f = regions();
    f.east1.boxes = [box(ID_A)];
    f.east2.list = async () => {
      throw new Error("AccessDenied: not authorized");
    };
    expect(await f.run("devbox", "ls", "--json")).toBe(0);
    expect(JSON.parse(f.stdout())).toHaveLength(1);
    expect(f.stderr()).toContain("us-east-2");
    expect(await f.run("devbox", "--region", "us-east-1", "ls")).toBe(0);
  });

  it("--restore-from stays in the predecessor's region: auto is pinned there, another --region is refused", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@3", ago(100))];
    t.east2.builds = [succeeded("web@1", ago(100))];
    t.east2.boxes = [box(ID_B, { state: "terminated" })];
    expect(await t.run("devbox", "up", "web", "--restore-from", ID_B, "--region", "auto")).toBe(0);
    expect(t.east2.created[0]!.restoreFrom).toBe(ID_B);
    expect(t.east1.created).toEqual([]);
    expect(t.stderr()).toContain("predecessor");
    expect(await t.run("devbox", "up", "web", "--restore-from", ID_B, "--region", "us-east-1")).toBe(2);
    expect(t.east1.created).toEqual([]);
  });

  it("build --regions all builds in every profile and reports each; one region failing does not stop the rest", async () => {
    const t = regions();
    expect(await t.run("devbox", "build", "web", "--regions", "all")).toBe(0);
    expect(t.stdout()).toBe("us-east-1/b-new\nus-east-2/b-new\n");
    expect(t.east1.calls).toContain("buildImage:web");
    expect(t.east2.calls).toContain("buildImage:web");
    const f = regions();
    f.east1.buildImage = async () => {
      throw new Error("AccessDenied: lambda:CreateMicrovmImage");
    };
    expect(await f.run("devbox", "build", "web", "--regions", "all", "--wait")).toBe(1);
    expect(f.stdout()).toBe("us-east-2/b-new\n");
    expect(f.stderr()).toContain("us-east-1: AccessDenied");
    expect(await f.run("devbox", "build", "web", "--regions", "us-east-9")).toBe(2);
  });

  it("builds prune --regions all: AccessDenied in one region skips it with a message, the other region proceeds", async () => {
    const t = regions();
    const old = (v: number, d: number): BuildRef => ({ buildId: `web@${v}.0`, recipe: "web", imageRef: `img-${v}`, status: "succeeded", createdAt: ago(d * 24 * 3600) });
    t.east1.builds = [old(2, 10), old(1, 20)];
    t.east2.builds = [old(2, 10), old(1, 20)];
    t.east1.deleteResult = async () => {
      throw new DevboxProviderError("lambda-microvm deleteBuild failed: AccessDeniedException: not authorized", "permanent", { name: "AccessDeniedException" });
    };
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "1", "--regions", "all", "--yes")).toBe(1);
    expect(t.east2.deleted).toEqual(["web@1.0"]);
    expect(t.east1.deleted).toEqual([]);
    expect(t.stdout()).toMatch(/^REGION\s+BUILD\s+STATUS/);
    expect(t.stdout()).toContain("deleted us-east-2/web@1.0");
    expect(t.stderr()).toContain("us-east-1: access denied, region skipped");

    const r = regions();
    r.east1.builds = [old(2, 10), old(1, 20)];
    r.east2.listBuilds = async () => {
      throw new DevboxProviderError("lambda-microvm listBuilds failed: AccessDeniedException: no", "permanent");
    };
    expect(await r.run("devbox", "builds", "prune", "web", "--keep", "1", "--regions", "all")).toBe(1);
    expect(r.stdout()).toMatch(/us-east-1\s+web@1\.0\s+succeeded\s+20d0h ago\s+DELETE/);
    expect(r.stderr()).toContain("us-east-2: access denied, region skipped");
  });

  it("up --build with an ambiguous prefix exits 2 before any quota read or boot, in one region and under auto", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@10", ago(50)), succeeded("web@1", ago(100))];
    t.east2.builds = [succeeded("web@1", ago(100))];
    let headroomCalls = 0;
    t.deps.headroom = async () => (headroomCalls++, { ok: true });
    expect(await t.run("devbox", "--region", "auto", "up", "web", "--build", "web@1")).toBe(2);
    expect(t.stderr()).toContain('build "web@1" is ambiguous in us-east-1');
    expect(await t.run("devbox", "--region", "us-east-1", "up", "web", "--build", "web@1")).toBe(2);
    expect(t.stderr()).toContain('build "web@1" is ambiguous (web@10, web@1)');
    expect(headroomCalls).toBe(0);
    expect(t.east1.created).toEqual([]);
    expect(t.east2.created).toEqual([]);
  });

  it("builds prune --regions all: a usage error in one region (no prune support) skips it, the others proceed, exit 1", async () => {
    const t = regions();
    const old = (v: number, d: number): BuildRef => ({ buildId: `web@${v}.0`, recipe: "web", imageRef: `img-${v}`, status: "succeeded", createdAt: ago(d * 24 * 3600) });
    t.east1.builds = [old(2, 10), old(1, 20)];
    t.east2.builds = [old(2, 10), old(1, 20)];
    (t.east2 as unknown as { buildsInUse?: unknown }).buildsInUse = undefined;
    expect(await t.run("devbox", "builds", "prune", "web", "--keep", "1", "--regions", "all", "--yes")).toBe(1);
    expect(t.east1.deleted).toEqual(["web@1.0"]);
    expect(t.east2.deleted).toEqual([]);
    expect(t.stderr()).toMatch(/us-east-2: region skipped: the .* provider cannot prune builds/);
  });

  it("builds prune refuses --region auto with a message naming prune (exit 2), before reading any region", async () => {
    const t = regions();
    t.east1.builds = [succeeded("web@1", ago(100))];
    expect(await t.run("devbox", "--region", "auto", "builds", "prune", "web", "--keep", "1")).toBe(2);
    expect(t.stderr()).toContain("builds prune takes one region (--region <name>) or several (--regions all|a,b); auto applies to up");
    expect(t.stderr()).not.toContain("build takes");
    expect(t.used).toEqual([]);
  });

  it("config with profiles keeps the KEY table first: the release harness parses every non-# line as KEY/VALUE/SOURCE", async () => {
    const t = regions();
    expect(await t.run("devbox", "config")).toBe(0);
    const lines = t.stdout().split("\n").filter((l) => l.trim() && !l.startsWith("#"));
    expect(lines.shift()).toMatch(/^KEY\s+VALUE\s+SOURCE$/);
    for (const l of lines) expect(l.trim()).toMatch(/^(\S+)\s{2,}(.*?)\s{2,}(default|file|env|-)$/);
    // The profiles still show, as comment lines.
    expect(t.stdout()).toMatch(/^# PROFILE\s+REGION/m);
    expect(t.stdout()).toMatch(/^# us-east-2\s+us-east-2\s+claude/m);
  });

  it("maxConcurrent counts live devboxes in every region; a region that cannot be listed only warns", async () => {
    const t = regions();
    t.deps.config = { ...t.deps.config, config: { ...t.deps.config.config, maxConcurrent: 2 } };
    t.east1.builds = [succeeded("web@3", ago(100))];
    t.east1.boxes = [box(ID_A)];
    t.east2.boxes = [box(ID_B), box(ID_A2, { state: "terminated" })];
    expect(await t.run("devbox", "up", "web", "--region", "us-east-1")).toBe(1);
    expect(t.stderr()).toContain("2 devbox(es) are already live (maxConcurrent 2)");
    expect(t.east1.created).toEqual([]);
    expect(t.sessions).toEqual([]);
    expect(await t.run("devbox", "up", "web", "--region", "us-east-1", "--force")).toBe(0);
    // us-east-2 unreadable: counted as what could be read (1 live), with a warning naming it.
    const u = regions();
    u.deps.config = { ...u.deps.config, config: { ...u.deps.config.config, maxConcurrent: 2 } };
    u.east1.builds = [succeeded("web@3", ago(100))];
    u.east1.boxes = [box(ID_A)];
    u.east2.list = async () => {
      throw new Error("AccessDenied: not authorized");
    };
    expect(await u.run("devbox", "up", "web", "--region", "us-east-1")).toBe(0);
    expect(u.stderr()).toContain("us-east-2");
    expect(u.stderr()).toContain("AccessDenied");
  });

  it("AWS_REGION without a matching profile is a clear error", async () => {
    const t = regions();
    t.deps.config = { ...t.deps.config, envRegion: { name: "AWS_REGION", value: "eu-west-1" } };
    expect(await t.run("devbox", "ls")).toBe(1);
    expect(t.stderr()).toContain("AWS_REGION=eu-west-1 matches no region profile");
    const legacy = setup({ config: { region: "us-east-2" } });
    legacy.deps.config = { ...legacy.deps.config, selectionError: "AWS_REGION=us-east-2 does not match region us-east-1 of bucket" };
    expect(await legacy.run("devbox", "ls")).toBe(1);
    expect(legacy.stderr()).toContain("does not match region us-east-1");
  });

  describe("quota preflight (U10, KTD10)", () => {
    const VM = (id: string, mib: number, state = "RUNNING") => ({ providerId: `microvm-${id}`, devboxId: id, recipe: "web", state, memoryMiB: mib });
    function headroom(usedMiB: number, needMiB: number, limitMiB = 8192, extra: Partial<MemoryHeadroom> = {}) {
      const seen: MemoryHeadroomInput[] = [];
      const f = async (input: MemoryHeadroomInput): Promise<MemoryHeadroom> => {
        seen.push(input);
        return { ok: usedMiB + needMiB <= limitMiB, usedMiB, needMiB, limitMiB, limitSource: "service-quotas", consumers: usedMiB ? [VM(ID_A, usedMiB)] : [], notes: [], ...extra };
      };
      return Object.assign(f, { seen });
    }
    const quotaError = () => new QuotaExceededError("lambda-microvm create failed: ServiceQuotaExceededException: The account has reached its memory quota for concurrent MicroVMs.");

    it("4096 MiB used + 4096 MiB needed on 8192: boots", async () => {
      const t = setup();
      t.provider.builds = [succeeded("b-1", ago(100))];
      const h = headroom(4096, 4096);
      t.provider.memoryHeadroom = h;
      expect(await t.run("devbox", "up", "web")).toBe(0);
      expect(t.provider.created).toHaveLength(1);
      expect(h.seen).toEqual([{ imageRef: "img-b-1" }]);
    });

    it("4096 MiB used + 8192 MiB needed on 8192: refused with the consumer table, before any session or boot", async () => {
      const t = setup();
      t.provider.builds = [succeeded("b-1", ago(100))];
      const h = headroom(4096, 8192);
      t.provider.memoryHeadroom = h;
      expect(await t.run("devbox", "up", "web")).toBe(1);
      expect(t.provider.calls).not.toContain("create");
      expect(t.sessions).toEqual([]);
      const err = t.stderr();
      expect(err).toContain("4096 MiB in use + 8192 MiB needed > 8192 MiB quota");
      expect(err).toMatch(/BOX\s+RECIPE\s+STATE\s+MIB/);
      expect(err).toMatch(/aaaaaaaa\s+web\s+RUNNING\s+4096/);
      expect(h.seen.at(-1)).toMatchObject({ detail: true });
    });

    it("--refresh re-reads the quota; --force skips the refusal", async () => {
      const t = setup();
      t.provider.builds = [succeeded("b-1", ago(100))];
      const h = headroom(4096, 8192);
      t.provider.memoryHeadroom = h;
      expect(await t.run("devbox", "up", "web", "--refresh")).toBe(1);
      expect(h.seen[0]).toMatchObject({ refresh: true });
      expect(await t.run("devbox", "up", "web", "--force")).toBe(0);
      expect(t.provider.created).toHaveLength(1);
    });

    it("ServiceQuotaExceeded after a termination in the last 2 minutes: one retry after ~30 s, then success", async () => {
      const t = setup();
      t.provider.builds = [succeeded("b-1", ago(100))];
      t.provider.memoryHeadroom = headroom(0, 4096);
      const windows: number[] = [];
      t.provider.recentlyTerminated = async (ms) => (windows.push(ms), true);
      t.provider.createErrors = [quotaError()];
      expect(await t.run("devbox", "up", "web")).toBe(0);
      expect(t.provider.calls.filter((c) => c === "create")).toHaveLength(2);
      expect(windows).toEqual([120_000]);
      const waited = t.sleeps.filter((ms) => ms >= 20_000);
      expect(waited).toHaveLength(1);
      expect(waited[0]).toBeGreaterThanOrEqual(25_000);
      expect(waited[0]).toBeLessThanOrEqual(35_000);
      expect(t.sessions).toHaveLength(1);
    });

    it("ServiceQuotaExceeded with no recent termination is not retried, and a second refusal is final", async () => {
      const t = setup();
      t.provider.builds = [succeeded("b-1", ago(100))];
      t.provider.recentlyTerminated = async () => false;
      t.provider.createErrors = [quotaError()];
      expect(await t.run("devbox", "up", "web")).toBe(1);
      expect(t.provider.calls.filter((c) => c === "create")).toHaveLength(1);
      expect(t.stderr()).toContain("memory quota");
      const u = setup();
      u.provider.builds = [succeeded("b-1", ago(100))];
      u.provider.recentlyTerminated = async () => true;
      u.provider.createErrors = [quotaError(), quotaError()];
      expect(await u.run("devbox", "up", "web")).toBe(1);
      expect(u.provider.calls.filter((c) => c === "create")).toHaveLength(2);
    });

    it("auto: a region without headroom is skipped with the reason; the default check is the provider's preflight", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      t.east1.memoryHeadroom = headroom(8192, 4096);
      t.east2.memoryHeadroom = headroom(0, 4096);
      expect(await t.run("devbox", "up", "web", "--region", "auto")).toBe(0);
      expect(t.east1.created).toEqual([]);
      expect(t.east2.created).toHaveLength(1);
      expect(t.stderr()).toContain("us-east-1: no memory headroom: 8192 MiB in use + 4096 MiB needed > 8192 MiB quota");
      expect(t.stderr()).toMatch(/region auto: us-east-2 \(0 of 8192 MiB in use, needs 4096\)/);
    });

    it("auto --force skips the headroom filter (still needs the harness and a build) and tries the first region", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      const h1 = headroom(8192, 4096);
      t.east1.memoryHeadroom = h1;
      expect(await t.run("devbox", "up", "web", "--region", "auto", "--force")).toBe(0);
      expect(t.east1.created).toHaveLength(1);
      expect(t.east2.created).toEqual([]);
      expect(h1.seen).toEqual([]);
      // Without a build in us-east-1, --force still skips it.
      const u = regions();
      u.east2.builds = [succeeded("web@1", ago(100))];
      u.east1.memoryHeadroom = headroom(0, 4096);
      expect(await u.run("devbox", "up", "web", "--region", "auto", "--force")).toBe(0);
      expect(u.east2.created).toHaveLength(1);
      expect(u.stderr()).toContain("us-east-1: no succeeded build of web");
    });

    it("auto reuses the chooser's build and headroom in the chosen region: one build listing, one quota read", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      const h1 = headroom(8192, 4096);
      const h2 = headroom(0, 4096);
      t.east1.memoryHeadroom = h1;
      t.east2.memoryHeadroom = h2;
      let lists = 0;
      const list = t.east2.listBuilds.bind(t.east2);
      t.east2.listBuilds = async (r?: string) => (lists++, list(r));
      expect(await t.run("devbox", "up", "web", "--region", "auto")).toBe(0);
      expect(t.east2.created).toHaveLength(1);
      expect(t.east2.created[0]!.imageRef).toBe("img-web@1");
      expect(lists).toBe(1);
      expect(h2.seen).toEqual([{ imageRef: "img-web@1" }]);
      // The single-region path is unchanged: it resolves and reads the quota itself.
      const one = setup();
      one.provider.builds = [succeeded("b-1", ago(100))];
      const h = headroom(0, 4096);
      one.provider.memoryHeadroom = h;
      expect(await one.run("devbox", "up", "web")).toBe(0);
      expect(h.seen).toEqual([{ imageRef: "img-b-1" }]);
    });

    it("an explicit region without headroom is refused, never moved", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      t.east1.memoryHeadroom = headroom(8192, 4096);
      expect(await t.run("devbox", "up", "web", "--region", "us-east-1")).toBe(1);
      expect([...t.east1.created, ...t.east2.created]).toEqual([]);
      expect(t.stderr()).toContain("region us-east-1 has no memory headroom");
    });

    it("auto: ServiceQuotaExceeded at boot fails over to the next region", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      t.east1.recentlyTerminated = async () => false;
      t.east1.createErrors = [quotaError()];
      expect(await t.run("devbox", "up", "web", "--region", "auto")).toBe(0);
      expect(t.east1.created).toEqual([]);
      expect(t.east2.created).toHaveLength(1);
      expect(t.stderr()).toContain("us-east-1 refused the boot for its memory quota; trying the next region");
      expect(t.cache[NEW_ID]).toBe("us-east-2");
    });

    it("--restore-from never fails over to another region", async () => {
      const t = regions();
      t.east1.builds = [succeeded("web@3", ago(100))];
      t.east2.builds = [succeeded("web@1", ago(100))];
      t.east1.boxes = [box(ID_A, { state: "terminated" })];
      t.east1.recentlyTerminated = async () => false;
      t.east1.createErrors = [quotaError()];
      expect(await t.run("devbox", "up", "web", "--region", "auto", "--restore-from", ID_A)).toBe(1);
      expect(t.east2.created).toEqual([]);
      expect(t.east2.calls).not.toContain("create");
    });
  });
});

describe("tier, cost and disk (U13)", () => {
  const json = (s: string) => JSON.parse(s) as unknown;
  const lambda = () => setup({ config: { provider: "lambda-microvm" } });
  const GB = 1e9;
  const disk = (used: number, avail: number, paths = ["/", "/workspace"]) => ({ paths, totalBytes: used + avail, usedBytes: used, availBytes: avail });

  it("build prints the recipe's tier, disk and estimated $/h on stderr; stdout stays the build id", async () => {
    const t = lambda();
    t.recipes.small = parseRecipe({ name: "small", repos: [{ repo: "acme/web" }], resources: { memoryMiB: 2048 } });
    expect(await t.run("devbox", "build", "small")).toBe(0);
    expect(t.stdout()).toMatch(/^[^\n]+\n$/);
    expect(t.stderr()).toContain("tier 2 GiB baseline (1 vCPU), 8 GB disk, ~$0.13/h (up to $0.50/h at full burst; us-east-1 list price, est.)");
    const u = lambda();
    expect(await u.run("devbox", "build", "web")).toBe(0);
    expect(u.stderr()).toContain("tier 4 GiB baseline (2 vCPU), 16 GB disk, ~$0.25/h");
  });

  it("recipe ls shows baseline, disk and est. $/h; --json adds a tier object", async () => {
    const t = lambda();
    t.recipes.small = parseRecipe({ name: "small", repos: [{ repo: "acme/web" }], resources: { memoryMiB: 2048 } });
    expect(await t.run("devbox", "recipe", "ls")).toBe(0);
    const lines = t.stdout().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^NAME\s+REPOS\s+HARNESS\s+SERVICES\s+BASELINE\s+DISK\s+EST \$\/H$/);
    expect(lines.find((l) => l.startsWith("small"))).toMatch(/2 GiB\s+8 GB\s+~\$0\.13$/);
    expect(lines.find((l) => l.startsWith("web"))).toMatch(/4 GiB\s+16 GB\s+~\$0\.25$/);
    expect(t.stderr()).toContain("us-east-1 list price, est.");
    const j = lambda();
    expect(await j.run("devbox", "recipe", "ls", "--json")).toBe(0);
    expect((json(j.stdout()) as Record<string, any>[])[0]!.tier).toMatchObject({ baselineMiB: 4096, diskGiB: 16, estUsdPerHour: 0.2522, priceBasis: "us-east-1 list price, est." });
  });

  it("ls adds a compact TIER column from the local recipe ('-' when unknown); --json adds tier or null", async () => {
    const t = lambda();
    t.provider.boxes = [box(ID_A, { createdAt: ago(60) }), box(ID_B, { createdAt: ago(30), recipe: "gone" })];
    expect(await t.run("devbox", "ls")).toBe(0);
    const lines = t.stdout().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ID\s+RECIPE\s+HARNESS\s+TIER\s+STATE/);
    expect(lines[1]).toMatch(/^bbbbbbbb\s+gone\s+claude\s+-\s+ready/);
    expect(lines[2]).toMatch(/^aaaaaaaa\s+web\s+claude\s+4G\/16G ~\$0\.25\s+ready/);
    const j = lambda();
    j.provider.boxes = [box(ID_A, { createdAt: ago(60) }), box(ID_B, { createdAt: ago(30), recipe: "gone" })];
    expect(await j.run("devbox", "ls", "--json")).toBe(0);
    const rows = json(j.stdout()) as Record<string, any>[];
    expect(rows.find((r) => r.devboxId === ID_A)!.tier).toMatchObject({ baselineMiB: 4096, diskGiB: 16 });
    expect(rows.find((r) => r.devboxId === ID_B)!.tier).toBeNull();
  });

  it("status prints the same device mounted at / and /workspace once", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ runtime: { version: "2.3.0", capabilities: ["status.runtime"] }, disk: [disk(5.1 * GB, 3.3 * GB)] } as Partial<RuntimeStatus>];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout().match(/^disk/gm)).toHaveLength(1);
    expect(t.stdout()).toMatch(/disk\s+\/, \/workspace  5\.1 of 8\.4 GB used \(61%\), 3\.3 GB free/);
    expect(t.stderr()).not.toContain("warning: disk");
  });

  it("status warns at 90% use with free-space and sparse-clone advice, never a bigger tier", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ runtime: { version: "2.3.0", capabilities: ["status.runtime"] }, disk: [disk(9 * GB, 1 * GB)] } as Partial<RuntimeStatus>];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stderr()).toMatch(/warning: disk \/, \/workspace is 90% full/);
    expect(t.stderr()).toContain("sparse clone");
    expect(t.stderr()).not.toMatch(/bigger|larger|memoryMiB|diskGiB/);
  });

  it("status shows disk unknown for a legacy runtime", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout()).toMatch(/^disk\s+unknown$/m);
  });
});

describe("boot diagnosis and manual recovery (#7, #17)", () => {
  const RERUN_RUNTIME = { version: "2.6.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "boot.failure", "rerun", "exec"] };
  const appFailure = {
    kind: "app" as const,
    stage: "ready-check" as const,
    at: "2026-10-20T12:00:00.000Z",
    message: "readiness check did not pass within 120s (60 attempts); last: bash -ec 'curl -fsS localhost:3000/up' exited 22: 500",
    command: "bash -ec 'curl -fsS localhost:3000/up'",
    exitCode: 22,
    logTail: "curl: (22) The requested URL returned error: 500\nActiveRecord::PendingMigrationError",
    diagnosable: true,
    identity: { recipe: "web", build: "b1", image: "img-b1", repos: [{ repo: "acme/web", ref: "main", sha: "0123456789abcdef" }] },
  };

  it("up --wait keeps a box whose app readiness failed, prints the cause and the recovery path, exit 1", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.runtime.statuses = [{ phase: "failed", error: `ready-check: ${appFailure.message}`, failure: appFailure, app: "failed" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.provider.calls).toEqual(["create"]); // not terminated
    const err = t.stderr();
    expect(err).toContain("failure: application not ready (the VM and control runtime are healthy)");
    expect(err).toContain("  command  bash -ec 'curl -fsS localhost:3000/up'");
    expect(err).toContain("  exit     22");
    expect(err).toContain("  source   build b1, image img-b1, acme/web@main 0123456");
    expect(err).toContain("    ActiveRecord::PendingMigrationError");
    expect(err).toContain("pylot devbox exec cccccccc -- <command>");
    expect(err).toContain("then rerun: pylot devbox rerun cccccccc ready --wait");
    expect(err).toContain(`kept for diagnosis (idle-suspends after 15m idle, expires at its 4h00m lifetime cap); devbox cccccccc was left running. Terminate it: pylot devbox down ${NEW_ID}`);
  });

  it("up --wait still terminates a failure that left nothing to diagnose (control runtime)", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.terminateResults = [{ verified: true, state: "terminated" }];
    t.runtime.statuses = [{ phase: "failed", error: "credentials: broker 403", failure: { ...appFailure, kind: "control", stage: "credentials", message: "broker 403", diagnosable: false } }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(t.provider.calls).toEqual(["create", `terminate:${NEW_ID}`]);
    expect(t.stderr()).toContain("failure: control runtime failed (no agent or exec)");
    expect(t.stderr()).toContain("no shell or exec: the control runtime never came up. Read the retained logs: pylot devbox logs cccccccc");
  });

  it("up --wait shows the provider's reason when the VM failed before its runtime answered", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === c.devboxId ? { ...b, state: "failed", stateReason: "Run lifecycle hook timed out" } : b));
      return info;
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(3);
    expect(t.stderr()).toContain("devbox cccccccc is failed: Run lifecycle hook timed out\n");
    expect(t.stderr()).toContain("a provider/VM boot failure; there is no shell");
    expect(t.provider.created).toHaveLength(1); // not the transient reason: no retry
  });

  it("up --wait boots a replacement once when the VM was terminated before it started", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    const ids = [NEW_ID, "dddddddd-5555-4555-8555-555555555555"];
    t.deps.newId = () => ids.shift()!;
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      if (c.devboxId === NEW_ID) t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === NEW_ID ? { ...b, state: "failed", stateReason: "MicroVM terminated before it started" } : b));
      return info;
    };
    t.provider.terminateResults = [{ verified: true, state: "terminated" }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.provider.created.map((c) => c.devboxId)).toEqual([NEW_ID, "dddddddd-5555-4555-8555-555555555555"]);
    expect(t.provider.created[1]!.imageRef).toBe("img-b1");
    expect(t.provider.calls).toContain(`terminate:${NEW_ID}`);
    expect(t.stderr()).toContain(`devbox ${NEW_ID} was terminated before it started (MicroVM terminated before it started); booting a replacement once`);
    expect(t.stdout()).toBe(`${NEW_ID}\ndddddddd-5555-4555-8555-555555555555\n`);
  });

  it("up --wait --terminate-failed terminates a diagnosable failure too (the old behaviour, for scripts)", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.provider.terminateResults = [{ verified: true, state: "terminated" }];
    t.runtime.statuses = [{ phase: "failed", error: "ready-check: x", failure: appFailure }];
    expect(await t.run("devbox", "up", "web", "--wait", "--terminate-failed")).toBe(1);
    expect(t.provider.calls).toEqual(["create", `terminate:${NEW_ID}`]);
    expect(t.stderr()).toContain("boot failed; terminated devbox");
    expect(await t.run("devbox", "up", "web", "--terminate-failed")).toBe(2);
    expect(await t.run("devbox", "up", "web", "--wait", "--terminate-failed", "--keep-failed")).toBe(2);
  });

  it("up --wait warns when the image's runtime predates inline hooks and readiness checks", async () => {
    const t = setup();
    t.provider.builds = [succeeded("b1", ago(10))];
    t.recipes.web = parseRecipe({ ...recipeWeb, hooks: { startRun: "bin/dev &", readyRun: "curl -f localhost:3000" } });
    t.runtime.statuses = [{ phase: "ready", runtime: { version: "2.5.2", capabilities: ["status.runtime", "exec"] } }];
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.stderr()).toContain("warning: this image's runtime predates hooks.startRun, hooks.readyRun, so they were not run; the readiness check did not run, so the app is unchecked, not verified");
    const fresh = setup({ config: { telemetry: false } });
    fresh.provider.builds = [succeeded("b1", ago(10))];
    fresh.recipes.web = t.recipes.web;
    fresh.runtime.statuses = [{ phase: "ready", app: "verified", runtime: RERUN_RUNTIME }];
    expect(await fresh.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(fresh.stderr()).not.toContain("predates");
    const plain = setup({ config: { telemetry: false } });
    plain.provider.builds = [succeeded("b1", ago(10))];
    plain.runtime.statuses = [{ phase: "ready", runtime: { version: "2.5.2", capabilities: ["status.runtime"] } }];
    expect(await plain.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(plain.stderr()).not.toContain("predates");
  });

  it("the terminated-before-start retry surfaces a failed cleanup and keeps the concurrency guard", async () => {
    const t = setup({ config: { maxConcurrent: 1 } });
    t.provider.builds = [succeeded("b1", ago(10))];
    const ids = [NEW_ID, "dddddddd-5555-4555-8555-555555555555"];
    t.deps.newId = () => ids.shift()!;
    const create = t.provider.create.bind(t.provider);
    t.provider.create = async (c) => {
      const info = await create(c);
      if (c.devboxId === NEW_ID) t.provider.boxes = t.provider.boxes.map((b) => (b.devboxId === NEW_ID ? { ...b, state: "failed", stateReason: "MicroVM terminated before it started" } : b));
      return info;
    };
    t.provider.terminate = async () => {
      throw new DevboxProviderError("throttled", "permanent");
    };
    expect(await t.run("devbox", "up", "web", "--wait")).toBe(0);
    expect(t.stderr()).toContain(`warning: could not confirm devbox ${NEW_ID} terminated: throttled. Check it: pylot devbox down ${NEW_ID}`);
    // The failed box is not live, so maxConcurrent 1 still allowed the replacement without --force.
    expect(t.provider.created).toHaveLength(2);
    // A live box elsewhere does block the replacement: the guard was not skipped.
    const busy = setup({ config: { maxConcurrent: 1 } });
    busy.provider.builds = [succeeded("b1", ago(10))];
    busy.deps.newId = () => [NEW_ID, "dddddddd-5555-4555-8555-555555555555"][busy.provider.created.length]!;
    const create2 = busy.provider.create.bind(busy.provider);
    busy.provider.create = async (c) => {
      const info = await create2(c);
      busy.provider.boxes = busy.provider.boxes.map((b) => (b.devboxId === NEW_ID ? { ...b, state: "failed", stateReason: "MicroVM terminated before it started" } : b));
      busy.provider.boxes.push(box(ID_A));
      return info;
    };
    busy.provider.terminateResults = [{ verified: true, state: "terminated" }];
    expect(await busy.run("devbox", "up", "web", "--wait")).toBe(1);
    expect(busy.stderr()).toContain("maxConcurrent 1");
    expect(busy.provider.created).toHaveLength(1);
  });

  it("status describes a failed rerun's own failure, not the first one", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const again = { ...appFailure, at: "2026-10-20T12:30:00.000Z", stage: "start-hook" as const, kind: "setup" as const, command: "bash /workspace/web/.devbox/start.sh", logTail: "port in use" };
    t.runtime.statuses = [{ phase: "failed", failure: appFailure, rerun: { stage: "start", state: "failed", startedAt: NOW.toISOString(), failure: again } }];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout()).toContain("  command  bash /workspace/web/.devbox/start.sh");
    expect(t.stdout()).toContain("    port in use");
    expect(t.stdout()).toContain("pylot devbox rerun aaaaaaaa start --wait");
    expect(t.stdout()).not.toContain("PendingMigrationError");
  });

  it("rerun starts the stage, waits, and exits 0 once the readiness check passes", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ phase: "failed", runtime: RERUN_RUNTIME, failure: appFailure }, { phase: "ready-check", rerun: { stage: "ready", state: "running", startedAt: NOW.toISOString() } }, { phase: "ready", app: "verified", failure: appFailure }];
    expect(await t.run("devbox", "rerun", "aaaa", "ready", "--wait")).toBe(0);
    expect(t.runtime.reruns).toEqual([{ stage: "ready" }]);
    expect(t.stderr()).toContain("rerun of ready started on devbox aaaaaaaa");
  });

  it("rerun --wait prints the rerun's own failure (exit 1)", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const again = { ...appFailure, at: "2026-10-20T12:30:00.000Z", logTail: "still 500" };
    t.runtime.statuses = [
      { phase: "failed", runtime: RERUN_RUNTIME, failure: appFailure },
      { phase: "failed", error: "ready-check: still failing", failure: appFailure, rerun: { stage: "ready", state: "failed", startedAt: NOW.toISOString(), failure: again } },
    ];
    expect(await t.run("devbox", "rerun", "aaaa", "ready", "--wait")).toBe(1);
    expect(t.stderr()).toContain("    still 500");
  });

  it("rerun: an unknown stage is a usage error; a runtime without rerun exits 2; a refusal exits 1 with the runtime's reason", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    expect(await t.run("devbox", "rerun", "aaaa", "migrate")).toBe(2);
    t.runtime.statuses = [{ phase: "failed", runtime: { version: "2.5.2", capabilities: ["status.runtime", "exec"] } }];
    expect(await t.run("devbox", "rerun", "aaaa", "start")).toBe(2);
    expect(t.stderr()).toContain("without rerun");
    t.runtime.statuses = [{ phase: "failed", runtime: RERUN_RUNTIME }];
    t.runtime.rerunError = new RuntimeHttpError(409, "/v1/rerun", JSON.stringify({ error: "rerun refused: the boot failed before the repos and control runtime were in place" }));
    expect(await t.run("devbox", "rerun", "aaaa", "start")).toBe(1);
    expect(t.stderr()).toContain("before the repos and control runtime were in place");
  });

  it("status shows boot phase durations, app readiness and the retained failure", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    const at = (s: number) => new Date(Date.parse("2026-10-20T12:00:00Z") + s * 1000).toISOString();
    t.runtime.statuses = [
      {
        phase: "failed",
        error: "ready-check: x",
        app: "failed",
        failure: appFailure,
        phases: [
          { phase: "credentials", startedAt: at(0), finishedAt: at(0.8) },
          { phase: "clone", startedAt: at(0.8), finishedAt: at(4) },
          { phase: "services", startedAt: at(4), finishedAt: at(5.2) },
          { phase: "start-hook", startedAt: at(5.2), finishedAt: at(17.2) },
          { phase: "ready-check", startedAt: at(17.2), finishedAt: at(137.2), error: "x" },
          { phase: "failed", startedAt: at(137.2), finishedAt: at(137.2) },
        ],
      },
    ];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    const outText = t.stdout();
    expect(outText).toMatch(/boot\s+credentials 800ms, clone 3\.2s, services 1\.2s, start-hook 12\.0s, ready-check 2m00s \(failed\)/);
    expect(outText).toMatch(/app\s+failed/);
    expect(outText).toContain("failure: application not ready");
    expect(outText).toContain("pylot devbox rerun aaaaaaaa ready --wait");
  });

  it("status of a recovered box shows the original failure as recovered", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.statuses = [{ phase: "ready", app: "verified", failure: appFailure, rerun: { stage: "ready", state: "succeeded", startedAt: NOW.toISOString() } }];
    expect(await t.run("devbox", "status", "aaaa")).toBe(0);
    expect(t.stdout()).toMatch(/recovered\s+ready-check: readiness check did not pass/);
    expect(t.stdout()).toMatch(/rerun\s+ready: succeeded/);
    expect(t.stdout()).not.toContain("failure:");
  });

  it("shell never promises a shell into a VM that is gone; for a live box it points at exec", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { state: "failed", stateReason: "Run lifecycle hook timed out" })];
    expect(await t.run("devbox", "shell", "aaaa")).toBe(3);
    expect(t.stdout()).toContain("devbox aaaaaaaa is failed (Run lifecycle hook timed out): there is nothing to run commands in. Retained logs: pylot devbox logs aaaaaaaa");
    const live = setup();
    live.provider.boxes = [box(ID_A)];
    expect(await live.run("devbox", "shell", "aaaa")).toBe(0);
    expect(live.stdout()).toContain("pylot devbox exec aaaaaaaa -- bash -lc");
  });

  it("turn --tools shows each tool call's command and output", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [
      turn("t1", {
        events: [
          { type: "tool_use", id: "u1", name: "Bash", input: { command: "bin/rails db:migrate:status" } },
          { type: "tool_result", id: "u1", name: "Bash", output: " down 20261001 AddIndex\n" },
          { type: "done", exitCode: 0 },
        ],
      }),
    ];
    expect(await t.run("devbox", "turn", "aaaa", "t1")).toBe(0);
    expect(t.stdout()).not.toContain("db:migrate:status");
    expect(await t.run("devbox", "turn", "aaaa", "t1", "--tools")).toBe(0);
    expect(t.stdout()).toContain("› tool Bash:\n    bin/rails db:migrate:status\n");
    expect(t.stdout()).toContain("› Bash output:\n     down 20261001 AddIndex\n");
  });

  it("build --wait reports a failed bake as a bake failure, from the build log", async () => {
    const t = setup();
    t.provider.buildPolls = ["failed"];
    const bakeLine = JSON.stringify({ level: "error", msg: "bake failed", error: "script: bash /workspace/web/.devbox/bake.sh exited 1: rake aborted", failure: { step: "script", command: "bash /workspace/web/.devbox/bake.sh", exitCode: 1, logTail: "npm ERR! seed failed\nrake aborted" } });
    const client: LogsClient = {
      async describeLogStreams() {
        return { logStreams: [] };
      },
      async filterLogEvents() {
        return { events: [{ timestamp: 1, message: '{"level":"info","msg":"bake step","step":"script"}\n', eventId: "1" }, { timestamp: 2, message: `${bakeLine}\n`, eventId: "2" }] };
      },
    };
    t.deps.logs = async () => () => client;
    (t.provider as unknown as Record<string, unknown>).buildLogSource = async () => ({ region: "us-east-1", logGroupName: "/aws/lambda-microvms/ns-web", logStreamNamePrefix: "9/" });
    expect(await t.run("devbox", "build", "web", "--wait")).toBe(1);
    const err = t.stderr();
    expect(err).toContain("bake failed at script: script: bash /workspace/web/.devbox/bake.sh exited 1: rake aborted");
    expect(err).toContain("  exit     1");
    expect(err).toContain("    npm ERR! seed failed");
    expect(err).toContain("full build output: pylot devbox builds --logs b-new");
  });
});

describe("offline profile fit", () => {
  it.each([
    ["lambda", "guest-codex memory forward", null],
    ["lambda", "fresh", "fresh"],
    ["cloudflare", "guest-claude pinned", null],
    ["cloudflare", "guest-codex", "guest-codex"],
    ["cloudflare-rails", "pinned files browser", null],
    ["cloudflare-rails", "files memory", "memory"],
    ["sprites", "host-claude files", null],
    ["sprites", "guest-claude turns", "guest-claude"],
    ["microsandbox", "memory", null],
    ["microsandbox", "memory guest-claude", "guest-claude"],
    ["microsandbox", "browser", "browser"],
  ] as const)("checks %s for %s without allocation", async (profile, features, missing) => {
    const t = setup();
    const provider = vi.fn(t.deps.provider as () => Promise<DevboxProvider>);
    t.deps.provider = provider;
    const args = ["fit", profile, "--require", ...features.split(" ")];
    expect(await t.run(...args, "--json")).toBe(missing ? 2 : 0);
    const report = JSON.parse(t.stdout());
    expect(report.failure?.requirement ?? null).toBe(missing);
    expect(provider).not.toHaveBeenCalled();
    expect(t.sessions).toHaveLength(0);
    const human = setup();
    expect(await human.run(...args)).toBe(missing ? 2 : 0);
    expect(human.stdout()).toContain(report.failure?.remedy ?? "match");
  });

  it("fails closed on unknown duration, short leases, invalid input and incompatible logins", async () => {
    for (const args of [
      ["sprites", "--minutes", "1", "--require", "files"],
      ["cloudflare", "--minutes", "13", "--require", "pinned"],
      ["lambda", "--minutes", "0", "--require", "pinned"],
      ["lambda", "--require", "guest-claude", "guest-codex"],
      ["lambda", "--require", "invented"], ["lambda"], ["other", "--require", "files"],
    ]) expect(await setup().run("fit", ...args)).toBe(2);
  });
});

describe("what each command reports to the opt-in counts", () => {
  /** The events of one command line, as analytics.ts would receive them. */
  async function events(t: ReturnType<typeof setup>, ...args: string[]) {
    const notes: Record<string, unknown>[] = [];
    // What was in force is read once, before anything else, and decides for every note.
    let taken = 0;
    const provider = t.deps.provider;
    t.deps.provider = (...a) => { expect(taken).toBe(1); return provider(...a); };
    const counts = { standing: () => `before ${++taken}`, note: (e: Record<string, unknown>, by: unknown) => { expect(by).toBe("before 1"); notes.push(e); } };
    t.deps.analytics = { counts: counts as never, io: () => { throw new Error("unused"); } };
    const code = await t.run(...args).finally(() => { t.deps.provider = provider; });
    return { code, notes: notes.map(({ surface, route, ...e }) => { expect([surface, route]).toEqual(["cli", "local"]); return e; }) };
  }
  const boot = expect.stringMatching(/^boot:./);
  const withBuild = () => { const t = setup(); t.provider.builds = [succeeded("b1", ago(3600))]; return t; };

  it("up: attempted, created, ready", async () => {
    const t = withBuild();
    expect(await events(t, "devbox", "up", "web", "--wait")).toEqual({ code: 0, notes: [{ did: "create_attempted" }, { did: "created", began: boot }, { did: "ready", key: boot }] });
  });

  it("up: the stage that failed, and never the error", async () => {
    const cases: [string, (t: ReturnType<typeof setup>) => void, Record<string, unknown>[]][] = [
      ["setup", (t) => { t.provider.builds = []; }, [{ did: "create_attempted" }, { failed: "setup" }]],
      ["setup", (t) => { t.deps.provider = async () => { throw new Error("no such module: private detail"); }; }, [{ did: "create_attempted" }, { failed: "setup" }]],
      ["auth", (t) => { t.provider.createErrors = [new DevboxProviderError("AccessDeniedException: not authorized", "permanent", { cause: Object.assign(new Error("x"), { name: "AccessDeniedException" }) } as never)]; }, [{ did: "create_attempted" }, { failed: "auth" }]],
      ["quota", (t) => { t.provider.createErrors = [new QuotaExceededError("no memory left: private detail")]; }, [{ did: "create_attempted" }, { failed: "quota" }]],
      ["create", (t) => { t.provider.createErrors = [new DevboxProviderError("private detail", "permanent")]; }, [{ did: "create_attempted" }, { failed: "create" }]],
      ["boot", (t) => { t.runtime.statuses = [{ phase: "failed", error: "private detail" }]; }, [{ did: "create_attempted" }, { did: "created", began: boot }, { failed: "boot", key: boot }, { did: "cleanup" }]], // up stops a box that did not boot.
    ];
    for (const [name, arrange, notes] of cases) {
      const t = withBuild();
      arrange(t);
      const r = await events(t, "devbox", "up", "web", "--wait");
      expect(r.code, name).not.toBe(0);
      expect(r.notes, name).toEqual(notes);
      expect(JSON.stringify(r.notes)).not.toContain("private");
    }
  });

  it("exec, prompt and wait: how the turn ended", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("x-new", { kind: "exec", exec: { exitCode: 0 } as never, finishedAt: ago(5) }), turn("t-new"), turn("t-bad", { status: "failed", error: "private detail", finishedAt: ago(90_000) })];
    t.runtime.streams = { "t-new": [{ type: "done", exitCode: 0 }], "x-new": [{ type: "done", exitCode: 0 }] };
    expect((await events(t, "devbox", "prompt", ID_A, "private words", "--wait")).notes).toEqual([{ began: "t-new" }, { did: "useful_turn", key: "t-new", watchedAt: NOW.getTime() }]);
    // One that had ended before is reported with its own time, not with the time it was looked at.
    for (const command of ["wait", "turn"]) expect((await events(t, "devbox", command, ID_A, "t-bad")).notes, command).toEqual([{ failed: "turn", key: "t-bad", endedAt: ago(90_000) }]);
    expect((await events(t, "devbox", "wait", ID_A, "t-new")).notes).toEqual([{ did: "useful_turn", key: "t-new" }]); // Its record has no time.
    expect((await events(t, "devbox", "prompt", ID_A, "private words")).notes).toEqual([{ began: "t-new" }]);
  });

  it("exec reports the time in the command's record", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A, { runtime: { version: "2.1.0", capabilities: ["exec"] } })];
    t.runtime.turnList = [turn("x-new", { kind: "exec", exec: { exitCode: 0 } as never, finishedAt: ago(5) })];
    t.runtime.streams = { "x-new": [{ type: "done", exitCode: 0 }] };
    expect((await events(t, "devbox", "exec", ID_A, "--", "true")).notes).toEqual([{ began: "x-new" }, { did: "useful_command", key: "x-new", endedAt: ago(5) }]);
  });

  it("a turn that was still going and was submitted elsewhere: nothing is known about when it ended", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.runtime.turnList = [turn("t-new", { status: "running" })];
    t.runtime.streams = { "t-new": [{ type: "done", exitCode: 0 }] };
    expect((await events(t, "devbox", "wait", ID_A, "t-new")).notes).toEqual([{ did: "useful_turn", key: "t-new" }]);
  });

  it("--out reports the time in the turn's record", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pylot-out-"));
    const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
    try {
      for (const [command, began] of [[["prompt", ID_A, "private words"], [{ began: id }]], [["wait", ID_A, id], []]] as [string[], object[]][]) {
        const t = setup();
        t.provider.boxes = [box(ID_A)];
        t.runtime.newTurnId = id;
        t.runtime.turnList = [turn(id, { status: "running" })];
        t.runtime.streams = { [id]: [{ type: "done", exitCode: 0 }] };
        const stream = t.runtime.events.bind(t.runtime);
        t.runtime.events = (...args) => { t.runtime.turnList = [turn(id, { finishedAt: ago(5) })]; return stream(...args); };
        expect((await events(t, "devbox", ...command, "--out", join(dir, `${command[0]}.jsonl`))).notes).toEqual([...began, { did: "useful_turn", key: id, endedAt: ago(5) }]);
      }
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  describe("with the real counts, while something else happens on this machine", () => {
    const LATE = Date.parse("2026-10-11T23:59:00.000Z");
    const ID = "0f0e0d0c-0b0a-4908-8706-050403020100";
    type Clocked = { t: number };
    type Meanwhile = (c: Counts, clock: Clocked) => unknown;
    interface Case {
      /** The request during which `meanwhile` happens: before it is answered. */
      at?: "provider" | "create" | "terminate" | "prompt" | "exec" | "turns" | "events" | "turn" | "status";
      meanwhile?: Meanwhile;
      /** Counts are still off when the command begins. */
      off?: true;
      /** The turn's record once its stream ended. */
      record?: (clock: Clocked) => Partial<Turn>;
      arrange?: (t: ReturnType<typeof setup>, c: Counts, clock: { t: number }) => void;
    }
    async function enable(c: Counts) {
      let screen = "";
      await c.enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: (s) => void (screen += s), readLine: async () => /type (\w{6}) and/.exec(screen)![1] }, () => "");
    }
    const midnight: Meanwhile = (_c, clock) => void (clock.t += 60_000);
    const reset: Meanwhile = (c, clock) => { clock.t += 1_000; c.reset(); };
    const enabled: Meanwhile = async (c, clock) => { clock.t += 1_000; await enable(c); clock.t += 1_000; };

    /** One command line, and what today's summary says after it. Without `off`, counts were turned on a second before. */
    async function live(command: string[], { at, meanwhile = midnight, off, record, arrange }: Case = {}) {
      const dir = await mkdtemp(join(tmpdir(), "pylot-live-"));
      const clock = { t: LATE - 1_000 };
      const now = () => new Date(clock.t);
      const counts = () => new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" }, home: dir, now });
      try {
        if (!off) await enable(counts());
        clock.t = LATE;
        const t = withBuild();
        t.provider.boxes = [box(ID_A, { runtime: { version: "2.1.0", capabilities: ["exec"] } })];
        t.runtime.newTurnId = ID;
        const running = command[0] === "exec" ? turn("x-new", { kind: "exec", status: "running" }) : turn(ID, { status: "running" });
        t.runtime.turnList = [running];
        t.runtime.streams = { [running.id]: [{ type: "done", exitCode: 0 }] };
        arrange?.(t, counts(), clock);
        let happened = 0;
        const happens = async () => void (happened++ || (await meanwhile(counts(), clock)));
        if (at === "provider") {
          const real = t.deps.provider;
          t.deps.provider = async (...a) => { await happens(); return real(...a); };
        } else if (at !== undefined && at !== "events") {
          const on = (at === "create" || at === "terminate" ? t.provider : t.runtime) as unknown as Record<string, (...args: unknown[]) => unknown>;
          const real = on[at]!.bind(on);
          on[at] = async (...args) => { await happens(); return real(...args); };
        }
        const stream = t.runtime.events.bind(t.runtime);
        t.runtime.events = async function* (...args) {
          if (at === "events") await happens();
          if (record) t.runtime.turnList = [{ ...running, status: "done", ...record(clock) }];
          yield* stream(...args);
        };
        t.deps.clock.now = now;
        t.deps.analytics = { counts: counts(), io: () => { throw new Error("unused"); } };
        const code = await t.run("devbox", ...command.map((arg) => (arg === "OUT" ? join(dir, "turn.jsonl") : arg)));
        if (at !== undefined) expect(happened, `${command[0]} asked for ${at}`).toBeGreaterThan(0);
        const day = counts().preview();
        return { code, day: day.empty ? undefined : (JSON.parse(day.body) as Record<string, unknown>) };
      } finally {
        await rm(dir, { recursive: true });
      }
    }
    const PROMPT = ["prompt", ID_A, "private words", "--wait"];
    const SAVED = ["prompt", ID_A, "private words", "--out", "OUT"];
    const WAIT = ["wait", ID_A, ID];
    const EXEC = ["exec", ID_A, "--", "true"];
    const UP = ["up", "web", "--wait"];
    const finished = (clock: Clocked): Partial<Turn> => ({ finishedAt: new Date(clock.t).toISOString() });
    /** The turn was started on this machine by an earlier command. */
    const startedBefore = (_t: unknown, c: Counts) => c.note({ surface: "cli", began: ID }, c.standing());

    describe("a turn whose stream does not say when it ended", () => {
      async function follow(command: string[], over: Case = {}) {
        const { code, day } = await live(command, { ...(command === WAIT ? { arrange: startedBefore } : {}), ...over });
        return { code, useful: day?.useful_turn === true };
      }
      const moments = [[PROMPT, "prompt"], [PROMPT, "events"], [WAIT, "turns"], [WAIT, "events"]] as const;

      it("counts for prompt --wait on the day of the submit", async () => {
        expect(await follow(PROMPT)).toEqual({ code: 0, useful: true });
        expect(await follow(PROMPT, { at: "prompt", meanwhile: (_c, clock) => void (clock.t += 30_000) })).toEqual({ code: 0, useful: true });
      });

      it("counts nothing when midnight passes, however late the answer to the submit or the list of turns is", async () => {
        for (const [command, at] of moments) expect(await follow(command, { at }), `${command[0]}, midnight during ${at}`).toEqual({ code: 0, useful: false });
      });

      it("counts nothing when a reset comes in between, before or after the answer to the submit", async () => {
        for (const [command, at] of moments) expect(await follow(command, { at, meanwhile: reset }), `${command[0]}, reset during ${at}`).toEqual({ code: 0, useful: false });
      });

      it("counts nothing for wait on a turn that another command submitted, also on the same day", async () => {
        expect(await follow(WAIT)).toEqual({ code: 0, useful: false });
      });
    });

    it("counts nothing of a command that began while counts were off, whenever a person turns them on", async () => {
      const cases: [string[], NonNullable<Case["at"]>[]][] = [
        [SAVED, ["provider", "prompt", "events"]], [PROMPT, ["provider", "prompt", "events"]], [EXEC, ["provider", "exec"]], [UP, ["provider", "create", "status"]], [["down", ID_A], ["provider", "terminate"]],
      ];
      for (const [command, moments] of cases) {
        for (const at of moments) {
          const r = await live(command, { off: true, at, meanwhile: enabled, record: finished });
          expect(r, `${command.join(" ")}, turned on during ${at}`).toEqual({ code: 0, day: undefined });
        }
      }
    });

    it("counts nothing of a command during which counts are reset, from then on", async () => {
      for (const [command, at] of [[SAVED, "prompt"], [SAVED, "events"], [EXEC, "exec"], [UP, "create"], [UP, "status"], [["down", ID_A], "terminate"]] as const) {
        const r = await live([...command], { at, meanwhile: (c, clock) => { reset(c, clock); clock.t += 1_000; }, record: finished });
        expect(r, `${command.join(" ")}, reset during ${at}`).toEqual({ code: 0, day: undefined });
      }
    });

    it("counts nothing on the new day of what has no time of its own, if midnight passes", async () => {
      for (const [command, at] of [[UP, "create"], [UP, "status"], [["down", ID_A], "terminate"]] as const) {
        expect(await live([...command], { at }), `${command.join(" ")}, midnight during ${at}`).toEqual({ code: 0, day: undefined });
      }
      // The record of a turn has one.
      expect((await live(SAVED, { at: "events", record: finished })).day).toMatchObject({ day: "2026-10-12", useful_turn: true });
    });

    it("--out counts by the time in the saved record alone, and without a valid one nothing", async () => {
      const records: [string, Case["record"], boolean][] = [
        ["a valid one", finished, true],
        ["none", () => ({}), false],
        ["null", () => ({ finishedAt: null as never }), false],
        ["empty", () => ({ finishedAt: "" }), false],
        ["no zone", (clock) => ({ finishedAt: new Date(clock.t).toISOString().slice(0, 19) }), false],
        ["a number", (clock) => ({ finishedAt: clock.t as never }), false],
        ["an earlier day", () => ({ finishedAt: "2026-10-10T23:59:00.000Z" }), false],
        ["the moment counts were turned on", () => ({ finishedAt: new Date(LATE - 1_000).toISOString() }), false],
      ];
      for (const [name, record, useful] of records) {
        for (const command of [SAVED, [...WAIT, "--out", "OUT"]]) {
          const r = await live(command, { record, ...(command === SAVED ? {} : { arrange: startedBefore }) });
          expect({ code: r.code, useful: r.day?.useful_turn === true }, `${command[0]}, ${name}`).toEqual({ code: 0, useful });
        }
      }
    });

    it("gives no time to a first result when the first start came after it was asked for", async () => {
      const attempt: Meanwhile = (c, clock) => {
        clock.t += 5_000;
        c.note({ surface: "cli", did: "create_attempted" }, c.standing());
        clock.t += 5_000;
      };
      // While it is submitted, while it runs, and after its end but before the record is saved.
      for (const [command, at] of [[PROMPT, "prompt"], [PROMPT, "events"], [SAVED, "prompt"], [SAVED, "events"], [SAVED, "turn"]] as const) {
        const { day } = await live(command, { at, meanwhile: attempt, record: finished });
        expect(day, `${command.join(" ")}, a start during ${at}`).toMatchObject({ create_attempted: true, useful_turn: true, ttfu: "none" });
      }
      // A millisecond before the command. In the same one it would not show that it came first.
      const before = (_t: unknown, c: Counts, clock: { t: number }) => {
        clock.t -= 1;
        c.note({ surface: "cli", did: "create_attempted" }, c.standing());
        clock.t += 1;
      };
      for (const command of [PROMPT, SAVED]) {
        const { day } = await live(command, { arrange: before, at: "events", meanwhile: (_c, clock) => void (clock.t += 30_000), record: finished });
        expect(day, command.join(" ")).toMatchObject({ useful_turn: true, ttfu: "le2m" });
      }
    });
  });

  it("down: confirmed or not, and a mistyped id is nothing", async () => {
    const t = setup();
    t.provider.boxes = [box(ID_A)];
    t.provider.terminateResults = [{ verified: true, state: "terminated", stateReason: "Success." }];
    expect((await events(t, "devbox", "down", ID_A)).notes).toEqual([{ did: "cleanup" }]);
    expect(await events(t, "devbox", "down", "zzzz")).toMatchObject({ code: expect.any(Number), notes: [] });
    const u = setup();
    u.provider.boxes = [box(ID_A)];
    u.provider.terminateResults = [{ verified: false, state: "terminating" } as TerminateResult];
    expect((await events(u, "devbox", "down", ID_A)).notes).toEqual([{ failed: "cleanup" }]);
  });

  it("down of a devbox that was already stopping or stopped is not this command's stop", async () => {
    for (const state of ["terminating", "terminated"] as const) {
      const t = setup();
      t.provider.boxes = [box(ID_A, { state })];
      t.provider.terminateResults = [{ verified: true, state: "terminated" }];
      expect(await events(t, "devbox", "down", ID_A), state).toEqual({ code: 0, notes: [{ did: "gone" }] });
    }
  });

  it("reading and looking report nothing", async () => {
    const t = withBuild();
    t.provider.boxes = [box(ID_A)];
    for (const args of [["ls"], ["status", ID_A], ["recipe", "ls"], ["builds"], ["capture"], ["turns", ID_A]]) expect((await events(t, "devbox", ...args)).notes, args.join(" ")).toEqual([]);
  });
});
