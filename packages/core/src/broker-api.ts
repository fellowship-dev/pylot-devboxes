import { z } from "zod";
import type { HarnessCredentials } from "./harness.js";
import { ENV_NAME_PATTERN, RECIPE_NAME_PATTERN, type HarnessId, type Recipe } from "./recipe.js";

/**
 * Broker wire contract. The broker is the only always-on component. It turns
 * a short-lived devbox session token into scoped access: GitHub tokens, the
 * recipe's secrets, presigned persistence URLs, and an LLM proxy that injects
 * provider credentials so they never enter a VM.
 * See docs/adr/0003-broker-trust-model.md.
 */

/**
 * What a session token may do. `full` is the runtime's token (credentials,
 * persistence, pull requests, telemetry, LLM proxy); it never leaves the
 * runtime's memory. `llm` is the harness's token: the LLM proxy routes only.
 */
export type SessionScope = "full" | "llm";

/** Claims inside a session token (HS256 JWT). Opaque to the VM. */
export interface SessionClaims {
  /** Devbox id. */
  sub: string;
  recipe: string;
  /** Repos ("owner/name") the token may mint GitHub credentials for. */
  repos: string[];
  harness: HarnessId;
  /**
   * Operator-authorized model access, signed at session creation. Only
   * "direct" may fetch raw model credentials (POST harness); a token without
   * the claim verifies as "proxy". Restore never carries it forward: each
   * session gets exactly what its own creation request authorized.
   */
  harnessAccess: "direct" | "proxy";
  /** Operator attests actual provider termination before successor transfer. */
  predecessorTerminated?: boolean;
  /** Secret names from the recipe the token may read. */
  secrets: string[];
  /** Devbox ids whose persisted state this token may read (itself plus restoreFrom). */
  restore: string[];
  scope: SessionScope;
  /**
   * What private capture the operator authorised for this session, signed at creation. The broker stores a
   * context bundle only when `context` is true and a debug bundle only when `debug` is true, only for the
   * listed `debugTools`, and only for an upload that arrives by `debugUntil` plus five minutes of clock grace, so a runtime that captures what it
   * should not still cannot persist it. Absent: neither.
   */
  capture?: SessionClaimsCapture;
  /** Seconds since epoch. */
  iat: number;
  exp: number;
}

/** Debug capture can be authorised for at most this long after session creation. */
export const CAPTURE_DEBUG_MAX_SECONDS = 24 * 3600;
/** A tool name a debug grant may list: an ordinary name, never a wildcard or a pattern. */
export const DEBUG_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,127}$/;
export const SessionClaimsCaptureSchema = z
  .object({
    context: z.boolean(),
    debug: z.boolean().optional(),
    debugUntil: z.number().int().positive().optional(),
    /** The tools whose input and output the operator authorised for debug capture; signed, so the broker enforces it. */
    debugTools: z.array(z.string().regex(DEBUG_TOOL_NAME)).min(1).max(32).optional(),
  })
  .strict();
export type SessionClaimsCapture = z.infer<typeof SessionClaimsCaptureSchema>;

export const BROKER_ROUTES = {
  /** Operator URL (AWS_IAM auth). */
  sessions: "/v1/sessions",
  /** Operator URL (AWS_IAM auth), GET: the broker's API level. Absent on brokers deployed before it existed (404). */
  version: "/v1/version",
  /** Operator URL (AWS_IAM auth), POST: metadata-only inventory of the workload bundles (WorkloadSecretListRequest). */
  workloadSecretsList: "/v1/workload-secrets/list",
  /** Operator URL (AWS_IAM auth), POST: one-way update of one key in one workload bundle (WorkloadSecretSetRequest). */
  workloadSecretsSet: "/v1/workload-secrets/set",
  /** Operator URL (AWS_IAM auth), POST {}: the registered recipe declaration snapshot (WorkloadDeclarationsResponse). Read-only. */
  workloadDeclarations: "/v1/workload-secrets/declarations",
  /** Operator URL (AWS_IAM auth), POST: replace the whole snapshot at an expected revision (WorkloadDeclarationsSyncRequest). */
  workloadDeclarationsSync: "/v1/workload-secrets/declarations/sync",
  /** Operator URL (AWS_IAM auth), POST: check a build's declaration and record the secrets its image will hold (WorkloadBuildRequest). */
  workloadSecretsBuild: "/v1/workload-secrets/builds",
  /** Devbox URL (bearer session token). */
  git: "/v1/credentials/git",
  env: "/v1/credentials/env",
  harness: "/v1/credentials/harness",
  persist: "/v1/persist",
  /** Open (or find) a pull request with the session's GitHub token; the VM never sees it. */
  pulls: "/v1/github/pulls",
  /** One TurnRecord per finished turn: fanned out to telemetry sinks and stored under usage/. */
  telemetryTurn: "/v1/telemetry/turn",
  telemetrySkills: "/v1/telemetry/skills",
  /** One private context bundle per turn (operator-enabled context capture): stored under context/, never sent to a sink. */
  telemetryContext: "/v1/telemetry/context",
  /** Targeted debug excerpts (tool input and output): stored under debug/, a separate grant from context. */
  telemetryDebug: "/v1/telemetry/debug",
  /** LLM proxy prefixes; the rest of the path is forwarded upstream. */
  llm: {
    anthropic: "/v1/llm/anthropic",
    openai: "/v1/llm/openai",
    chatgpt: "/v1/llm/chatgpt",
  },
} as const;

/**
 * Operator-route API level of this source tree. Bump it when the CLI starts
 * needing something an older broker lacks, and add a feature name for it; the
 * CLI then tells the operator to redeploy the stack instead of failing with a
 * generic rejection. Compatible changes do not bump it.
 */
export const BROKER_API_VERSION = 3;
/**
 * Capabilities this broker serves; the CLI checks the ones it needs by name
 * (REQUIRED_BROKER_FEATURES in the CLI). Answering GET /v1/version at all is
 * the version capability, so it has no name. Brokers deployed from 73446ac
 * also list an unused "version"; clients ignore names they do not require.
 */
export const BROKER_FEATURES = ["native-direct", "telemetry-context", "workload-secrets", "workload-secret-management", "workload-secret-declarations"] as const;
/**
 * The broker resolves recipe secrets only under its deployment's workload
 * secret prefix (API 2). A CLI needs it before it boots a devbox: an older
 * broker reads the legacy `<namespace>/recipes/` tree.
 */
export const WORKLOAD_SECRETS_FEATURE = "workload-secrets";
/** The broker serves the metadata-only workload secret list and the one-way key update (BROKER_ROUTES.workloadSecrets*). */
export const WORKLOAD_SECRET_MANAGEMENT_FEATURE = "workload-secret-management";
/**
 * API 3: the broker keeps the registered recipe declarations, grants sessions
 * and builds only for them, and records assignments, bake artifacts and
 * deliveries (BROKER_ROUTES.workloadDeclarations*, workloadSecretsBuild).
 */
export const WORKLOAD_SECRET_DECLARATIONS_FEATURE = "workload-secret-declarations";
/** Oldest CLI API level the broker accepts (`clientApi` on session creation). */
export const BROKER_MIN_CLIENT_API = 1;
/** Oldest CLI API level whose session may name secrets: older CLIs expect the legacy recipe tree, so they are told to upgrade. */
export const BROKER_MIN_SECRETS_CLIENT_API = 2;

/**
 * Workload secrets: the ordinary recipe bundles (`{"ENV_NAME": "value"}`).
 * Each deployment has one workload secret prefix, fixed at deploy time (the
 * infra stack's `workloadSecretPrefix`, default {@link defaultWorkloadSecretPrefix}).
 * It is its own setting, not a path under the resource namespace: any root of
 * at least two segments works (`team/apps/`), as long as a grant on
 * `<prefix>*` neither reaches nor sits inside the platform secrets of this or
 * any other installation (`<namespace>/<platform tree>/`): the second segment
 * is never a platform tree name, and a one-segment root (which would
 * encompass some installation's trees) is refused. No AWS lookup is needed. The broker takes it
 * from its own environment, never from a request, and the provider uses it
 * for `bake.secrets`; IAM grants recipe-secret reads on that prefix only.
 * A recipe's bundle is `<prefix><recipe>`.
 */
/** The infra stack's resource namespace grammar: one segment, never a path. */
export const STACK_NAMESPACE_PATTERN = /^[a-z][a-z0-9-]{1,29}$/;
/** `<namespace>/<tree>/` paths every installation keeps for itself, including the legacy recipe tree. */
export const PLATFORM_SECRET_TREES: readonly string[] = ["broker", "github-app", "github-token", "harness", "telemetry", "recipes"];
/** Two to four lowercase segments, each ending in "/": no ARNs, wildcards, empty, "." or ".." segments; at most 256 characters. */
export const WORKLOAD_SECRET_PREFIX_PATTERN = /^(?:[a-z0-9][a-z0-9-]{0,62}\/){2,4}$/;

export function defaultWorkloadSecretPrefix(namespace: string): string {
  return `${namespace}/workloads/recipes/`;
}

/** A deployment's workload secret prefix, at a trusted config boundary of the installation with resource namespace `namespace`. */
export const workloadSecretPrefixSchema = (namespace: string) =>
  z
    .string()
    .regex(WORKLOAD_SECRET_PREFIX_PATTERN, 'workload secret prefix must be two to four lowercase segments, each ending in "/" (no ARNs, wildcards, empty, . or .. segments; one segment could hold another installation\'s platform secrets)')
    // With two or more segments, overlapping any `<root>/<tree>/` means the second segment is that tree.
    .refine(
      (prefix) => !PLATFORM_SECRET_TREES.includes(prefix.split("/")[1]!),
      (prefix) => {
        const [root, tree] = prefix.split("/");
        const whose = root === namespace ? "this installation's" : `the installation ${root}'s`;
        return { message: `workload secret prefix "${prefix}" overlaps ${whose} platform secrets under ${root}/${tree}/ (reserved second segments: ${PLATFORM_SECRET_TREES.join(", ")})` };
      },
    );

/** The one secret id a recipe's workload bundle may have. Throws for a malformed prefix or anything but a recipe name. */
export function workloadSecretId(prefix: string, recipe: string): string {
  if (!WORKLOAD_SECRET_PREFIX_PATTERN.test(prefix)) throw new Error(`workload secret prefix "${prefix.slice(0, 80)}" is malformed`);
  if (!RECIPE_NAME_PATTERN.test(recipe)) throw new Error(`"${recipe.slice(0, 80)}" is not a recipe name`);
  return `${prefix}${recipe}`;
}

/**
 * Workload secret management (operator URL, IAM-authenticated): a
 * metadata-only inventory of the recipe bundles and a one-way update of one
 * key. No response carries a secret value. Values compare by fingerprint: a
 * full HMAC-SHA-256 under an installation-owned key, over a purpose label and
 * the exact UTF-8 value bytes (never the recipe or key name), so equal values
 * compare equal across bundles. Equality holds only within one comparison
 * domain (one fingerprint key); fingerprints from different domains are
 * incomparable, never "different".
 */
export const WORKLOAD_SECRET_KEY_MAX = 128;
/** A value's exact UTF-8 bytes, at most. */
export const WORKLOAD_SECRET_VALUE_MAX_BYTES = 32_768;
/** Secrets Manager's SecretString limit: a merged bundle must fit. */
export const WORKLOAD_BUNDLE_MAX_BYTES = 65_536;
/** A set body, at most (JSON escaping can grow a value sixfold). */
export const WORKLOAD_SECRET_SET_BODY_MAX_BYTES = 6 * WORKLOAD_SECRET_VALUE_MAX_BYTES + 4_096;
export const WORKLOAD_SECRET_LIST_BODY_MAX_BYTES = 4_096;
export const FINGERPRINT_ALGORITHM = "hmac-sha256";
/** Bucket prefix of the broker's workload secret metadata (catalog and operation records; never values). */
export const WORKLOAD_SECRET_METADATA_PREFIX = "workload-secrets/";
/** The installation's fingerprint key: `<namespace>/<this>`, under the platform's broker tree, so never inside a workload prefix. */
export const FINGERPRINT_KEY_SECRET = "broker/fingerprint-key";

/** A lowercase canonical UUID: the client's stable identity for one set operation, reused verbatim on every retry. */
export const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** True when `s` has an exact UTF-8 form: no lone UTF-16 surrogate, which would encode as U+FFFD and collide with a real one. */
export function isWellFormedText(s: string): boolean {
  return !LONE_SURROGATE.test(s);
}

/**
 * Exact UTF-8 bytes → value, for local file adapters: invalid UTF-8 is refused
 * (fatal) rather than replaced, and a leading byte-order mark is kept as part
 * of the value (ignoreBOM), never silently stripped.
 */
export function decodeWorkloadSecretValue(bytes: Uint8Array): string {
  if (bytes.byteLength > WORKLOAD_SECRET_VALUE_MAX_BYTES) throw new Error(`value is larger than ${WORKLOAD_SECRET_VALUE_MAX_BYTES} bytes`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

const iso = z.string().datetime();
const recipeName = z.string().regex(RECIPE_NAME_PATTERN, "recipe must be lowercase letters, digits and dashes");
/**
 * The one rule for which bundle keys the broker manages: requests, the catalog and list output. Any other
 * key text is never echoed (it can carry a value, e.g. `password=...`); list only counts it.
 */
export function isWorkloadSecretKey(key: string): boolean {
  return key.length <= WORKLOAD_SECRET_KEY_MAX && ENV_NAME_PATTERN.test(key);
}
const keyName = z.string().refine(isWorkloadSecretKey, `key must be an environment variable name of at most ${WORKLOAD_SECRET_KEY_MAX} characters`);
const operationId = z.string().regex(OPERATION_ID_PATTERN, "operationId must be a lowercase UUID");
const versionId = z.string().min(1).max(64);

export const WorkloadSecretFingerprintSchema = z
  .object({ algorithm: z.literal(FINGERPRINT_ALGORITHM), domain: z.string().regex(/^[0-9a-f]{16}$/), digest: z.string().regex(/^[0-9a-f]{64}$/) })
  .strict();
export type WorkloadSecretFingerprint = z.infer<typeof WorkloadSecretFingerprintSchema>;

/** "incomparable": different domains (fingerprint keys), so the digests say nothing about the values. */
export function compareFingerprints(a: WorkloadSecretFingerprint, b: WorkloadSecretFingerprint): "equal" | "different" | "incomparable" {
  if (a.algorithm !== b.algorithm || a.domain !== b.domain) return "incomparable";
  return a.digest === b.digest ? "equal" : "different";
}

/**
 * POST workloadSecretsList. No selector: every registered bundle. `key` alone:
 * that key in every registered bundle (all matches, no first-match winner).
 * `recipe` (with or without `key`): that bundle only, registered or not.
 * Missing matches give empty rows. Prefix, ARN, account and region are the
 * deployment's, never request input.
 */
export const WorkloadSecretListRequestSchema = z.object({ recipe: recipeName.optional(), key: keyName.optional() }).strict();
export type WorkloadSecretListRequest = z.infer<typeof WorkloadSecretListRequestSchema>;

/**
 * POST workloadSecretsSet: replace or add one key, keeping every other entry
 * of the bundle byte for byte. `value` is the exact text (the CLI reads it
 * from a bounded local file, see decodeWorkloadSecretValue). Retry an
 * ambiguous outcome with the same operationId; a new operationId is a new
 * write against whatever is current then.
 */
export const WorkloadSecretSetRequestSchema = z
  .object({
    recipe: recipeName,
    key: keyName,
    operationId,
    value: z
      .string()
      .refine(isWellFormedText, "value must be well-formed text (no lone UTF-16 surrogates)")
      .refine((v) => Buffer.byteLength(v, "utf8") <= WORKLOAD_SECRET_VALUE_MAX_BYTES, `value must be at most ${WORKLOAD_SECRET_VALUE_MAX_BYTES} UTF-8 bytes`),
  })
  .strict();
export type WorkloadSecretSetRequest = z.infer<typeof WorkloadSecretSetRequestSchema>;

export interface WorkloadSecretRow {
  recipe: string;
  key: string;
  secretId: string;
  /** Of the provider's current value; null when the stored value is not well-formed text and so has no exact bytes. */
  fingerprint: WorkloadSecretFingerprint | null;
  /** The provider version the fingerprint describes; null when the bundle has no readable current version. */
  versionId: string | null;
  /**
   * Per-key dates from accepted broker writes: the provider's creation time of the version that carried the write
   * (staged or created, which can precede its promotion), however late it was indexed. Null is unknown (no provider
   * date, the key predates the catalog, or it changed outside the broker).
   */
  createdAt: string | null;
  changedAt: string | null;
  /** When the broker first recorded the key; null when it is not recorded yet. */
  firstObservedAt: string | null;
  /** "stale": the catalog describes another value (changed outside the broker, or an update still pending). */
  index: "current" | "stale" | "unindexed";
  /**
   * "missing": declared or referenced, but not in the bundle (or no bundle);
   * "unreadable": the bundle is not a JSON object, or is scheduled for deletion.
   */
  stored: "present" | "missing" | "unreadable";
  /** In the registered declaration snapshot; "unknown" when none is registered. Registered intent, not proof of use. */
  declared: "declared" | "undeclared" | "unknown";
  visibility?: WorkloadSecretVisibility;
}

export interface WorkloadSecretBundle {
  recipe: string;
  secretId: string;
  /** In the broker's catalog (kept even when no recipe declares it any more; a synced declaration registers it). */
  registered: boolean;
  /** "invalid": not a JSON object, so no key can be read (or updated). */
  state: "present" | "invalid" | "absent" | "scheduled_for_deletion";
  /** Provider bundle metadata: these dates describe the whole bundle, not any one key. */
  versionId?: string;
  createdAt?: string;
  lastChangedAt?: string;
  /** Set operations not yet reconciled: retry them with the same operationId. */
  pendingOperations: { operationId: string; key: string; since: string }[];
  /**
   * Present bundles only, when anything was left out of the rows: entries whose key is not a workload secret key
   * (counted, never shown), keys whose value is not text, and keys that appear more than once (listed with the
   * value delivery uses, the last).
   */
  unlisted?: { invalidKeys: number; nonStringValues: number; duplicateKeys: number };
}

export interface WorkloadSecretListResponse {
  comparison: { algorithm: typeof FINGERPRINT_ALGORITHM; domain: string };
  /**
   * bundles: "registered" is every bundle the broker knows (catalog,
   * declarations, assignments, artifacts); "requested" the one named. Never
   * account-wide: out-of-band bundles stay unknown. A record that cannot be
   * read makes its source "incomplete", never empty. Usage is not the
   * broker's to decide: it cannot see devboxes or images.
   */
  coverage: { bundles: "registered" | "requested"; declarations: "registered" | "none"; assignments: WorkloadSecretRecordCoverage; artifacts: WorkloadSecretRecordCoverage; deliveries: WorkloadSecretRecordCoverage };
  /** The registered snapshot's provenance (revision 0: none). */
  declarations: Omit<WorkloadDeclarationsResponse, "recipes">;
  bundles: WorkloadSecretBundle[];
  rows: WorkloadSecretRow[];
  /** Records of the listed recipes, in full: original names and versions, whatever is declared now. */
  assignments: WorkloadSecretAssignment[];
  artifacts: WorkloadSecretArtifact[];
  deliveries: WorkloadSecretDelivery[];
}
export type WorkloadSecretRecordCoverage = "complete" | "incomplete";

/**
 * - committed: the value was accepted at `versionId` and indexed. A replay of a settled operation proves only that it
 *   was committed: a later write may have replaced that version since (list reports what is current).
 * - superseded: it was committed at `versionId`, and a later write had already replaced that version when it settled.
 * - index_pending: accepted by the provider (it may since be superseded), catalog not updated yet; retry the same operationId to reconcile.
 * - unconfirmed: the outcome cannot be proven from provider or catalog state; nothing is assumed either way.
 * HTTP 409 (code workload_secret_conflict) only when the refusal is provable: the bundle had moved off the base before
 * any promotion of this operation was sent, or a create was refused and no version of this operation exists.
 */
export type WorkloadSecretSetState = "committed" | "superseded" | "index_pending" | "unconfirmed";
export interface WorkloadSecretSetResponse {
  state: WorkloadSecretSetState;
  operationId: string;
  recipe: string;
  key: string;
  secretId: string;
  versionId?: string;
  /** This operation created the bundle. */
  created?: boolean;
  /** False only when the key held the same bytes at the base version; true when it was absent, differed, or had no exact bytes to compare. */
  changed?: boolean;
  fingerprint: WorkloadSecretFingerprint;
  detail?: string;
}

/** Broker-private catalog (bucket metadata): bundle registration, per-key dates and fingerprints, pending operations. Never values. */
export const WorkloadSecretCatalogSchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.catalog.v1"),
    bundles: z.record(
      recipeName,
      z
        .object({
          registeredAt: iso,
          versionId: versionId.optional(),
          /** Bumped by every index write of this bundle (absent: never indexed). */
          revision: z.number().int().nonnegative().optional(),
          /** Written by earlier builds; never used to order versions. */
          versionCreatedAt: iso.optional(),
          pending: z.array(z.object({ operationId, key: keyName, since: iso }).strict()),
          keys: z.record(
            keyName,
            z
              .object({ fingerprint: WorkloadSecretFingerprintSchema, firstObservedAt: iso, createdAt: iso.nullable(), changedAt: iso.nullable(), lastOperationId: operationId.optional() })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict();
export type WorkloadSecretCatalog = z.infer<typeof WorkloadSecretCatalogSchema>;

/** Broker-private record of one set operation: identity, base version and fingerprints only. Never the value. */
export const WorkloadSecretOperationSchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.operation.v1"),
    operationId,
    recipe: recipeName,
    key: keyName,
    fingerprint: WorkloadSecretFingerprintSchema,
    /** The key was in the base version. */
    keyExisted: z.boolean(),
    /** The key's fingerprint at the base version; null when it was absent or not well-formed text. */
    previousFingerprint: WorkloadSecretFingerprintSchema.nullable(),
    /**
     * HMAC of the exact bundle text this operation writes (every field, not only its key). A provider version with
     * this operation's id is the operation's own only when its text matches: an id can name a version written
     * outside the broker.
     */
    candidateFingerprint: WorkloadSecretFingerprintSchema,
    /**
     * The bundle's catalog revision, read before this record was written and so before any provider write of this
     * operation: whatever the catalog had indexed by then was promoted before this operation's version.
     */
    observedCatalogRevision: z.number().int().nonnegative(),
    /** The AWSCURRENT version the update was built on; null for a create. */
    baseVersionId: versionId.nullable(),
    createdAt: iso,
    state: z.enum(["pending", "committed", "rejected"]),
    /** Set (conditionally on the record's ETag) before any request that can make this version current (create or promotion) is sent: a refusal is provable only while it is absent. */
    promotionSentAt: iso.optional(),
    /**
     * A later operation built on this one's version and committed: set (conditionally) before that one settles or
     * indexes, so this one never re-indexes an older version, whatever a provider read shows.
     */
    supersededBy: operationId.optional(),
    settledAt: iso.optional(),
  })
  .strict();
export type WorkloadSecretOperation = z.infer<typeof WorkloadSecretOperationSchema>;

/**
 * Recipe declarations: the nonsecret credential intent of each recipe (secret
 * names, visibility, whether a bake copies them into the image), never env
 * values or file contents. The operator publishes the whole configured
 * recipes directory as one revisioned snapshot (`pylot devbox recipe sync`);
 * sessions and builds are granted only for a recipe whose declaration matches
 * it. It is registered intent, not proof of what any machine's files say.
 */
export const WorkloadSecretVisibilitySchema = z.enum(["env", "proxy"]);
export type WorkloadSecretVisibility = z.infer<typeof WorkloadSecretVisibilitySchema>;
/** A recipe secret list's limit (a session grants at most this many names). */
export const WORKLOAD_DECLARATION_SECRETS_MAX = 100;
export const WORKLOAD_DECLARATIONS_MAX_RECIPES = 500;
export const WORKLOAD_DECLARATIONS_BODY_MAX_BYTES = 1_048_576;
export const WORKLOAD_SECRET_BUILD_BODY_MAX_BYTES = 16_384;

export const WorkloadDeclarationSchema = z
  .object({
    secrets: z.record(keyName, WorkloadSecretVisibilitySchema).refine((s) => Object.keys(s).length <= WORKLOAD_DECLARATION_SECRETS_MAX, `at most ${WORKLOAD_DECLARATION_SECRETS_MAX} secrets`),
    /** source: bake with bake.secrets: the env secrets are copied into the image snapshot. */
    bakeSecrets: z.boolean(),
  })
  .strict();
export type WorkloadDeclaration = z.infer<typeof WorkloadDeclarationSchema>;

/** A recipe's declaration, from the parsed recipe (secret names and visibility only). */
export function workloadDeclaration(recipe: Pick<Recipe, "secrets" | "source" | "bake">): WorkloadDeclaration {
  const secrets = Object.fromEntries(Object.entries(recipe.secrets).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, v === "env" ? ("env" as const) : ("proxy" as const)]));
  return { secrets, bakeSecrets: recipe.source === "bake" && recipe.bake.secrets };
}

export function sameDeclaration(a: WorkloadDeclaration, b: WorkloadDeclaration): boolean {
  const keys = Object.keys(a.secrets);
  return a.bakeSecrets === b.bakeSecrets && keys.length === Object.keys(b.secrets).length && keys.every((k) => a.secrets[k] === b.secrets[k]);
}

/** The names a bake copies into the image: env secrets only (a proxied one never reaches a script), and only with bakeSecrets. */
export function bakedSecretNames(d: WorkloadDeclaration): string[] {
  return d.bakeSecrets ? Object.keys(d.secrets).filter((k) => d.secrets[k] === "env").sort() : [];
}

const declarationMap = z
  .record(recipeName, WorkloadDeclarationSchema)
  .refine((r) => Object.keys(r).length <= WORKLOAD_DECLARATIONS_MAX_RECIPES, `at most ${WORKLOAD_DECLARATIONS_MAX_RECIPES} recipes`);

/** POST workloadDeclarations takes an empty body. */
export const WorkloadDeclarationsRequestSchema = z.object({}).strict();
/** POST workloadDeclarations: the registered snapshot. Revision 0: none is registered. */
export interface WorkloadDeclarationsResponse {
  revision: number;
  publishedAt?: string;
  /** The IAM caller that published it, as the broker observed it. */
  publishedBy?: string;
  /** The publishing CLI's release, as it reported itself. */
  clientVersion?: string;
  recipes: Record<string, WorkloadDeclaration>;
}

/**
 * POST workloadDeclarationsSync: the complete snapshot (every recipe,
 * including dormant ones), replacing the registered one only while it is
 * still at `expectedRevision` (0: none yet); otherwise HTTP 409
 * declarations_conflict and nothing changes. A recipe left out is removed
 * from the declarations; no secret is ever deleted.
 */
export const WorkloadDeclarationsSyncRequestSchema = z
  .object({ expectedRevision: z.number().int().min(0), recipes: declarationMap, clientVersion: z.string().max(40).optional() })
  .strict();
export type WorkloadDeclarationsSyncRequest = z.infer<typeof WorkloadDeclarationsSyncRequestSchema>;

export interface WorkloadSecretRef {
  recipe: string;
  key: string;
}
export interface WorkloadDeclarationsSyncResponse {
  revision: number;
  previousRevision: number;
  /** The snapshot equalled the registered one: no new revision. */
  unchanged: boolean;
  added: WorkloadSecretRef[];
  removed: WorkloadSecretRef[];
  recipesAdded: string[];
  recipesRemoved: string[];
  /** Recipes in both whose declaration changed (names, visibility or bakeSecrets). */
  recipesChanged: string[];
}

/** Broker-private snapshot (bucket metadata). */
export const WorkloadDeclarationsSnapshotSchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.declarations.v1"),
    revision: z.number().int().min(1),
    publishedAt: iso,
    publishedBy: z.string().max(2048).optional(),
    clientVersion: z.string().max(40).optional(),
    recipes: declarationMap,
  })
  .strict();
export type WorkloadDeclarationsSnapshot = z.infer<typeof WorkloadDeclarationsSnapshotSchema>;

/** A provider region name as the CLI's configuration names it (e.g. us-east-1): a label, never a path, ARN or account. */
const regionName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "targetRegion must be a region name");

/**
 * POST workloadSecretsBuild, before every image build: the broker checks the
 * declaration against the registered one (409 declaration_stale otherwise).
 * When the image will hold recipe secrets it records the artifact, pinned to
 * the bundle's current version, which the bake then reads exactly; with no
 * current version it refuses (409 workload_bundle_missing), so nothing is
 * baked unpinned. `targetRegion` is the provider region the image is built
 * in, required then: an artifact counts as removed only from that region's
 * complete build listing. `artifactId` is the build's own id, reused
 * verbatim on a retry.
 */
export const WorkloadBuildRequestSchema = z.object({ recipe: recipeName, declaration: WorkloadDeclarationSchema, artifactId: operationId, targetRegion: regionName.optional() }).strict();
export type WorkloadBuildRequest = z.infer<typeof WorkloadBuildRequestSchema>;
export interface WorkloadBuildResponse {
  declarationRevision: number;
  secrets: { kind: "none" } | { kind: "baked"; artifactId: string; names: string[]; versionId: string };
}

/**
 * One session's grant, recorded by the broker before it signs the tokens,
 * under its identity (devbox and issue time). The devbox broker delivers
 * workload names only for a token whose record matches its claims, so a
 * token minted before grants were recorded delivers none (403
 * grant_unrecorded). Immutable: a later declaration never rewrites it. `checkedVersionId` is
 * the version the names were checked against, not proof of any delivery.
 */
export const WorkloadSecretAssignmentSchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.assignment.v1"),
    devboxId: z.string().min(1).max(128),
    recipe: recipeName,
    names: z.array(keyName).max(WORKLOAD_DECLARATION_SECRETS_MAX),
    authorizedAt: iso,
    /** The signed authorization delivers credentials until then, whatever the VM's state. */
    expiresAt: iso,
    declarationRevision: z.number().int().min(1),
    checkedVersionId: versionId.nullable(),
    restoreFrom: z.string().min(1).max(128).optional(),
  })
  .strict();
export type WorkloadSecretAssignment = z.infer<typeof WorkloadSecretAssignmentSchema>;

/** A build whose image holds recipe secret values: which names, from exactly which version. */
export const WorkloadSecretArtifactSchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.artifact.v1"),
    artifactId: operationId,
    recipe: recipeName,
    names: z.array(keyName).min(1).max(WORKLOAD_DECLARATION_SECRETS_MAX),
    /** The version the bake reads (null only on records from before builds were refused without one). */
    versionId: versionId.nullable(),
    /** The provider region the image is built in, as the CLI reported it. Absent on older records: where its image is is unknown. */
    targetRegion: regionName.optional(),
    declarationRevision: z.number().int().min(1),
    recordedAt: iso,
  })
  .strict();
export type WorkloadSecretArtifact = z.infer<typeof WorkloadSecretArtifactSchema>;

/**
 * Credential deliveries of these names at this version to one devbox, never
 * the values: the first and the last one observed, and how many. A delivery
 * whose record write failed is logged by the broker and not counted, so
 * `lastDeliveredAt` and `deliveries` are lower bounds, never a claim of
 * no later delivery. Only a delivery advances them; a management read never does.
 */
export const WorkloadSecretDeliverySchema = z
  .object({
    schema: z.literal("pylot.workload-secrets.delivery.v2"),
    devboxId: z.string().min(1).max(128),
    recipe: recipeName,
    names: z.array(keyName).max(WORKLOAD_DECLARATION_SECRETS_MAX),
    /** null: the provider did not say which version it served. */
    versionId: versionId.nullable(),
    firstDeliveredAt: iso,
    lastDeliveredAt: iso,
    deliveries: z.number().int().min(1),
  })
  .strict();
export type WorkloadSecretDelivery = z.infer<typeof WorkloadSecretDeliverySchema>;

/** GET version (operator URL, IAM-authenticated). */
export interface BrokerVersionResponse {
  apiVersion: number;
  features: string[];
  minClientApi: number;
}

export interface CreateSessionRequest {
  devboxId: string;
  recipe: string;
  repos: string[];
  harness: HarnessId;
  /** Omitted means proxy-only. The first-release broker accepts only "direct". */
  harnessAccess?: "direct" | "proxy";
  /** Operator attests actual provider termination before successor transfer. */
  predecessorTerminated?: boolean;
  /** Names in the recipe's workload bundle (`<workload secret prefix><recipe>`, resolved by the broker). */
  secrets: string[];
  /** The recipe's declaration (API 3): it must match the registered one. Older CLIs omit it; their names must still match. */
  declaration?: WorkloadDeclaration;
  restoreFrom?: string;
  ttlSeconds: number;
  /** Private capture the operator authorised for this session (see SessionClaims.capture). Older brokers ignore it. */
  capture?: SessionClaimsCapture;
  /** The CLI's BROKER_API_VERSION, so a broker can explain a skew. Older CLIs omit it; brokers ignore unknown fields. */
  clientApi?: number;
  /** The CLI's release, for the broker's log and rejection messages only. */
  clientVersion?: string;
}
export interface CreateSessionResponse {
  /** scope "full": for the runtime only. */
  sessionToken: string;
  /** scope "llm": same claims and expiry, accepted only on the LLM proxy routes. Handed to the harness. */
  llmToken: string;
  expiresAt: string;
}

/**
 * POST git: one token per repo owner (a GitHub App installation token, or the
 * operator's fine-grained PAT). Only the runtime's credential proxy calls it.
 */
export interface GitCredentialRequest {
  /** "owner/name"; must be in the session's repos. */
  repo: string;
}
export interface GitCredentialResponse {
  username: "x-access-token";
  token: string;
  expiresAt: string;
  /** Repos this token is scoped to. */
  repos: string[];
}

export interface EnvCredentialResponse {
  env: Record<string, string>;
}

/**
 * POST harness, signed direct mode only. Native Codex bootstrap consumes a
 * dedicated renewable seed once; successor transfer returns stream identity only.
 */
export type HarnessCredentialResponse = HarnessCredentials & { expiresAt?: string };

/** POST persist: presigned URL for this devbox's (or a restorable devbox's) state. */
export interface PersistUrlRequest {
  op: "put" | "get";
  object: "session" | "state" | "auth";
  /** Defaults to the session's own devbox id. */
  devboxId?: string;
}
export interface PersistUrlResponse {
  url: string;
  expiresAt: string;
}

/**
 * POST pulls: open a pull request from `head` into `base` (default: the
 * repo's default branch). If an open PR for `head` already exists, that PR
 * is returned with `existing: true`.
 */
export interface PullRequestRequest {
  /** "owner/name"; must be in the session's repos. */
  repo: string;
  /** Branch name in the same repo (no "refs/", no ".."). */
  head: string;
  base?: string;
  title: string;
  body?: string;
  draft?: boolean;
}
export interface PullRequestResponse {
  number: number;
  url: string;
  existing?: boolean;
}
