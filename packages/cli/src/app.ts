import { CLOUDFLARE_SETUP_URL, registerDoctor } from "./doctor.js";
import { registerTrial } from "./trial.js";
import { fitCommand } from "./fit.js";
import { Argument, Command, CommanderError, Option } from "commander";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import {
  CapabilityError,
  DevboxNotFoundError,
  DevboxProviderError,
  EXEC_DEFAULT_TIMEOUT_SECONDS,
  EXEC_MAX_TIMEOUT_SECONDS,
  HarnessIdSchema,
  RUNTIME_ROUTES,
  LOCAL_CREDENTIAL_HINT,
  LOCAL_CREDENTIAL_MAX_BYTES,
  LOCAL_AGENT_RECIPES,
  localCredential,
  foreignLocalCredential,
  type LocalWorkspaceAgent,
  LOCAL_WORKSPACE_RECIPE,
  isAccessDenied,
  RecipeError,
  ABORT_REASONS,
  type AbortReason,
  RERUN_STAGES,
  RUNTIME_PORT,
  TAGS,
  isLiveDevbox,
  newDevboxId,
  parseDiskUsage,
  repoPath,
  sparseCheckout,
  resumeStrategy,
  type DevboxEndpoint,
  type DevboxInfo,
  type DevboxProvider,
  type DiskUsage,
  type HarnessId,
  type BootFailure,
  type Recipe,
  type WorkloadDeclarationsSyncResponse,
  type RerunStage,
  type TurnSummary,
} from "@pylot-devboxes/core";
import { sameBroker, type BrokerClient } from "./broker-client.js";
import type { RuntimeBundler } from "./bundle.js";
import { findStreams, formatLogEvent, LogsError, readEvents, type LogsClientFactory, type LogSource } from "./cloudwatch.js";
import { CONFIG_KEYS, ConfigError, DEFAULT_LOG_RETENTION_DAYS, ENV_VARS, findProfile, profileConfig, profilesOf, profileSupports, selectRegion, setConfigText, SETTABLE_KEYS, type LoadedConfig, type RegionProfile, type RegionSelection, type SettableKey } from "./config.js";
import { chooseRegion, locateDevbox, noRegionError, providerHeadroom, RegionUnreadable, type HeadroomCheck, type RegionCache, type RegionSkip } from "./regions.js";
import type { ShaResolver } from "./git.js";
import { age, duration, renderEvent, shortId, shortShas, style, table, until } from "./format.js";
import { describeFailure, findBakeFailure, phaseLine, recoverySteps } from "./diagnosis.js";
import { startForward, type ForwardHandle } from "./forward.js";
import { registerInit } from "./init.js";
import { CLIENTS, entryName, type ClientId } from "./mcp/client-config.js";
import { renderDoctor, runDoctor } from "./mcp/doctor.js";
import { installClient } from "./mcp/install.js";
import { installSkills, listSkills, renderInstall, SKILL_TARGETS, targetArg, type SkillTarget } from "./skills/install.js";
import { EXIT } from "./exit-codes.js";
import { localTransfer } from "./local-transfer.js";
import { prepareBuild, SecretSetUnsettled, syncRecipes } from "./ops/secrets.js";
import { parseSecretSelector, renderSecretList, renderSecretSet, retryCommand, secretListRecord, secretSetRecord, setExit, setSecretFromFile, syncRecord, syncTargets, UNCONFIRMED_NEXT, unsettledAdvice } from "./secrets.js";
import { applyPrune, createOps, DevboxUnavailable, readPrunePlan, displayStateReason, DOWN_DEFAULT_TIMEOUT_MS, hookAuthOf, idleProbeMs, WATCH_SCHEMA, WATCH_SCHEMA_VERSION, lifetime, MAX_TIMER_MS, newest, NoHeadroom, ResolutionReadExhausted, ResumeFailed, UsageError, UserError, type Clock, type EventSink, type Ops, type ReadyResult, type UpOptions } from "./ops/index.js";
import type { RecipeStore } from "./recipes.js";
import { refuseExisting, summaryLine } from "./turn-file.js";
import { RuntimeHttpError, type RuntimeClient, type RuntimeClientFactory } from "./runtime-client.js";
import { BUILD_FLAGS, coneArchive, parseSourceDirs, splitBuildFlags, type SourceFetcherFactory } from "./sources.js";
import { describeTier, diskCell, diskWarning, PRICE_LABEL, recipeTier, tierCell, tierJson, gib, usd, type Tier } from "./pricing.js";
import { applyLogRetention, buildRetentionTarget } from "./retention.js";
import { describeCapture, renderCapture } from "./capture.js";
import { sendAnalytics, type AnalyticsStore } from "./analytics.js";
import { exportAll, exportPage, ExportRequestError, EXPORT_MAX_LIMIT, isHealthy, type ExportPage, type ExportSource } from "./export.js";
import { ANALYTICS_DISCLOSURE, ANALYTICS_SCHEMA_VERSION, buildAnalyticsPayload, consentFor, evaluateAnalyticsConsent, type AnalyticsDisclosure } from "@pylot-devboxes/core";
import { aggregateUsage, compactNumber, costCell, exportUsageTurns, loadTurnRecords, parseSince, USAGE_GROUPS, type UsageGroupBy, type UsageObjects } from "./usage.js";

export interface Output {
  write(s: string): void;
  error(s: string): void;
  /** Use ANSI colors on stderr/stdout (true when attached to a TTY). */
  color: boolean;
}

export type { Clock } from "./ops/index.js";

/** A dependency that may be constructed lazily, so `config` and `recipe` work without AWS. */
export type Lazy<T> = T | (() => Promise<T>);

/** Optional provider extension: substrate-specific shell access instructions. */
export interface ShellAccess {
  shellAccess(devboxId: string): Promise<string>;
}

/**
 * Optional provider extension: endpoint credentials for an application port
 * declared in recipe.ports. Without it, `forward` can only reach RUNTIME_PORT.
 */
export interface PortEndpoints {
  endpointForPort(devboxId: string, port: number): Promise<DevboxEndpoint>;
}

/**
 * Optional provider extension: where a devbox's and a build's logs live
 * (CloudWatch for lambda-microvm). Without it, `logs` and `builds --logs`
 * explain that the provider has none.
 */
export interface LogSources {
  logSource(devboxId: string): Promise<LogSource>;
  buildLogSource?(buildId: string): Promise<LogSource>;
}

/** Tag providers set on substrate instances that have no metadata object (ADR 0006). */
export const UNMANAGED_TAG = "pylot-devboxes:unmanaged";

/** A devbox the substrate reports but our metadata does not know (ADR 0006). */
export function isUnmanaged(d: DevboxInfo): boolean {
  return d.tags[UNMANAGED_TAG] === "true" || d.tags[TAGS.managed] === "false" || !d.recipe;
}

export interface Deps {
  /** Version printed by `pylot --version`. */
  version?: string;
  config: LoadedConfig;
  provider: Lazy<DevboxProvider>;
  broker: Lazy<BrokerClient>;
  /** Produces the runtime bundle zip for builds. */
  bundler: Lazy<RuntimeBundler>;
  resolveSha: ShaResolver;
  /** Source snapshots for `source: bake` builds. */
  sourceFetcher?: SourceFetcherFactory;
  /** Starts the local proxy for `forward`. Injectable for tests. */
  forward?: typeof startForward;
  /** CloudWatch Logs reader for `logs` and `builds --logs`. */
  logs?: () => Promise<LogsClientFactory>;
  /** Reader for turn records under usage/ in the bucket (`usage`). */
  usage?: () => Promise<UsageObjects>;
  /** Log and bucket readers per region profile for `export`; they use the operator's identity and never contact a devbox. */
  exportSources?: (profiles: RegionProfile[]) => Promise<ExportSource[]>;
  /** Maintainer analytics (separate consent): the consent record, the published disclosure, and an injectable fetch. */
  analytics?: { store: AnalyticsStore; disclosure?: AnalyticsDisclosure; fetch?: typeof fetch };
  /** Resolves when the operator stops `forward` or `logs --follow` (Ctrl-C). */
  untilInterrupted?: () => Promise<void>;
  runtimeClient: RuntimeClientFactory;
  recipes: RecipeStore;
  clock: Clock;
  out: Output;
  newId?: () => string;
  /** Serve `pylot mcp` over stdio until stdin closes; resolves with the exit code. region: the global --region. */
  mcp?: (opts?: { region?: string }) => Promise<number>;
  /** What `pylot mcp install` and `pylot mcp doctor` need from this machine; they run without reading the operational config. */
  mcpLocal?: {
    env: Record<string, string | undefined>;
    home: string;
    /** Absolute path of the running Node executable. */
    nodePath: string;
    /** Absolute path of this package's CLI entry. */
    entry: string;
    /** Whether the operational YAML parses, for doctor's context. */
    operationalConfig?: () => "ok" | "absent" | "invalid";
    /** Starts listening for Ctrl-C on behalf of a running doctor; release() stops, restoring the default signal behaviour. */
    interrupt?: () => { signal: AbortSignal; release: () => void };
  };
  /** What `pylot skills` needs from this machine; it runs without reading the operational config. */
  skillsLocal?: {
    env: Record<string, string | undefined>;
    home: string;
    cwd: string;
    /** The skills that shipped with this CLI; undefined when they cannot be found. */
    bundleDir?: string;
    /** Replaced copies are moved under <stateDir>/skill-backups. */
    stateDir: string;
  };
  /**
   * Per-region factories for a config with region profiles (KTD11). Without
   * them, `provider`, `broker` and `usage` serve every region (one region).
   */
  regional?: {
    provider(profile: RegionProfile): Promise<DevboxProvider>;
    broker(profile: RegionProfile): Promise<BrokerClient>;
    usage?(profile: RegionProfile): Promise<UsageObjects>;
  };
  /** Local devbox id → region cache, refreshed by ls (KTD11). */
  regionCache?: RegionCache;
  /** Headroom for `up --region auto` (KTD10); default: the provider's quota preflight. */
  headroom?: HeadroomCheck;
  /** Reads and writes the config file for `config set`. */
  configFile?: {
    read(path: string): string | undefined;
    write(path: string, data: string): void;
    /** Validates new file text as `loadConfig` would; throws ConfigError. */
    validate(path: string, text: string): void;
  };
}

/** Stops the action with an exit code after the message has been printed. */
class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function lazy<T>(v: Lazy<T>): () => Promise<T> {
  let memo: Promise<T> | undefined;
  return () => (memo ??= typeof v === "function" ? (v as () => Promise<T>)() : Promise.resolve(v));
}

const BUILD_POLL_MAX_MS = 15_000;
const BUILD_TIMEOUT_MS = 60 * 60_000;
const LOG_POLL_MS = 2_000;

export function createProgram(deps: Deps, parserSecrets: readonly string[] = []): { program: Command; exitCode(): number } {
  const { out, clock, recipes } = deps;
  /** Lambda MicroVM list prices apply (U13); other providers show no tier or cost. */
  const priced = deps.config.config.provider === "lambda-microvm";
  const getBundler = lazy(deps.bundler);
  const newId = deps.newId ?? newDevboxId;
  const st = style(out.color);
  let code: number = EXIT.DONE;

  // ---- regions (KTD11) -------------------------------------------------
  const loaded = deps.config;
  const profiles = profilesOf(loaded);
  const multi = profiles.length > 1;
  let selection: RegionSelection | undefined;
  /** --region and the environment, resolved on first use so `recipe` and `config` never need a region. */
  const selected = (): RegionSelection => (selection ??= selectRegion(loaded, program.opts<{ region?: string }>().region));
  /** The region a verb acts in: the devbox's own once resolved (or the one up chose), else the selection. */
  let active: RegionProfile | undefined;
  const current = (): RegionProfile => active ?? selected().profile;
  function perRegion<T>(make: ((p: RegionProfile) => Promise<T>) | undefined, single: Lazy<T>): (p: RegionProfile) => Promise<T> {
    const one = lazy(single);
    const memo = new Map<string, () => Promise<T>>();
    return (p) => {
      if (!make) return one();
      let f = memo.get(p.name);
      if (!f) memo.set(p.name, (f = lazy(() => make(p))));
      return f();
    };
  }
  const providerFor = perRegion(deps.regional && ((p) => deps.regional!.provider(p)), deps.provider);
  const brokerFor = perRegion(deps.regional && ((p) => deps.regional!.broker(p)), deps.broker);
  const opsByRegion = new Map<string, Ops>();
  /** One ops (and endpoint cache) per region, each with its own profile's config. */
  const opsFor = (p: RegionProfile): Ops => {
    let o = opsByRegion.get(p.name);
    // peers: maxConcurrent counts every region's live devboxes, not only this one's.
    const broker = profileConfig(loaded, p).brokerOperatorUrl;
    const peers = () => profiles.filter((x) => x !== p).map((x) => ({ name: x.name, region: profileConfig(loaded, x).region, provider: () => providerFor(x), sharesBroker: sameBroker(broker, profileConfig(loaded, x).brokerOperatorUrl) }));
    if (!o) opsByRegion.set(p.name, (o = createOps({ provider: () => providerFor(p), broker: () => brokerFor(p), runtimeClient: deps.runtimeClient, clock, config: profileConfig(loaded, p), newId, ...(multi ? { peers } : {}) })));
    return o;
  };
  /** The current region's operations. */
  const ops = new Proxy({} as Ops, { get: (_t, k) => opsFor(current())[k as keyof Ops] });
  const getProvider = () => providerFor(current());
  const client: Ops["client"] = (id, o) => ops.client(id, o);
  /** The region every --json record carries (R6): the current profile's, null when the provider has none. */
  const regionNow = (): string | null => current().region ?? null;
  const warn = (m: string) => out.error(`warning: ${m}\n`);

  /**
   * A full id or unique prefix (I9). With one region, or a region named by
   * --region or PYLOT_DEVBOXES_REGION, it resolves there; otherwise the
   * cached region, then every region in parallel. The verb then acts in the
   * devbox's region.
   */
  async function resolveDevbox(prefix: string, opts: { allowUnknown?: boolean } = {}): Promise<{ id: string; info?: DevboxInfo }> {
    const sel = selected();
    if (!multi || sel.pinned) {
      active = sel.profile;
      return opsFor(sel.profile).resolveDevbox(prefix, opts);
    }
    const r = await locate(prefix, opts, sel.profile);
    active = r.profile;
    return { id: r.id, ...(r.info ? { info: r.info } : {}) };
  }

  function locate(prefix: string, opts: { allowUnknown?: boolean }, fallback: RegionProfile) {
    return locateDevbox(prefix, {
      profiles,
      provider: providerFor,
      resolveIn: (p, x, o) => opsFor(p).resolveDevbox(x, o),
      ...(deps.regionCache ? { cache: deps.regionCache } : {}),
      fallback,
      ...(opts.allowUnknown ? { allowUnknown: true } : {}),
      warn,
    });
  }

  /**
   * The region up boots in: a restore's predecessor's region, whatever
   * --region says (a restore never moves); else auto's choice (KTD11); else
   * the selection.
   */
  async function upRegion(recipe: Recipe, opts: UpOptions, tried: RegionSkip[] = []): Promise<{ profile: RegionProfile; resolved?: UpOptions["resolved"] }> {
    const sel = selected();
    if (opts.restoreFrom && multi) {
      const r = await locate(opts.restoreFrom, { allowUnknown: true }, sel.profile);
      if (sel.pinned && sel.profile.name !== r.profile.name) {
        throw new UsageError(`devbox ${shortId(r.id)} is in region ${r.profile.name}; a restore stays in its predecessor's region. Drop --region, or pass --region ${r.profile.name}`);
      }
      if (sel.auto) out.error(`region auto: ${r.profile.name}, the predecessor's region (a restore never changes region)\n`);
      return { profile: r.profile };
    }
    if (!sel.auto || !multi) return { profile: sel.profile };
    const harness = (opts.harness ?? recipe.harness.default) as HarnessId;
    const left = profiles.filter((p) => !tried.some((t) => t.profile === p));
    const choice = await chooseRegion({
      profiles: left,
      provider: providerFor,
      recipe,
      harness,
      build: opts.build ?? "latest",
      headroom: deps.headroom ?? providerHeadroom,
      ...(opts.refresh ? { refresh: true } : {}),
      ...(opts.force ? { force: true } : {}),
    });
    if (!choice.profile) throw noRegionError(recipe.name, harness, [...tried, ...choice.skipped]);
    const skipped = choice.skipped.map((x) => `${x.profile.name}: ${x.reason}`).join("; ");
    out.error(`region auto: ${choice.profile.name}${choice.note ? ` (${choice.note})` : ""}${skipped ? `; skipped ${skipped}` : ""}\n`);
    // The chooser's reads in the chosen region, so up does not repeat them.
    const resolved = choice.build ? { build: choice.build, ...(choice.memory ? { memory: choice.memory } : {}) } : undefined;
    return { profile: choice.profile, ...(resolved ? { resolved } : {}) };
  }

  const writeJson = (v: unknown) => out.write(JSON.stringify(v) + "\n");
  const tierOrNull = (t: Tier | undefined) => (t ? tierJson(t) : null);
  /** Recipe name → tier from the local recipes directory; an unreadable directory means no tiers. */
  const localTiers = async (): Promise<(name: string) => Tier | undefined> => {
    let byName = new Map<string, Tier | undefined>();
    try {
      byName = new Map((await recipes.list()).flatMap((r) => (r.recipe ? [[r.recipe.name, recipeTier(r.recipe.resources)] as const] : [])));
    } catch {
      // ls never fails over a tier column.
    }
    return (name) => byName.get(name);
  };

  // ---- helpers ---------------------------------------------------------

  /** build --regions: every profile for "all", else the named ones; undefined without the flag. */
  function buildTargets(list: string | undefined): RegionProfile[] | undefined {
    if (list === undefined) {
      if (selected().auto) throw new UsageError("build takes one region (--region <name>) or several (--regions all); auto applies to up");
      return undefined;
    }
    if (program.opts<{ region?: string }>().region !== undefined) throw new UsageError("give either --region or --regions, not both");
    if (list === "all") return profiles;
    const names = list.split(",").map((n) => n.trim()).filter(Boolean);
    const out: RegionProfile[] = [];
    for (const n of names) {
      const p = findProfile(profiles, n);
      if (!p) throw new UsageError(`--regions: no region profile "${n}" (configured: ${profiles.map((x) => x.name).join(", ")})`);
      if (!out.includes(p)) out.push(p);
    }
    if (!out.length) throw new UsageError('--regions needs "all" or profile names');
    return out;
  }

  /** Set the configured retention on the build's log group (retention.ts): best-effort, at most one warning line. */
  async function retainLogs(provider: DevboxProvider, buildId: string): Promise<void> {
    const target = buildRetentionTarget(provider, buildId, deps.logs, loaded.config.logRetentionDays);
    if (!target) return;
    const r = await applyLogRetention(target);
    if (r.result === "failed") out.error(r.warning + "\n");
  }

  async function waitBuild(provider: DevboxProvider, buildId: string, label = ""): Promise<number> {
    const start = clock.now().getTime();
    let delay = 1_000;
    let last = "";
    for (;;) {
      const b = await provider.getBuild(buildId);
      if (b.status !== last) {
        out.error(`build ${label}${b.buildId}: ${b.status}\n`);
        last = b.status;
      }
      if (b.status === "succeeded") return EXIT.DONE;
      if (b.status === "failed") {
        if (b.error) out.error(st.red(`error: ${label ? `${label.slice(0, -1)}: ` : ""}${b.error}`) + "\n");
        await reportBakeFailure(provider, b.buildId, label);
        return EXIT.FAILED;
      }
      if (clock.now().getTime() - start > BUILD_TIMEOUT_MS) {
        out.error(st.red(`timed out waiting for build ${label}${buildId}`) + "\n");
        return EXIT.FAILED;
      }
      await clock.sleep(delay);
      delay = Math.min(delay * 2, BUILD_POLL_MAX_MS);
    }
  }

  /**
   * #7: Lambda reports a failed bake only as "Ready hook check failed: HTTP
   * 500". The runtime logged the bake failure (step, command, exit code,
   * redacted output tail) to the build log: find it and print it as a bake
   * failure. Best effort: any read problem leaves just the pointer to the logs.
   */
  async function reportBakeFailure(provider: DevboxProvider, buildId: string, label: string): Promise<void> {
    const ext = provider as DevboxProvider & Partial<LogSources>;
    const pointer = `full build output: pylot devbox builds --logs ${buildId}\n`;
    if (typeof ext.buildLogSource !== "function" || !deps.logs) return void out.error(pointer);
    try {
      const source = await ext.buildLogSource(buildId);
      const logs = (await deps.logs())(source.region);
      const events = await readEvents(logs, source, await findStreams(logs, source), source.startTime, new Set());
      const found = findBakeFailure(events);
      if (found) {
        const f = found.failure;
        const lines = [`${label}bake failed${f?.step ? ` at ${f.step}` : ""}: ${found.error}`];
        if (f?.command) lines.push(`  command  ${f.command}`);
        if (f?.exitCode !== undefined) lines.push(`  exit     ${f.exitCode}`);
        if (f?.logTail) lines.push("  output (redacted tail):", ...f.logTail.split("\n").map((l) => `    ${l}`));
        out.error(lines.join("\n") + "\n");
      }
    } catch {
      // The pointer below still applies.
    }
    out.error(pointer);
  }

  async function resolveTurn(rc: RuntimeClient, prefix: string | undefined): Promise<string> {
    const turns = await rc.turns();
    if (!turns.length) throw new UserError("this devbox has no turns yet");
    if (!prefix) return newest(turns)[0]!.id;
    const matches = turns.filter((t) => t.id.startsWith(prefix));
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length === 0) throw new UserError(`no turn matches "${prefix}"`);
    throw new UserError(`turn "${prefix}" is ambiguous`);
  }

  function logSources(provider: DevboxProvider): LogSources {
    const ext = provider as DevboxProvider & Partial<LogSources>;
    if (typeof ext.logSource !== "function") throw new UserError(`the ${provider.name} provider does not expose logs`);
    return ext as LogSources;
  }

  /** Print a source's events; with follow, keep polling until interrupted. */
  async function printLogs(source: LogSource, opts: { follow?: boolean } = {}): Promise<number> {
    if (!deps.logs) throw new UserError("this CLI has no log reader configured");
    const logs = (await deps.logs())(source.region);
    let stop = false;
    const interruptedP = opts.follow ? (deps.untilInterrupted ?? interrupted)().then(() => void (stop = true)) : undefined;
    const seen = new Set<string>();
    let since = source.startTime;
    let printed = 0;
    try {
      let streams = await findStreams(logs, source);
      for (;;) {
        const events = await readEvents(logs, source, streams, since, seen);
        for (const e of events) out.write(formatLogEvent(e));
        printed += events.length;
        if (events.length) since = events[events.length - 1]!.timestamp;
        if (!opts.follow || stop) break;
        await Promise.race([clock.sleep(LOG_POLL_MS), interruptedP]);
        if (stop) break;
        // A booting devbox may not have written its stream yet.
        if (streams && streams.length === 0) streams = await findStreams(logs, source);
      }
    } catch (err) {
      if (err instanceof LogsError && err.type === "ResourceNotFoundException") {
        throw new UserError(`log group ${source.logGroupName} not found; nothing has logged there yet`);
      }
      throw err;
    }
    if (!printed && !opts.follow) out.error(`no log events in ${source.logGroupName}${source.streamContains ? ` for ${source.streamContains}` : ""}${source.logStreamNamePrefix ? ` under ${source.logStreamNamePrefix}` : ""}\n`);
    return EXIT.DONE;
  }

  /** Renders operation progress exactly as the verbs printed it before the ops layer. */
  const render: EventSink = (e) => {
    if (e.type === "devbox.created") {
      out.write(e.devboxId + "\n");
      out.error(`devbox ${shortId(e.devboxId)} booting from build ${e.buildId} (${e.localWorkspace ? "local workspace" : e.harness}${e.model ? `, ${e.model}` : ""})\n`);
    } else if (e.type === "devbox.phase") out.error(`devbox ${shortId(e.devboxId)}: ${e.phase}\n`);
    else if (e.type === "devbox.notice") out.error(`${e.message}\n`);
    else out.write(renderEvent(e.event, st));
  };

  function readyCode(id: string, r: ReadyResult): number {
    if (r.status === "ready") return EXIT.DONE;
    if (r.status === "not-live") {
      // A provider/VM boot failure: the provider's own reason, never a promised shell (#17).
      const reason = displayStateReason(r.stateReason);
      out.error(st.red(`devbox ${shortId(id)} is ${r.state}${reason ? `: ${reason}` : ""}`) + "\n");
      if (r.runtimeSeen === false && (r.state === "failed" || r.state === "terminated")) {
        out.error(`the VM stopped before its runtime answered (a provider/VM boot failure; there is no shell). Retained logs: pylot devbox logs ${shortId(id)}\n`);
      }
    } else if (r.status === "failed") {
      if (r.error) out.error(st.red(`error: ${r.error}`) + "\n");
      if (r.failure) out.error(describeFailure(r.failure, id).join("\n") + "\n");
    } else out.error(st.red(`timed out waiting for devbox ${shortId(id)} to be ready`) + "\n");
    // KTD2: a box that stopped being live is gone (3), the same as --resume on a turn verb (ResumeFailed).
    return r.status === "not-live" ? EXIT.GONE : EXIT.FAILED;
  }

  /** The never-wake guard (KTD3) in front of every runtime client a verb uses. */
  async function awake(id: string, info: DevboxInfo | undefined, opts: { resume?: boolean; resumable?: boolean; observe?: boolean } = {}): Promise<{ rc: RuntimeClient; info: DevboxInfo }> {
    return ops.awakeClient(id, { ...(info ? { info } : {}), ...opts, onEvent: render });
  }

  async function waitReady(id: string): Promise<number> {
    return readyCode(id, await ops.waitReady(id, render));
  }

  /** Stream a turn to its end and return its KTD2 exit code; exit 3 (DevboxUnavailable) if the box goes away. */
  async function streamTurn(id: string, info: DevboxInfo, turnId: string, timeoutSeconds?: number, quiet = false): Promise<number> {
    const sink: EventSink = quiet ? (e) => void (e.type !== "turn.event" && render(e)) : render;
    const r = await ops.streamTurn(id, turnId, sink, { info, ...(timeoutSeconds !== undefined ? { timeoutMs: timeoutSeconds * 1000 } : {}) });
    if (r.result === "timeout") out.error(`turn ${turnId} is still running after ${timeoutSeconds}s; it was left running. Keep waiting: pylot devbox wait ${shortId(id)} ${turnId}\n`);
    else if (r.result === "unreachable") out.error(st.red(`error: runtime unreachable; the outcome of turn ${turnId} is unknown: ${r.error}`) + "\n");
    else if (r.error) out.error(st.red(`error: ${r.error}`) + "\n");
    return r.exitCode;
  }

  /**
   * Wait for a turn; with --out, print no events, write the stored turn to
   * the file (also when still running at --timeout) and print its summary line.
   */
  async function waitTurn(id: string, info: DevboxInfo, turnId: string, opts: TurnOutOptions & { timeout?: number }): Promise<number> {
    const code = await streamTurn(id, info, turnId, opts.timeout, opts.out !== undefined);
    if (opts.out === undefined) return code;
    if (code === EXIT.UNREACHABLE) {
      out.error(`no turn file written: ${opts.out}\n`);
      return code;
    }
    out.write(summaryLine(await ops.saveTurn(id, turnId, opts.out, { force: opts.force })) + "\n");
    return code;
  }

  async function up(recipe: Recipe, opts: UpOptions & { keepFailed?: boolean; terminateFailed?: boolean }, pinned?: RegionProfile, credential?: string): Promise<number> {
    const renderUp: EventSink = (event) => {
      if (!credential || event.type !== "devbox.created") return render(event);
      out.error(`devbox ${shortId(event.devboxId)} booting from build ${event.buildId} (local ${recipe.harness.default})\n`);
    };
    // auto moves on when a region's quota refuses (KTD10); a restore never moves.
    const tried: RegionSkip[] = [];
    let profile: RegionProfile;
    let r: Awaited<ReturnType<Ops["up"]>>;
    for (;;) {
      let resolved: UpOptions["resolved"];
      if (pinned) profile = pinned;
      else ({ profile, resolved } = await upRegion(recipe, opts, tried));
      const harness = opts.harness ?? recipe.harness.default;
      if (!profileSupports(profile, harness)) {
        throw new UsageError(`region ${profile.name} does not offer harness ${harness} (its profile lists ${profile.harnesses!.join(", ")}). Pick another --region, or --region auto`);
      }
      active = profile;
      try {
        r = await ops.up(recipe, { ...opts, ...(resolved ? { resolved } : {}) }, renderUp);
        break;
      } catch (err) {
        if (!(err instanceof NoHeadroom) || pinned || !multi || !selected().auto || opts.restoreFrom) throw err;
        const why = err.atBoot ? "refused the boot for its memory quota" : "has no memory headroom now";
        tried.push({ profile, unsupported: false, reason: why });
        out.error(`region auto: ${profile.name} ${why}; trying the next region\n`);
      }
    }
    if (multi) deps.regionCache?.set({ [r.devboxId]: profile.name });
    await retainLogs(await providerFor(profile), r.buildId);
    if (!r.ready) return EXIT.DONE;
    const rc = readyCode(r.devboxId, r.ready);
    if (rc === EXIT.DONE && credential) {
      try {
        const { rc: client } = await awake(r.devboxId, undefined);
        if (!(await client.activateLocalAgent?.(credential))?.accepted) throw new Error("token handoff unavailable");
      } catch (error) {
        let verified = false;
        try {
          verified = (await ops.down(r.devboxId)).verified;
        } catch {
          // The operator gets the exact command if automatic cleanup failed.
        }
        const cleanup = verified ? "The guest was stopped." : `Stop the guest with pylot devbox down ${r.devboxId}.`;
        const agent = recipe.harness.default as LocalWorkspaceAgent;
        const refused = error instanceof RuntimeHttpError && error.status === 422;
        const failure = agent === "claude" ? "Claude setup token handoff failed."
          : refused ? "Codex login failed." : "Codex credential handoff failed.";
        throw new UserError(`${failure} ${cleanup} Retry up with --${agent}. ${LOCAL_CREDENTIAL_HINT[agent]}`);
      }
      out.error(recipe.harness.default === "claude"
        ? "Local Claude setup token accepted by the guest. Claude Code checks it on the first turn.\n"
        : "Local Codex credential accepted by the guest.\n");
      out.write(r.devboxId + "\n");
    }
    if (rc === EXIT.DONE && r.endpointHost) out.error(`endpoint ${r.endpointHost}\n`);
    if (rc !== EXIT.DONE) await afterFailedUp(r.devboxId, r.ready, recipe, opts.keepFailed, opts.terminateFailed);
    return rc;
  }

  /**
   * up --wait did not reach ready (#46). A definite boot failure (the runtime
   * reported failed, or the provider reports the VM failed) is terminated,
   * verified as `down` verifies, unless --keep-failed: an unattended caller
   * would otherwise leave it running and billing until its lifetime cap. A
   * wait that only ran out of time is not proof the box is broken, so it is
   * kept, as is a box already terminating or gone. Whatever is kept gets the
   * exact down command. The exit code stays the wait's own.
   */
  async function afterFailedUp(id: string, ready: ReadyResult, recipe: Recipe, keepFailed?: boolean, terminateFailed?: boolean): Promise<void> {
    if (ready.status === "ready" || (ready.status === "not-live" && ready.state !== "failed")) return;
    const definite = ready.status === "failed" || ready.status === "not-live";
    const tier = priced ? recipeTier(recipe.resources) : undefined;
    const kept = (why: string) =>
      out.error(`${why}; devbox ${shortId(id)} was left running${tier ? ` (~${usd(tier.usdPerHour)}/h at baseline, ${PRICE_LABEL})` : ""}. Terminate it: pylot devbox down ${id}\n`);
    if (!definite) return kept("it did not report ready in time");
    if (keepFailed) return kept("--keep-failed");
    // Setup or app readiness failed with a healthy VM and control runtime (#17): keep it for diagnosis
    // and repair. It stays within the recipe's idle-suspend and lifetime bounds.
    if (ready.status === "failed" && ready.failure?.diagnosable && !terminateFailed) {
      const idle = recipe.idleSuspendSeconds > 0 ? `idle-suspends after ${duration(recipe.idleSuspendSeconds)} idle, ` : "";
      return kept(`kept for diagnosis (${idle}expires at its ${duration(recipe.maxLifetimeSeconds)} lifetime cap)`);
    }
    try {
      const d = await ops.down(id, { timeoutMs: DOWN_DEFAULT_TIMEOUT_MS });
      if (d.verified) out.error(`boot failed; terminated devbox ${shortId(id)} (its logs stay readable: pylot devbox logs ${id}; pass --keep-failed to keep a failed box)\n`);
      else out.error(st.red(`boot failed; termination of ${shortId(id)} requested, not verified (last ${d.state ?? "unknown"}); rerun pylot devbox down ${id}`) + "\n");
    } catch (err) {
      out.error(st.red(`boot failed; could not terminate ${shortId(id)}: ${(err as Error).message}. Terminate it: pylot devbox down ${id}`) + "\n");
    }
  }

  function action<A extends unknown[]>(fn: (...args: A) => Promise<number | void>) {
    return async (...args: A) => {
      const r = await fn(...args);
      code = typeof r === "number" ? r : EXIT.DONE;
      if (code !== EXIT.DONE) throw new Exit(code);
    };
  }

  // ---- program ---------------------------------------------------------

  const program = new Command("pylot")
    .description("Self-hosted devboxes for coding agents")
    .version(deps.version ?? "0.0.0-dev", "-v, --version")
    .exitOverride()
    .configureOutput({ writeOut: (s) => out.write(s), writeErr: (s) => out.error(redactParserError(s, parserSecrets)) })
    .showHelpAfterError(false)
    // Subcommand help lists the global --region too.
    .configureHelp({ showGlobalOptions: true })
    .option("--region <name|auto>", "region profile to act in (default: the devbox's own region, else defaultRegion); up --region auto picks one with the harness, a build and headroom");

  const report = (text: string, status: number) => { out.write(text); code = status; };
  fitCommand(program, report);
  registerDoctor(program, report);
  registerTrial(program, report);

  const mcp = program
    .command("mcp")
    .description(
      "serve the devbox tools to a coding agent as a local stdio MCP server (up, prompt, wait, abort, exec, rerun, status, ls, turns, turn, logs, suspend, resume, persist, down, wake_check, secrets_list, secrets_set, recipe_sync); PYLOT_MCP_TOOLS=read exposes the read-only tools, PYLOT_MCP_WAIT_MAX_S caps a blocking wait",
    )
    .action(
      action(async () => {
        if (!deps.mcp) throw new UserError("this CLI has no MCP server configured");
        return deps.mcp({ ...(program.opts<{ region?: string }>().region ? { region: program.opts<{ region?: string }>().region } : {}) });
      }),
    );

  const clientArg = (v: string): ClientId => {
    if (!(CLIENTS as readonly string[]).includes(v)) throw new UsageError(`unknown client "${v}" (one of: ${CLIENTS.join(", ")})`);
    return v as ClientId;
  };
  const local = () => {
    if (!deps.mcpLocal) throw new UserError("this CLI has no local MCP setup configured");
    return deps.mcpLocal;
  };

  mcp
    .command("install")
    .description("register this CLI as the pylot MCP server in a client's user-level config (codex, claude-code); only that config is edited, with a backup, and no skills or channels are installed")
    .argument("<client>", CLIENTS.join(" or "), clientArg)
    .option("--dry-run", "show what would change and write nothing")
    .option("--update", "replace an existing pylot entry with this CLI's registration (after upgrading or moving Node or pylot-cli); only the fields install manages change, the rest of the entry is kept")
    .addHelpText("after", "\nThe server inherits the CLI's region selection unless you pass the global --region <name>, which is then written into the registration. With --update and no --region, a --region already in the entry is kept.\n\nManaged fields: command, args (Node and the CLI entry by absolute path), and for Codex tool_timeout_sec, default_tools_approval_mode, env.PYLOT_MCP_WAIT_MAX_S, enabled and the approval_mode of up, exec, rerun and down, and secrets_set's approval_mode (prompt) only when the entry has none: an explicit secrets_set choice, approve included, is kept; for Claude Code type. Everything else in the entry (other env variables, enabled_tools, disabled_tools, other tools' approvals) is kept by --update.")
    .action(
      action(async (client: ClientId, opts: { dryRun?: boolean; update?: boolean }) => {
        const l = local();
        const region = program.opts<{ region?: string }>().region;
        const r = await installClient({ client, dryRun: opts.dryRun === true, update: opts.update === true, ...(region ? { region } : {}), env: l.env, home: l.home, nodePath: l.nodePath, entry: l.entry });
        const changes = () => `${(r.changes ?? []).map((c) => `  ${c.field}: ${c.from} -> ${c.to}\n`).join("")}${r.kept?.length ? `  kept as is: ${r.kept.join(", ")}\n` : ""}`;
        const entry = entryName(client);
        if (r.outcome === "already-registered") out.write(`${client}: pylot is already registered in ${r.path}; nothing changed\n`);
        else if (r.outcome === "dry-run" && r.action === "update") out.write(`dry run: would update ${entry} in ${r.path}; nothing was written:\n${changes()}`);
        else if (r.outcome === "dry-run") out.write(`dry run: would ${r.action === "create" ? "create" : "append to"} ${r.path}; nothing was written:\n${r.preview}`);
        else out.write(`${client}: ${r.action === "update" ? `updated ${entry}` : "registered pylot"} in ${r.path}\n${r.action === "update" ? changes() : ""}${r.backup ? `previous config saved to ${r.backup}\n` : ""}restart ${client === "codex" ? "Codex" : "Claude Code"} to load it; then run: pylot mcp doctor ${client}\n`);
        return EXIT.DONE;
      }),
    );

  mcp
    .command("doctor")
    .description("check a client's registration of pylot layer by layer: registration, executable, startup, protocol, tools. Passive unless --read-call; prints categories only, never config, stderr or tool data")
    .argument("<client>", CLIENTS.join(" or "), clientArg)
    .option("--read-call", "also call the read-only ls tool once (needs working AWS credentials; nothing is booted, prompted or deleted)")
    .option("--json", "print the report as JSON")
    .action(
      action(async (client: ClientId, opts: { readCall?: boolean; json?: boolean }) => {
        const l = local();
        const interrupt = l.interrupt?.();
        let report;
        try {
          report = await runDoctor({ client, readCall: opts.readCall === true, env: l.env, home: l.home, ...(l.operationalConfig ? { operationalConfig: l.operationalConfig } : {}), ...(interrupt ? { signal: interrupt.signal } : {}), ...(deps.version ? { version: deps.version } : {}) });
        } finally {
          interrupt?.release();
        }
        out.write(renderDoctor(report, opts.json === true));
        return report.ok ? EXIT.DONE : EXIT.FAILED;
      }),
    );

  // ---- skills ------------------------------------------------------------
  const skills = program
    .command("skills")
    .description("install the agent skills that shipped with this CLI (pylot-cli, devbox-recipe) into an agent's skills directory, version-matched to this binary");
  const skillsLocal = () => {
    const l = deps.skillsLocal;
    if (!l) throw new UserError("this CLI has no local skills setup configured");
    if (!l.bundleDir) throw new UserError("cannot find the skills bundled with this CLI (expected skills/ in the pylot-cli package); reinstall pylot-cli");
    return { ...l, bundleDir: l.bundleDir };
  };
  const targetsHelp = "claude: $CLAUDE_CONFIG_DIR/skills (default ~/.claude/skills); codex, agents: ~/.agents/skills. With --project: ./.claude/skills or ./.agents/skills";

  skills
    .command("path")
    .description("print the directory holding the skills bundled with this CLI")
    .action(
      action(async () => {
        out.write(`${skillsLocal().bundleDir}\n`);
      }),
    );

  skills
    .command("ls")
    .description("list the bundled skills and their state in each agent's skills directory: absent, current, outdated (pylot's copy from another version), modified (edited since pylot installed it) or foreign (not installed by pylot)")
    .option("--target <target>", `one of ${SKILL_TARGETS.join(", ")} (default: claude and codex)`, targetArg)
    .option("--project", "look in the current directory's project skills directory instead of the user-level one")
    .option("--json", "print the rows as a JSON array")
    .addHelpText("after", `\nTargets: ${targetsHelp}.`)
    .action(
      action(async (opts: { target?: SkillTarget; project?: boolean; json?: boolean }) => {
        const l = skillsLocal();
        const rows = await listSkills({ bundleDir: l.bundleDir, place: l, project: opts.project === true, targets: opts.target ? [opts.target] : ["claude", "codex"] });
        if (opts.json) out.write(JSON.stringify(rows, null, 2) + "\n");
        else out.write(table(["TARGET", "SKILL", "BUNDLED", "STATE", "INSTALLED", "PATH"], rows.map((r) => [r.target, r.skill, r.bundledVersion ?? "-", r.state, r.installedVersion ?? "-", r.path])));
      }),
    );

  skills
    .command("install")
    .description("copy the bundled skills into an agent's skills directory; never overwrites a copy that was edited or that pylot did not install unless --force, which moves it to a backup first")
    .argument("[skill...]", "skills to install (default: all bundled skills)")
    .requiredOption("--target <target>", `agent to install for: ${SKILL_TARGETS.join(", ")}`, targetArg)
    .option("--project", "install into the current directory's project skills directory instead of the user-level one")
    .option("--force", "replace a modified or foreign copy (moved to a backup under the pylot state directory, not deleted)")
    .option("--dry-run", "show what would change and write nothing")
    .addHelpText("after", `\nTargets: ${targetsHelp}. A skill already current is left untouched, so running it again changes nothing.`)
    .action(
      action(async (only: string[], opts: { target: SkillTarget; project?: boolean; force?: boolean; dryRun?: boolean }) => {
        const l = skillsLocal();
        const r = await installSkills({
          target: opts.target,
          place: l,
          project: opts.project === true,
          bundleDir: l.bundleDir,
          ...(only.length ? { only } : {}),
          force: opts.force === true,
          dryRun: opts.dryRun === true,
          ...(deps.version ? { cliVersion: deps.version } : {}),
          backupRoot: join(l.stateDir, "skill-backups"),
        });
        const text = renderInstall(r, opts.dryRun === true);
        if (r.refused) {
          out.error(text);
          return EXIT.FAILED;
        }
        out.write(text);
        return EXIT.DONE;
      }),
    );

  // ---- workload secrets ---------------------------------------------------
  const secrets = program
    .command("secrets")
    .description("the recipes' workload secrets in the selected region's installation: a metadata-only inventory (fingerprints, never values) and one-way key updates from a file");
  secrets
    .command("list")
    .description("list every registered key with its fingerprint, dates, availability and usage (in_use, orphan or unknown); read-only, never syncs")
    .argument("[name]", "KEY: that key in every recipe, each match with its usage evidence; RECIPE/KEY: that one key")
    .option("--json", "print the inventory as JSON, with each full fingerprint (algorithm, domain, digest)")
    .action(
      action(async (name: string | undefined, opts: { json?: boolean }) => {
        const inv = await ops.secretInventory(parseSecretSelector(name));
        if (opts.json) writeJson(secretListRecord(inv, regionNow()));
        else out.write(renderSecretList(inv, { detail: name !== undefined }));
      }),
    );
  secrets
    .command("set")
    .description("set one key of one recipe's bundle to the exact bytes of a file (UTF-8, at most 32 KiB; a trailing newline is kept), keeping every other key; refused if another write changed the bundle first")
    .argument("<name>", "the key (an environment variable name)")
    .requiredOption("--recipe <recipe>", "the recipe whose bundle holds the key")
    .requiredOption("--file <path>", "a regular file holding the value; it is never printed")
    .option("--operation-id <id>", "settle an earlier attempt whose outcome was not confirmed: its operation id, with the same file")
    .option("--json", "print the result as JSON")
    .action(
      action(async (name: string, opts: { recipe: string; file: string; operationId?: string; json?: boolean }) => {
        let r;
        try {
          r = await setSecretFromFile(ops, { name, recipe: opts.recipe, file: opts.file, ...(opts.operationId !== undefined ? { operationId: opts.operationId } : {}) });
        } catch (err) {
          if (!(err instanceof SecretSetUnsettled)) throw err;
          if (opts.json) writeJson({ region: regionNow(), state: "unconfirmed", operationId: err.operationId, recipe: err.recipe, key: err.key, detail: err.reason });
          out.error(st.red(`error: ${err.message}`) + `\nretry: ${retryCommand({ ...err, file: opts.file })}\n`);
          return EXIT.FAILED;
        }
        if (opts.json) writeJson(secretSetRecord(r, regionNow()));
        else out.write(renderSecretSet(r));
        const code = setExit(r);
        if (code !== EXIT.DONE) out.error(`${unsettledAdvice(r)}; settle it: ${retryCommand({ ...r, file: opts.file })}${r.state === "unconfirmed" ? `; ${UNCONFIRMED_NEXT}` : ""}\n`);
        return code;
      }),
    );

  const dev = program.command("devbox").alias("devboxes").description("build, boot and drive devboxes");

  dev
    .command("build")
    .description("build an image from a recipe")
    .argument("<recipe>", "recipe name or path to a recipe file")
    .option("--source-dir <repo=path>", "bake from a local checkout instead of GitHub (repeatable)", (v: string, prev: string[] = []) => [...prev, v])
    .option("--wait", "wait for the build to finish")
    .option("--regions <list>", 'build in several regions: "all" or comma-separated profile names; prints <region>/<buildId> per region')
    .action(
      action(async (name: string, opts: { wait?: boolean; sourceDir?: string[]; regions?: string }) => {
        const targets = buildTargets(opts.regions);
        const recipe = await recipes.load(name);
        const tier = priced ? recipeTier(recipe.resources) : undefined;
        if (tier) out.error(describeTier(tier) + "\n");
        out.error(describeHarnesses(recipe) + "\n");
        let sourceDirs: Record<string, string>;
        try {
          sourceDirs = parseSourceDirs(opts.sourceDir);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        const buildProfiles = targets ?? [current()];
        // Local build inputs can fetch source archives. Check the host first.
        await Promise.all(buildProfiles.map(async (p) => {
          if (profileConfig(loaded, p).provider === "microsandbox") await (await providerFor(p)).checkBuildHost?.();
        }));
        const bake = recipe.source === "bake";
        if (Object.keys(sourceDirs).length && !bake) throw new UserError(`--source-dir needs a recipe with source: bake ("${recipe.name}" uses ${recipe.source})`);
        const dockerfile = recipe.image.dockerfile ? await recipes.readRelative(name, recipe.image.dockerfile) : undefined;
        const fetcher = bake ? (deps.sourceFetcher ?? noSourceFetcher)(sourceDirs) : undefined;
        const bundler = await getBundler();
        const runtimeBundle = await bundler.bundle();
        const repoShas: Record<string, string> = {};
        for (const spec of recipe.repos) {
          const sha = (await deps.resolveSha(spec)) ?? (fetcher?.resolve ? await fetcher.resolve(spec) : undefined);
          if (sha) repoShas[spec.repo] = sha;
          else if (bake) throw new UserError(`cannot resolve ${spec.repo}@${spec.ref ?? "HEAD"}; baking needs an exact commit`);
          else out.error(`warning: could not resolve ${spec.repo}@${spec.ref ?? "HEAD"}; build history will omit its SHA\n`);
        }
        let sources: Record<string, Uint8Array> | undefined;
        if (fetcher) {
          sources = {};
          for (const spec of recipe.repos) {
            const sha = repoShas[spec.repo]!;
            const sparse = sparseCheckout(spec);
            out.error(`archiving ${spec.repo}@${sha.slice(0, 7)}${sparse?.cone ? ` (sparse: ${sparse.paths.join(", ")})` : ""}\n`);
            if (sparse && !sparse.cone) out.error(`note: ${spec.repo} uses sparse patterns, which do not trim the bake archive; the image holds the full tree and boot applies the patterns\n`);
            const zip = await fetcher.fetch(spec, sha);
            sources[repoPath(spec)] = sparse?.cone ? coneArchive(zip, sparse.paths) : zip;
          }
          repoShas[BUILD_FLAGS.source] = "bake";
          if (recipe.bake.secrets) repoShas[BUILD_FLAGS.bakeSecrets] = "true";
        }
        const spec = {
          recipe,
          runtimeBundle,
          repoShas,
          ...(bundler.version ? { runtimeVersion: bundler.version } : {}),
          ...(dockerfile !== undefined ? { dockerfile } : {}),
          ...(sources ? { sources } : {}),
        };
        // Each region's broker checks the declaration and records what the image will hold, before its build. A
        // microsandbox image never fetches recipe secrets at build time (its builds are marked none), so it prepares
        // nothing; its sessions are still checked against the declaration at up.
        const specFor = async (p: RegionProfile) => {
          if (profileConfig(loaded, p).provider === "microsandbox") return spec;
          const bakeSecrets = await prepareBuild(await brokerFor(p), recipe, { region: profileConfig(loaded, p).region });
          return { ...spec, ...(bakeSecrets ? { bakeSecrets } : {}) };
        };
        if (!targets) {
          const provider = await getProvider();
          const ref = await provider.buildImage(await specFor(current()));
          if (provider.name === "microsandbox" && ref.status === "failed") throw new UserError(ref.error ?? "local image build failed");
          out.write(ref.buildId + "\n");
          const code = opts.wait ? await waitBuild(provider, ref.buildId) : EXIT.DONE;
          // Without --wait the group may not exist yet; then the next up sets it.
          await retainLogs(provider, ref.buildId);
          return code;
        }
        // Each region builds independently (its own bucket, role and image), and reports on its own;
        // a region that fails (AccessDenied, quota) never stops the others.
        const started = await Promise.all(
          targets.map(async (p) => {
            try {
              const provider = await providerFor(p);
              const ref = await provider.buildImage(await specFor(p));
              if (provider.name === "microsandbox" && ref.status === "failed") throw new UserError(ref.error ?? "local image build failed");
              return { p, provider, ref };
            } catch (err) {
              out.error(st.red(`error: ${p.name}: ${(err as Error).message}`) + "\n");
              return { p };
            }
          }),
        );
        for (const b of started) if (b.ref) out.write(`${b.p.name}/${b.ref.buildId}\n`);
        const codes = await Promise.all(started.map((b) => (!b.ref ? EXIT.FAILED : opts.wait ? waitBuild(b.provider!, b.ref.buildId, `${b.p.name}/`) : EXIT.DONE)));
        await Promise.all(started.map((b) => (b.ref ? retainLogs(b.provider!, b.ref.buildId) : undefined)));
        return codes.find((c) => c !== EXIT.DONE) ?? EXIT.DONE;
      }),
    );

  const buildsCmd = dev
    .command("builds")
    .description("build history, or one build's logs; `builds prune` deletes old image versions")
    .argument("[recipe]", "only builds of this recipe")
    .option("--logs <buildId>", "print a build's logs (Dockerfile steps, bake) instead; id, unique prefix or image version")
    .option("--json", "print the builds as a JSON array, each with its region")
    .action(
      action(async (name: string | undefined, opts: { logs?: string; json?: boolean }) => {
        if (opts.json && opts.logs !== undefined) throw new UsageError("--json does not apply to --logs");
        const provider = await getProvider();
        const builds = newest(await provider.listBuilds(name));
        if (opts.logs !== undefined) {
          const want = opts.logs;
          const exact = builds.find((b) => b.buildId === want || (name && b.buildId === `${name}@${want}`));
          const prefixed = builds.filter((b) => b.buildId.startsWith(want));
          if (!exact && prefixed.length > 1) throw new UserError(`build "${want}" is ambiguous: ${prefixed.slice(0, 5).map((b) => b.buildId).join(", ")}`);
          const buildId = exact?.buildId ?? prefixed[0]?.buildId ?? (name && !want.includes("@") ? `${name}@${want}` : want);
          const src = logSources(provider);
          if (typeof src.buildLogSource !== "function") throw new UserError(`the ${provider.name} provider does not expose build logs`);
          return printLogs(await src.buildLogSource(buildId));
        }
        const rows = builds.map((b) => {
          const f = splitBuildFlags(b.repoShas);
          return { b, shas: f.shas, source: f.baked ? (f.bakeSecrets ? "bake+secrets" : "bake") : "clone" };
        });
        if (opts.json) {
          writeJson(rows.map(({ b, shas, source }) => ({ ...b, ...(b.repoShas ? { repoShas: shas } : {}), source, region: regionNow() })));
          return;
        }
        const now = clock.now();
        out.write(
          table(
            ["BUILD", "RECIPE", "STATUS", "CREATED", "SOURCE", "REPOS"],
            rows.map(({ b, shas, source }) => [b.buildId, b.recipe, b.status, `${age(b.createdAt, now)} ago`, source, shortShas(shas)]),
          ),
        );
      }),
    );

  buildsCmd
    .command("prune")
    .description(
      "delete old builds (image versions), a dry run unless --yes. Never deletes a recipe's latest succeeded build, a build younger than 7 days, a build a VM that is not terminated uses, or a build in progress; failed builds older than 7 days are deletable",
    )
    .argument("[recipe]", "the recipe whose builds to prune (or --all)")
    .option("--all", "prune every recipe's builds")
    .option("--keep <n>", "succeeded builds to keep per recipe, newest first (the latest succeeded is always kept)")
    .option("--yes", "delete the DELETE rows (default: a dry run that only prints the plan)")
    .option("--regions <list>", 'prune in several regions: "all" or comma-separated profile names')
    .action(
      action(async (name: string | undefined, opts: { all?: boolean; keep?: string; yes?: boolean; regions?: string }) => {
        if (!name === !opts.all) throw new UsageError("builds prune takes a recipe or --all (one of them)");
        if (opts.keep === undefined) throw new UsageError("builds prune needs --keep <n>: the succeeded builds to keep per recipe");
        // Digits only: Number() would read "", " ", "1.0", "0x2" or "1e1" as a count.
        if (!/^\d+$/.test(opts.keep)) throw new UsageError(`--keep must be a whole number, 0 or more (got "${opts.keep}")`);
        const keep = Number(opts.keep);
        // auto picks a region to boot in; prune acts on regions the operator names.
        if (opts.regions === undefined && selected().auto) throw new UsageError("builds prune takes one region (--region <name>) or several (--regions all|a,b); auto applies to up");
        const targets = opts.regions === undefined ? undefined : buildTargets(opts.regions);
        const regions = targets ?? [current()];
        const now = clock.now();
        const label = (p: RegionProfile) => (targets ? `${p.name}/` : "");
        // Each region plans on its own; AccessDenied skips that region, never the others.
        const plans = await Promise.all(
          regions.map(async (p) => {
            try {
              const provider = await providerFor(p);
              return { p, provider, rows: await readPrunePlan(provider, { ...(name ? { recipe: name } : {}), keep, now }) };
            } catch (err) {
              const msg = (err as Error).message;
              // One region: its usage error is the command's. Several: a region that cannot plan is skipped, never the others.
              if (err instanceof UserError && !targets) throw err;
              out.error(st.red(isAccessDenied(err) ? `${p.name}: access denied, region skipped: ${msg}` : err instanceof UserError ? `${p.name}: region skipped: ${msg}` : `error: ${p.name}: ${msg}`) + "\n");
              return { p };
            }
          }),
        );
        let failed = plans.some((x) => !x.rows);
        const rows = plans.flatMap((x) => (x.rows ?? []).map((r) => ({ p: x.p, r })));
        if (rows.length) {
          const head = ["BUILD", "STATUS", "CREATED", "ACTION", "REASON"];
          out.write(
            table(
              targets ? ["REGION", ...head] : head,
              rows.map(({ p, r }) => {
                const cells = [r.build.buildId, r.build.status, `${age(r.build.createdAt, now)} ago`, r.action.toUpperCase(), r.reasons.join("; ")];
                return targets ? [p.name, ...cells] : cells;
              }),
            ),
          );
        }
        for (const x of plans) {
          if (!x.rows) continue;
          const del = x.rows.filter((r) => r.action === "delete").length;
          const kept = x.rows.filter((r) => r.action === "keep").length;
          const skip = x.rows.length - del - kept;
          out.error(`${targets ? `${x.p.name}: ` : ""}${x.rows.length} builds: ${del} to delete, ${kept} kept${skip ? `, ${skip} already being deleted` : ""}\n`);
        }
        if (!opts.yes) {
          if (rows.some(({ r }) => r.action === "delete")) out.error("dry run: nothing deleted; pass --yes to delete the DELETE rows\n");
          return failed ? EXIT.FAILED : EXIT.DONE;
        }
        const applied = await Promise.all(
          plans.map(async (x) => {
            if (!x.rows || !x.provider) return;
            try {
              return { p: x.p, ...(await applyPrune(x.provider, x.rows)) };
            } catch (err) {
              out.error(st.red(`error: ${x.p.name}: ${(err as Error).message}`) + "\n");
              failed = true;
              return;
            }
          }),
        );
        for (const a of applied) {
          if (!a) continue;
          for (const o of a.outcomes) {
            const id = `${label(a.p)}${o.build.buildId}`;
            if (o.result === "deleted") out.write(`deleted ${id}\n`);
            else if (o.result === "skipped") out.error(`skipped ${id}: ${o.message}\n`);
            else if (o.result === "failed") {
              failed = true;
              out.error(st.red(`failed ${id}: ${o.message}`) + "\n");
            }
          }
          if (a.denied) {
            failed = true;
            const left = a.outcomes.filter((o) => o.result === "not attempted").length;
            out.error(st.red(`${a.p.name}: access denied, region skipped${left ? ` (${left} builds not attempted)` : ""}: ${a.denied}`) + "\n");
          }
        }
        return failed ? EXIT.FAILED : EXIT.DONE;
      }),
    );

  dev
    .command("up")
    .description("boot a devbox from the latest successful build; prints its id")
    .argument("<recipe>", "recipe name or path to a recipe file")
    .addOption(new Option("--harness <harness>", "agent CLI to run").choices(HarnessIdSchema.options))
    .option("--model <model>", "model override")
    .option("--codex", "for the brokerless local workspace: enable Codex and read a credential on stdin; implies --wait")
    .option("--claude", "for the brokerless local workspace: enable Claude Code and read a setup token on stdin; implies --wait")
    .option("--build <id>", 'build id (prefix) or "latest"', "latest")
    .option("--restore-from <id>", "continue an expired devbox's session and WIP branch")
    .option("--direct", "native subscription access (default)")
    .addOption(new Option("--no-direct", "unsupported: proxy access is deferred").hideHelp())
    .addOption(new Option("--codex-backend <backend>", "Codex subscription backend (chatgpt only)").choices(["chatgpt"]))
    .option("--wait", "wait until the runtime reports ready; a box that fails to boot is terminated (exit 1), except a setup or readiness failure with a healthy runtime, which is kept for diagnosis (see pylot devbox rerun)")
    .option("--keep-failed", "with --wait: keep a box that failed to boot, for debugging, and print its down command (only changes anything for failures that are not diagnosable: setup and readiness failures are kept anyway)")
    .option("--terminate-failed", "with --wait: terminate a box whose setup or readiness check failed too, instead of keeping it for diagnosis (the behaviour before rerun; for scripts)")
    .option("--force", "boot even past maxConcurrent live devboxes or the memory quota preflight")
    .option("--refresh", "re-read the region's memory quota instead of the 24 h cache")
    .option("--capture-debug <tools>", "targeted debug capture for this boot only: comma-separated tool names whose input and output excerpts are stored in your bucket (needs --capture-debug-hours)")
    .option("--capture-debug-hours <hours>", "when --capture-debug ends, 1-24 hours after boot")
    .action(
      action(async (name: string, opts: UpOptions & { keepFailed?: boolean; terminateFailed?: boolean; claude?: boolean; codex?: boolean }) => {
        if (opts.claude && opts.codex) throw new UsageError("Choose one local agent: --claude or --codex.");
        const agent = opts.claude ? "claude" : opts.codex ? "codex" : undefined;
        if (agent) opts.wait = true;
        if (opts.keepFailed && !opts.wait) throw new UsageError("--keep-failed applies to up --wait: without --wait, up never terminates the box");
        if (opts.terminateFailed && !opts.wait) throw new UsageError("--terminate-failed applies to up --wait: without --wait, up never terminates the box");
        if (opts.terminateFailed && opts.keepFailed) throw new UsageError("give --keep-failed or --terminate-failed, not both");
        const { profile, config } = selected();
        if (name !== LOCAL_WORKSPACE_RECIPE.name || config.provider !== "microsandbox" || config.brokerOperatorUrl || config.brokerDevboxUrl) {
          if (agent) throw new UsageError(`--${agent} requires the brokerless Microsandbox local-workspace`);
          return up(await recipes.load(name), opts);
        }
        if (opts.harness || opts.model || opts.codexBackend || opts.restoreFrom || opts.captureDebug || opts.captureDebugHours || opts.direct !== undefined || opts.build !== "latest") {
          throw new UsageError("local-workspace has its own build and agent options. Remove the build, harness, model, restore or capture option.");
        }
        const credential = agent ? await readLocalCredential(agent, out.error) : undefined;
        const provider = await providerFor(profile);
        await provider.checkBuildHost?.();
        const bundler = await getBundler();
        const recipe = agent ? LOCAL_AGENT_RECIPES[agent] : LOCAL_WORKSPACE_RECIPE;
        const cached = (await provider.listBuilds(recipe.name)).find((b) =>
          b.status === "succeeded" && (agent
            ? b.harnesses?.includes(agent) && b.localAgentCredentialRoute === RUNTIME_ROUTES.localAgentCredential
            : b.harnesses?.length === 0)
          && b.runtimeVersion === bundler.version);
        let build = cached && (await provider.hasBuildImage?.(cached.imageRef) ?? true) ? cached : undefined;
        if (!build) {
          out.error("Building the local workspace image on this computer. The first start downloads its base image.\n");
          build = await provider.buildImage({
            recipe,
            runtimeBundle: await bundler.bundle(),
            repoShas: {},
            ...(bundler.version ? { runtimeVersion: bundler.version } : {}),
          });
          if (build.status !== "succeeded") throw new UserError(build.error ?? "local workspace image build failed");
        }
        return up(recipe, { ...opts, resolved: { build } }, profile, credential);
      }),
    );

  dev
    .command("prompt")
    .description("start a turn; prints the turn id")
    .argument("<id>", "devbox id or unique prefix")
    .argument("<text...>", "prompt text")
    .option("--model <model>", "model override for this turn")
    .option("--cwd <repo>", "repo directory under /workspace")
    .option("--wait", "stream the turn until it finishes")
    .addOption(timeoutOption())
    .option("--out <path>", "write the finished turn to a file (JSONL, or Markdown for .md) and print one summary line; implies --wait")
    .option("--force", "with --out: replace an existing file")
    .option("--resume", "resume a suspended devbox first (default: exit 3 and leave it asleep)")
    .action(
      action(async (prefix: string, text: string[], opts: TurnOutOptions & { model?: string; cwd?: string; wait?: boolean; timeout?: number; resume?: boolean }) => {
        if (opts.out !== undefined) refuseExisting(opts.out, opts.force);
        const { id, info } = await resolveDevbox(prefix);
        const { rc, info: awakeInfo } = await awake(id, info, { resume: opts.resume, resumable: true });
        const res = await rc.prompt({
          prompt: text.join(" "),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
        });
        out.write(res.turnId + "\n");
        return opts.wait || opts.out !== undefined ? waitTurn(id, awakeInfo, res.turnId, opts) : EXIT.DONE;
      }),
    );

  dev
    .command("auth-renew")
    .description("request native Codex auth renewal while idle; prints the maintenance turn id")
    .argument("<id>", "devbox id or unique prefix")
    .option("--wait", "wait until renewal and protected persistence finish")
    .action(
      action(async (prefix: string, opts: { wait?: boolean }) => {
        const { id, info } = await resolveDevbox(prefix);
        // KTD12: renewal is Codex's; a box on another harness may not even have codex installed. Refuse before waking it.
        // No info means the box could not be read (KTD3: unknown, exit 3); an unmanaged VM reports a placeholder harness.
        if (!info) throw new DevboxUnavailable(id, "unknown", `devbox ${shortId(id)} could not be read, so its harness is unknown; nothing was woken. Check pylot devbox status ${shortId(id)}`);
        if (isUnmanaged(info)) throw new UsageError(`auth-renew renews native Codex login; devbox ${shortId(id)} is unmanaged (no pylot metadata), so its harness is unknown`);
        if (info.harness !== "codex") throw new UsageError(`auth-renew renews native Codex login; devbox ${shortId(id)} runs ${info.harness}`);
        const { rc, info: awakeInfo } = await awake(id, info);
        const res = await rc.renewAuth();
        out.write(res.turnId + "\n");
        return opts.wait ? streamTurn(id, awakeInfo, res.turnId) : EXIT.DONE;
      }),
    );

  dev
    .command("exec")
    .description(
      "run a command in the devbox as the agent user, without the agent; streams its output and exits with its exit code (124 timed out, 130 aborted, 2 runtime without exec, 3 devbox gone or asleep, 4 unreachable). Diagnostics only, never security evidence: the agent shares its uid",
    )
    .argument("<id>", "devbox id or unique prefix")
    .argument("<cmd...>", "the command and its arguments, after --")
    .option("--cwd <repo>", "repo directory under /workspace (default: the first repo)")
    .addOption(
      new Option("--timeout <seconds>", `kill the command's process group after this many seconds (exit 124); at most ${EXEC_MAX_TIMEOUT_SECONDS}`)
        .default(EXEC_DEFAULT_TIMEOUT_SECONDS)
        .argParser((v) => {
          const n = Number(v);
          if (!Number.isInteger(n) || n < 1 || n > EXEC_MAX_TIMEOUT_SECONDS) throw new UsageError(`--timeout must be a whole number of seconds from 1 to ${EXEC_MAX_TIMEOUT_SECONDS} (got "${v}")`);
          return n;
        }),
    )
    .option("--json", "print {exit, command_exit, stdout, stderr, truncated, durationMs} once it ends, instead of streaming")
    .action(
      action(async (prefix: string, argv: string[], opts: { cwd?: string; timeout: number; json?: boolean }) => {
        const { id, info } = await resolveDevbox(prefix);
        const { execId } = await ops.startExec(id, { argv, ...(opts.cwd ? { cwd: opts.cwd } : {}), timeoutSeconds: opts.timeout }, { ...(info ? { info } : {}), onEvent: render });
        const live: EventSink = (e) => {
          if (e.type !== "turn.event") return render(e);
          const ev = e.event;
          if (ev.type === "tool_result" && ev.name === "stdout") out.write(ev.output ?? "");
          else if (ev.type === "tool_result" && ev.name === "stderr") out.error(ev.output ?? "");
          else if (ev.type === "warning") out.error(st.dim(`warning: ${ev.message}`) + "\n");
        };
        const r = await ops.awaitExec(id, execId, opts.json ? (e) => void (e.type !== "turn.event" && render(e)) : live);
        if (opts.json) writeJson({ exit: r.exit, command_exit: r.command_exit, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, durationMs: r.durationMs, execId, devbox: id, region: regionNow() });
        if (r.result === "unreachable") out.error(st.red(`error: runtime unreachable; the outcome of exec ${execId} is unknown: ${r.error}`) + "\n" + `see it later: pylot devbox turn ${shortId(id)} ${execId}\n`);
        else if (r.result !== "done" && r.error) out.error(st.red(`error: ${r.error}`) + "\n");
        return r.exit;
      }),
    );

  for (const direction of ["push", "pull"] as const) {
    dev.command(direction)
      .description(direction === "push" ? "copy a file or directory into a local workspace" : "copy a file or directory out of a local workspace")
      .argument("<id>", "local workspace id or unique prefix")
      .argument("<source>")
      .argument("<dest>")
      .option("--replace", direction === "push" ? "replace an existing destination of the same type" : "replace an existing file")
      .action(action(async (prefix: string, source: string, dest: string, opts: { replace?: boolean }) => {
        if ((await getProvider()).name !== "microsandbox") throw new UsageError(`${direction} requires a local workspace`);
        const { id, info } = await resolveDevbox(prefix);
        if (info?.tags[TAGS.localWorkspace] !== "true") throw new UsageError(`${direction} requires a local workspace`);
        const receipt = await localTransfer(direction, { source, dest, replace: Boolean(opts.replace) }, async () => {
          const awakeInfo = await ops.ensureAwake(id, { info });
          const lease = Math.floor((Date.parse(awakeInfo.expiresAt ?? "") - clock.now().getTime()) / 1000);
          if (!(lease > 0)) throw new UserError("The workspace has no time left for a transfer");
          return { lease, connect: (fetchImpl) => ops.client(id, { info: awakeInfo, ...(fetchImpl ? { fetchImpl } : {}) }) };
        });
        out.write(receipt.summary + "\n");
        if (receipt.note) out.error(receipt.note + "\n");
      }));
  }

  dev
    .command("rerun")
    .description(
      "after repairing a box whose setup or readiness check failed (with exec or prompt), rerun that stage in place without a rebuild: setup (services, setup hook, start hook), start (services, start hook) or ready (the readiness check alone); the readiness check always runs last. Exit 0 ready, 1 failed or refused, 2 unsupported runtime, 3 devbox gone or asleep, 4 unreachable",
    )
    .argument("<id>", "devbox id or unique prefix")
    .addArgument(new Argument("<stage>", "setup, start or ready").choices([...RERUN_STAGES]))
    .option("--wait", "wait until the devbox reports ready or the rerun fails, and print the failure")
    .action(
      action(async (prefix: string, stage: RerunStage, opts: { wait?: boolean }) => {
        const { id, info } = await resolveDevbox(prefix);
        await ops.rerun(id, stage, info ? { info } : {});
        out.error(`rerun of ${stage} started on devbox ${shortId(id)}${opts.wait ? "" : `; follow it: pylot devbox status ${shortId(id)}`}\n`);
        if (!opts.wait) return EXIT.DONE;
        return readyCode(id, await ops.waitReady(id, render, { wake: false }));
      }),
    );

  dev
    .command("abort")
    .description(
      "abort a devbox's running agent turn (or the queued or running turn or exec named) and wait until it stops. Suspending a box does not abort its turn: it resumes and finishes. Exit 0 aborted, 1 nothing running or it finished first, 3 devbox gone or asleep (never woken), 4 unreachable, 5 still stopping",
    )
    .argument("<id>", "devbox id or unique prefix")
    .argument("[turnId]", "turn or exec id or unique prefix (default: the running agent turn)")
    .addOption(new Option("--reason <reason>", "record why the turn was cancelled").choices([...ABORT_REASONS]))
    .option("--json", "print the outcome as JSON")
    .action(
      action(async (prefix: string, turnPrefix: string | undefined, opts: { json?: boolean; reason?: AbortReason }) => {
        const { id, info } = await resolveDevbox(prefix);
        const r = await ops.abort(id, turnPrefix, { reason: opts.reason, awake: info ? { info } : undefined });
        if (opts.json) writeJson({ exit: r.exitCode, result: r.result, status: r.status ?? null, requested: r.requested, kind: r.kind, turn: r.turnId, devbox: id, region: regionNow() });
        const what = r.turnId ? `${r.kind} ${r.turnId} on devbox ${shortId(id)}` : `the running turn on devbox ${shortId(id)}`;
        if (r.result === "aborted") out.error(`aborted ${what}\n`);
        else if (r.result === "ended") out.error(`${what} finished first (${r.status}); nothing was aborted\n`);
        else if (r.result === "stopping") out.error(`abort of ${what} accepted; it is still stopping. Check it: pylot devbox turn ${shortId(id)} ${r.turnId}\n`);
        else out.error(st.red(`error: runtime unreachable; ${r.requested ? `the abort of ${what} was accepted but its outcome is unknown` : `${what} was not aborted`}: ${r.error}`) + "\n");
        return r.exitCode;
      }),
    );

  dev
    .command("wait")
    .description("stream a turn (default: the latest) until it finishes, reconnecting through drops; exit 0 done, 1 failed, 2 usage or unsupported, 3 devbox gone or asleep, 4 unreachable, 5 timed out, 130 aborted")
    .argument("<id>", "devbox id or unique prefix")
    .argument("[turnId]", "turn id or unique prefix")
    .addOption(timeoutOption())
    .option("--out <path>", "write the turn to a file (JSONL, or Markdown for .md) and print one summary line instead of its events")
    .option("--force", "with --out: replace an existing file")
    .option("--resume", "resume a suspended devbox first (default: exit 3 and leave it asleep)")
    .action(
      action(async (prefix: string, turnPrefix: string | undefined, opts: TurnOutOptions & { timeout?: number; resume?: boolean }) => {
        if (opts.out !== undefined) refuseExisting(opts.out, opts.force);
        const { id, info } = await resolveDevbox(prefix);
        const { rc, info: awakeInfo } = await awake(id, info, { resume: opts.resume, resumable: true, observe: true });
        return waitTurn(id, awakeInfo, await resolveTurn(rc, turnPrefix), opts);
      }),
    );

  dev
    .command("watch")
    .description(
      "print a devbox's turns, execs and state as JSONL (a schema line first) until the next turn ends, without waking it; exit 0 done, 1 failed, 3 devbox gone or asleep, 4 unreachable, 5 timed out, 130 aborted. With --follow it keeps going until Ctrl-C (exit 0) or the box is gone (3)",
    )
    .argument("<id>", "devbox id or unique prefix")
    .option("--follow", "keep watching past turn ends and across suspend and resume; the runtime stream is held only while something runs")
    .addOption(
      new Option("--timeout <seconds>", "stop watching after this many seconds (exit 5)").argParser((v) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMEOUT_SECONDS) throw new UsageError(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_SECONDS} (got "${v}")`);
        return n;
      }),
    )
    .action(
      action(async (prefix: string, opts: { follow?: boolean; timeout?: number }) => {
        const { id, info } = await resolveDevbox(prefix);
        // The box's idle-suspend window paces the idle checks, so watching never keeps it awake.
        let idleSuspendSeconds: number | undefined;
        if (info?.recipe) idleSuspendSeconds = await recipes.load(info.recipe).then((r) => r.idleSuspendSeconds, () => undefined);
        const stop = new AbortController();
        if (opts.follow) void (deps.untilInterrupted ?? interrupted)().then(() => stop.abort());
        writeJson({ schema: WATCH_SCHEMA, version: WATCH_SCHEMA_VERSION, devbox: id, region: regionNow() });
        const r = await ops.watch(id, writeJson, {
          follow: opts.follow,
          signal: stop.signal,
          idleProbeMs: idleProbeMs(idleSuspendSeconds),
          ...(opts.timeout !== undefined ? { timeoutMs: opts.timeout * 1000 } : {}),
        });
        if (r.result === "gone") out.error(`devbox ${shortId(id)} is ${r.state}; its runtime was not contacted${r.state === "suspended" || r.state === "suspending" ? `. Watch across suspends: pylot devbox watch ${shortId(id)} --follow` : ""}\n`);
        else if (r.result === "timeout") out.error(`stopped watching after ${opts.timeout}s\n`);
        else if (r.result === "unreachable") out.error(st.red(`error: runtime unreachable: ${r.error}`) + "\n");
        return r.exitCode;
      }),
    );

  dev
    .command("logs")
    .description("runtime logs of a devbox: boot phases, hooks, services (CloudWatch)")
    .argument("<id>", "devbox id or unique prefix")
    .option("-f, --follow", "keep printing new events until Ctrl-C")
    .action(
      action(async (prefix: string, opts: { follow?: boolean }) => {
        const { id, info } = await resolveDevbox(prefix, { allowUnknown: true });
        const src = logSources(await getProvider());
        return printLogs(await src.logSource(info?.devboxId ?? id), opts);
      }),
    );

  dev
    .command("usage")
    .description("tokens, turns and cost from the broker's turn records (bucket usage/)")
    .option("--since <age>", "how far back: 7d, 12h, 30m or a date", "7d")
    .addOption(new Option("--by <group>", "group rows by").choices([...USAGE_GROUPS]).default("recipe"))
    .addOption(new Option("--turns", "export individual AWS turns with coverage").conflicts("by"))
    .option("--account <alias>", "operator-defined account alias for --turns")
    .option("--until <iso>", "exclusive finish timestamp for --turns")
    .option("--json", "print the aggregate or turn export as JSON")
    .action(
      action(async (opts: { since: string; by: UsageGroupBy; json?: boolean; turns?: boolean; account?: string; until?: string }) => {
        if (!deps.usage) throw new UserError("this CLI has no usage reader configured");
        const now = clock.now();
        if (opts.turns) {
          const region = current().region;
          if (!priced || !region || !selected().pinned) throw new UserError("--turns requires one configured AWS --region");
          const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
          if (!opts.json || !opts.account || !opts.until || !iso.test(opts.since) || !iso.test(opts.until)) {
            throw new UserError("--turns requires --account <alias> --since <ISO> --until <ISO> --json");
          }
          const since = instant("--since", opts.since);
          const until = instant("--until", opts.until);
          if (!(since < until && until <= now)) throw new UserError("expected --since < --until <= now");
          const source = { account: opts.account, region, namespace: loaded.config.namespace ?? "pylot-devboxes" };
          const objects = deps.regional?.usage ? await deps.regional.usage(current()) : await deps.usage();
          const result = await exportUsageTurns(objects, source, since, until, now);
          writeJson(result);
          return result.complete ? EXIT.DONE : EXIT.FAILED;
        }
        if (opts.account !== undefined || opts.until !== undefined) throw new UserError("--account and --until require --turns");
        let since: Date;
        try {
          since = parseSince(opts.since, now);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        const objects = deps.regional?.usage ? await deps.regional.usage(current()) : await deps.usage();
        const records = await loadTurnRecords(objects, since, now, { warn: (m) => out.error(`warning: ${m}\n`) });
        const { rows, total } = aggregateUsage(records, opts.by);
        if (opts.json) {
          out.write(JSON.stringify({ since: since.toISOString(), by: opts.by, rows, total }, null, 2) + "\n");
          return;
        }
        if (records.length === 0) {
          out.error(`no turn records since ${since.toISOString()}\n`);
          return;
        }
        const cells = (r: typeof total) => [
          r.key,
          String(r.turns),
          String(r.failed),
          compactNumber(r.inputTokens),
          compactNumber(r.cacheReadTokens),
          compactNumber(r.cacheWriteTokens),
          compactNumber(r.outputTokens),
          duration(r.durationMs / 1000),
          costCell(r),
        ];
        out.write(table([opts.by.toUpperCase(), "TURNS", "FAILED", "INPUT", "CACHE READ", "CACHE WRITE", "OUTPUT", "TIME", "COST"], [...rows.map(cells), cells(total)]));
        if (total.costTurns < total.turns) out.error(st.dim(`cost is known for ${total.costTurns} of ${total.turns} turns (* = partial; Codex reports none); tokens are always counted\n`));
      }),
    );

  dev
    .command("persist")
    .description("checkpoint run-owned work and native session before outside verification")
    .argument("<id>", "devbox id or unique prefix")
    .option("--json", "print the stored checkpoint result as JSON")
    .action(action(async (prefix: string, opts: { json?: boolean }) => {
      let id: string;
      let info: DevboxInfo | undefined;
      try {
        ({ id, info } = await resolveDevbox(prefix));
      } catch (err) {
        if (err instanceof ResolutionReadExhausted) out.error('PYLOT_PRE_MUTATION_READ_FAILURE {"operation":"persist","stage":"resolve-devbox","code":"transient-read-exhausted"}\n');
        throw err;
      }
      const result = await (await awake(id, info)).rc.persist();
      if (opts.json) writeJson(result);
      else out.write(`${result.ok ? "checkpoint complete" : "checkpoint incomplete"}\n`);
      return result.ok && result.sessionArchived ? EXIT.DONE : EXIT.FAILED;
    }));

  dev
    .command("turns")
    .description("list a devbox's turns")
    .argument("<id>", "devbox id or unique prefix")
    .option("--json", "print stored turn summaries as JSON")
    .action(
      action(async (prefix: string, opts: { json?: boolean }) => {
        const { id, info } = await resolveDevbox(prefix);
        const turns = [...(await (await awake(id, info)).rc.turns())].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        if (opts.json) { writeJson(turns); return; }
        const now = clock.now();
        out.write(
          table(
            ["TURN", "STATUS", "CREATED", "TOOK", "PROMPT"],
            turns.map((t) => [shortId(t.id), t.status, `${age(t.createdAt, now)} ago`, took(t, now), oneLine(t.prompt, 60)]),
          ),
        );
      }),
    );

  dev
    .command("turn")
    .description("show one turn with its events")
    .argument("<id>", "devbox id or unique prefix")
    .argument("<turnId>", "turn id or unique prefix")
    .option("--json", "print the stored turn including events as JSON")
    .option("--tools", "show each tool call's input (the command) and its output")
    .option("--out <path>", "write the turn to a file (JSONL, or Markdown for .md) and print one summary line")
    .option("--force", "with --out: replace an existing file")
    .action(
      action(async (prefix: string, turnPrefix: string, opts: TurnOutOptions & { json?: boolean; tools?: boolean }) => {
        if (opts.out !== undefined) {
          if (opts.json) throw new UsageError("give either --json or --out, not both");
          refuseExisting(opts.out, opts.force);
        }
        const { id, info } = await resolveDevbox(prefix);
        const { rc } = await awake(id, info);
        const turnId = await resolveTurn(rc, turnPrefix);
        if (opts.out !== undefined) {
          const s = await ops.saveTurn(id, turnId, opts.out, { force: opts.force });
          out.write(summaryLine(s) + "\n");
          return s.status === "done" || s.status === "running" || s.status === "queued" ? EXIT.DONE : EXIT.FAILED;
        }
        const t = await rc.turn(turnId);
        // turn keeps its historical codes (release pin): failed and aborted both exit FAILED.
        if (opts.json) { writeJson(t); return t.status === "failed" || t.status === "aborted" ? EXIT.FAILED : EXIT.DONE; }
        const now = clock.now();
        out.write(`turn     ${t.id}\nstatus   ${t.status}\ncreated  ${t.createdAt} (${age(t.createdAt, now)} ago)\ntook     ${took(t, now)}\n`);
        if (t.sessionId) out.write(`session  ${t.sessionId}\n`);
        out.write(`prompt   ${t.prompt}\n\n`);
        for (const e of t.events ?? []) out.write(renderEvent(e, st, { tools: opts.tools }));
        if (t.error) out.write(st.red(`error: ${t.error}`) + "\n");
        return t.status === "done" || t.status === "running" || t.status === "queued" ? EXIT.DONE : EXIT.FAILED;
      }),
    );

  dev
    .command("status")
    .description("runtime status and provider info")
    .argument("<id>", "devbox id or unique prefix")
    .option("--json", "print provider info and runtime status as JSON")
    .action(
      action(async (prefix: string, opts: { json?: boolean }) => {
        const { id } = await resolveDevbox(prefix);
        const provider = await getProvider();
        const info = await provider.get(id);
        if (!info) throw new UserError(`devbox ${id} not found`);
        // I12: status persists a terminal reason, since AWS forgets terminated VMs after about a day.
        await ops.observeStateReason(info);
        if (opts.json) {
          let runtime;
          let runtimeError;
          if (info.state === "ready" || info.state === "booting") {
            try { runtime = await (await client(id, { info })).status(); } catch (err) { runtimeError = (err as Error).message; }
            if (runtime) await ops.observeRuntime(info, runtime);
          }
          writeJson({ providerName: provider.name, ...(multi ? { region: regionNow() } : {}), provider: { ...info, ...(isPlainLocalWorkspace(info) ? { harness: null } : {}) }, ...(runtime ? { runtime } : {}), ...(runtimeError ? { runtimeError } : {}) });
          return;
        }
        const now = clock.now();
        const rows: [string, string][] = [
          ["id", info.devboxId],
          ["provider", `${provider.name} (${info.providerId})`],
          ...(multi ? [["region", current().name] as [string, string]] : []),
          ["recipe", info.recipe],
          ["harness", isPlainLocalWorkspace(info) ? "-" : info.model ? `${info.harness} (${info.model})` : info.harness],
          ["state", info.state],
        ];
        const reason = displayStateReason(info.stateReason);
        // A live box's routine "Success." is noise; anything else, or any reason for a box that stopped, is shown.
        if (reason && (!isLiveDevbox(info.state) || info.state === "terminating" || reason !== "Success.")) rows.push(["reason", reason]);
        rows.push(
          ["created", `${info.createdAt} (${age(info.createdAt, now)} ago)`],
          ["expires", expiresIn(info, provider, now)],
        );
        if (info.endpointHost) rows.push(["endpoint", info.endpointHost]);
        if (info.restoreFrom) rows.push(["restored from", info.restoreFrom]);
        for (const [row, tag] of [["client", TAGS.client], ["label", TAGS.label]] as const) {
          const v = info.tags[tag];
          if (v) rows.push([row, v]);
        }
        let hookAuth: string | undefined;
        let disk: DiskUsage[] = [];
        let failureLines: string[] = [];
        if (info.state === "ready") {
          try {
            const s = await (await client(id, { info })).status();
            await ops.observeRuntime(info, s);
            rows.push(["phase", s.phase], ["busy", String(s.busy)], ["turns", String(s.turns)]);
            // #7: each boot phase's duration, so nobody computes them from log timestamps.
            const boot = phaseLine(s.phases, now);
            if (boot) rows.push(["boot", boot]);
            if (s.app) rows.push(["app", s.app === "unchecked" ? "unchecked (the recipe has no readiness check)" : s.app]);
            if (s.rerun) rows.push(["rerun", `${s.rerun.stage}: ${s.rerun.state}`]);
            if (s.sessionId) rows.push(["session", s.sessionId]);
            if (s.error) rows.push(["error", s.error]);
            // The current failure: a failed rerun's own, else the first (status keeps the first as `failure`).
            const current = (s.rerun?.state === "failed" ? s.rerun.failure : undefined) ?? s.failure;
            if (current && s.phase === "failed" && s.rerun?.state !== "running") failureLines = describeFailure(current, info.devboxId, s.rerun ? { rerun: s.rerun } : {});
            else if (s.failure) rows.push(["recovered", `${s.failure.stage}: ${s.failure.message}`]);
            hookAuth = hookAuthOf(s);
            if (hookAuth) rows.push(["hook auth", hookAuth]);
            // U13: numbers only (parseDiskUsage), one row per device; a runtime without the field is "unknown".
            disk = parseDiskUsage(s.disk) ?? [];
            if (disk.length) for (const d of disk) rows.push(["disk", diskCell(d)]);
            else rows.push(["disk", "unknown"]);
          } catch (err) {
            rows.push(["runtime", `unreachable (${(err as Error).message})`]);
          }
        }
        const w = Math.max(...rows.map(([k]) => k.length));
        out.write(rows.map(([k, v]) => `${k.padEnd(w)}  ${v}`).join("\n") + "\n");
        if (failureLines.length) out.write(failureLines.join("\n") + "\n");
        else if (info.state === "failed") out.error(`the VM failed; there is no runtime to reach. Retained logs: pylot devbox logs ${shortId(info.devboxId)}\n`);
        for (const d of disk) {
          const w = diskWarning(d, info.devboxId);
          if (w) out.error(w);
        }
        if (hookAuth === "degraded") out.error(`warning: lifecycle hook authentication is degraded: the runtime could not read the hook caller's uid, so hook calls get only the public-proxy check\n`);
      }),
    );

  dev
    .command("ls")
    .description("list devboxes")
    .option("-a, --all", "include terminated, failed and unmanaged devboxes")
    .option("--json", "print the devboxes as a JSON array, each with its region")
    .action(
      action(async (opts: { all?: boolean; json?: boolean }) => {
        const now = clock.now();
        // Every region, unless one is named (KTD11); a region that fails only warns.
        const sel = selected();
        const listIn = multi && !sel.pinned ? profiles : [current()];
        const listed = await Promise.allSettled(listIn.map(async (p) => {
          const provider = await providerFor(p);
          return (await provider.list()).map((d) => ({ d, p, provider }));
        }));
        const failed = listed.flatMap((r, i) => (r.status === "rejected" ? [{ p: listIn[i]!, err: r.reason as unknown }] : []));
        if (failed.length === listIn.length) throw failed[0]!.err;
        for (const f of failed) warn(`region ${f.p.name} not listed: ${(f.err as Error).message}`);
        const rows = listed.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
        if (multi) deps.regionCache?.set(Object.fromEntries(rows.filter(({ d }) => !isUnmanaged(d)).map(({ d, p }) => [d.devboxId, p.name])));
        const recordRegion = (d: DevboxInfo, p: RegionProfile) => d.region ?? p.region ?? null;
        const order = new Map(newest(rows.map((r) => r.d)).map((d, i) => [d, i]));
        rows.sort((a, b) => order.get(a.d)! - order.get(b.d)!);
        const all = rows.map((r) => r.d);
        const shown = opts.all ? rows : rows.filter(({ d }) => isLiveDevbox(d.state) && !isUnmanaged(d));
        const boxes = shown.map((r) => r.d);
        // OWNER (KTD15) only when some box was booted through `pylot mcp`, so existing tables keep their shape.
        const owned = boxes.some((d) => d.tags[TAGS.client] || d.tags[TAGS.label]);
        // REGION only when more than one region was listed, so single-region tables keep their shape.
        const regional = listIn.length > 1;
        // TIER (U13): from the local recipe of the same name, so it is the recipe's current tier, an estimate.
        const tierOf = priced ? await localTiers() : () => undefined;
        if (opts.json) writeJson(shown.map(({ d, p }) => ({ ...d, ...(isPlainLocalWorkspace(d) ? { harness: null } : {}), unmanaged: isUnmanaged(d), region: recordRegion(d, p), ...(priced ? { tier: tierOrNull(isUnmanaged(d) ? undefined : tierOf(d.recipe)) } : {}) })));
        else out.write(
          table(
            ["ID", "RECIPE", "HARNESS", ...(priced ? ["TIER"] : []), "STATE", "AGE", "EXPIRES", "ENDPOINT", ...(regional ? ["REGION"] : []), ...(owned ? ["OWNER"] : [])],
            shown.map(({ d, p, provider }) => [
              shortId(d.devboxId),
              isUnmanaged(d) ? `${d.recipe ? `${d.recipe} ` : ""}(unmanaged)` : d.recipe,
              isUnmanaged(d) || isPlainLocalWorkspace(d) ? "-" : d.harness,
              ...(priced ? [(() => { const t = isUnmanaged(d) ? undefined : tierOf(d.recipe); return t ? tierCell(t) : "-"; })()] : []),
              d.state,
              age(d.createdAt, now),
              expiresIn(d, provider, now),
              d.endpointHost ?? "-",
              ...(regional ? [recordRegion(d, p) ?? "-"] : []),
              ...(owned ? [ownerOf(d) ?? "-"] : []),
            ]),
          ),
        );
        const hidden = opts.all ? 0 : all.filter((d) => isLiveDevbox(d.state) && isUnmanaged(d)).length;
        if (hidden) out.error(`${hidden} unmanaged instance(s) not shown; see: pylot devbox ls --all\n`);
      }),
    );

  dev
    .command("forward")
    .description("serve a devbox port on 127.0.0.1 with provider auth injected (Ctrl-C to stop)")
    .argument("<id>", "devbox id or unique prefix")
    .argument("<port>", "port inside the devbox (recipe.ports or the runtime port)")
    .option("--local-port <n>", "local port (default: the same port, else a free one)")
    .action(
      action(async (prefix: string, portArg: string, opts: { localPort?: string }) => {
        const port = parsePort(portArg, "port");
        const localPort = opts.localPort !== undefined ? parsePort(opts.localPort, "--local-port", true) : undefined;
        const { id, info: resolved } = await resolveDevbox(prefix);
        const provider = await getProvider();
        const info = await ops.ensureAwake(id, resolved ? { info: resolved } : {});
        let allowed = [RUNTIME_PORT];
        let why = "";
        try {
          allowed = [...new Set([...(await recipes.load(info.recipe)).ports, RUNTIME_PORT])];
        } catch (err) {
          why = ` (recipe "${info.recipe}" failed to load: ${(err as Error).message})`;
        }
        if (!allowed.includes(port)) {
          throw new UserError(`port ${port} is not forwardable for ${shortId(id)}: allowed ${allowed.join(", ")}${why}. Add it to the recipe's ports and rebuild.`);
        }
        const ext = provider as DevboxProvider & Partial<PortEndpoints>;
        let endpoint: () => Promise<DevboxEndpoint>;
        if (typeof ext.endpointForPort === "function") endpoint = () => ext.endpointForPort!(id, port);
        else if (port === RUNTIME_PORT) endpoint = () => provider.endpoint(id);
        else throw new UserError(`the ${provider.name} provider cannot forward port ${port}; only ${RUNTIME_PORT} is reachable`);

        const start = deps.forward ?? startForward;
        const common = { endpoint, now: () => clock.now(), onError: (m: string) => out.error(st.dim(`forward: ${m}`) + "\n") };
        let handle: ForwardHandle;
        try {
          handle = await start({ ...common, localPort: localPort ?? port });
        } catch (err) {
          if (localPort !== undefined || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
          handle = await start({ ...common, localPort: 0 });
        }
        out.write(handle.url + "\n");
        out.error(`forwarding ${handle.url} -> ${shortId(id)}:${port}${info.endpointHost ? ` (${info.endpointHost})` : ""}; Ctrl-C to stop\n`);
        await (deps.untilInterrupted ?? interrupted)();
        await handle.close();
      }),
    );

  dev
    .command("suspend")
    .description("suspend a devbox (memory and disk kept)")
    .argument("<id>", "devbox id or unique prefix")
    .action(
      action(async (prefix: string) => {
        const { id } = await resolveDevbox(prefix);
        const provider = await getProvider();
        if (!provider.capabilities.suspendResume || !provider.suspend) throw new CapabilityError(provider.name, "suspend");
        await provider.suspend(id);
        out.error(`suspended ${shortId(id)}\n`);
      }),
    );

  dev
    .command("resume")
    .description("resume natively, or restore into a new devbox past the lifetime cap")
    .argument("<id>", "devbox id or unique prefix")
    .option("--wait", "wait until the runtime reports ready")
    .option("--force", "restore even past maxConcurrent live devboxes")
    .option("--keep-failed", "with --wait: keep a restored box that failed to boot, for debugging (setup and readiness failures are kept anyway)")
    .option("--terminate-failed", "with --wait: terminate a restored box whose setup or readiness check failed too")
    .action(
      action(async (prefix: string, opts: { wait?: boolean; force?: boolean; keepFailed?: boolean; terminateFailed?: boolean }) => {
        if (opts.keepFailed && !opts.wait) throw new UsageError("--keep-failed applies to resume --wait: without --wait, resume never terminates the box");
        if (opts.terminateFailed && !opts.wait) throw new UsageError("--terminate-failed applies to resume --wait: without --wait, resume never terminates the box");
        const { id, info } = await resolveDevbox(prefix);
        const provider = await getProvider();
        if (!info) throw new UserError(`devbox ${id} not found`);
        let recipe: Recipe | undefined;
        let recipeErr: Error | undefined;
        try {
          recipe = await recipes.load(info.recipe);
        } catch (err) {
          recipeErr = err as Error;
        }
        const strategy = resumeStrategy({
          state: info.state,
          createdAt: info.createdAt,
          maxLifetimeSeconds: lifetime(provider, recipe),
          now: clock.now(),
          supportsSuspendResume: provider.capabilities.suspendResume && !!provider.resume,
        });
        if (strategy === "noop") {
          out.error(`devbox ${shortId(id)} is already ${info.state}\n`);
          out.write(id + "\n");
          return opts.wait ? waitReady(id) : EXIT.DONE;
        }
        if (strategy === "native") {
          await provider.resume!(id);
          out.write(id + "\n");
          out.error(`resumed ${shortId(id)}\n`);
          return opts.wait ? waitReady(id) : EXIT.DONE;
        }
        if (!recipe) throw new UserError(`cannot restore ${shortId(id)}: recipe "${info.recipe}" failed to load: ${recipeErr?.message}`);
        out.error(`devbox ${shortId(id)} is past its resume window (${info.state}); restoring into a new devbox\n`);
        const model = info.model ?? info.tags[TAGS.model];
        return up(recipe, {
          harness: info.harness,
          direct: true,
          ...(model ? { model } : {}),
          restoreFrom: id,
          ...(opts.wait ? { wait: true } : {}),
          ...(opts.force ? { force: true } : {}),
          ...(opts.keepFailed ? { keepFailed: true } : {}),
          ...(opts.terminateFailed ? { terminateFailed: true } : {}),
        }, current());
      }),
    );

  dev
    .command("down")
    .description("terminate a devbox (idempotent), or --orphans: unmanaged VMs from our images")
    .argument("[id]", "devbox id or unique prefix")
    .option("--orphans", "terminate every live unmanaged VM from our images (lists them; needs --yes)")
    .option("-y, --yes", "with --orphans: actually terminate")
    .addOption(
      new Option("--timeout <seconds>", `wait this long for confirmed termination (default ${DOWN_DEFAULT_TIMEOUT_MS / 1000}); exit 5 when it is not verified by then`).argParser((v) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMEOUT_SECONDS) throw new UsageError(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_SECONDS} (got "${v}")`);
        return n;
      }),
    )
    .action(
      action(async (prefix: string | undefined, opts: { orphans?: boolean; yes?: boolean; timeout?: number }) => {
        const started = clock.now().getTime();
        const timeoutMs = (opts.timeout ?? DOWN_DEFAULT_TIMEOUT_MS / 1000) * 1000;
        if (opts.orphans) {
          const provider = await getProvider();
          if (prefix) throw new UserError("give either an id or --orphans, not both");
          const orphans = newest(await provider.list()).filter((d) => isLiveDevbox(d.state) && isUnmanaged(d));
          if (!orphans.length) {
            out.error("no unmanaged devboxes\n");
            return;
          }
          const now = clock.now();
          out.error(table(["PROVIDER ID", "RECIPE", "STATE", "AGE"], orphans.map((d) => [d.providerId, d.recipe || "-", d.state, age(d.createdAt, now)])));
          if (!opts.yes) {
            out.error(`${orphans.length} unmanaged instance(s) would be terminated; rerun with --yes\n`);
            return;
          }
          let failed = 0;
          let unverified = 0;
          for (const d of orphans) {
            try {
              const r = await ops.down(d.devboxId, { timeoutMs });
              if (r.verified) out.error(`terminated ${d.providerId}\n`);
              else {
                unverified++;
                out.error(st.red(`termination of ${d.providerId} requested, not verified (last ${r.state ?? "unknown"})`) + "\n");
              }
            } catch (err) {
              failed++;
              out.error(st.red(`failed to terminate ${d.providerId}: ${(err as Error).message}`) + "\n");
            }
          }
          return failed ? EXIT.FAILED : unverified ? EXIT.TIMEOUT : EXIT.DONE;
        }
        if (!prefix) throw new UserError("missing devbox id (or use --orphans)");
        let resolved: { id: string; info?: DevboxInfo };
        try {
          resolved = await resolveDevbox(prefix, { allowUnknown: true });
        } catch (err) {
          // No match, an ambiguous prefix and an unreadable region already say what to do.
          if (err instanceof UserError || err instanceof RegionUnreadable) throw err;
          // The lookup itself failed (throttling, network, denied): the box may still be
          // running, so never report success. Exit 4 when retries ran out, else 1.
          const transient = err instanceof ResolutionReadExhausted || (err instanceof DevboxProviderError && err.kind === "transient");
          out.error(
            st.red(`down: could not look up devbox ${prefix}: ${(err as Error).message}. Nothing was terminated and its state is unknown; it may still be running (and billing). Retry: pylot devbox down ${prefix}`) + "\n",
          );
          return transient ? EXIT.UNREACHABLE : EXIT.FAILED;
        }
        const { id, info } = resolved;
        if (!info || info.state === "terminated") {
          await ops.observeTerminated(info);
          out.error(`devbox ${shortId(id)} is already gone\n`);
          return;
        }
        // KTD5: confirm within the deadline, counted from the start of the command.
        const r = await ops.down(id, { timeoutMs: Math.max(0, started + timeoutMs - clock.now().getTime()) });
        const reason = displayStateReason(r.stateReason);
        if (!r.verified) {
          out.error(
            st.red(`termination requested, not verified within ${timeoutMs / 1000}s (last ${r.state ?? "unknown"}${reason ? `: ${reason}` : ""}); rerun pylot devbox down ${id}`) + "\n",
          );
          return EXIT.TIMEOUT;
        }
        out.error(`terminated ${shortId(id)}${reason && reason !== "Success." ? ` (${reason})` : ""}\n`);
      }),
    );

  dev
    .command("shell")
    .description("how to get a shell inside a devbox")
    .argument("<id>", "devbox id or unique prefix")
    .action(
      action(async (prefix: string) => {
        const { id } = await resolveDevbox(prefix);
        const provider = await getProvider();
        const ext = provider as DevboxProvider & Partial<ShellAccess>;
        if (typeof ext.shellAccess === "function") {
          out.write((await ext.shellAccess(id)).replace(/\n?$/, "\n"));
          return;
        }
        // #17: never promise a shell into a VM that is gone, or a runtime that never came up.
        const info = await provider.get(id);
        if (info && !isLiveDevbox(info.state)) {
          const reason = displayStateReason(info.stateReason);
          out.write(`devbox ${shortId(id)} is ${info.state}${reason ? ` (${reason})` : ""}: there is nothing to run commands in. Retained logs: pylot devbox logs ${shortId(id)}\n`);
          return EXIT.GONE;
        }
        let failure: BootFailure | undefined;
        if (info?.state === "ready") {
          try {
            const s = await (await client(id, { info })).status();
            if (s.phase === "failed" && s.failure && !s.failure.diagnosable) failure = s.failure;
          } catch {
            // Unreachable now: the hints below still apply once it answers.
          }
        }
        if (failure) {
          out.write([`devbox ${shortId(id)} failed before commands could run in it: ${failure.message}`, ...recoverySteps(failure, id), ""].join("\n"));
          return EXIT.FAILED;
        }
        out.write(
          [
            `The ${provider.name} provider does not expose interactive shells. Run commands without the agent (as the agent user, output streamed):`,
            `  pylot devbox exec ${shortId(id)} -- bash -lc "git status && tail -n 50 log/development.log"`,
            "or ask the agent to investigate:",
            `  pylot devbox prompt ${shortId(id)} --wait "run the test suite and show me the failures"`,
            "",
          ].join("\n"),
        );
      }),
    );

  const configCmd = dev
    .command("config")
    .description("print the effective configuration")
    .option("--json", "print file, region and every key's value and source as JSON")
    .action(
      action(async (opts: { json?: boolean }) => {
        const { sources, file, fileFound } = deps.config;
        // The selected region's values; a selection error is shown, not fatal, so the config can be inspected.
        let config = deps.config.config;
        let selectionError: string | undefined;
        try {
          config = selected().config;
        } catch (err) {
          selectionError = (err as Error).message;
        }
        const profileRows = deps.config.profiles?.map((p) => ({ ...p, default: p.name === (deps.config.defaultRegion ?? profiles[0]!.name) }));
        // telemetry (metadata capture) is on unless set to false; captureContext is off unless set.
        // logRetentionDays shows its default (30) when unset.
        const shown = (k: (typeof CONFIG_KEYS)[number]) => (k === "telemetry" ? (config.telemetry ?? true) : k === "captureContext" ? (config.captureContext ?? false) : k === "logRetentionDays" ? (config.logRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS) : config[k]);
        if (opts.json) {
          // The config holds no secrets by design, and AWS credential sources are never part of it.
          const values = Object.fromEntries(CONFIG_KEYS.map((k) => [k, shown(k) === undefined ? { value: null, source: null } : { value: shown(k), source: sources[k] ?? "default" }]));
          writeJson({ region: selectionError ? null : (config.region ?? null), file, fileFound, values, ...(profileRows ? { profiles: profileRows, defaultRegion: deps.config.defaultRegion ?? null } : {}), ...(selectionError ? { selectionError } : {}) });
          return;
        }
        if (selectionError) out.error(st.red(`error: ${selectionError}`) + "\n");
        out.write(`# file: ${file}${fileFound ? "" : " (not found)"}\n`);
        // The KEY table comes first and is the only uncommented table: the release harness parses it.
        out.write(
          table(
            ["KEY", "VALUE", "SOURCE"],
            CONFIG_KEYS.map((k) => [k, shown(k) === undefined ? "-" : String(shown(k)), shown(k) === undefined ? "-" : (sources[k] ?? "default")]),
          ),
        );
        if (profileRows) {
          out.write(`# region profiles (selected: ${selectionError ? "none" : selected().profile.name}; regionOrder as listed)\n`);
          const rows = table(["PROFILE", "REGION", "HARNESSES", "QUOTA MIB", "DEFAULT"], profileRows.map((p) => [p.name, p.region ?? "-", p.harnesses?.join(",") ?? "all", p.memoryQuotaMiB ? String(p.memoryQuotaMiB) : "-", p.default ? "yes" : ""]));
          out.write(rows.replace(/^(?=.)/gm, "# "));
        }
      }),
    );

  configCmd
    .command("set")
    .description(`set one shared key in the config file (${SETTABLE_KEYS.join(", ")}); e.g. config set telemetry true`)
    .argument("<key>")
    .argument("<value>")
    .action(
      action(async (key: string, value: string) => {
        if (!deps.configFile) throw new UserError("config set is not available in this CLI");
        const file = deps.config.file;
        if (!file) throw new UserError("no config file location; set PYLOT_DEVBOXES_CONFIG");
        let text: string;
        try {
          text = setConfigText(deps.configFile.read(file), key, value);
          deps.configFile.validate(file, text);
        } catch (err) {
          if (err instanceof ConfigError) throw new UsageError(err.message);
          throw err;
        }
        deps.configFile.write(file, text);
        out.write(`${key} set in ${file}\n`);
        const k = key as SettableKey;
        if (deps.config.sources[k] === "env") {
          out.error(`note: the environment (${ENV_VARS[k].join(" or ")}) still overrides ${key}\n`);
        }
        if (k === "telemetry" || k === "captureContext") out.write("applies to devboxes booted from now on; running devboxes keep their setting\n");
        if (k === "captureContext" && /^(true|1|on|yes)$/i.test(value.trim())) out.write("private task context is stored in your own bucket under context/; see: pylot devbox capture\n");
        if (k === "logRetentionDays") out.write(Number(value) === 0 ? "build and up leave log retention alone from now on\n" : "applied to a recipe's log group on its next build or up\n");
      }),
    );

  dev
    .command("capture")
    .description("what is captured, where it goes, who can read it and how long it stays (metadata, private context, debug, maintainer analytics)")
    .option("--json", "print the settings as JSON")
    .action(
      action(async (opts: { json?: boolean }) => {
        const rows = describeCapture(deps.config, { now: clock.now(), ...(deps.analytics ? { analyticsConsent: deps.analytics.store.read(), analyticsDisclosure: disclosureOf() } : {}) });
        if (opts.json) {
          writeJson({ settings: rows });
          return;
        }
        out.write(renderCapture(rows));
        out.error(st.dim("metadata and context stay in your AWS account; maintainer analytics is a separate choice that is off, and nothing is sent to the Pylot maintainers\n"));
      }),
    );

  // ---- maintainer analytics (separate consent; docs/adr/0008-telemetry.md) ----
  const analyticsCmd = dev.command("analytics").description("optional aggregate analytics for the Pylot maintainers: separate consent, inspectable payload (no recipient is designated in this release)");
  const disclosureOf = () => ({ ...ANALYTICS_DISCLOSURE, ...(deps.analytics?.disclosure ?? {}) });
  const noRecipient = (d: AnalyticsDisclosure) => !d.recipient || !d.endpoint;
  const payloadFor = async (sinceArg: string) => {
    if (!deps.usage) throw new UserError("this CLI has no usage reader configured");
    const now = clock.now();
    let since: Date;
    try {
      since = parseSince(sinceArg, now);
    } catch (err) {
      throw new UsageError((err as Error).message);
    }
    const records = await loadTurnRecords(deps.regional?.usage ? await deps.regional.usage(current()) : await deps.usage(), since, now, { warn: (m) => out.error(`warning: ${m}\n`) });
    const cfg = deps.config.config;
    const metadata = cfg.telemetry !== false;
    const flag = (v: boolean): "on" | "off" => (v ? "on" : "off");
    return buildAnalyticsPayload(records, { pylotVersion: deps.version ?? "unknown", window: { from: since.toISOString(), to: now.toISOString() }, features: { metadataCapture: flag(metadata), contextCapture: flag(metadata && cfg.captureContext === true), debugCapture: "unknown" } });
  };
  analyticsCmd
    .command("status")
    .description("consent state, recipient and whether anything can be delivered")
    .action(
      action(async () => {
        const d = disclosureOf();
        const consent = deps.analytics?.store.read();
        const state = evaluateAnalyticsConsent(consent, d);
        out.write(`consent: ${state.state === "off" ? "off" : state.state === "active" ? `active (since ${consent!.consentedAt})` : state.reason === "schema" ? `renewal required: the payload schema grew from ${consent!.schemaVersion} to ${ANALYTICS_SCHEMA_VERSION}; nothing is sent until you accept again` : `renewal required: the ${state.reason} you consented to is not the one now in force; nothing is sent until you accept again`}\n`);
        out.write(`recipient: ${d.recipient ?? "none designated"}\n`);
        out.write(noRecipient(d) ? "delivery: not active: no recipient is designated in this release, so nothing can be sent even with consent\n" : `delivery: on request only (pylot devbox analytics send) to ${d.endpoint}\n`);
        out.write(`purpose: ${d.purpose}\ninstallation identifier: ${d.installIdentifier}\nunsent records: ${d.buffering}\n`);
      }),
    );
  analyticsCmd
    .command("preview")
    .description("print the exact payload that would be sent, built from your own turn records; nothing is sent")
    .option("--since <age>", "how far back: 7d, 12h, 30m or a date", "7d")
    .option("--json", "the payload is always JSON; accepted for symmetry")
    .action(
      action(async (opts: { since: string }) => {
        const payload = await payloadFor(opts.since);
        out.write(JSON.stringify(payload, null, 2) + "\n");
        out.error("this payload was not sent; it is exactly what `analytics send` would send, and only if you consented and a recipient exists\n");
      }),
    );
  analyticsCmd
    .command("enable")
    .description("consent to send the previewed aggregate to the designated recipient (refused while none exists)")
    .option("--accept", "accept the disclosure shown")
    .action(
      action(async (opts: { accept?: boolean }) => {
        const d = disclosureOf();
        if (noRecipient(d)) throw new UsageError("cannot enable maintainer analytics: no recipient is designated in this release, so consent to nothing is not recorded. Check the release notes for a published recipient");
        out.write(`recipient: ${d.recipient}\nendpoint: ${d.endpoint}\npurpose: ${d.purpose}\nretention at the recipient: ${d.retention ?? "not stated"}\nfields: ${d.fields.join("; ")}\nnever sent: ${d.excludes.join("; ")}\ninstallation identifier: ${d.installIdentifier}\nunsent records: ${d.buffering}\nopting out: ${d.optOut}\n`);
        if (!opts.accept) throw new UsageError("re-run with --accept to consent to exactly this; content and metadata capture do not imply it");
        if (!deps.analytics) throw new UserError("this CLI has nowhere to store consent");
        deps.analytics.store.write(consentFor(d, clock.now()));
        out.write("analytics enabled; nothing is sent until you run: pylot devbox analytics send\n");
      }),
    );
  analyticsCmd
    .command("disable")
    .description("withdraw consent: future sends stop")
    .action(
      action(async () => {
        deps.analytics?.store.write(undefined);
        out.write("analytics disabled: nothing further will be sent. Data already received is not deleted by disabling; ask the recipient to delete it. There are no unsent records to discard.\n");
      }),
    );
  analyticsCmd
    .command("send")
    .description("send the aggregate now, when consent is current and a recipient exists; failure never affects anything else")
    .option("--since <age>", "how far back: 7d, 12h, 30m or a date", "7d")
    .action(
      action(async (opts: { since: string }) => {
        const payload = await payloadFor(opts.since);
        const result = await sendAnalytics(payload, { consent: deps.analytics?.store.read(), disclosure: disclosureOf(), ...(deps.analytics?.fetch ? { fetch: deps.analytics.fetch } : {}) });
        if (result.delivered) {
          out.write("delivered\n");
          return EXIT.DONE;
        }
        out.error(`not delivered: ${result.reason}${result.detail ? ` (${result.detail})` : ""}\n`);
        return EXIT.FAILED;
      }),
    );

  // ---- durable export (docs/adr/0008-telemetry.md) ----
  const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;
  const instant = (flag: string, v: string): Date => {
    // A date that does not exist (2026-02-31) would roll over to the next month in Date.parse: refuse it instead.
    const ymd = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
    const real = ymd ? new Date(Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]))).toISOString().slice(0, 10) === ymd[0] : false;
    const t = ISO_INSTANT.test(v) && real ? Date.parse(v) : Number.NaN;
    if (Number.isNaN(t)) throw new UsageError(`${flag} must be a UTC date (2026-10-01) or an ISO time with an explicit zone (2026-10-01T06:00:00Z); got "${v}"`);
    return new Date(t);
  };
  dev
    .command("export")
    .description("export skill observations and turn summaries from durable storage (CloudWatch, and your bucket with --include-context); never contacts a devbox")
    .option("--from <time>", "start, inclusive (UTC date or ISO time with a zone)")
    .option("--to <time>", "end, exclusive; must not reach into the current UTC day unless --allow-partial")
    .option("--day <date>", "one completed UTC day (same as --from <day> --to <day+1>)")
    .option("--regions <list>", 'regions to read: "all" or comma-separated profile names (default: the selected region)')
    .option("--limit <n>", `records per page, 1-${EXPORT_MAX_LIMIT}`, "1000")
    .option("--cursor <cursor>", "continue after the nextCursor of a previous page of the same request")
    .option("--all", "page until the range is exhausted, then print one result")
    .addOption(new Option("--format <format>", "json: one document; ndjson: one record per line, then page and coverage lines").choices(["json", "ndjson"]).default("json"))
    .option("--include-context", "also read private task context from your bucket (needs s3:GetObject on context/*); recorded in the request")
    .option("--include-debug", "also read targeted debug excerpts (tool input and output) from your bucket's debug/; a separate permission from context (OperatorDebugPolicy)")
    .option("--allow-partial", "permit a window that reaches into the current, incomplete UTC day")
    .option("--timeout <seconds>", "per-call timeout reading a source (default 30); a source that times out is reported unavailable")
    .option("--max-calls <n>", "CloudWatch calls one page may make (default 200); past it the page is capped with a cursor")
    .option("--max-records <n>", "with --all: stop after this many records (default 1000000), capped with a cursor")
    .action(
      action(async (opts: { from?: string; to?: string; day?: string; regions?: string; limit: string; cursor?: string; all?: boolean; format: "json" | "ndjson"; includeContext?: boolean; includeDebug?: boolean; allowPartial?: boolean; timeout?: string; maxCalls?: string; maxRecords?: string }) => {
        let from: Date;
        let to: Date;
        if (opts.day !== undefined) {
          if (opts.from !== undefined || opts.to !== undefined) throw new UsageError("give --day, or --from and --to, not both");
          from = instant("--day", opts.day);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.day)) throw new UsageError("--day must be a UTC date like 2026-10-01");
          to = new Date(from.getTime() + 86_400_000);
        } else {
          if (opts.from === undefined || opts.to === undefined) throw new UsageError("give --day <date>, or both --from and --to: an export always has an explicit interval");
          from = instant("--from", opts.from);
          to = instant("--to", opts.to);
        }
        const limit = Number(opts.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > EXPORT_MAX_LIMIT) throw new UsageError(`--limit must be an integer from 1 to ${EXPORT_MAX_LIMIT}`);
        const positive = (flag: string, v: string | undefined, integer: boolean): number | undefined => {
          if (v === undefined) return undefined;
          const n = Number(v);
          if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) throw new UsageError(`${flag} must be a positive ${integer ? "integer" : "number"} (got "${v}")`);
          return n;
        };
        const timeoutS = positive("--timeout", opts.timeout, false);
        const maxCalls = positive("--max-calls", opts.maxCalls, true);
        const maxRecords = positive("--max-records", opts.maxRecords, true);
        if (!deps.exportSources) throw new UserError("this CLI has no export readers configured");
        let targets: RegionProfile[];
        if (opts.regions === undefined) targets = [current()];
        else if (opts.regions === "all") targets = profiles;
        else {
          targets = [];
          for (const n of opts.regions.split(",").map((x) => x.trim()).filter(Boolean)) {
            const p = findProfile(profiles, n);
            if (!p) throw new UsageError(`--regions: no region profile "${n}" (configured: ${profiles.map((x) => x.name).join(", ")})`);
            if (!targets.includes(p)) targets.push(p);
          }
          if (!targets.length) throw new UsageError('--regions needs "all" or profile names');
        }
        let sources: ExportSource[];
        try {
          sources = await deps.exportSources(targets);
        } catch (err) {
          throw new UserError((err as Error).message);
        }
        const request = { from, to, limit, captureNow: { metadata: deps.config.config.telemetry !== false, context: deps.config.config.telemetry !== false && deps.config.config.captureContext === true }, includeContext: opts.includeContext === true, includeDebug: opts.includeDebug === true, ...(opts.allowPartial ? { allowPartial: true } : {}), ...(opts.cursor ? { cursor: opts.cursor } : {}), ...(timeoutS ? { timeoutMs: Math.round(timeoutS * 1000) } : {}), ...(maxCalls ? { maxCalls } : {}), ...(maxRecords ? { maxRecords } : {}), now: clock.now() };
        let page: ExportPage;
        try {
          page = opts.all ? await exportAll(sources, request) : await exportPage(sources, request);
        } catch (err) {
          if (err instanceof ExportRequestError) throw new UsageError(err.message);
          throw err;
        }
        if (!page.request.settled) out.error(`warning: ${page.request.lateArrivalCaveat}\n`);
        if (request.includeContext) out.error("including private task context from your bucket (credential-filtered, best effort); handle the output as confidential\n");
        if (request.includeDebug) out.error("including targeted debug excerpts: tool input and output, which can contain file bodies; handle the output as confidential\n");
        if (opts.format === "ndjson") {
          for (const r of page.records) writeJson(r);
          writeJson({ kind: "export.page", schema: page.schema, request: page.request, page: page.page });
          writeJson({ kind: "export.coverage", schema: page.schema, coverage: page.coverage });
        } else writeJson(page);
        let failed = false;
        for (const c of page.coverage.sources) {
          if (isHealthy(c)) continue;
          // Unattributable older lines make the result incomplete (page.complete is false), not a failed read.
          if (c.state !== "ambiguous_source") failed = true;
          const hint = c.state === "access_denied" ? (c.kind === "context" ? " (does your operator policy include OperatorContextPolicy: s3:GetObject and s3:ListBucket on context/*? Without ListBucket S3 reports a missing key as access denied)" : c.kind === "debug" ? " (does your operator policy include OperatorDebugPolicy: s3:GetObject and s3:ListBucket on debug/*?)" : " (does your operator policy allow logs:FilterLogEvents and logs:DescribeLogGroups?)") : "";
          out.error(`${c.state === "ambiguous_source" ? "warning" : "error"}: source ${c.state}: ${c.kind} ${c.region}${c.logGroup ? ` ${c.logGroup}` : ""}${c.detail ? `: ${c.detail}` : ""}${hint}\n`);
        }
        if (page.page.capped) {
          failed = true;
          out.error(`error: the export was capped (${page.page.capped.reason}) and is incomplete${page.page.nextCursor ? `; continue with --cursor ${page.page.nextCursor}` : ""}\n`);
        } else if (page.page.nextCursor) out.error(`more pages remain; continue with --cursor ${page.page.nextCursor}\n`);
        if (page.coverage.rejectedLines > 0) out.error(`warning: ${page.coverage.rejectedLines} trace line(s) could not be read (unsupported version or invalid) and are not in the result\n`);
        return failed ? EXIT.FAILED : EXIT.DONE;
      }),
    );

  const recipe = dev.command("recipe").description("inspect recipes, and register their declarations");
  recipe
    .command("validate")
    .description("validate a recipe file")
    .argument("<file>")
    .action(
      action(async (file: string) => {
        try {
          const r = await recipes.loadFile(file);
          out.write(`ok  ${r.name}: ${r.repos.length} repo(s), harness ${r.harness.default}, services [${r.services.join(", ")}]\n`);
        } catch (err) {
          if (!(err instanceof RecipeError)) throw err;
          out.error(st.red(`invalid  ${file}`) + "\n");
          for (const i of err.issues) out.error(`  - ${i}\n`);
          return EXIT.FAILED;
        }
      }),
    );
  recipe
    .command("sync")
    .description("register the recipes directory as the recipe declarations (secret names and visibility, never values), in every region; build and up need it")
    .option("--json", "print each region's result as JSON")
    .action(
      action(async (opts: { json?: boolean }) => {
        // The whole directory, or nothing: a partial read is never published.
        await recipes.snapshot();
        const chosen = program.opts<{ region?: string }>().region !== undefined ? [selected().profile] : profiles;
        // One sync per broker: profiles sharing one would race at the same revision.
        const synced = await Promise.all(
          syncTargets(chosen, (p) => profileConfig(loaded, p).brokerOperatorUrl).map(async ({ target, profiles: served }) => {
            try {
              return { target, served, r: await syncRecipes(await brokerFor(target), recipes, { ...(deps.version ? { clientVersion: deps.version } : {}) }) };
            } catch (err) {
              return { target, served, error: (err as Error).message };
            }
          }),
        );
        const results = chosen.map((p) => {
          const s = synced.find((x) => x.served.includes(p))!;
          return { p, target: s.target, r: s.r as WorkloadDeclarationsSyncResponse | undefined, error: s.error as string | undefined };
        });
        if (opts.json) writeJson(results.map(({ p, r, error }) => syncRecord(p.name, p.region ?? null, r ? { result: r } : { error: error! })));
        else
          for (const { p, target, r, error } of results) {
            const where = multi ? `${p.name}: ` : "";
            if (target !== p) {
              out.write(`${where}same broker as ${target.name}${r ? ` (revision ${r.revision})` : ""}\n`);
              continue;
            }
            if (!r) {
              out.error(st.red(`error: ${where}${error}`) + "\n");
              continue;
            }
            out.write(r.unchanged ? `${where}unchanged at revision ${r.revision}\n` : `${where}revision ${r.revision} (was ${r.previousRevision})\n`);
            for (const x of r.added) out.write(`+ ${x.recipe}/${x.key}\n`);
            for (const x of r.removed) out.write(`- ${x.recipe}/${x.key}\n`);
            for (const name of r.recipesChanged) out.write(`~ ${name}\n`);
          }
        if (results.some((x) => x.r && x.r.removed.length)) out.error("removed references only leave the declarations: no secret was deleted\n");
        return results.some((x) => !x.r) ? EXIT.FAILED : EXIT.DONE;
      }),
    );
  recipe
    .command("ls")
    .description("list recipes in the recipes directory")
    .option("--json", "print the recipes as a JSON array, each with its region")
    .action(
      action(async (opts: { json?: boolean }) => {
        const all = await recipes.list();
        if (opts.json) {
          const tier = (r: Recipe) => (priced ? { tier: tierOrNull(recipeTier(r.resources)) } : {});
          writeJson(all.map((r) => (r.recipe ? { file: r.file, name: r.recipe.name, valid: true, recipe: r.recipe, error: null, region: regionNow(), ...tier(r.recipe) } : { file: r.file, name: null, valid: false, recipe: null, error: r.error ?? null, region: regionNow(), ...(priced ? { tier: null } : {}) })));
          if (!all.length) out.error(`no recipes in ${deps.config.config.recipesDir}\n`);
          return all.some((r) => !r.recipe) ? EXIT.FAILED : EXIT.DONE;
        }
        if (!all.length) {
          out.error(`no recipes in ${deps.config.config.recipesDir}\n`);
          return;
        }
        out.write(
          table(
            ["NAME", "REPOS", "HARNESS", "SERVICES", ...(priced ? ["BASELINE", "DISK", "EST $/H"] : [])],
            all.map((r) => {
              if (!r.recipe) return [r.file, st.red("INVALID"), "", r.error ?? ""];
              const t = priced ? recipeTier(r.recipe.resources) : undefined;
              return [
                r.recipe.name,
                r.recipe.repos.map((x) => `${x.repo}${x.path ? `→${repoPath(x)}` : ""}`).join(","),
                r.recipe.harness.default,
                r.recipe.services.join(",") || "-",
                ...(priced ? (t ? [gib(t.baselineMiB), `${t.diskGiB} GB`, `~${usd(t.usdPerHour)}`] : ["-", "-", "-"]) : []),
              ];
            }),
          ),
        );
        if (priced) out.error(`EST $/H: running at baseline, ${PRICE_LABEL}; up to 4x at full burst, about $0.0001/h per GiB of baseline while suspended\n`);
        return all.some((r) => !r.recipe) ? EXIT.FAILED : EXIT.DONE;
      }),
    );

  registerInit(dev, deps);

  return { program, exitCode: () => code };
}

/** The build's harness install set (KTD12), naming what `up --harness` will refuse. */
function describeHarnesses(recipe: Recipe): string {
  const missing = HarnessIdSchema.options.filter((h) => !recipe.harness.install.includes(h));
  return `harnesses: ${recipe.harness.install.join(", ")}${missing.length ? ` (${missing.join(", ")} not installed; up --harness ${missing.join("|")} will refuse this build)` : ""}`;
}

/** --out <path> and --force on the verbs that read a turn (R2). */
interface TurnOutOptions {
  out?: string;
  force?: boolean;
}

/** The longest --timeout a timer can hold, in whole seconds. */
const MAX_TIMEOUT_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

/** --timeout <seconds> for verbs that wait on a turn: exit 5 when it passes, leaving the turn running. A bad value is a usage error (2). */
function timeoutOption(): Option {
  return new Option("--timeout <seconds>", "stop waiting after this many seconds (exit 5); the turn keeps running").argParser((v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMEOUT_SECONDS) throw new UsageError(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_SECONDS} (got "${v}")`);
    return n;
  });
}

function parsePort(v: string, what: string, allowZero = false): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < (allowZero ? 0 : 1) || n > 65535) throw new UserError(`${what} must be a port number (got "${v}")`);
  return n;
}

function interrupted(): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      process.off("SIGINT", done);
      process.off("SIGTERM", done);
      resolve();
    };
    process.on("SIGINT", done);
    process.on("SIGTERM", done);
  });
}

function noSourceFetcher(): never {
  throw new UserError("this CLI has no source fetcher configured for source: bake");
}

function took(t: Pick<TurnSummary, "startedAt" | "finishedAt">, now: Date): string {
  if (!t.startedAt) return "-";
  const end = t.finishedAt ? new Date(t.finishedAt) : now;
  return duration((end.getTime() - new Date(t.startedAt).getTime()) / 1000);
}

function oneLine(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? flat.slice(0, n - 1) + "…" : flat;
}

/** Who booted a devbox through `pylot mcp` (KTD15): "label (client)", either alone, or undefined. */
export function ownerOf(d: DevboxInfo): string | undefined {
  const client = d.tags[TAGS.client];
  const label = d.tags[TAGS.label];
  if (label && client) return `${label} (${client})`;
  return label || client || undefined;
}

function isPlainLocalWorkspace(box: DevboxInfo): boolean {
  return box.tags[TAGS.localWorkspace] === "true" && !box.tags[TAGS.localAgent] && !box.tags[TAGS.localClaude];
}

function expiresIn(d: DevboxInfo, provider: DevboxProvider, now: Date): string {
  if (!isLiveDevbox(d.state)) return "-";
  if (d.expiresAt) return until(d.expiresAt, now);
  const cap = provider.capabilities.maxLifetimeSeconds;
  return cap ? until(new Date(new Date(d.createdAt).getTime() + cap * 1000).toISOString(), now) : "-";
}

/** Run the CLI with the given args (excluding node and script). Returns the exit code. */
export async function run(deps: Deps, args: string[]): Promise<number> {
  const parserSecrets = args.flatMap((arg) => {
    const value = arg.trim();
    // Opaque access tokens are only distinguishable from ordinary CLI
    // arguments in the opt-in command. JWTs and sign-in JSON have structure.
    const codexInput = args.includes("--codex") || value.startsWith("{") || /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
    return codexInput ? localCredential("codex", value.replace(/^--(?=[^-])/, ""))?.secrets ?? [] : [];
  });
  const { program, exitCode } = createProgram(deps, parserSecrets);
  try {
    await program.parseAsync(args, { from: "user" });
    return exitCode();
  } catch (err) {
    if (err instanceof Exit) return err.code;
    // The Cloudflare selector handles --provider before this CLI runs, so here it is not installed.
    if (err instanceof CommanderError && err.code === "commander.unknownOption" && args.some((a) => /^(--provider=)?cloudflare$/.test(a)))
      deps.out.error(`--provider cloudflare needs the Cloudflare selector first on PATH: ${CLOUDFLARE_SETUP_URL}\n`);
    // Commander already printed its message. Its own parse errors (unknown option, missing argument,
    // invalid choice) are usage errors; help/version keep 0 and our CommanderErrors (init) keep their code.
    if (err instanceof CommanderError) return err.code.startsWith("commander.") && err.exitCode !== 0 ? EXIT.USAGE : err.exitCode;
    const msg = err instanceof Error ? err.message : String(err);
    deps.out.error(style(deps.out.color).red(`error: ${redactParserError(msg, parserSecrets)}`) + "\n");
    if (err instanceof DevboxUnavailable || err instanceof ResumeFailed || err instanceof RegionUnreadable) return err.exitCode;
    return err instanceof UsageError || err instanceof CapabilityError ? EXIT.USAGE : EXIT.FAILED;
  }
}

function redactParserError(message: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), message)
    .replace(/(unknown option '--?[^=]+)=[\s\S]*$/, "$1=[redacted]'\n")
    .replace(/sk-ant-[A-Za-z0-9._-]+/g, "[redacted]");
}

const LOCAL_STDIN_TIMEOUT_MS = 30_000;

async function readLocalCredential(agent: LocalWorkspaceAgent, notice: (message: string) => void): Promise<string> {
  const hint = LOCAL_CREDENTIAL_HINT[agent];
  const input = process.stdin;
  if (input.isTTY) throw new UsageError(hint);
  notice("Reading a credential from stdin. Close stdin after the credential (30-second limit).\n");

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LOCAL_STDIN_TIMEOUT_MS);
  let token = "";
  try {
    for await (const chunk of addAbortSignal(abort.signal, input.setEncoding("utf8"))) {
      token += String(chunk);
      if (Buffer.byteLength(token) > LOCAL_CREDENTIAL_MAX_BYTES[agent]) throw new UsageError(hint);
    }
  } catch {
    throw new UsageError(abort.signal.aborted ? `Timed out waiting for stdin. ${hint}` : hint);
  } finally {
    clearTimeout(timer);
  }
  token = token.trim();
  if (foreignLocalCredential(agent, token)) throw new UsageError(`The credential belongs to a different vendor. ${hint}`);
  if (!localCredential(agent, token)) throw new UsageError(hint);
  return token;
}
