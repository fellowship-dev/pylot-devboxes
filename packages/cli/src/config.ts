import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Document, parse as parseYaml, parseDocument } from "yaml";
import { HarnessIdSchema, type HarnessId } from "@pylot-devboxes/core";

/**
 * CLI configuration. Precedence, lowest to highest:
 * built-in defaults < config file < environment variables.
 *
 * Region profiles (KTD11): a file may hold `regions: {<name>: {region, bucket,
 * executionRoleArn, buildRoleArn, brokerOperatorUrl, brokerDevboxUrl,
 * harnesses, memoryQuotaMiB}}` plus `defaultRegion` and `regionOrder`; the
 * other keys stay top level and are shared. A flat file (no `regions`) is one
 * implicit profile and behaves exactly as before. {@link selectRegion} picks
 * the profile a command runs against.
 *
 * The config holds locations and identifiers only. There are no secrets in it
 * by design: AWS credentials come from the standard AWS provider chain, and
 * every devbox credential is minted by the broker.
 */

export type ProviderName = "lambda-microvm" | "microsandbox";
const PROVIDERS: readonly ProviderName[] = ["lambda-microvm", "microsandbox"];

export interface CliConfig {
  provider: ProviderName;
  region?: string;
  /** S3 bucket for image build artifacts (lambda-microvm). Session persistence is the broker's. */
  bucket?: string;
  /** IAM role the MicroVM runs as. */
  executionRoleArn?: string;
  /** IAM role Lambda assumes to read build artifacts. Defaults to executionRoleArn. */
  buildRoleArn?: string;
  /** Infra namespace; image names are prefixed with it. Default "pylot-devboxes". */
  namespace?: string;
  /** The stack's WorkloadSecretPrefix output (written by init), for bake.secrets. Default `<namespace>/workloads/recipes/`. */
  workloadSecretPrefix?: string;
  /** Broker Function URL for operator calls (SigV4, AWS_IAM auth). */
  brokerOperatorUrl?: string;
  /** Broker URL devboxes call with their session token. */
  brokerDevboxUrl?: string;
  recipesDir: string;
  /** The built @pylot-devboxes/runtime package. Defaults to the installed one. */
  runtimeDir?: string;
  /** `up` refuses past this many live devboxes unless --force. 0 disables the check. Default DEFAULT_MAX_CONCURRENT. */
  maxConcurrent?: number;
  /**
   * Operator execution metadata (docs/adr/0008-telemetry.md): named tool and
   * skill events, stable ids, outcomes and measurements, written to each
   * devbox's own CloudWatch stream. On unless set to false (the default used
   * to be off; `telemetry: false` keeps it off). No task content. Set with
   * `pylot devbox config set telemetry false` or PYLOT_DEVBOXES_TELEMETRY=false.
   * Takes effect for devboxes booted after.
   */
  telemetry?: boolean;
  /**
   * Private task-context capture: the request, parent request, bounded agent
   * responses and skill definition evidence, stored in the operator's own
   * bucket under context/. Off unless set to true; needs `telemetry` on. It
   * never enables maintainer analytics. Takes effect for devboxes booted after.
   */
  captureContext?: boolean;
  /**
   * Extra skill roots, comma separated: directories whose children are skills (`<root>/<name>/SKILL.md`),
   * absolute or relative to each repository. For a repository that vendors its skills (say `skills`). The
   * standard roots (`.claude/skills`, `.agents/skills`, `.codex/skills` in each repository and the agent
   * home, and plugin directories) always apply; a SKILL.md elsewhere is an ordinary file, not a skill use.
   */
  skillRoots?: string;
  /**
   * Days CloudWatch keeps a recipe's MicroVM log group
   * (`/aws/lambda-microvms/<namespace>-<recipe>`: build, runtime and trace
   * lines). Lambda creates the group with no expiry; `build` and `up` set a
   * retention on it, best-effort (retention.ts). Undefined:
   * DEFAULT_LOG_RETENTION_DAYS, only on a group with no retention yet. Set:
   * that value, always. 0: the CLI leaves retention alone. Otherwise one of
   * LOG_RETENTION_DAYS, the values CloudWatch accepts.
   */
  logRetentionDays?: number;
}

export const DEFAULT_MAX_CONCURRENT = 5;
export const DEFAULT_LOG_RETENTION_DAYS = 30;
/** The retention values CloudWatch Logs' PutRetentionPolicy accepts. */
export const LOG_RETENTION_DAYS = [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653] as const;

/** A logRetentionDays value: 0 (unmanaged) or one CloudWatch accepts. */
export function parseLogRetentionDays(raw: string | number): number {
  const n = typeof raw === "number" ? raw : raw.trim() === "" ? Number.NaN : Number(raw);
  if (n === 0 || (LOG_RETENTION_DAYS as readonly number[]).includes(n)) return n;
  throw new ConfigError(`logRetentionDays must be 0 (leave retention alone) or one of ${LOG_RETENTION_DAYS.join(", ")} (got "${raw}")`);
}

/** Where each value came from, for `pylot devbox config`. */
export type ConfigSource = "default" | "file" | "env";

export interface LoadedConfig {
  /** The default selection's flat config (a flat file's values, or the default profile over the shared keys). */
  config: CliConfig;
  sources: Record<keyof CliConfig, ConfigSource>;
  /** Config file location. */
  file: string;
  /** Whether that file existed and was read. */
  fileFound: boolean;
  /** Region profiles in regionOrder. Absent: one implicit profile built from `config` (a flat file). */
  profiles?: RegionProfile[];
  /** The profile name used when nothing selects one. */
  defaultRegion?: string;
  /** With profiles: the first region environment variable that is set, which selects a profile. A flat file records only PYLOT_DEVBOXES_REGION=auto. */
  envRegion?: { name: string; value: string };
  /** Set when a flat file's region was moved by the environment away from its own bucket, roles or broker. */
  selectionError?: string;
}

/** One region's identifiers (KTD11). Its name is what `--region` takes; region defaults to it. */
export interface RegionProfile {
  name: string;
  /** AWS region. Undefined only for a flat config without one (microsandbox). */
  region?: string;
  bucket?: string;
  executionRoleArn?: string;
  buildRoleArn?: string;
  brokerOperatorUrl?: string;
  brokerDevboxUrl?: string;
  workloadSecretPrefix?: string;
  /** Harnesses this region can boot (its broker's logins). Undefined: every harness. */
  harnesses?: HarnessId[];
  /** The MicroVM memory quota (KTD10 fallback when Service Quotas is not readable). */
  memoryQuotaMiB?: number;
}

/** Keys that are one region's stack outputs: per profile, never shared. */
export const REGIONAL_KEYS = ["region", "bucket", "executionRoleArn", "buildRoleArn", "brokerOperatorUrl", "brokerDevboxUrl", "workloadSecretPrefix"] as const satisfies readonly (keyof CliConfig & keyof RegionProfile)[];
const PROFILE_KEYS: readonly string[] = [...REGIONAL_KEYS, "harnesses", "memoryQuotaMiB"];
const PROFILE_FILE_KEYS = ["regions", "defaultRegion", "regionOrder"];
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export interface ConfigEnvironment {
  env: Record<string, string | undefined>;
  home: string;
  cwd: string;
  /** Returns undefined when the file does not exist. */
  readFile(path: string): string | undefined;
}

const KEYS: readonly (keyof CliConfig)[] = [
  "provider",
  "region",
  "bucket",
  "executionRoleArn",
  "buildRoleArn",
  "namespace",
  "brokerOperatorUrl",
  "brokerDevboxUrl",
  "workloadSecretPrefix",
  "recipesDir",
  "runtimeDir",
  "maxConcurrent",
  "telemetry",
  "captureContext",
  "skillRoots",
  "logRetentionDays",
];

/** Environment variables, in priority order per key (first set wins). */
export const ENV_VARS: Record<keyof CliConfig, readonly string[]> = {
  provider: ["PYLOT_DEVBOXES_PROVIDER"],
  region: ["PYLOT_DEVBOXES_REGION", "AWS_REGION", "AWS_DEFAULT_REGION"],
  bucket: ["PYLOT_DEVBOXES_BUCKET"],
  executionRoleArn: ["PYLOT_DEVBOXES_EXECUTION_ROLE_ARN"],
  buildRoleArn: ["PYLOT_DEVBOXES_BUILD_ROLE_ARN"],
  namespace: ["PYLOT_DEVBOXES_NAMESPACE"],
  brokerOperatorUrl: ["PYLOT_DEVBOXES_BROKER_OPERATOR_URL"],
  brokerDevboxUrl: ["PYLOT_DEVBOXES_BROKER_DEVBOX_URL"],
  // A stack output only: written by init, never moved by the environment.
  workloadSecretPrefix: [],
  recipesDir: ["PYLOT_DEVBOXES_RECIPES"],
  runtimeDir: ["PYLOT_DEVBOXES_RUNTIME"],
  maxConcurrent: ["PYLOT_DEVBOXES_MAX_CONCURRENT"],
  telemetry: ["PYLOT_DEVBOXES_TELEMETRY"],
  captureContext: ["PYLOT_DEVBOXES_CAPTURE_CONTEXT"],
  skillRoots: ["PYLOT_DEVBOXES_SKILL_ROOTS"],
  logRetentionDays: ["PYLOT_DEVBOXES_LOG_RETENTION_DAYS"],
};

/** PYLOT_DEVBOXES_REGION=auto: the auto selection, the same as --region auto. */
function isEnvAuto(name: string, value: string | undefined): boolean {
  return name === "PYLOT_DEVBOXES_REGION" && value === "auto";
}

export function configPath(e: Pick<ConfigEnvironment, "env" | "home">): string {
  if (e.env.PYLOT_DEVBOXES_CONFIG) return e.env.PYLOT_DEVBOXES_CONFIG;
  const base = e.env.XDG_CONFIG_HOME || join(e.home, ".config");
  return join(base, "pylot-devboxes", "config.yaml");
}

/** true/false (also 1/0, yes/no, on/off), case-insensitive. */
export function parseBool(key: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off", ""].includes(v)) return false;
  throw new ConfigError(`${key} must be true or false (got "${raw}")`);
}

/** Keys `pylot devbox config set` may write: shared settings, never a region's stack outputs (use init for those). */
export const SETTABLE_KEYS = ["telemetry", "captureContext", "skillRoots", "logRetentionDays", "maxConcurrent", "namespace", "recipesDir", "runtimeDir", "provider"] as const satisfies readonly (keyof CliConfig)[];
export type SettableKey = (typeof SETTABLE_KEYS)[number];

/**
 * The config file text with one top-level key set, keeping the rest of the
 * file (comments, region profiles) as it was. Throws ConfigError on an
 * unknown key or a value of the wrong type; the caller validates the result
 * with loadConfig before writing it.
 */
export function setConfigText(raw: string | undefined, key: string, value: string): string {
  if (!(SETTABLE_KEYS as readonly string[]).includes(key)) {
    const hint = (REGIONAL_KEYS as readonly string[]).includes(key) ? "; region identifiers are written by pylot devbox init" : "";
    throw new ConfigError(`cannot set "${key}" (settable: ${SETTABLE_KEYS.join(", ")})${hint}`);
  }
  let typed: string | number | boolean = value;
  if (key === "telemetry" || key === "captureContext") typed = parseBool(key, value);
  else if (key === "maxConcurrent") {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw new ConfigError(`maxConcurrent must be a non-negative integer (got "${value}")`);
    typed = n;
  } else if (key === "logRetentionDays") typed = parseLogRetentionDays(value);
  const doc = raw === undefined || raw.trim() === "" ? new Document({}) : parseDocument(raw);
  if (doc.errors.length) throw new ConfigError(`config file does not parse: ${doc.errors[0]!.message}`);
  const contents = doc.toJS() as unknown;
  if (contents != null && (typeof contents !== "object" || Array.isArray(contents))) throw new ConfigError("config file: expected a mapping");
  if (contents == null) doc.contents = doc.createNode({}) as typeof doc.contents;
  doc.set(key, typed);
  return String(doc);
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(e: ConfigEnvironment): LoadedConfig {
  const values: Partial<Record<keyof CliConfig, string>> = { provider: "lambda-microvm", recipesDir: "./recipes" };
  const sources = Object.fromEntries(KEYS.map((k) => [k, "default"])) as Record<keyof CliConfig, ConfigSource>;

  const path = configPath(e);
  const raw = e.readFile(path);
  let profileDoc: Record<string, unknown> | undefined;
  if (raw !== undefined) {
    let doc: unknown;
    try {
      doc = parseYaml(raw);
    } catch (err) {
      throw new ConfigError(`${path}: ${(err as Error).message}`);
    }
    if (doc != null) {
      if (typeof doc !== "object" || Array.isArray(doc)) throw new ConfigError(`${path}: expected a mapping`);
      const entries = Object.entries(doc as Record<string, unknown>);
      if (entries.some(([k]) => PROFILE_FILE_KEYS.includes(k))) {
        profileDoc = doc as Record<string, unknown>;
        if (profileDoc.regions == null) throw new ConfigError(`${path}: defaultRegion and regionOrder need regions`);
        for (const [k, v] of entries) {
          if ((REGIONAL_KEYS as readonly string[]).includes(k) && v != null) throw new ConfigError(`${path}: "${k}" belongs under regions.<name> when the file has regions`);
        }
      }
      for (const [k, v] of entries) {
        if (PROFILE_FILE_KEYS.includes(k)) continue;
        if (!KEYS.includes(k as keyof CliConfig)) throw new ConfigError(`${path}: unknown key "${k}"`);
        if (v == null) continue;
        if (((k === "maxConcurrent" || k === "logRetentionDays") && typeof v === "number") || ((k === "telemetry" || k === "captureContext") && typeof v === "boolean")) {
          values[k] = String(v);
        } else if (typeof v !== "string") {
          throw new ConfigError(`${path}: "${k}" must be a string`);
        } else values[k as keyof CliConfig] = v;
        sources[k as keyof CliConfig] = "file";
      }
    }
  }

  const fileValues = { ...values };
  const fileSources = { ...sources };
  for (const key of KEYS) {
    // With profiles, the region variables select a profile (selectRegion) instead of moving one region's keys.
    if (profileDoc && (REGIONAL_KEYS as readonly string[]).includes(key)) {
      if (key === "region") continue;
      const name = ENV_VARS[key].find((n) => e.env[n]);
      if (name) throw new ConfigError(`${name} overrides one region's ${key}; with regions in ${path}, set it under regions.<name>.${key} instead`);
      continue;
    }
    for (const name of ENV_VARS[key]) {
      const v = e.env[name];
      // PYLOT_DEVBOXES_REGION=auto is a selection (as --region auto), never a region value.
      if (v && !isEnvAuto(name, v)) {
        values[key] = v;
        sources[key] = "env";
        break;
      }
    }
  }

  const provider = values.provider as ProviderName;
  if (!PROVIDERS.includes(provider)) {
    throw new ConfigError(`provider must be one of ${PROVIDERS.join(", ")} (got "${values.provider}")`);
  }

  const { maxConcurrent: rawMax, telemetry: rawTelemetry, captureContext: rawContext, logRetentionDays: rawRetention, ...rest } = values;
  const config: CliConfig = {
    ...(rest as Omit<CliConfig, "provider" | "recipesDir" | "maxConcurrent" | "telemetry" | "captureContext" | "logRetentionDays">),
    provider,
    recipesDir: resolve(e.cwd, values.recipesDir!),
  };
  if (rawMax !== undefined) {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n < 0) throw new ConfigError(`maxConcurrent must be a non-negative integer (got "${rawMax}")`);
    config.maxConcurrent = n;
  }
  if (rawTelemetry !== undefined) config.telemetry = parseBool("telemetry", rawTelemetry);
  if (rawContext !== undefined) config.captureContext = parseBool("captureContext", rawContext);
  if (rawRetention !== undefined) {
    try {
      config.logRetentionDays = parseLogRetentionDays(rawRetention);
    } catch (err) {
      throw new ConfigError(sources.logRetentionDays === "file" ? `${path}: ${(err as Error).message}` : (err as Error).message);
    }
  }
  if (config.runtimeDir) config.runtimeDir = resolve(e.cwd, config.runtimeDir);
  const loaded: LoadedConfig = { config, sources, file: path, fileFound: raw !== undefined };

  if (profileDoc) {
    const { profiles, defaultRegion } = parseProfiles(path, profileDoc);
    loaded.profiles = profiles;
    loaded.defaultRegion = defaultRegion;
    const def = profiles.find((p) => p.name === defaultRegion)!;
    loaded.config = profileConfig(loaded, def);
    for (const k of REGIONAL_KEYS) loaded.sources[k] = def[k] === undefined ? "default" : "file";
    const name = ENV_VARS.region.find((n) => e.env[n]);
    if (name) loaded.envRegion = { name, value: e.env[name]! };
    return loaded;
  }

  // PYLOT_DEVBOXES_REGION=auto selects auto here too (the file's one region), as --region auto does.
  if (isEnvAuto("PYLOT_DEVBOXES_REGION", e.env.PYLOT_DEVBOXES_REGION)) loaded.envRegion = { name: "PYLOT_DEVBOXES_REGION", value: "auto" };
  // A flat file whose region the environment moved: its bucket, roles and broker still belong to the file's region.
  const envRegion = ENV_VARS.region.find((n) => e.env[n] && !isEnvAuto(n, e.env[n]));
  if (envRegion && fileValues.region && e.env[envRegion] !== fileValues.region) {
    const stranded = REGIONAL_KEYS.filter((k) => k !== "region" && fileSources[k] === "file" && sources[k] === "file");
    if (stranded.length) {
      loaded.selectionError =
        `${envRegion}=${e.env[envRegion]} does not match region ${fileValues.region} of ${stranded.join(", ")} in ${path}. ` +
        `Unset ${envRegion}, or add a ${e.env[envRegion]} region profile (pylot devbox init --region ${e.env[envRegion]}) and pick it with --region`;
    }
  }
  return loaded;
}

function parseProfiles(path: string, doc: Record<string, unknown>): { profiles: RegionProfile[]; defaultRegion: string } {
  const regions = doc.regions;
  if (typeof regions !== "object" || regions === null || Array.isArray(regions) || !Object.keys(regions).length) {
    throw new ConfigError(`${path}: regions must be a mapping of profile name to its region's identifiers`);
  }
  const byName = new Map<string, RegionProfile>();
  for (const [name, body] of Object.entries(regions as Record<string, unknown>)) {
    const at = `${path}: regions.${name}`;
    if (!PROFILE_NAME.test(name)) throw new ConfigError(`${at}: a profile name is letters, digits, ".", "_" and "-"`);
    if (body != null && (typeof body !== "object" || Array.isArray(body))) throw new ConfigError(`${at}: expected a mapping`);
    const p: RegionProfile = { name, region: name };
    for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
      if (!PROFILE_KEYS.includes(k)) throw new ConfigError(`${at}: unknown key "${k}"`);
      if (v == null) continue;
      if (k === "harnesses") {
        const list = Array.isArray(v) ? v : [];
        const ok = list.length > 0 && list.every((h) => HarnessIdSchema.safeParse(h).success);
        if (!ok) throw new ConfigError(`${at}: harnesses must be a non-empty list of ${HarnessIdSchema.options.join(", ")}`);
        p.harnesses = [...new Set(list as HarnessId[])];
      } else if (k === "memoryQuotaMiB") {
        const n = typeof v === "number" ? v : Number(v);
        if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${at}: memoryQuotaMiB must be a positive integer (got "${String(v)}")`);
        p.memoryQuotaMiB = n;
      } else if (typeof v !== "string") {
        throw new ConfigError(`${at}: "${k}" must be a string`);
      } else (p as unknown as Record<string, string>)[k] = v;
    }
    byName.set(name, p);
  }
  const names = [...byName.keys()];
  let order: string[] = [];
  if (doc.regionOrder != null) {
    const ro = doc.regionOrder;
    if (!Array.isArray(ro) || ro.some((n) => typeof n !== "string" || !byName.has(n))) {
      throw new ConfigError(`${path}: regionOrder must list profile names from regions (${names.join(", ")})`);
    }
    order = [...new Set(ro as string[])];
  }
  // Profiles regionOrder leaves out follow, in file order.
  order = [...order, ...names.filter((n) => !order.includes(n))];
  let defaultRegion = order[0]!;
  if (doc.defaultRegion != null) {
    if (typeof doc.defaultRegion !== "string" || !byName.has(doc.defaultRegion)) {
      throw new ConfigError(`${path}: defaultRegion "${String(doc.defaultRegion)}" is not one of regions (${names.join(", ")})`);
    }
    defaultRegion = doc.defaultRegion;
  }
  return { profiles: order.map((n) => byName.get(n)!), defaultRegion };
}

/** The profiles a loaded config holds, in regionOrder: a flat config is one implicit profile. */
export function profilesOf(loaded: Pick<LoadedConfig, "config" | "profiles">): RegionProfile[] {
  if (loaded.profiles) return loaded.profiles;
  const c = loaded.config;
  const p: RegionProfile = { name: c.region ?? "default" };
  for (const k of REGIONAL_KEYS) if (c[k] !== undefined) p[k] = c[k];
  return [p];
}

/** Whether the config has more than one region to search (id resolution, ls fan-out, auto). */
export function isMultiRegion(loaded: Pick<LoadedConfig, "config" | "profiles">): boolean {
  return profilesOf(loaded).length > 1;
}

/** A profile over the shared keys: the flat config every verb and the provider take. A flat file's own profile is its config unchanged. */
export function profileConfig(loaded: Pick<LoadedConfig, "config" | "profiles">, profile: RegionProfile): CliConfig {
  if (!loaded.profiles) return loaded.config;
  const shared: CliConfig = { ...loaded.config };
  for (const k of REGIONAL_KEYS) delete shared[k];
  for (const k of REGIONAL_KEYS) if (profile[k] !== undefined) shared[k] = profile[k];
  return shared;
}

/** Whether a profile can boot a harness: no harnesses list means all. */
export function profileSupports(profile: RegionProfile, harness: string): boolean {
  return !profile.harnesses || (profile.harnesses as string[]).includes(harness);
}

export interface RegionSelection {
  profile: RegionProfile;
  /** The profile flattened over the shared keys. */
  config: CliConfig;
  /** --region or PYLOT_DEVBOXES_REGION named it: per-id lookups stay in it instead of searching every region. */
  pinned: boolean;
  /** --region auto: up picks a region; other verbs search every region. */
  auto: boolean;
}

/**
 * The profile a command runs against: --region, else PYLOT_DEVBOXES_REGION,
 * else AWS_REGION or AWS_DEFAULT_REGION (with profiles; a flat file already
 * merged them), else defaultRegion, else the first in regionOrder. A name
 * matches a profile name, or a profile's AWS region when only one has it.
 * An environment region that matches no profile is an error, never a silent
 * mismatch of region against bucket and broker.
 */
export function selectRegion(loaded: LoadedConfig, flag?: string): RegionSelection {
  if (loaded.selectionError && !loaded.profiles) throw new ConfigError(loaded.selectionError);
  const profiles = profilesOf(loaded);
  const def = profiles.find((p) => p.name === loaded.defaultRegion) ?? profiles[0]!;
  const pick = (profile: RegionProfile, pinned: boolean, auto = false): RegionSelection => ({ profile, config: profileConfig(loaded, profile), pinned, auto });
  const names = profiles.map((p) => p.name).join(", ");
  if (flag !== undefined) {
    if (flag === "auto") return pick(def, false, true);
    const p = findProfile(profiles, flag);
    if (!p) throw new ConfigError(`no region profile "${flag}" in ${loaded.file} (configured: ${names}). Add one: pylot devbox init --region ${flag}`);
    return pick(p, true);
  }
  if (loaded.envRegion && isEnvAuto(loaded.envRegion.name, loaded.envRegion.value)) return pick(def, false, true);
  if (loaded.profiles && loaded.envRegion) {
    const { name, value } = loaded.envRegion;
    const p = findProfile(profiles, value);
    if (!p) throw new ConfigError(`${name}=${value} matches no region profile in ${loaded.file} (configured: ${names}). Pass --region <name>, set PYLOT_DEVBOXES_REGION, unset ${name}, or add one: pylot devbox init --region ${value}`);
    return pick(p, name === "PYLOT_DEVBOXES_REGION");
  }
  return pick(def, false);
}

/** A profile by name, else by AWS region when exactly one profile has it. */
export function findProfile(profiles: RegionProfile[], name: string): RegionProfile | undefined {
  const byName = profiles.find((p) => p.name === name);
  if (byName) return byName;
  const byRegion = profiles.filter((p) => p.region === name);
  return byRegion.length === 1 ? byRegion[0] : undefined;
}

export function nodeConfigEnvironment(): ConfigEnvironment {
  return {
    env: process.env,
    home: homedir(),
    cwd: process.cwd(),
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      }
    },
  };
}

export const CONFIG_KEYS = KEYS;
