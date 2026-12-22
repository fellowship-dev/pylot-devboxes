import { CreateSecretCommand, DescribeSecretCommand, GetSecretValueCommand, PutSecretValueCommand, SecretsManagerClient, UpdateSecretVersionStageCommand } from "@aws-sdk/client-secrets-manager";
import { FINGERPRINT_KEY_SECRET, defaultWorkloadSecretPrefix, workloadSecretId, workloadSecretPrefixSchema, type HarnessCredentials, type HarnessId } from "@pylot-devboxes/core";
import { badRequest, notConfigured } from "./errors.js";
import type { SigningKeys } from "./tokens.js";

/**
 * Secrets layout (all under one prefix, default "pylot-devboxes"):
 *
 *   <prefix>/broker/signing-keys   {"current": "...", "previous"?: "..."}
 *   <prefix>/broker/fingerprint-key {"key": "..."}   (workload value fingerprints; operator broker only, never a workload)
 *   <prefix>/github-app            {"appId": "...", "privateKey": "-----BEGIN ..."}
 *   <prefix>/github-token          {"token": "github_pat_...", "repos"?: ["owner/name", ...]}   (optional; used when github-app is missing or a placeholder)
 *   <prefix>/harness/claude        {"anthropicApiKey"?: "...", "claudeOauthToken"?: "..."}
 *   <prefix>/harness/codex         {"openaiApiKey"?: "...", "codexAuthJson"?: "<auth.json contents>"}
 *   <prefix>/harness/opencode      {"anthropicApiKey"?: "...", "openaiApiKey"?: "..."}   (direct mode only)
 *   <workload prefix><recipe>      {"ENV_NAME": "value", ...}   (default workload prefix: <prefix>/workloads/recipes/)
 *   <prefix>/telemetry/<sink>      sink settings, e.g. otlp: {"endpoint": "...", "headers": {...}} (optional)
 *
 * The broker writes codexAuthJson after a Codex token refresh, and (operator
 * mode) workload bundles through the conditional update in workload-secrets.ts.
 *
 * Recipe secrets are read only under the deployment's workload prefix
 * (WORKLOAD_SECRET_PREFIX), never the legacy <prefix>/recipes/ tree.
 */

export const DEFAULT_SECRET_PREFIX = "pylot-devboxes";
/** Placeholder the stack writes into the GitHub App secret; the broker refuses it. */
export const PLACEHOLDER = "REPLACE_ME";
export const DEFAULT_CACHE_TTL_MS = 60_000;

/** Raw JSON secret reads. `undefined` means the secret does not exist. */
export interface SecretSource {
  getJson(name: string): Promise<unknown | undefined>;
  /** The same read, with the provider version it served (sources that know it). */
  getVersionedJson?(name: string): Promise<{ value: unknown; versionId?: string } | undefined>;
}

export interface WritableSecretSource extends SecretSource {
  putJson(name: string, value: unknown): Promise<void>;
}

/** A bundle's version state: version id → staging labels (versions without labels are not listed). */
export interface SecretDescription {
  versions: Record<string, string[]>;
  createdAt?: string;
  lastChangedAt?: string;
  deletedAt?: string;
}

/**
 * Versioned access to workload bundles, uncached: reads pin a version, writes
 * use the provider's own create-if-absent and staging-label compare.
 */
export interface WorkloadSecretProvider {
  describe(id: string): Promise<SecretDescription | undefined>;
  /** One version's text and creation time; undefined when that version (or the secret) does not exist. */
  readVersion(id: string, versionId: string): Promise<{ text: string; createdAt?: string } | undefined>;
  /** Create-if-absent: ProviderError kind "exists" when the secret already exists (`singleAttempt` when no SDK retry could have preceded it). The token is the version id. */
  create(id: string, token: string, text: string): Promise<void>;
  /** A new version carrying only `stage` (never AWSCURRENT). Idempotent for the same token and text. */
  stage(id: string, token: string, text: string, stage: string): Promise<void>;
  /** Moves `stage` to `moveTo` only while it is still on `removeFrom`; otherwise ProviderError (the provider refuses). */
  promote(id: string, stage: string, moveTo: string, removeFrom: string): Promise<void>;
}

/**
 * A provider failure with only its operation, error name and HTTP status:
 * upstream messages can quote request content, so they are never kept.
 */
export class ProviderError extends Error {
  constructor(
    readonly operation: string,
    readonly kind: "not_found" | "exists" | "invalid" | "other",
    readonly errorName: string,
    readonly status?: number,
    /** The request was sent exactly once (no SDK retry), so a refusal answers this request itself. */
    readonly singleAttempt = false,
  ) {
    super(`Secrets Manager ${operation} failed (${errorName}${status ? ` ${status}` : ""})`);
    this.name = "ProviderError";
  }
}

/**
 * The error names a Secrets Manager call can report: the service's own exceptions and the SDK's transport and auth
 * failures. Only these are kept; any other name is "Error". A name is provider-controlled text, so being shaped like
 * an identifier proves nothing: a hostile or malformed one can echo a letters-only value.
 */
const PROVIDER_ERROR_NAMES: ReadonlySet<string> = new Set([
  "ResourceNotFoundException",
  "ResourceExistsException",
  "InvalidParameterException",
  "InvalidRequestException",
  "InvalidNextTokenException",
  "LimitExceededException",
  "PreconditionNotMetException",
  "MalformedPolicyDocumentException",
  "PublicPolicyException",
  "EncryptionFailure",
  "DecryptionFailure",
  "InternalServiceError",
  "AccessDeniedException",
  "UnrecognizedClientException",
  "ExpiredTokenException",
  "IncompleteSignature",
  "InvalidSignatureException",
  "ThrottlingException",
  "ServiceUnavailable",
  "ValidationException",
  "TimeoutError",
  "AbortError",
]);

function providerError(operation: string, err: unknown, singleAttempt = false): ProviderError {
  const raw = (err as { name?: unknown })?.name;
  const name = typeof raw === "string" && PROVIDER_ERROR_NAMES.has(raw) ? raw : "Error";
  const meta = (err as { $metadata?: { httpStatusCode?: unknown; attempts?: unknown } })?.$metadata;
  const status = meta?.httpStatusCode;
  // Whatever the client was configured as, an answer the SDK reports after several attempts may follow one that succeeded.
  if (typeof meta?.attempts === "number" && meta.attempts > 1) singleAttempt = false;
  const kind = name === "ResourceNotFoundException" ? "not_found" : name === "ResourceExistsException" ? "exists" : name === "InvalidParameterException" || name === "InvalidRequestException" ? "invalid" : "other";
  return new ProviderError(operation, kind, name, typeof status === "number" ? status : undefined, singleAttempt);
}

const isoDate = (d: unknown) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined);

export class SecretsManagerSource implements WritableSecretSource, WorkloadSecretProvider {
  /**
   * `singleAttempt`: a client configured without retries (`maxAttempts: 1`), used for CreateSecret, so an
   * "exists" refusal is the answer to the one request sent. Without it, a refusal may answer an SDK retry of a
   * create that succeeded, and proves nothing.
   */
  constructor(
    private readonly client: Pick<SecretsManagerClient, "send"> = new SecretsManagerClient({}),
    private readonly singleAttempt?: Pick<SecretsManagerClient, "send">,
  ) {}

  private async call<T>(operation: string, run: () => Promise<T>, singleAttempt = false): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw providerError(operation, err, singleAttempt);
    }
  }

  async getJson(name: string): Promise<unknown | undefined> {
    return (await this.getVersionedJson(name))?.value;
  }

  async getVersionedJson(name: string): Promise<{ value: unknown; versionId?: string } | undefined> {
    let out;
    try {
      out = await this.call("GetSecretValue", () => this.client.send(new GetSecretValueCommand({ SecretId: name })));
    } catch (err) {
      if (err instanceof ProviderError && err.kind === "not_found") return undefined;
      throw err;
    }
    if (typeof out.SecretString !== "string") return undefined;
    try {
      return { value: JSON.parse(out.SecretString), ...(typeof out.VersionId === "string" ? { versionId: out.VersionId } : {}) };
    } catch {
      // Never include the value; the name is safe.
      throw notConfigured(`secret ${name} is not valid JSON`);
    }
  }

  async putJson(name: string, value: unknown): Promise<void> {
    await this.call("PutSecretValue", () => this.client.send(new PutSecretValueCommand({ SecretId: name, SecretString: JSON.stringify(value) })));
  }

  async describe(id: string): Promise<SecretDescription | undefined> {
    let out;
    try {
      out = await this.call("DescribeSecret", () => this.client.send(new DescribeSecretCommand({ SecretId: id })));
    } catch (err) {
      if (err instanceof ProviderError && err.kind === "not_found") return undefined;
      throw err;
    }
    const created = isoDate(out.CreatedDate);
    const changed = isoDate(out.LastChangedDate);
    const deleted = isoDate(out.DeletedDate);
    return { versions: out.VersionIdsToStages ?? {}, ...(created ? { createdAt: created } : {}), ...(changed ? { lastChangedAt: changed } : {}), ...(deleted ? { deletedAt: deleted } : {}) };
  }

  async readVersion(id: string, versionId: string): Promise<{ text: string; createdAt?: string } | undefined> {
    let out;
    try {
      out = await this.call("GetSecretValue", () => this.client.send(new GetSecretValueCommand({ SecretId: id, VersionId: versionId })));
    } catch (err) {
      if (err instanceof ProviderError && err.kind === "not_found") return undefined;
      throw err;
    }
    if (typeof out.SecretString !== "string") return undefined;
    const created = isoDate(out.CreatedDate);
    return { text: out.SecretString, ...(created ? { createdAt: created } : {}) };
  }

  async create(id: string, token: string, text: string): Promise<void> {
    const client = this.singleAttempt ?? this.client;
    await this.call("CreateSecret", () => client.send(new CreateSecretCommand({ Name: id, ClientRequestToken: token, SecretString: text })), this.singleAttempt !== undefined);
  }

  async stage(id: string, token: string, text: string, stage: string): Promise<void> {
    // Explicit stages: without them PutSecretValue moves AWSCURRENT itself, past any compare.
    await this.call("PutSecretValue", () => this.client.send(new PutSecretValueCommand({ SecretId: id, ClientRequestToken: token, SecretString: text, VersionStages: [stage] })));
  }

  async promote(id: string, stage: string, moveTo: string, removeFrom: string): Promise<void> {
    await this.call("UpdateSecretVersionStage", () => this.client.send(new UpdateSecretVersionStageCommand({ SecretId: id, VersionStage: stage, MoveToVersionId: moveTo, RemoveFromVersionId: removeFrom })));
  }
}

/** Wraps a source with a short TTL cache for the warm Lambda container. */
export class CachedSecretSource implements SecretSource {
  private readonly cache = new Map<string, { at: number; value: Promise<unknown | undefined> }>();

  constructor(
    private readonly inner: SecretSource,
    private readonly ttlMs = DEFAULT_CACHE_TTL_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  getJson(name: string): Promise<unknown | undefined> {
    const now = this.clock();
    const hit = this.cache.get(name);
    if (hit && now - hit.at < this.ttlMs) return hit.value;
    const value = this.inner.getJson(name);
    this.cache.set(name, { at: now, value });
    value.catch(() => this.cache.delete(name));
    return value;
  }
}

export interface GitHubAppSecret {
  appId: string;
  privateKey: string;
}

/** A fine-grained personal access token, optionally limited to an allowlist of repos. */
export interface GitHubTokenSecret {
  token: string;
  /** "owner/name" allowlist on top of the session's claims. Absent: every claimed repo. */
  repos?: string[];
}

/** Which GitHub credential the broker uses: the App when configured, else the PAT. */
export type GitHubCredentialSource = { kind: "app"; app: GitHubAppSecret } | { kind: "token"; pat: GitHubTokenSecret };

const HARNESS_FIELDS: Record<HarnessId, (keyof HarnessCredentials)[]> = {
  claude: ["anthropicApiKey", "claudeOauthToken"],
  codex: ["openaiApiKey", "codexAuthJson", "codexAuthStreamId"],
  // Direct mode only: in proxy mode OpenCode spends the claude/codex credentials through the LLM routes.
  opencode: ["anthropicApiKey", "openaiApiKey"],
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Typed accessors over the layout above. Every error names the secret, never its value. */
export class BrokerSecrets {
  /** Where recipe (workload) bundles live: `<workloadPrefix><recipe>`. Deployment config, never request input. */
  readonly workloadPrefix: string;

  /**
   * `workloads` serves recipe bundles; give it an uncached source, so every
   * request reads the provider and no container's cache serves an older bundle
   * (what a read sees still follows the provider's own read consistency). The
   * protected fixed-purpose secrets keep `source`'s cache.
   */
  constructor(
    private readonly source: SecretSource,
    readonly prefix = DEFAULT_SECRET_PREFIX,
    workloadPrefix = defaultWorkloadSecretPrefix(prefix),
    private readonly workloads: SecretSource = source,
  ) {
    const parsed = workloadSecretPrefixSchema(prefix).safeParse(workloadPrefix);
    if (!parsed.success) throw notConfigured(`WORKLOAD_SECRET_PREFIX: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
    this.workloadPrefix = parsed.data;
  }

  name(suffix: string): string {
    return `${this.prefix}/${suffix}`;
  }

  async signingKeys(): Promise<SigningKeys> {
    const name = this.name("broker/signing-keys");
    const v = await this.source.getJson(name);
    if (!isRecord(v) || typeof v.current !== "string" || v.current.length < 32) {
      throw notConfigured(`${name} must be JSON {"current": "<32+ chars>", "previous"?: "..."}`);
    }
    return { current: v.current, ...(typeof v.previous === "string" && v.previous.length >= 32 ? { previous: v.previous } : {}) };
  }

  /** The installation's fingerprint key: random, separate from the signing keys, readable by the operator broker only. */
  async fingerprintKey(): Promise<string> {
    const name = this.name(FINGERPRINT_KEY_SECRET);
    const v = await this.source.getJson(name);
    if (!isRecord(v) || typeof v.key !== "string" || v.key.length < 32) throw notConfigured(`${name} must be JSON {"key": "<32+ random chars>"}`);
    return v.key;
  }

  async githubApp(): Promise<GitHubAppSecret> {
    const name = this.name("github-app");
    const v = await this.source.getJson(name);
    if (!isRecord(v) || typeof v.appId !== "string" || typeof v.privateKey !== "string") {
      throw notConfigured(`${name} must be JSON {"appId": "...", "privateKey": "..."}`);
    }
    if (v.appId === PLACEHOLDER || v.privateKey === PLACEHOLDER || v.appId === "" || v.privateKey === "") {
      throw notConfigured(`${name} still holds the deploy placeholder; set the GitHub App id and private key`);
    }
    return { appId: v.appId, privateKey: normalizePem(v.privateKey) };
  }

  /** The fine-grained PAT secret; undefined when it does not exist or still holds a placeholder. */
  async githubToken(): Promise<GitHubTokenSecret | undefined> {
    const name = this.name("github-token");
    const v = await this.source.getJson(name);
    if (v === undefined) return undefined;
    if (!isRecord(v) || typeof v.token !== "string") throw notConfigured(`${name} must be JSON {"token": "github_pat_...", "repos"?: ["owner/name"]}`);
    if (v.token === "" || v.token === PLACEHOLDER) return undefined;
    if (v.repos !== undefined && !(Array.isArray(v.repos) && v.repos.every((r) => typeof r === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)))) {
      throw notConfigured(`${name}: repos must be a list of "owner/name"`);
    }
    return { token: v.token, ...(v.repos ? { repos: v.repos as string[] } : {}) };
  }

  /**
   * The GitHub credential to use. The App wins when both are configured; the
   * PAT is used when the App secret is missing or still the deploy placeholder.
   */
  async githubCredential(): Promise<GitHubCredentialSource> {
    const raw = await this.source.getJson(this.name("github-app"));
    const placeholder = raw === undefined || (isRecord(raw) && [raw.appId, raw.privateKey].some((x) => x === undefined || x === "" || x === PLACEHOLDER));
    if (!placeholder) return { kind: "app", app: await this.githubApp() };
    const pat = await this.githubToken();
    if (pat) return { kind: "token", pat };
    throw notConfigured(`no GitHub credential: set ${this.name("github-app")} (GitHub App) or ${this.name("github-token")} (fine-grained token)`);
  }

  /** Only the fields that belong to `harness`; other keys in the secret are ignored. */
  async harness(harness: HarnessId): Promise<HarnessCredentials> {
    const v = await this.source.getJson(this.name(`harness/${harness}`));
    const out: HarnessCredentials = {};
    if (!isRecord(v)) return out;
    for (const f of HARNESS_FIELDS[harness]) {
      const val = v[f];
      if (typeof val === "string" && val.length > 0 && val !== PLACEHOLDER) out[f] = val;
    }
    return out;
  }

  /** A telemetry sink's JSON settings (`<prefix>/telemetry/<sink>`); undefined when the secret does not exist. */
  async telemetry(sink: string): Promise<Record<string, unknown> | undefined> {
    const name = this.name(`telemetry/${sink}`);
    const v = await this.source.getJson(name);
    if (v === undefined) return undefined;
    if (!isRecord(v)) throw notConfigured(`${name} must be a JSON object`);
    return v;
  }

  /** The one secret id a recipe's bundle may have. A claim or request that is not a recipe name is refused before any read. */
  workloadSecretId(recipe: string): string {
    try {
      return workloadSecretId(this.workloadPrefix, recipe);
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * The recipe's workload bundle as name → value (empty when the secret does
   * not exist), and the provider version that was read (null: not known).
   */
  async workloadEnv(recipe: string): Promise<{ env: Record<string, string>; versionId: string | null }> {
    const name = this.workloadSecretId(recipe);
    const got: { value: unknown; versionId?: string } | undefined = this.workloads.getVersionedJson
      ? await this.workloads.getVersionedJson(name)
      : await this.workloads.getJson(name).then((value) => (value === undefined ? undefined : { value }));
    if (got === undefined) return { env: {}, versionId: null };
    const v = got.value;
    if (!isRecord(v)) throw notConfigured(`${name} must be a JSON object of NAME → value`);
    const env: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) if (typeof val === "string") env[k] = val;
    return { env, versionId: got.versionId ?? null };
  }
}

/** PEM keys pasted through env files or JSON often arrive with literal "\n" sequences. */
export function normalizePem(key: string): string {
  return key.includes("\n") || !key.includes("\\n") ? key.trim() + "\n" : key.replace(/\\n/g, "\n").trim() + "\n";
}
