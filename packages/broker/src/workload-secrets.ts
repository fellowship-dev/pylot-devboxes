import { createHash, createHmac } from "node:crypto";
import {
  WorkloadDeclarationsSnapshotSchema,
  WorkloadSecretArtifactSchema,
  WorkloadSecretAssignmentSchema,
  WorkloadSecretDeliverySchema,
  bakedSecretNames,
  sameDeclaration,
  type WorkloadBuildRequest,
  type WorkloadBuildResponse,
  type WorkloadDeclaration,
  type WorkloadDeclarationsResponse,
  type WorkloadDeclarationsSnapshot,
  type WorkloadDeclarationsSyncRequest,
  type WorkloadDeclarationsSyncResponse,
  type WorkloadSecretArtifact,
  type WorkloadSecretAssignment,
  type WorkloadSecretDelivery,
  type WorkloadSecretRecordCoverage,
  type WorkloadSecretRef,
  WORKLOAD_SECRET_METADATA_PREFIX,
  FINGERPRINT_ALGORITHM,
  WORKLOAD_BUNDLE_MAX_BYTES,
  WorkloadSecretCatalogSchema,
  WorkloadSecretOperationSchema,
  compareFingerprints,
  isWellFormedText,
  isWorkloadSecretKey,
  OPERATION_ID_PATTERN,
  type WorkloadSecretBundle,
  type WorkloadSecretCatalog,
  type WorkloadSecretFingerprint,
  type WorkloadSecretListRequest,
  type WorkloadSecretListResponse,
  type WorkloadSecretOperation,
  type WorkloadSecretRow,
  type WorkloadSecretSetRequest,
  type WorkloadSecretSetResponse,
} from "@pylot-devboxes/core";
import { BrokerError, notConfigured } from "./errors.js";
import { consoleLogger, type Logger } from "./redact.js";
import type { ConditionalStore } from "./s3.js";
import { ProviderError, type BrokerSecrets, type SecretDescription, type WorkloadSecretProvider } from "./secrets.js";

/**
 * Workload secret management for the operator broker: a metadata-only
 * inventory and one-way key updates of the recipe bundles
 * (`<workload prefix><recipe>`, one JSON object per recipe).
 *
 * Metadata lives in the private bucket, never a value:
 *   workload-secrets/catalog.json              registered bundles, per-key fingerprints and dates, pending operations
 *   workload-secrets/operations/<id>.json      one set operation: identity, base version, fingerprints, state
 *   workload-secrets/declarations.json         the one registered recipe declaration snapshot (revisioned)
 *   workload-secrets/assignments/<id>.json     one session's grant: devbox, recipe, original names (immutable)
 *   workload-secrets/artifacts/<id>.json       one build whose image holds secrets: names and pinned version
 *   workload-secrets/deliveries/<box>/<h>.json one delivery: devbox, names, the version actually served
 *
 * An update reads the current version V, rewrites only the selected key in
 * V's exact text, stages the result as version <operationId> under one fixed
 * non-current label, then moves AWSCURRENT to it only while AWSCURRENT is
 * still on V (RemoveFromVersionId). A first create is create-if-absent. A
 * concurrent writer therefore makes the stale one conflict instead of being
 * overwritten. The catalog is written after the promotion: the two services
 * are not one transaction, so an interrupted index update is reported as
 * pending and repaired by replaying the same operation, from provider state.
 */

export const CATALOG_KEY = `${WORKLOAD_SECRET_METADATA_PREFIX}catalog.json`;
export const operationKey = (operationId: string) => `${WORKLOAD_SECRET_METADATA_PREFIX}operations/${operationId}.json`;
export const DECLARATIONS_KEY = `${WORKLOAD_SECRET_METADATA_PREFIX}declarations.json`;
export const ASSIGNMENTS_PREFIX = `${WORKLOAD_SECRET_METADATA_PREFIX}assignments/`;
export const ARTIFACTS_PREFIX = `${WORKLOAD_SECRET_METADATA_PREFIX}artifacts/`;
/** The only part of the metadata the devbox broker writes: one record per devbox, version and names, advanced on its ETag. */
export const DELIVERIES_PREFIX = `${WORKLOAD_SECRET_METADATA_PREFIX}deliveries/`;
const SYNC = "run `pylot devbox recipe sync` to publish the recipes directory, then retry";
/** A session's grant record: one per devbox and issue time, the same identity the token carries. */
export const assignmentKey = (devboxId: string, iat: number) => `${ASSIGNMENTS_PREFIX}${devboxId}/${iat}.json`;
/** The one staging label for candidates: it pins at most one unpromoted version per bundle. */
export const CANDIDATE_STAGE = "PYLOT_CANDIDATE";
const CURRENT = "AWSCURRENT";
const PREVIOUS = "AWSPREVIOUS";
const VALUE_LABEL = "pylot.workload-secret.value.v1\0";
const CANDIDATE_LABEL = "pylot.workload-secret.candidate.v1\0";
const DOMAIN_LABEL = "pylot.workload-secret.domain.v1";
const CAS_ATTEMPTS = 8;
/** Unsettled ancestors one operation marks; a longer unsettled chain stays pending until older ones settle. */
const MAX_ANCESTOR_MARKS = 16;

export interface WorkloadSecretManager {
  list(req: WorkloadSecretListRequest): Promise<WorkloadSecretListResponse>;
  set(req: WorkloadSecretSetRequest): Promise<WorkloadSecretSetResponse>;
  declarations(): Promise<WorkloadDeclarationsResponse>;
  /** `caller`: the IAM principal the Function URL authenticated. */
  sync(req: WorkloadDeclarationsSyncRequest, caller?: string): Promise<WorkloadDeclarationsSyncResponse>;
  prepareBuild(req: WorkloadBuildRequest): Promise<WorkloadBuildResponse>;
  /**
   * Session creation: the registered revision, when the recipe is registered
   * with exactly these names (and this declaration, when the CLI sends one);
   * otherwise 409 declaration_stale.
   */
  checkSession(recipe: string, names: string[], declaration?: WorkloadDeclaration): Promise<number>;
  /** Before the tokens are signed: a session that cannot be recorded is not granted. */
  recordAssignment(a: Omit<WorkloadSecretAssignment, "schema">): Promise<void>;
  /**
   * Devbox delivery of workload names: the token's recorded grant must exist
   * and match its claims (recipe, expiry, names), else 403 grant_unrecorded.
   */
  requireGrant(g: { devboxId: string; recipe: string; names: string[]; iat: number; exp: number }): Promise<void>;
  /** Advances the last observed delivery of these names at this version (conditional on the record's ETag). */
  recordDelivery(d: Pick<WorkloadSecretDelivery, "devboxId" | "recipe" | "names" | "versionId">): Promise<void>;
}

export interface WorkloadSecretDeps {
  secrets: BrokerSecrets;
  /** Uncached and versioned: the same provider current delivery reads. */
  provider: WorkloadSecretProvider;
  store: ConditionalStore;
  now?: () => Date;
  log?: Logger;
}

const conflict = (message: string) => new BrokerError(409, "workload_secret_conflict", message);
const stale = (message: string) => new BrokerError(409, "declaration_stale", message);
const sortedNames = (names: readonly string[]) => [...new Set(names)].sort();
const byRef = (a: WorkloadSecretRef, b: WorkloadSecretRef) => (a.recipe === b.recipe ? (a.key < b.key ? -1 : 1) : a.recipe < b.recipe ? -1 : 1);
const invalidBundle = (secretId: string) => new BrokerError(422, "workload_bundle_invalid", `${secretId} is not a JSON object; fix it before updating a key`);
const idReused = () => new BrokerError(409, "operation_id_reused", "this operationId is already a different version of the bundle; use a new operationId");
const rejectedConflict = () => conflict("this operation was refused before anything of it was written (the bundle was not at the version it read, or a create found it already there). Retry as a new operation");
const sameFingerprint = (a: WorkloadSecretFingerprint, b: WorkloadSecretFingerprint) => compareFingerprints(a, b) === "equal";
const currentOf = (d: SecretDescription) => Object.entries(d.versions).find(([, stages]) => stages.includes(CURRENT))?.[0];

/** HMAC-SHA-256 over a purpose label and the exact UTF-8 bytes; the domain is an opaque id of the key. */
export function fingerprinter(key: string) {
  const domain = createHmac("sha256", key).update(DOMAIN_LABEL).digest("hex").slice(0, 16);
  return {
    domain,
    /** Null when the text has no exact UTF-8 form. */
    of(value: string): WorkloadSecretFingerprint | null {
      if (!isWellFormedText(value)) return null;
      return { algorithm: FINGERPRINT_ALGORITHM, domain, digest: createHmac("sha256", key).update(VALUE_LABEL).update(Buffer.from(value, "utf8")).digest("hex") };
    },
    /** Of a whole candidate bundle text (its own purpose label, so never comparable with value fingerprints). */
    ofCandidate(text: string): WorkloadSecretFingerprint {
      return { algorithm: FINGERPRINT_ALGORITHM, domain, digest: createHmac("sha256", key).update(CANDIDATE_LABEL).update(Buffer.from(text, "utf8")).digest("hex") };
    },
  };
}

interface Member {
  key: string;
  keyEnd: number;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}
interface ParsedBundle {
  text: string;
  values: Record<string, unknown>;
  members: Member[];
  open: number;
  /** Workload secret keys with text values, as delivery reads them (the last of duplicates). The only entries the broker indexes or lists. */
  listable: [key: string, value: string][];
  unlisted: { invalidKeys: number; nonStringValues: number; duplicateKeys: number };
}

const WS = /[ \t\n\r]/;
function skipWs(t: string, i: number): number {
  while (i < t.length && WS.test(t[i]!)) i++;
  return i;
}
function endOfString(t: string, i: number): number {
  for (i++; t[i] !== '"'; i++) if (t[i] === "\\") i++;
  return i + 1;
}
function endOfValue(t: string, i: number): number {
  if (t[i] === '"') return endOfString(t, i);
  if (t[i] === "{" || t[i] === "[") {
    for (let depth = 0; ; ) {
      const c = t[i];
      if (c === '"') {
        i = endOfString(t, i);
        continue;
      }
      if (c === "{" || c === "[") depth++;
      else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
      i++;
    }
  }
  while (i < t.length && !/[,\]}]/.test(t[i]!) && !WS.test(t[i]!)) i++;
  return i;
}

/** The bundle's members with their exact text spans; undefined when it is not a JSON object. Parse errors are dropped: they quote the text. */
export function parseBundle(text: string): ParsedBundle | undefined {
  let values: unknown;
  try {
    values = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!values || typeof values !== "object" || Array.isArray(values)) return undefined;
  // Valid JSON from here on, so the scan only finds spans.
  const open = skipWs(text, 0);
  const members: Member[] = [];
  let i = skipWs(text, open + 1);
  while (text[i] === '"') {
    const keyStart = i;
    const keyEnd = endOfString(text, i);
    const valueStart = skipWs(text, skipWs(text, keyEnd) + 1);
    const valueEnd = endOfValue(text, valueStart);
    members.push({ key: JSON.parse(text.slice(keyStart, keyEnd)) as string, keyStart, keyEnd, valueStart, valueEnd });
    i = skipWs(text, valueEnd);
    if (text[i] === ",") i = skipWs(text, i + 1);
  }
  const record = values as Record<string, unknown>;
  const seen = new Map<string, number>();
  for (const m of members) seen.set(m.key, (seen.get(m.key) ?? 0) + 1);
  const listable: ParsedBundle["listable"] = [];
  const unlisted = { invalidKeys: 0, nonStringValues: 0, duplicateKeys: 0 };
  for (const [key, count] of seen) {
    if (!isWorkloadSecretKey(key)) {
      unlisted.invalidKeys++;
      continue;
    }
    if (count > 1) unlisted.duplicateKeys++;
    const value = record[key];
    if (typeof value === "string") listable.push([key, value]);
    else unlisted.nonStringValues++;
  }
  return { text, values: record, members, open, listable, unlisted };
}

/**
 * The bundle with `key` set to `value`, every other byte unchanged: an
 * existing value is replaced in place, a new key is appended in the bundle's
 * own member layout. A key that appears twice is refused, never first-matched.
 */
export function withKey(b: ParsedBundle, key: string, value: string): string {
  const t = b.text;
  const hits = b.members.filter((m) => m.key === key);
  if (hits.length > 1) throw conflict(`${key} appears more than once in the bundle; fix the bundle before updating it`);
  const encoded = JSON.stringify(value);
  let out: string;
  if (hits[0]) out = t.slice(0, hits[0].valueStart) + encoded + t.slice(hits[0].valueEnd);
  else if (b.members.length === 0) out = `${t.slice(0, b.open + 1)}${JSON.stringify(key)}:${encoded}${t.slice(b.open + 1)}`;
  else {
    const first = b.members[0]!;
    const last = b.members[b.members.length - 1]!;
    const gap = t.slice(b.open + 1, first.keyStart);
    const colon = t.slice(first.keyEnd, first.valueStart);
    out = `${t.slice(0, last.valueEnd)},${gap}${JSON.stringify(key)}${colon}${encoded}${t.slice(last.valueEnd)}`;
  }
  // The edit must change exactly one entry.
  const after = JSON.parse(out) as Record<string, unknown>;
  const others = (o: Record<string, unknown>) => JSON.stringify(Object.entries(o).filter(([k]) => k !== key));
  if (after[key] !== value || others(after) !== others(b.values)) throw new Error("workload bundle edit changed more than the selected key");
  return out;
}

const emptyCatalog = (): WorkloadSecretCatalog => ({ schema: "pylot.workload-secrets.catalog.v1", bundles: {} });
/** Recipe- and key-named maps are plain objects: look names up as own properties, never inherited ones ("constructor"). */
const own = <T>(map: Record<string, T> | undefined, name: string): T | undefined => (map && Object.hasOwn(map, name) ? map[name] : undefined);
type CatalogBundle = WorkloadSecretCatalog["bundles"][string];

export function createWorkloadSecrets(deps: WorkloadSecretDeps): WorkloadSecretManager {
  const { secrets, provider, store } = deps;
  const now = () => (deps.now ?? (() => new Date()))().toISOString();
  const log = deps.log ?? consoleLogger;

  async function fingerprints() {
    return fingerprinter(await secrets.fingerprintKey());
  }

  async function readCatalog(): Promise<{ catalog: WorkloadSecretCatalog; etag?: string }> {
    const got = await store.get(CATALOG_KEY);
    if (!got) return { catalog: emptyCatalog() };
    let parsed;
    try {
      parsed = WorkloadSecretCatalogSchema.safeParse(JSON.parse(got.body));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) throw notConfigured(`${CATALOG_KEY} is malformed`);
    return { catalog: parsed.data, etag: got.etag };
  }

  /** Read-modify-write on the ETag; `mutate` returns false when there is nothing to write. */
  async function updateCatalog(mutate: (c: WorkloadSecretCatalog) => boolean): Promise<void> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { catalog, etag } = await readCatalog();
      if (!mutate(catalog)) return;
      if (await store.put(CATALOG_KEY, JSON.stringify(catalog) + "\n", etag)) return;
    }
    throw new BrokerError(503, "catalog_contended", "the workload secret catalog is busy; retry the same operation");
  }

  async function readOperation(id: string): Promise<{ op: WorkloadSecretOperation; etag: string } | undefined> {
    const got = await store.get(operationKey(id));
    if (!got) return undefined;
    let parsed;
    try {
      parsed = WorkloadSecretOperationSchema.safeParse(JSON.parse(got.body));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) throw notConfigured(`${operationKey(id)} is malformed`);
    return { op: parsed.data, etag: got.etag };
  }

  const bundleEntry = (c: WorkloadSecretCatalog, recipe: string): CatalogBundle => own(c.bundles, recipe) ?? (c.bundles[recipe] = { registeredAt: now(), pending: [], keys: {} });

  function outcome(op: WorkloadSecretOperation, state: WorkloadSecretSetResponse["state"], detail?: string): WorkloadSecretSetResponse {
    const changed = !op.keyExisted || !op.previousFingerprint || !sameFingerprint(op.previousFingerprint, op.fingerprint);
    return {
      state,
      operationId: op.operationId,
      recipe: op.recipe,
      key: op.key,
      secretId: secrets.workloadSecretId(op.recipe),
      ...(state === "unconfirmed" ? {} : { versionId: op.operationId, created: op.baseVersionId === null, changed }),
      fingerprint: op.fingerprint,
      ...(detail ? { detail } : {}),
    };
  }

  function record(op: WorkloadSecretOperation, result: WorkloadSecretSetResponse, extra: Record<string, unknown> = {}) {
    log({ msg: "workload_secret.set", recipe: op.recipe, envName: op.key, operationId: op.operationId, baseVersionId: op.baseVersionId, state: result.state, ...extra });
    return result;
  }

  /** Index a version that the provider showed current inside this catalog revision. Per-key dates move only for real changes. */
  /**
   * `acceptedAt`: the provider's creation time of the operation's version (when it was staged or created, which
   * can precede its promotion), null when the provider gave none. The selected key's created/changed dates are
   * that, never the time of this (possibly much later) index; `firstObservedAt` is this index's time.
   */
  function applyCommit(c: WorkloadSecretCatalog, op: WorkloadSecretOperation, parsed: ParsedBundle, fp: ReturnType<typeof fingerprinter>, acceptedAt: string | null): boolean {
    const at = now();
    const b = bundleEntry(c, op.recipe);
    b.pending = b.pending.filter((p) => p.operationId !== op.operationId);
    if (b.versionId === op.operationId) return true;
    const keys: CatalogBundle["keys"] = {};
    for (const [k, v] of parsed.listable) {
      const f = fp.of(v);
      if (!f) continue;
      const prev = own(b.keys, k);
      if (k === op.key) {
        const changed = !op.keyExisted || !op.previousFingerprint || !sameFingerprint(op.previousFingerprint, f);
        keys[k] = {
          fingerprint: f,
          firstObservedAt: prev?.firstObservedAt ?? at,
          createdAt: op.keyExisted ? (prev?.createdAt ?? null) : acceptedAt,
          // Unchanged against its base: the known date stands only if the catalog provably held this very value.
          changedAt: changed ? acceptedAt : prev && sameFingerprint(prev.fingerprint, f) ? prev.changedAt : null,
          lastOperationId: op.operationId,
        };
      } else if (prev && sameFingerprint(prev.fingerprint, f)) keys[k] = prev;
      // First seen, or changed outside the broker: when is unknown.
      else keys[k] = { fingerprint: f, firstObservedAt: prev?.firstObservedAt ?? at, createdAt: prev ? prev.createdAt : null, changedAt: null };
    }
    b.keys = keys;
    b.versionId = op.operationId;
    b.revision = (b.revision ?? 0) + 1;
    delete b.versionCreatedAt;
    return true;
  }

  function dropPending(c: WorkloadSecretCatalog, op: WorkloadSecretOperation): boolean {
    const b = own(c.bundles, op.recipe);
    if (!b?.pending.some((p) => p.operationId === op.operationId)) return false;
    b.pending = b.pending.filter((p) => p.operationId !== op.operationId);
    return true;
  }

  /**
   * Marks this operation's unsettled ancestors (broker operations whose versions it was built on, transitively) as
   * superseded, oldest first, before it settles or indexes: a later commit indexes only after marking, and a
   * marked record implies its older unsettled ancestors are marked too. The walk stops at a settled or marked
   * record (it did the same) or at a version with no operation record (written outside the broker; nothing to
   * regress). The proof lives in the bucket, so no provider read, stale or not, can undo it.
   */
  async function markAncestors(op: WorkloadSecretOperation): Promise<void> {
    const chain: { op: WorkloadSecretOperation; etag: string }[] = [];
    for (let id = op.baseVersionId; id && OPERATION_ID_PATTERN.test(id); ) {
      const rec = await readOperation(id);
      if (!rec || rec.op.state !== "pending" || rec.op.supersededBy || !(await linksChain(rec.op, op.recipe))) break;
      if (chain.length === MAX_ANCESTOR_MARKS) throw new BrokerError(503, "lineage_unsettled", "too many earlier operations on this bundle are unsettled; retry them first");
      chain.push(rec);
      id = rec.op.baseVersionId;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const by = i === 0 ? op.operationId : chain[i - 1]!.op.operationId;
      let rec: { op: WorkloadSecretOperation; etag: string } | undefined = chain[i]!;
      for (let attempt = 0; rec && rec.op.state === "pending" && !rec.op.supersededBy; attempt++) {
        if (attempt === CAS_ATTEMPTS) throw new BrokerError(503, "operation_contended", "retry the same operationId");
        if (await store.put(operationKey(rec.op.operationId), JSON.stringify({ ...rec.op, supersededBy: by } satisfies WorkloadSecretOperation) + "\n", rec.etag)) break;
        rec = await readOperation(rec.op.operationId);
      }
    }
  }

  /**
   * Indexes the operation's version only while nothing proves it older and the provider shows it current. Both are
   * checked after reading the catalog revision the write is conditional on: a later commit marks this record and
   * then writes the catalog, so either this check sees the mark or the conditional write fails and retries.
   * Proven older (marked, or AWSPREVIOUS): only the pending entry goes. Neither current nor proven older (a
   * stale read, or writes outside the broker): unknown, and the catalog is left as it is.
   */
  /**
   * Whether the version the catalog indexed is proven older than this operation's: the catalog has not been
   * indexed since this operation observed it (before any provider write of it), or the indexed version is one of
   * this operation's broker ancestors (a walk of operation records whose versions are their candidates). Anything
   * else, such as a gap written outside the broker, cannot be ordered: unproven.
   */
  async function catalogIsOlder(op: WorkloadSecretOperation, bundle: CatalogBundle | undefined): Promise<boolean> {
    if (!bundle?.versionId || bundle.versionId === op.operationId || (bundle.revision ?? 0) === op.observedCatalogRevision) return true;
    for (let id = op.baseVersionId, steps = 0; id && steps <= MAX_ANCESTOR_MARKS; steps++) {
      if (id === bundle.versionId) return true;
      const rec = OPERATION_ID_PATTERN.test(id) ? await readOperation(id) : undefined;
      if (!rec || !(await linksChain(rec.op, op.recipe))) return false;
      id = rec.op.baseVersionId;
    }
    return false;
  }

  async function indexIfCurrent(op: WorkloadSecretOperation, fp: ReturnType<typeof fingerprinter>): Promise<"committed" | "superseded" | "unknown"> {
    const secretId = secrets.workloadSecretId(op.recipe);
    // Only the exact candidate, read by id, is indexed: a version not yet readable (provider visibility lag), or any
    // other text, leaves the operation pending, never settled on what could not be read.
    const read = await readOwned(op);
    const committed = read.state === "ours" ? read.version : undefined;
    const parsed = committed && parseBundle(committed.text);
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const { catalog, etag } = await readCatalog();
      const marked = !!(await readOperation(op.operationId))?.op.supersededBy;
      const desc = marked ? undefined : await provider.describe(secretId);
      const current = !!desc && !desc.deletedAt && currentOf(desc) === op.operationId;
      const outcome = marked || (parsed && desc?.versions[op.operationId]?.includes(PREVIOUS)) ? "superseded" : parsed && current && (await catalogIsOlder(op, own(catalog.bundles, op.recipe))) ? "committed" : "unknown";
      if (outcome === "unknown") return outcome;
      const changed = outcome === "committed" ? applyCommit(catalog, op, parsed!, fp, committed?.createdAt ?? null) : dropPending(catalog, op);
      if (!changed || (await store.put(CATALOG_KEY, JSON.stringify(catalog) + "\n", etag))) return outcome;
    }
    throw new BrokerError(503, "catalog_contended", "the workload secret catalog is busy; retry the same operation");
  }

  /** Settles the record as committed, conditionally, keeping what other writers added (a supersededBy mark). False: not settled. */
  async function settleRecord(operationId: string): Promise<boolean> {
    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
      const rec = await readOperation(operationId);
      if (!rec || rec.op.state === "rejected") return false;
      if (rec.op.state === "committed") return true;
      if (await store.put(operationKey(operationId), JSON.stringify({ ...rec.op, state: "committed", settledAt: now() } satisfies WorkloadSecretOperation) + "\n", rec.etag)) return true;
    }
    return false;
  }

  /**
   * The provider holds this operation's version as accepted. A superseded one only leaves the pending list (an
   * older version is never re-indexed); a current one is indexed while still current. Then the record is settled,
   * conditionally: if another writer changed it and it does not read committed, nothing is claimed.
   */
  async function finalize(op: WorkloadSecretOperation, state: "committed" | "superseded"): Promise<WorkloadSecretSetResponse> {
    const pending = () => record(op, outcome(op, "index_pending", "the provider accepted the update; the catalog is not updated yet: retry the same operationId"));
    let settled: "committed" | "superseded" = state;
    try {
      await markAncestors(op);
      if (state === "committed") {
        const indexed = await indexIfCurrent(op, await fingerprints());
        if (indexed === "unknown") return pending();
        settled = indexed;
      } else await updateCatalog((c) => dropPending(c, op));
      if (!(await settleRecord(op.operationId))) return pending();
    } catch (err) {
      return record(op, outcome(op, "index_pending", "the provider accepted the update; the catalog is not updated yet: retry the same operationId"), { error: errorSummary(err) });
    }
    return record(op, outcome(op, settled));
  }

  /**
   * Settles a provable refusal. Conditional on the record this attempt holds: if another container has since
   * marked a promotion (or settled the operation), the refusal is no longer provable and the outcome is unconfirmed.
   */
  async function reject(op: WorkloadSecretOperation, etag: string, why: string, refusal: () => BrokerError = () => conflict(`${why}; nothing of this operation was written. Retry as a new operation to update the current value`)): Promise<WorkloadSecretSetResponse> {
    if (!(await store.put(operationKey(op.operationId), JSON.stringify({ ...op, state: "rejected", settledAt: now() } satisfies WorkloadSecretOperation) + "\n", etag))) return unconfirmed(op);
    await updateCatalog((c) => dropPending(c, op)).catch(() => undefined);
    log({ msg: "workload_secret.set", recipe: op.recipe, envName: op.key, operationId: op.operationId, baseVersionId: op.baseVersionId, state: "conflict" });
    throw refusal();
  }

  /**
   * Whether the provider version with this operation's id is the operation's own: its exact text matches the
   * recorded candidate. "foreign": another text holds the id (versions are immutable, so this operation can never
   * write it). "unknown": unreadable now, or the fingerprint key changed since.
   */
  async function ownsVersion(op: WorkloadSecretOperation): Promise<"ours" | "foreign" | "absent" | "unknown"> {
    return (await readOwned(op)).state;
  }

  /** ownsVersion with the version read, so the caller indexes exactly the text it checked. */
  async function readOwned(op: WorkloadSecretOperation): Promise<{ state: "ours"; version: { text: string; createdAt?: string } } | { state: "foreign" | "absent" | "unknown" }> {
    const fp = await fingerprints();
    const version = await provider.readVersion(secrets.workloadSecretId(op.recipe), op.operationId).catch(() => null);
    if (version === undefined) return { state: "absent" };
    if (version === null || fp.domain !== op.candidateFingerprint.domain) return { state: "unknown" };
    return sameFingerprint(fp.ofCandidate(version.text), op.candidateFingerprint) ? { state: "ours", version } : { state: "foreign" };
  }

  /**
   * Whether an operation record found by a version id is that version in `recipe`'s history. Version ids are per
   * bundle, and imported or outside-written versions can share one with a record of another recipe, or of a
   * different attempt: only a record of this recipe whose version is its exact candidate links the chain.
   */
  async function linksChain(rec: WorkloadSecretOperation, recipe: string): Promise<boolean> {
    return rec.recipe === recipe && (await ownsVersion(rec)) === "ours";
  }

  type Observation = "current" | "superseded" | "staged_on_base" | "absent_on_base" | "moved" | "foreign";
  /** What the provider (and the catalog) prove about this operation's version. */
  async function inspect(op: WorkloadSecretOperation): Promise<Observation> {
    const secretId = secrets.workloadSecretId(op.recipe);
    const desc = await provider.describe(secretId);
    if (!desc) return op.baseVersionId === null ? "absent_on_base" : "moved";
    if (desc.deletedAt) return "moved";
    // A version id is not ownership: only the exact recorded candidate text is.
    const owned = await ownsVersion(op);
    if (owned === "foreign") return "foreign";
    // A later broker operation built on it and committed (marked in the bucket, only after checking the candidate).
    if ((await readOperation(op.operationId))?.op.supersededBy) return "superseded";
    const current = currentOf(desc);
    if (current === op.operationId) return owned === "ours" ? "current" : "moved";
    // AWSPREVIOUS, or a catalog that indexed it, is attached only to a version that was current.
    if (desc.versions[op.operationId]?.includes(PREVIOUS)) return owned === "ours" ? "superseded" : "moved";
    if (own((await readCatalog()).catalog.bundles, op.recipe)?.versionId === op.operationId) return "superseded";
    if (op.baseVersionId === null || current !== op.baseVersionId) return "moved";
    return owned === "ours" ? "staged_on_base" : owned === "absent" ? "absent_on_base" : "moved";
  }

  /** Registered before any provider write, so a create can never leave a bundle the catalog does not know. */
  async function registerPending(op: WorkloadSecretOperation): Promise<void> {
    await updateCatalog((c) => {
      const b = bundleEntry(c, op.recipe);
      if (b.pending.some((p) => p.operationId === op.operationId)) return false;
      b.pending.push({ operationId: op.operationId, key: op.key, since: op.createdAt });
      return true;
    });
  }

  const unconfirmed = (op: WorkloadSecretOperation, extra: Record<string, unknown> = {}) =>
    record(op, outcome(op, "unconfirmed", "the outcome cannot be proven from provider or catalog state; retry the same operationId, or check the current value before writing again"), extra);

  /** After a failed or ambiguous write: settle only what the provider proves, otherwise unconfirmed. Never a refusal. */
  async function settleFromProvider(op: WorkloadSecretOperation, etag: string, err?: unknown): Promise<WorkloadSecretSetResponse> {
    const seen = await inspect(op).catch(() => undefined);
    if (seen === "current" || seen === "superseded") return finalize(op, seen === "current" ? "committed" : "superseded");
    if (seen === "foreign") return reject(op, etag, "this operationId is already a different version of the bundle", idReused);
    return unconfirmed(op, err === undefined ? {} : { error: errorSummary(err) });
  }

  /**
   * One write attempt from the recorded base, never retried here. A refusal is
   * reported only when provable: a promotion request that was sent may have
   * committed even if its answer (say, an SDK retry's) is a refusal, so once
   * one is sent, the outcome comes from provider state alone.
   */
  async function attempt(op: WorkloadSecretOperation, etag: string, text: string, step: "write" | "promote" = "write"): Promise<WorkloadSecretSetResponse> {
    const secretId = secrets.workloadSecretId(op.recipe);
    if (op.baseVersionId === null) {
      // Provable only for the first create ever sent for this operation, answered by its single attempt:
      // a later create, or an SDK retry, may follow one that succeeded (and reads may not show it yet).
      const first = !op.promotionSentAt;
      const sent = await markSent(op, etag);
      if ("result" in sent) return sent.result;
      try {
        await provider.create(secretId, op.operationId, text);
      } catch (err) {
        if (first && err instanceof ProviderError && err.kind === "exists" && err.singleAttempt) return reject(sent.op, sent.etag, "another writer created the bundle first");
        return settleFromProvider(sent.op, sent.etag, err);
      }
      return finalize(sent.op, "committed");
    }
    try {
      if (step === "write") await provider.stage(secretId, op.operationId, text, CANDIDATE_STAGE);
    } catch (err) {
      return settleFromProvider(op, etag, err);
    }
    // Before any promotion request: has the bundle already moved off the base?
    const desc = await provider.describe(secretId).catch(() => undefined);
    const current = desc && currentOf(desc);
    if (current === op.operationId) return finalize(op, "committed");
    if (!desc || current !== op.baseVersionId) {
      if (desc && current && !op.promotionSentAt) return reject(op, etag, "the bundle's current version is not the version this operation read");
      return settleFromProvider(op, etag);
    }
    const sent = await markSent(op, etag);
    if ("result" in sent) return sent.result;
    try {
      await provider.promote(secretId, CURRENT, op.operationId, op.baseVersionId);
    } catch (err) {
      return settleFromProvider(sent.op, sent.etag, err);
    }
    return finalize(sent.op, "committed");
  }

  /** Records, conditionally, that a request which can make this version current is about to be sent. */
  async function markSent(op: WorkloadSecretOperation, etag: string): Promise<{ op: WorkloadSecretOperation; etag: string } | { result: WorkloadSecretSetResponse }> {
    const marked: WorkloadSecretOperation = { ...op, promotionSentAt: now() };
    const markedEtag = await store.put(operationKey(op.operationId), JSON.stringify(marked) + "\n", etag);
    if (markedEtag) return { op: marked, etag: markedEtag };
    // Another container is settling this operation.
    if ((await readOperation(op.operationId))?.op.state === "rejected") throw rejectedConflict();
    return { result: unconfirmed(op) };
  }

  /** The bundle text this operation writes: the key set in the base version's exact text. */
  async function candidate(op: WorkloadSecretOperation, value: string): Promise<string> {
    const secretId = secrets.workloadSecretId(op.recipe);
    if (op.baseVersionId === null) return `{${JSON.stringify(op.key)}:${JSON.stringify(value)}}`;
    const base = await provider.readVersion(secretId, op.baseVersionId);
    const parsed = base && parseBundle(base.text);
    if (!parsed) throw invalidBundle(secretId);
    return withKey(parsed, op.key, value);
  }

  /** The same operation again: settle it from its record and the provider, keeping its observed base. */
  async function replay(found: { op: WorkloadSecretOperation; etag: string }, req: WorkloadSecretSetRequest): Promise<WorkloadSecretSetResponse> {
    const { op, etag } = found;
    const fp = await fingerprints();
    const asked = fp.of(req.value);
    if (op.recipe !== req.recipe || op.key !== req.key || !asked || !sameFingerprint(op.fingerprint, asked)) {
      throw new BrokerError(409, "operation_id_reused", "this operationId belongs to a different update; use a new operationId");
    }
    if (op.state === "committed") return outcome(op, "committed");
    if (op.state === "rejected") throw (await ownsVersion(op)) === "foreign" ? idReused() : rejectedConflict();
    const seen = await inspect(op);
    switch (seen) {
      case "current":
        return finalize(op, "committed");
      case "superseded":
        return finalize(op, "superseded");
      case "staged_on_base":
        return attempt(op, etag, "", "promote");
      case "foreign":
        return reject(op, etag, "this operationId is already a different version of the bundle", idReused);
      case "absent_on_base": {
        const text = await candidate(op, req.value);
        await registerPending(op);
        return attempt(op, etag, text);
      }
      default:
        return unconfirmed(op);
    }
  }

  async function readSnapshot(): Promise<{ snapshot?: WorkloadDeclarationsSnapshot; etag?: string }> {
    const got = await store.get(DECLARATIONS_KEY);
    if (!got) return {};
    let parsed;
    try {
      parsed = WorkloadDeclarationsSnapshotSchema.safeParse(JSON.parse(got.body));
    } catch {
      parsed = undefined;
    }
    if (!parsed?.success) throw notConfigured(`${DECLARATIONS_KEY} is malformed`);
    return { snapshot: parsed.data, etag: got.etag };
  }

  /** The registered declaration of `recipe`, or 409 declaration_stale naming the sync. */
  async function registered(recipe: string): Promise<{ revision: number; declaration: WorkloadDeclaration }> {
    const { snapshot } = await readSnapshot();
    const declaration = own(snapshot?.recipes, recipe);
    if (!snapshot || !declaration) {
      throw stale(`recipe ${recipe} is not in the registered recipe declarations (${snapshot ? `revision ${snapshot.revision}` : "none are registered"}): ${SYNC}`);
    }
    return { revision: snapshot.revision, declaration };
  }
  const staleRecipe = (recipe: string, revision: number) => stale(`recipe ${recipe}'s secret declaration differs from the registered one (revision ${revision}): ${SYNC}`);

  /**
   * Every record under `prefix` that parses. One that does not, or a listing
   * that fails, makes the source incomplete: never silently empty.
   */
  async function readRecords<T>(prefix: string, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }): Promise<{ records: T[]; coverage: WorkloadSecretRecordCoverage }> {
    let keys: string[];
    try {
      keys = await store.list(prefix);
    } catch (err) {
      log({ msg: "workload_secret.records_unreadable", prefix, error: errorSummary(err) });
      return { records: [], coverage: "incomplete" };
    }
    const records: T[] = [];
    let coverage: WorkloadSecretRecordCoverage = "complete";
    for (let i = 0; i < keys.length; i += 16) {
      await Promise.all(
        keys.slice(i, i + 16).map(async (key) => {
          try {
            const got = await store.get(key);
            const parsed = got ? schema.safeParse(JSON.parse(got.body)) : undefined;
            if (parsed?.success) records.push(parsed.data);
            else coverage = "incomplete";
          } catch {
            coverage = "incomplete";
          }
        }),
      );
    }
    return { records, coverage };
  }

  return {
    async declarations() {
      const { snapshot } = await readSnapshot();
      if (!snapshot) return { revision: 0, recipes: {} };
      const { schema: _schema, ...rest } = snapshot;
      return rest;
    },

    async sync(req, caller) {
      const { snapshot, etag } = await readSnapshot();
      const previousRevision = snapshot?.revision ?? 0;
      if (req.expectedRevision !== previousRevision) {
        throw new BrokerError(409, "declarations_conflict", `the registered recipe declarations are at revision ${previousRevision}, not ${req.expectedRevision}: another sync published first; nothing was replaced. Sync again to review the difference`);
      }
      const before = snapshot?.recipes ?? {};
      const after = req.recipes;
      const added: WorkloadSecretRef[] = [];
      const removed: WorkloadSecretRef[] = [];
      for (const [recipe, d] of Object.entries(after)) for (const key of Object.keys(d.secrets)) if (!own(own(before, recipe)?.secrets, key)) added.push({ recipe, key });
      for (const [recipe, d] of Object.entries(before)) for (const key of Object.keys(d.secrets)) if (!own(own(after, recipe)?.secrets, key)) removed.push({ recipe, key });
      const recipesAdded = Object.keys(after).filter((r) => !own(before, r)).sort();
      const recipesRemoved = Object.keys(before).filter((r) => !own(after, r)).sort();
      const recipesChanged = Object.keys(after).filter((r) => own(before, r) && !sameDeclaration(own(before, r)!, own(after, r)!)).sort();
      const diff = { previousRevision, added: added.sort(byRef), removed: removed.sort(byRef), recipesAdded, recipesRemoved, recipesChanged };
      if (snapshot && !recipesAdded.length && !recipesRemoved.length && !recipesChanged.length) return { revision: previousRevision, unchanged: true, ...diff };
      // A declared recipe's bundle joins the catalog, so it stays in the inventory after a later sync drops the recipe.
      await updateCatalog((c) => {
        const missing = Object.keys(after).filter((r) => !own(c.bundles, r));
        for (const r of missing) bundleEntry(c, r);
        return missing.length > 0;
      });
      const next: WorkloadDeclarationsSnapshot = {
        schema: "pylot.workload-secrets.declarations.v1",
        revision: previousRevision + 1,
        publishedAt: now(),
        ...(caller ? { publishedBy: caller.slice(0, 2048) } : {}),
        ...(req.clientVersion ? { clientVersion: req.clientVersion } : {}),
        recipes: Object.fromEntries(Object.keys(after).sort().map((r) => [r, own(after, r)!])),
      };
      if (!(await store.put(DECLARATIONS_KEY, JSON.stringify(next) + "\n", etag))) {
        throw new BrokerError(409, "declarations_conflict", "another sync published while this one was writing; nothing was replaced. Sync again to review the difference");
      }
      log({ msg: "workload_secret.declarations", revision: next.revision, previousRevision, recipes: Object.keys(after).length, added: added.length, removed: removed.length, caller });
      return { revision: next.revision, unchanged: false, ...diff };
    },

    async checkSession(recipe, names, declaration) {
      const r = await registered(recipe);
      const want = sortedNames(Object.keys(r.declaration.secrets));
      const got = sortedNames(names);
      if (want.length !== got.length || want.some((n, i) => n !== got[i]) || (declaration && !sameDeclaration(declaration, r.declaration))) throw staleRecipe(recipe, r.revision);
      return r.revision;
    },

    async recordAssignment(a) {
      const record: WorkloadSecretAssignment = { schema: "pylot.workload-secrets.assignment.v1", ...a, names: sortedNames(a.names) };
      const key = assignmentKey(a.devboxId, Date.parse(a.authorizedAt) / 1000);
      if (!(await store.put(key, JSON.stringify(record) + "\n", undefined))) throw new BrokerError(503, "assignment_unrecorded", "another session of this devbox was recorded in the same second; retry");
    },

    async requireGrant(g) {
      const got = await store.get(assignmentKey(g.devboxId, g.iat));
      let parsed;
      try {
        parsed = got ? WorkloadSecretAssignmentSchema.safeParse(JSON.parse(got.body)) : undefined;
      } catch {
        parsed = undefined;
      }
      const a = parsed?.success ? parsed.data : undefined;
      const names = new Set(a?.names ?? []);
      if (!a || a.recipe !== g.recipe || Date.parse(a.expiresAt) !== g.exp * 1000 || !g.names.every((n) => names.has(n))) {
        throw new BrokerError(403, "grant_unrecorded", "this session's workload secret grant is not on record (it was authorized before this broker recorded grants): recreate the devbox with this pylot-cli (pylot devbox up) to get a recorded session");
      }
    },

    async recordDelivery(d) {
      const names = sortedNames(d.names);
      const digest = createHash("sha256").update(`${d.versionId ?? ""}\0${names.join(",")}`).digest("hex").slice(0, 32);
      const key = `${DELIVERIES_PREFIX}${d.devboxId}/${digest}.json`;
      const at = now();
      // Read-modify-write on the ETag, like the catalog: the record holds the first and the last observed delivery.
      for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt++) {
        const got = await store.get(key);
        const prior = got ? WorkloadSecretDeliverySchema.safeParse(JSON.parse(got.body)) : undefined;
        const p = prior?.success ? prior.data : undefined;
        const record: WorkloadSecretDelivery = {
          schema: "pylot.workload-secrets.delivery.v2",
          devboxId: d.devboxId,
          recipe: d.recipe,
          names,
          versionId: d.versionId,
          firstDeliveredAt: p && p.firstDeliveredAt < at ? p.firstDeliveredAt : at,
          lastDeliveredAt: p && p.lastDeliveredAt > at ? p.lastDeliveredAt : at,
          deliveries: (p?.deliveries ?? 0) + 1,
        };
        if (await store.put(key, JSON.stringify(record) + "\n", got?.etag)) return;
      }
      throw new BrokerError(503, "delivery_contended", "the delivery record is busy");
    },

    async prepareBuild(req) {
      const r = await registered(req.recipe);
      if (!sameDeclaration(req.declaration, r.declaration)) throw staleRecipe(req.recipe, r.revision);
      const names = bakedSecretNames(r.declaration);
      if (!names.length) return { declarationRevision: r.revision, secrets: { kind: "none" } };
      if (req.targetRegion === undefined) throw new BrokerError(400, "bad_request", "targetRegion is required for a build whose image holds recipe secrets");
      const key = `${ARTIFACTS_PREFIX}${req.artifactId}.json`;
      const replay = async (): Promise<WorkloadBuildResponse> => {
        const got = await store.get(key);
        const prior = got && WorkloadSecretArtifactSchema.safeParse(JSON.parse(got.body));
        if (!prior?.success || prior.data.recipe !== req.recipe || prior.data.names.join() !== names.join() || prior.data.targetRegion !== req.targetRegion || prior.data.versionId === null) {
          throw new BrokerError(409, "operation_id_reused", "this artifactId belongs to a different build; use a new artifactId");
        }
        const a = prior.data;
        return { declarationRevision: a.declarationRevision, secrets: { kind: "baked", artifactId: a.artifactId, names: a.names, versionId: a.versionId! } };
      };
      if (await store.get(key)) return replay();
      const secretId = secrets.workloadSecretId(req.recipe);
      const desc = await provider.describe(secretId);
      const versionId = desc && !desc.deletedAt ? currentOf(desc) : undefined;
      // Nothing to pin: a bake would read whatever is current when it runs, unrecorded. Refused, never built unpinned.
      if (!versionId) throw new BrokerError(409, "workload_bundle_missing", `recipe ${req.recipe} bakes its secrets into the image, but ${secretId} has no current version: set its secrets first (pylot secrets set), then build`);
      const record: WorkloadSecretArtifact = { schema: "pylot.workload-secrets.artifact.v1", artifactId: req.artifactId, recipe: req.recipe, names, versionId, targetRegion: req.targetRegion, declarationRevision: r.revision, recordedAt: now() };
      if (!(await store.put(key, JSON.stringify(record) + "\n", undefined))) return replay();
      log({ msg: "workload_secret.artifact", recipe: req.recipe, artifactId: req.artifactId, envNames: names, versionId, targetRegion: req.targetRegion });
      return { declarationRevision: r.revision, secrets: { kind: "baked", artifactId: req.artifactId, names, versionId } };
    },

    async list(req) {
      const fp = await fingerprints();
      const { catalog } = await readCatalog();
      const { snapshot } = await readSnapshot();
      const [assigned, baked, delivered] = await Promise.all([
        readRecords(ASSIGNMENTS_PREFIX, WorkloadSecretAssignmentSchema),
        readRecords(ARTIFACTS_PREFIX, WorkloadSecretArtifactSchema),
        readRecords(DELIVERIES_PREFIX, WorkloadSecretDeliverySchema),
      ]);
      const known = new Set([...Object.keys(catalog.bundles), ...Object.keys(snapshot?.recipes ?? {}), ...assigned.records.map((a) => a.recipe), ...baked.records.map((a) => a.recipe)]);
      const recipes = req.recipe ? [req.recipe] : [...known].sort();
      const bundles: WorkloadSecretBundle[] = [];
      const rows: WorkloadSecretRow[] = [];
      for (const recipe of recipes) {
        const secretId = secrets.workloadSecretId(recipe);
        const entry = own(catalog.bundles, recipe);
        const declared = own(snapshot?.recipes, recipe)?.secrets;
        const desc = await provider.describe(secretId);
        const bundle: WorkloadSecretBundle = { recipe, secretId, registered: !!entry, state: "absent", pendingOperations: entry?.pending ?? [] };
        bundles.push(bundle);
        let parsed: ParsedBundle | undefined;
        let versionId: string | null = null;
        if (desc) {
          if (desc.createdAt) bundle.createdAt = desc.createdAt;
          if (desc.lastChangedAt) bundle.lastChangedAt = desc.lastChangedAt;
          const current = desc.deletedAt ? undefined : currentOf(desc);
          // Pinned to the version just described: never a cached copy.
          parsed = current ? parseBundle((await provider.readVersion(secretId, current))?.text ?? "") : undefined;
          if (desc.deletedAt) bundle.state = "scheduled_for_deletion";
          else if (!current || !parsed) bundle.state = "invalid";
          else {
            bundle.state = "present";
            bundle.versionId = versionId = current;
            const { invalidKeys, nonStringValues, duplicateKeys } = parsed.unlisted;
            if (invalidKeys + nonStringValues + duplicateKeys > 0) bundle.unlisted = parsed.unlisted;
          }
        }
        // Stored rows: only the bundle's listable entries (any other key text is counted, never echoed).
        // Declared or referenced keys (core-validated names) stay visible when the bundle lacks them.
        const stored = new Map(bundle.state === "present" ? parsed!.listable : []);
        const referenced = new Set([...Object.keys(declared ?? {}), ...assigned.records.filter((a) => a.recipe === recipe).flatMap((a) => a.names), ...baked.records.filter((a) => a.recipe === recipe).flatMap((a) => a.names)]);
        const keys = [...stored.keys(), ...[...referenced].filter((k) => !stored.has(k)).sort()];
        for (const key of keys) {
          if (req.key !== undefined && key !== req.key) continue;
          const value = stored.get(key);
          const visibility = own(declared, key);
          const declaration = { declared: !snapshot ? ("unknown" as const) : visibility ? ("declared" as const) : ("undeclared" as const), ...(visibility ? { visibility } : {}) };
          if (value === undefined) {
            const where = bundle.state === "absent" || (bundle.state === "present" && !Object.hasOwn(parsed!.values, key)) ? "missing" : "unreadable";
            rows.push({ recipe, key, secretId, fingerprint: null, versionId, createdAt: null, changedAt: null, firstObservedAt: null, index: "unindexed", stored: where, ...declaration });
            continue;
          }
          const fingerprint = fp.of(value);
          const known = own(entry?.keys, key);
          const index = !known ? "unindexed" : fingerprint && sameFingerprint(known.fingerprint, fingerprint) ? "current" : "stale";
          rows.push({
            recipe,
            key,
            secretId,
            fingerprint,
            versionId,
            createdAt: known?.createdAt ?? null,
            changedAt: index === "current" ? known!.changedAt : null,
            firstObservedAt: known?.firstObservedAt ?? null,
            index,
            stored: "present",
            ...declaration,
          });
        }
      }
      const listed = new Set(recipes);
      const { schema: _schema, recipes: _recipes, ...provenance } = snapshot ?? { schema: undefined, recipes: undefined, revision: 0 };
      return {
        comparison: { algorithm: FINGERPRINT_ALGORITHM, domain: fp.domain },
        coverage: { bundles: req.recipe ? "requested" : "registered", declarations: snapshot ? "registered" : "none", assignments: assigned.coverage, artifacts: baked.coverage, deliveries: delivered.coverage },
        declarations: provenance,
        bundles,
        rows,
        assignments: assigned.records.filter((a) => listed.has(a.recipe)).sort((x, y) => (x.authorizedAt < y.authorizedAt ? -1 : 1)),
        artifacts: baked.records.filter((a) => listed.has(a.recipe)).sort((x, y) => (x.recordedAt < y.recordedAt ? -1 : 1)),
        deliveries: delivered.records.filter((d) => listed.has(d.recipe)).sort((x, y) => (x.lastDeliveredAt < y.lastDeliveredAt ? -1 : 1)),
      };
    },

    async set(req) {
      const secretId = secrets.workloadSecretId(req.recipe);
      const fp = await fingerprints();
      const fingerprint = fp.of(req.value);
      if (!fingerprint) throw new BrokerError(400, "bad_request", "value must be well-formed text");
      const found = await readOperation(req.operationId);
      if (found) return replay(found, req);

      const desc = await provider.describe(secretId);
      if (desc?.deletedAt) throw conflict(`${secretId} is scheduled for deletion`);
      const baseVersionId = desc ? currentOf(desc) : null;
      if (baseVersionId === undefined) throw notConfigured(`${secretId} has no current version`);
      let keyExisted = false;
      let previousFingerprint: WorkloadSecretFingerprint | null = null;
      let text: string;
      if (baseVersionId === null) text = `{${JSON.stringify(req.key)}:${JSON.stringify(req.value)}}`;
      else {
        const base = await provider.readVersion(secretId, baseVersionId);
        if (!base) throw conflict(`${secretId} changed while it was read`);
        const parsed = parseBundle(base.text);
        if (!parsed) throw invalidBundle(secretId);
        keyExisted = Object.hasOwn(parsed.values, req.key);
        const prior = parsed.values[req.key];
        previousFingerprint = typeof prior === "string" ? fp.of(prior) : null;
        text = withKey(parsed, req.key, req.value);
      }
      if (Buffer.byteLength(text, "utf8") > WORKLOAD_BUNDLE_MAX_BYTES) throw new BrokerError(400, "bundle_too_large", `the updated bundle would exceed ${WORKLOAD_BUNDLE_MAX_BYTES} bytes`);

      // Before the record, so before any provider write of this operation.
      const observedCatalogRevision = own((await readCatalog()).catalog.bundles, req.recipe)?.revision ?? 0;
      const op: WorkloadSecretOperation = {
        schema: "pylot.workload-secrets.operation.v1",
        operationId: req.operationId,
        recipe: req.recipe,
        key: req.key,
        fingerprint,
        keyExisted,
        previousFingerprint,
        candidateFingerprint: fp.ofCandidate(text),
        observedCatalogRevision,
        baseVersionId,
        createdAt: now(),
        state: "pending",
      };
      const etag = await store.put(operationKey(op.operationId), JSON.stringify(op) + "\n", undefined);
      if (!etag) {
        const raced = await readOperation(op.operationId);
        if (!raced) throw new BrokerError(503, "operation_contended", "retry the same operationId");
        return replay(raced, req);
      }
      await registerPending(op);
      return attempt(op, etag, text);
    },
  };
}

/** Error identity for logs: name and provider status only, never a message (upstream text can quote values). */
function errorSummary(err: unknown): Record<string, unknown> {
  if (err instanceof ProviderError) return { operation: err.operation, name: err.errorName, status: err.status };
  if (err instanceof BrokerError) return { code: err.code, status: err.status };
  return { name: err instanceof Error ? err.name : typeof err };
}
