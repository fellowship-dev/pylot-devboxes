import { randomUUID } from "node:crypto";
import {
  isWorkloadSecretKey,
  OPERATION_ID_PATTERN,
  WORKLOAD_SECRET_MANAGEMENT_FEATURE,
  WORKLOAD_SECRET_PREFIX_PATTERN,
  WorkloadSecretFingerprintSchema,
  workloadDeclaration,
  type BuildRef,
  type DevboxInfo,
  type DevboxProvider,
  type ImageBuildSpec,
  type Recipe,
  type WorkloadDeclarationsSyncResponse,
  type WorkloadSecretArtifact,
  type WorkloadSecretAssignment,
  type WorkloadSecretDelivery,
  type WorkloadSecretListRequest,
  type WorkloadSecretListResponse,
  type WorkloadSecretRow,
  type WorkloadSecretSetRequest,
  type WorkloadSecretSetResponse,
  type WorkloadSecretSetState,
} from "@pylot-devboxes/core";
import { BrokerError, IAM_DENIED_HINT, type BrokerClient } from "../broker-client.js";
import { checkBrokerVersion } from "../broker-version.js";
import type { RecipeStore } from "../recipes.js";
import { UserError } from "./context.js";

/**
 * Workload secret declarations and usage. The broker holds the evidence it
 * can observe: the registered declarations, each session's assignment, each
 * secret-bearing build's artifact, and deliveries. Only the operator's
 * provider can see devboxes and images, so the usage verdict is computed
 * here, once, from both: in use, orphan (no reference anywhere, with every
 * source complete), or unknown.
 */

/**
 * Publish the configured recipes directory as the complete declaration
 * snapshot, at the revision just read. The directory is read in full first:
 * nothing is published from a partial read.
 */
export async function syncRecipes(broker: BrokerClient, recipes: RecipeStore, opts: { clientVersion?: string }): Promise<WorkloadDeclarationsSyncResponse> {
  const all = await recipes.snapshot();
  await checkBrokerVersion(broker, (m) => new UserError(m));
  const { revision } = await broker.declarations();
  return broker.syncDeclarations({ expectedRevision: revision, recipes: Object.fromEntries(all.map((r) => [r.name, workloadDeclaration(r)])), ...(opts.clientVersion ? { clientVersion: opts.clientVersion } : {}) });
}

/**
 * Before an image build: the broker refuses a declaration it has not
 * registered, and records the artifact when the image will hold recipe
 * secrets. The result goes into ImageBuildSpec; undefined: nothing baked.
 */
export async function prepareBuild(broker: BrokerClient, recipe: Recipe, target: { region?: string }): Promise<ImageBuildSpec["bakeSecrets"]> {
  await checkBrokerVersion(broker, (m) => new UserError(m));
  // The provider region the image is built in: its artifact counts as removed only from that region's listing.
  const r = await broker.prepareBuild({ recipe: recipe.name, declaration: workloadDeclaration(recipe), artifactId: randomUUID(), ...(target.region ? { targetRegion: target.region } : {}) });
  return r.secrets.kind === "baked" ? { artifactId: r.secrets.artifactId, versionId: r.secrets.versionId } : undefined;
}

/** A region whose devboxes and builds the inventory reads (every region served by the same broker). */
export interface InventoryRegion {
  name: string;
  /** The provider's actual region (the one builds report as their targetRegion); absent when it has none. */
  region?: string;
  provider: () => Promise<DevboxProvider>;
}

export interface RuntimeCoverage {
  region: string;
  devboxes: "complete" | "unavailable";
  builds: "complete" | "unavailable";
  error?: string;
}

/**
 * A session's assignment and what owns it now. authorized: the signed
 * authorization is unexpired, so it can still deliver; live or suspended: the
 * devbox is not terminated; ended: expired and terminated (or gone), with its
 * restore state not ruled out; unknown: the devbox inventory is incomplete.
 */
export interface SecretAssignmentRef extends WorkloadSecretAssignment {
  owner: "authorized" | "live" | "suspended" | "ended" | "unknown";
  /** Deliveries to this devbox that included the row's key. */
  deliveries: WorkloadSecretDelivery[];
}

/** A secret-bearing build's artifact and whether any of its images remains. */
export interface SecretArtifactRef extends WorkloadSecretArtifact {
  retention: "retained" | "removed" | "unknown";
  buildIds: string[];
}

export interface SecretUsageRow extends WorkloadSecretRow {
  usage: "in_use" | "orphan" | "unknown";
  /** Why the verdict cannot be zero: each missing or ambiguous source. */
  gaps: string[];
  assignments: SecretAssignmentRef[];
  artifacts: SecretArtifactRef[];
}

export interface SecretInventory extends Omit<WorkloadSecretListResponse, "rows" | "coverage" | "assignments" | "artifacts"> {
  coverage: WorkloadSecretListResponse["coverage"] & { runtime: RuntimeCoverage[] };
  rows: SecretUsageRow[];
  /** Every record of the listed recipes, with its owner or retention (a row carries the ones naming its key). */
  assignments: SecretAssignmentRef[];
  artifacts: SecretArtifactRef[];
}

const OWNING = new Set<SecretAssignmentRef["owner"]>(["authorized", "live", "suspended"]);

interface RegionInventory {
  coverage: RuntimeCoverage;
  devboxes?: DevboxInfo[];
  builds?: BuildRef[];
}

async function readRegion(r: InventoryRegion): Promise<RegionInventory> {
  let provider: DevboxProvider;
  try {
    provider = await r.provider();
  } catch (err) {
    return { coverage: { region: r.name, devboxes: "unavailable", builds: "unavailable", error: (err as Error).message } };
  }
  const [devboxes, builds] = await Promise.allSettled([provider.list(), provider.listBuilds()]);
  const errors = [devboxes, builds].flatMap((s) => (s.status === "rejected" ? [(s.reason as Error)?.message ?? String(s.reason)] : []));
  return {
    coverage: { region: r.name, devboxes: devboxes.status === "fulfilled" ? "complete" : "unavailable", builds: builds.status === "fulfilled" ? "complete" : "unavailable", ...(errors.length ? { error: errors.join("; ") } : {}) },
    ...(devboxes.status === "fulfilled" ? { devboxes: devboxes.value } : {}),
    ...(builds.status === "fulfilled" ? { builds: builds.value } : {}),
  };
}

/** The metadata-only inventory with a usage verdict per row. Read-only: nothing is written anywhere. */
export async function secretInventory(ctx: { broker: BrokerClient; regions: InventoryRegion[]; now: () => Date }, req: WorkloadSecretListRequest): Promise<SecretInventory> {
  await checkBrokerVersion(ctx.broker, (m) => new UserError(m), [WORKLOAD_SECRET_MANAGEMENT_FEATURE]);
  const [list, regions] = await Promise.all([ctx.broker.listWorkloadSecrets(req), Promise.all(ctx.regions.map(readRegion))]);
  const now = ctx.now().getTime();
  const devboxesComplete = regions.every((r) => r.devboxes);
  const devboxes = regions.flatMap((r) => r.devboxes ?? []);
  const builds = regions.flatMap((r) => r.builds ?? []);
  const byId = new Map(devboxes.map((d) => [d.devboxId, d]));

  // Gaps that leave any row's usage open.
  const global: string[] = [];
  if (list.coverage.declarations === "none") global.push("no recipe declarations are registered (pylot devbox recipe sync)");
  for (const source of ["assignments", "artifacts", "deliveries"] as const) if (list.coverage[source] === "incomplete") global.push(`some ${source.slice(0, -1)} records could not be read`);
  for (const r of regions) {
    if (!r.devboxes) global.push(`devboxes in region ${r.coverage.region} could not be listed${r.coverage.error ? ` (${r.coverage.error})` : ""}`);
    if (!r.builds) global.push(`builds in region ${r.coverage.region} could not be listed${r.coverage.error ? ` (${r.coverage.error})` : ""}`);
  }

  const owner = (a: WorkloadSecretAssignment): SecretAssignmentRef["owner"] => {
    if (Date.parse(a.expiresAt) > now) return "authorized";
    const d = byId.get(a.devboxId);
    if (d && d.state !== "terminated") return d.state === "suspended" || d.state === "suspending" ? "suspended" : "live";
    return d || devboxesComplete ? "ended" : "unknown";
  };
  const assignments: SecretAssignmentRef[] = list.assignments.map((a) => ({ ...a, owner: owner(a), deliveries: list.deliveries.filter((d) => d.devboxId === a.devboxId) }));
  // Only a positive removed marker proves removal, and only from a complete listing of the region the image is built
  // in. Absence proves nothing: a prepared build may not be listed yet, and a provider drops deleted images and versions,
  // so a missing image may as well be still building as long gone.
  const unknownWhy = new Map<string, string>();
  const artifacts: SecretArtifactRef[] = list.artifacts.map((a) => {
    const matching = builds.filter((b) => b.secrets?.kind === "baked" && b.secrets.artifactId === a.artifactId);
    const ref = { ...a, buildIds: matching.map((b) => b.buildId) };
    if (matching.some((b) => !b.removed)) return { ...ref, retention: "retained" };
    const home = regions.filter((_, i) => a.targetRegion !== undefined && ctx.regions[i]!.region === a.targetRegion);
    const why = !a.targetRegion
      ? `artifact ${a.artifactId} does not record the region its image was built in`
      : !home.length
        ? `artifact ${a.artifactId} was built in region ${a.targetRegion}, which is not configured here`
        : home.some((r) => !r.builds)
          ? `artifact ${a.artifactId}: builds in its region ${a.targetRegion} could not be listed`
          : !matching.length
            ? `artifact ${a.artifactId}: no build of it is listed in its region ${a.targetRegion} (it may still be building, or be gone)`
            : undefined;
    if (!why) return { ...ref, retention: "removed" };
    unknownWhy.set(a.artifactId, why);
    return { ...ref, retention: "unknown" };
  });

  // Per recipe: devboxes and images whose secrets are not on record.
  const recorded = new Set(list.assignments.map((a) => a.devboxId));
  const artifactIds = new Set(list.artifacts.map((a) => a.artifactId));
  const recipeGaps = (recipe: string): string[] => [
    ...devboxes.filter((d) => d.recipe === recipe && !recorded.has(d.devboxId)).map((d) => `devbox ${d.devboxId} has no recorded assignment, so any ${recipe} key may have reached it`),
    ...builds
      .filter((b) => b.recipe === recipe && !b.removed)
      .flatMap((b) =>
        !b.secrets
          ? [`build ${b.buildId} does not record whether its image holds recipe secrets`]
          : b.secrets.kind === "baked" && !artifactIds.has(b.secrets.artifactId)
            ? [`build ${b.buildId} holds recipe secrets under artifact ${b.secrets.artifactId}, which has no record`]
            : [],
      ),
  ];

  const rows = list.rows.map((row): SecretUsageRow => {
    const mine = assignments
      .filter((a) => a.recipe === row.recipe && a.names.includes(row.key))
      .map((a) => ({ ...a, deliveries: list.deliveries.filter((d) => d.devboxId === a.devboxId && d.names.includes(row.key)) }));
    const baked = artifacts.filter((a) => a.recipe === row.recipe && a.names.includes(row.key));
    const gaps = [
      ...global,
      ...mine.filter((a) => a.owner === "ended").map((a) => `devbox ${a.devboxId}'s session ended; its retained restore state is not ruled out`),
      ...mine.filter((a) => a.owner === "unknown").map((a) => `devbox ${a.devboxId}'s state is unknown`),
      ...baked.filter((a) => a.retention === "unknown").map((a) => unknownWhy.get(a.artifactId)!),
      ...recipeGaps(row.recipe),
    ];
    const inUse = row.declared === "declared" || mine.some((a) => OWNING.has(a.owner)) || baked.some((a) => a.retention === "retained");
    return { ...row, usage: inUse ? "in_use" : gaps.length ? "unknown" : "orphan", gaps, assignments: mine, artifacts: baked };
  });

  return { ...list, coverage: { ...list.coverage, runtime: regions.map((r) => r.coverage) }, rows, assignments, artifacts };
}

/**
 * A set whose outcome this client cannot know: the request may have reached
 * the broker (a lost reply, a server error, a busy catalog). Only a retry
 * with the same operationId settles it; a new id would be another write.
 * The message names the operation, never the request or the transport's text.
 */
export class SecretSetUnsettled extends UserError {
  constructor(
    readonly operationId: string,
    readonly recipe: string,
    readonly key: string,
    readonly reason: string,
  ) {
    super(`the outcome of operation ${operationId} (${recipe}/${key}) is not confirmed: ${reason}. Nothing is assumed either way; retry with the same operation id to settle it`);
    this.name = "SecretSetUnsettled";
  }
}

/** A definite refusal of a set: nothing was written. Its message is one of SET_REFUSALS, never the broker's text. */
export class SecretSetRefused extends UserError {
  constructor(
    readonly status: number,
    /** The broker's code when it is one this route knows; otherwise undefined. */
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "SecretSetRefused";
  }
}

/**
 * The set route's refusals, in fixed words. A reply's own text, code or a
 * transport error's name or message is never shown: any of them can quote
 * the request, which carries the value. A code outside this table is unknown.
 */
const SET_REFUSALS: Record<string, string> = {
  workload_secret_conflict: "the bundle changed since this operation read it, or cannot be updated as it is (a duplicate key, scheduled for deletion); nothing was overwritten. Check it with pylot secrets list, then run the set again as a new operation",
  operation_id_reused: "this operation id belongs to a different update (another key, recipe or value); nothing was written. Retry with the same file, or omit --operation-id for a new write",
  workload_bundle_invalid: "the bundle is not a JSON object, so no key in it can be updated; nothing was written",
  bundle_too_large: "the updated bundle would exceed the Secrets Manager size limit; nothing was written",
  bad_request: "the broker refused the request as invalid; nothing was written",
  unauthorized: "the broker refused this caller; nothing was written",
  forbidden: "the broker refused this caller; nothing was written",
  not_found: "the broker does not serve workload secret updates; nothing was written. Redeploy the stack from the release that matches this CLI",
  method_not_allowed: "the broker does not accept this request; nothing was written",
};
/** Outcomes the broker may have reached before failing, by code. */
const SET_UNSETTLED: Record<string, string> = {
  catalog_contended: "the inventory was busy",
  operation_contended: "another attempt of this operation was in progress",
  not_configured: "the broker is not configured for workload secret management",
  internal: "the broker failed internally",
};
/** Transport failures by Node/undici error code; anything else is "in transit". */
export const TRANSPORT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

const known = (table: Record<string, string>, code: string | undefined) => (code !== undefined && Object.hasOwn(table, code) ? code : undefined);

/** Why an outcome is unknown, from fixed words only. */
function unsettledReason(err: unknown): string {
  if (err instanceof BrokerError) {
    const code = known(SET_UNSETTLED, err.code);
    return `${code ? SET_UNSETTLED[code] : "the broker did not answer with a result"} (HTTP ${Number.isInteger(err.status) ? err.status : "error"}${code ? ` ${code}` : ""})`;
  }
  const cause = (err as { cause?: { code?: unknown } } | undefined)?.cause?.code;
  return `the request failed in transit${typeof cause === "string" && TRANSPORT_CODES.has(cause) ? ` (${cause})` : ""}`;
}

/** A definite refusal (4xx), in fixed words. */
function refusal(err: BrokerError): SecretSetRefused {
  const code = known(SET_REFUSALS, err.code);
  // A 403 the broker did not send itself is the Function URL's IAM check.
  const text = code ? SET_REFUSALS[code]! : err.status === 403 ? `the operator URL refused this AWS identity; nothing was written. ${IAM_DENIED_HINT}` : "the broker refused the update; nothing was written";
  return new SecretSetRefused(err.status, code, `refused: ${text} (HTTP ${err.status}${code ? ` ${code}` : ""})`);
}

/** The detail each unsettled state carries, in fixed words; a settled result carries none. The reply's own detail is never kept. */
const SET_DETAIL: Record<WorkloadSecretSetState, string | undefined> = {
  committed: undefined,
  superseded: undefined,
  index_pending: "the provider accepted the value; the inventory has not recorded it yet. Retry the same operation id to reconcile it",
  unconfirmed: "the outcome cannot be proven from provider or inventory state. Retry the same operation id, or check the current value before writing again",
};

/**
 * A 2xx reply as the set result it must be, field by field: the state, this
 * request's operation, recipe and key, a secret id under a workload prefix
 * for that recipe, a fingerprint, the optional version (the operation id) and flags. Any
 * other field is dropped, and detail is SET_DETAIL's. Undefined: not a set
 * result for this request.
 */
function setResult(req: WorkloadSecretSetRequest, reply: unknown): WorkloadSecretSetResponse | undefined {
  if (typeof reply !== "object" || reply === null || Array.isArray(reply)) return undefined;
  const r = reply as Record<string, unknown>;
  const state = typeof r.state === "string" && Object.hasOwn(SET_DETAIL, r.state) ? (r.state as WorkloadSecretSetState) : undefined;
  const fingerprint = WorkloadSecretFingerprintSchema.safeParse(r.fingerprint);
  const secretId = typeof r.secretId === "string" && r.secretId.endsWith(req.recipe) && WORKLOAD_SECRET_PREFIX_PATTERN.test(r.secretId.slice(0, -req.recipe.length)) ? r.secretId : undefined;
  if (!state || !fingerprint.success || !secretId || r.operationId !== req.operationId || !OPERATION_ID_PATTERN.test(req.operationId) || r.recipe !== req.recipe || r.key !== req.key || !isWorkloadSecretKey(req.key)) return undefined;
  // The broker writes each operation's version under the operation id itself: any other version is not this result.
  if (r.versionId !== undefined && r.versionId !== req.operationId) return undefined;
  for (const flag of ["created", "changed"] as const) if (r[flag] !== undefined && typeof r[flag] !== "boolean") return undefined;
  const detail = SET_DETAIL[state];
  return {
    state,
    operationId: req.operationId,
    recipe: req.recipe,
    key: req.key,
    secretId,
    ...(typeof r.versionId === "string" ? { versionId: r.versionId } : {}),
    ...(typeof r.created === "boolean" ? { created: r.created } : {}),
    ...(typeof r.changed === "boolean" ? { changed: r.changed } : {}),
    fingerprint: fingerprint.data,
    ...(detail ? { detail } : {}),
  };
}

/**
 * One key update, sent once: never retried here, and never under another id.
 * A definite refusal (4xx: invalid, denied, a conflict) is SecretSetRefused;
 * anything that may have reached the broker is SecretSetUnsettled, carrying
 * the operation id to retry with, as is a 2xx reply that is not a set result.
 * Neither quotes the broker or the transport; a result is setResult's projection.
 */
export async function setWorkloadSecret(broker: BrokerClient, req: WorkloadSecretSetRequest): Promise<WorkloadSecretSetResponse> {
  await checkBrokerVersion(broker, (m) => new UserError(m), [WORKLOAD_SECRET_MANAGEMENT_FEATURE]);
  let reply: unknown;
  try {
    reply = await broker.setWorkloadSecret(req);
  } catch (err) {
    if (err instanceof BrokerError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) throw refusal(err);
    // A 2xx whose body is not JSON: answered, but unreadable (the parser's text can quote the body).
    if (err instanceof SyntaxError) throw new SecretSetUnsettled(req.operationId, req.recipe, req.key, "the broker returned an unreadable reply");
    throw new SecretSetUnsettled(req.operationId, req.recipe, req.key, unsettledReason(err));
  }
  // Accepted, but not a result this client can read: it may have been applied.
  const result = setResult(req, reply);
  if (!result) throw new SecretSetUnsettled(req.operationId, req.recipe, req.key, "the broker's reply was not a set result for this operation");
  return result;
}
