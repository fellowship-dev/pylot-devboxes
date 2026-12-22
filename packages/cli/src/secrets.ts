import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import {
  decodeWorkloadSecretValue,
  FINGERPRINT_ALGORITHM,
  WORKLOAD_SECRET_VALUE_MAX_BYTES,
  WorkloadSecretListRequestSchema,
  WorkloadSecretSetRequestSchema,
  type WorkloadDeclarationsSyncResponse,
  type WorkloadSecretFingerprint,
  type WorkloadSecretListRequest,
  type WorkloadSecretSetResponse,
} from "@pylot-devboxes/core";
import { sameBroker } from "./broker-client.js";
import { EXIT } from "./exit-codes.js";
import { table } from "./format.js";
import { UsageError, type Ops, type SecretInventory } from "./ops/index.js";

/**
 * `pylot secrets` and the MCP secrets tools share this adapter: selectors,
 * the value file reader, the JSON records and the human rendering. Values
 * only ever travel from a local file into one signed request; nothing here
 * prints, logs or stores them.
 */

/** No selector: every registered key. KEY: that key in every recipe (all matches). RECIPE/KEY: exactly that one. */
export function parseSecretSelector(selector: string | undefined): WorkloadSecretListRequest {
  if (selector === undefined) return {};
  const parts = selector.split("/");
  const req = parts.length === 1 ? { key: parts[0] } : parts.length === 2 ? { recipe: parts[0], key: parts[1] } : undefined;
  const parsed = req && WorkloadSecretListRequestSchema.safeParse(req);
  if (!parsed?.success || parsed.data.key === undefined) {
    throw new UsageError("not a secret selector: give KEY (that key in every recipe) or RECIPE/KEY (one recipe's key); KEY is an environment variable name, RECIPE a recipe name");
  }
  return parsed.data;
}

const SetTargetSchema = WorkloadSecretSetRequestSchema.pick({ recipe: true, key: true, operationId: true });

/** The key, recipe and operation of a set; a fresh operation id unless one is given to settle an earlier attempt. */
export function secretSetTarget(a: { name: string; recipe: string; operationId?: string }): { recipe: string; key: string; operationId: string } {
  if (a.name.includes("/")) throw new UsageError("set takes the key name alone; name its recipe with --recipe (MCP: recipe)");
  const parsed = SetTargetSchema.safeParse({ recipe: a.recipe, key: a.name, operationId: a.operationId ?? randomUUID() });
  if (!parsed.success) throw new UsageError(parsed.error.issues.map((i) => i.message).join("; "));
  return parsed.data;
}

function kind(st: Stats): string {
  if (st.isDirectory()) return "directory";
  if (st.isFIFO()) return "FIFO";
  if (st.isCharacterDevice()) return "character device";
  if (st.isBlockDevice()) return "block device";
  if (st.isSocket()) return "socket";
  return "not a file";
}

/** The errno code only: a filesystem error's own text is never passed on. */
const errno = (err: unknown) => {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,20}$/.test(code) ? code : "error";
};

/**
 * One value from a local file, as its exact bytes: a byte-order mark,
 * trailing newlines and an empty file are kept. The checks are on the opened
 * handle, so the file cannot be swapped after them: it is opened
 * non-blocking (a FIFO without a writer cannot hang the open) and must then
 * be a regular file (a symlink to one is fine). At most one byte past the
 * limit is read, however much the file grows meanwhile. Invalid UTF-8 is
 * refused, never replaced. Errors name the path and an errno, never content.
 */
export async function readSecretValueFile(path: string): Promise<string> {
  let fh: FileHandle;
  try {
    fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  } catch (err) {
    throw new UsageError(`cannot open ${path}: ${errno(err)}`);
  }
  try {
    let st: Stats;
    try {
      st = await fh.stat();
    } catch (err) {
      throw new UsageError(`cannot read ${path}: ${errno(err)}`);
    }
    if (!st.isFile()) throw new UsageError(`${path} is not a regular file (${kind(st)})`);
    const tooLarge = () => new UsageError(`${path} is larger than ${WORKLOAD_SECRET_VALUE_MAX_BYTES} bytes, the most a workload secret value can hold`);
    if (st.size > WORKLOAD_SECRET_VALUE_MAX_BYTES) throw tooLarge();
    const buf = Buffer.alloc(WORKLOAD_SECRET_VALUE_MAX_BYTES + 1);
    let n = 0;
    try {
      for (;;) {
        const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
        if (bytesRead === 0) break;
        n += bytesRead;
        if (n === buf.length) break;
      }
    } catch (err) {
      throw new UsageError(`cannot read ${path}: ${errno(err)}`);
    }
    if (n > WORKLOAD_SECRET_VALUE_MAX_BYTES) throw tooLarge();
    try {
      return decodeWorkloadSecretValue(buf.subarray(0, n));
    } catch {
      throw new UsageError(`${path} is not valid UTF-8; a workload secret value is text`);
    } finally {
      buf.fill(0);
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/** Read the file, then send one update: the file is refused before any broker request. */
export async function setSecretFromFile(ops: Pick<Ops, "setWorkloadSecret">, a: { name: string; recipe: string; file: string; operationId?: string }): Promise<WorkloadSecretSetResponse> {
  const target = secretSetTarget(a);
  const value = await readSecretValueFile(a.file);
  return ops.setWorkloadSecret({ ...target, value });
}

/** committed and superseded are settled; index_pending and unconfirmed need the same operation id again. */
export const setExit = (r: Pick<WorkloadSecretSetResponse, "state">): number => (r.state === "committed" || r.state === "superseded" ? EXIT.DONE : EXIT.FAILED);

const shellArg = (s: string) => (/^[\w./:@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The command that settles an operation: the same key, recipe and file (still holding the same value), and its id. */
export function retryCommand(a: { key: string; recipe: string; file?: string; operationId: string }): string {
  return `pylot secrets set ${a.key} --recipe ${a.recipe} --file ${a.file ? shellArg(a.file) : "<the same file>"} --operation-id ${a.operationId}`;
}

// ---- records (CLI --json and MCP results are the same objects) ----------------

export const secretListRecord = (inv: SecretInventory, region: string | null) => ({ region, ...inv });
export const secretSetRecord = (r: WorkloadSecretSetResponse, region: string | null) => ({ region, ...r });
export const syncRecord = (profile: string, region: string | null, r: { result: WorkloadDeclarationsSyncResponse } | { error: string }) => ({ region, profile, ...("result" in r ? r.result : { error: r.error }) });

/**
 * recipe sync's targets: one per distinct operator broker, in profile order.
 * Profiles naming the same broker (sameBroker: one inventory, whatever the
 * URL's trailing slash) share its one sync, so they never race each other at
 * one revision; each profile still gets that broker's result. A profile with
 * no broker URL is its own target (its sync reports the missing setting).
 */
export function syncTargets<P>(profiles: readonly P[], brokerUrl: (p: P) => string | undefined): { target: P; profiles: P[] }[] {
  const out: { target: P; profiles: P[] }[] = [];
  for (const p of profiles) {
    const url = brokerUrl(p);
    const same = url === undefined ? undefined : out.find((t) => sameBroker(brokerUrl(t.target), url));
    if (same) same.profiles.push(p);
    else out.push({ target: p, profiles: [p] });
  }
  return out;
}

// ---- human rendering -------------------------------------------------------

const ABBREVIATION_MIN = 12;

/**
 * Abbreviated fingerprints that never make unequal digests look equal: every
 * label is as long as the longest prefix two different digests share, plus
 * one. A fingerprint from another comparison domain is labelled as such,
 * never abbreviated alongside this domain's.
 */
export function fingerprintLabels(fps: (WorkloadSecretFingerprint | null)[], domain: string): (fp: WorkloadSecretFingerprint | null) => string {
  const ours = (f: WorkloadSecretFingerprint) => f.algorithm === FINGERPRINT_ALGORITHM && f.domain === domain;
  const digests = [...new Set(fps.flatMap((f) => (f && ours(f) ? [f.digest] : [])))].sort();
  let n = ABBREVIATION_MIN;
  for (let i = 1; i < digests.length; i++) {
    const [a, b] = [digests[i - 1]!, digests[i]!];
    let common = 0;
    while (common < a.length && a[common] === b[common]) common++;
    n = Math.max(n, common + 1);
  }
  return (f) => (!f ? "-" : ours(f) ? `${f.digest.slice(0, n)}…` : `(other domain ${f.domain})`);
}

function coverageLines(inv: SecretInventory): string[] {
  const c = inv.coverage;
  const d = inv.declarations;
  const lines = [
    `fingerprints: ${inv.comparison.algorithm}, comparison domain ${inv.comparison.domain}; abbreviated here (--json has each full digest). Equal fingerprints mean equal values within this domain only`,
    c.declarations === "none" ? "declarations: none registered, so no key can be orphan; register them with pylot devbox recipe sync" : `declarations: revision ${d.revision}${d.publishedAt ? `, published ${d.publishedAt}` : ""}${d.publishedBy ? ` by ${d.publishedBy}` : ""} (registered intent, not proof of use)`,
    `coverage: bundles ${c.bundles}; assignments ${c.assignments}; artifacts ${c.artifacts}; deliveries ${c.deliveries}; ${c.runtime.map((r) => `${r.region}: devboxes ${r.devboxes}, builds ${r.builds}`).join("; ") || "no region read"}`,
  ];
  for (const b of inv.bundles) {
    if (b.state === "invalid") lines.push(`bundle ${b.recipe}: not a JSON object, so no key can be read or updated`);
    if (b.state === "scheduled_for_deletion") lines.push(`bundle ${b.recipe}: scheduled for deletion`);
    // Counts only: a key that is not a workload secret key is never shown (it can carry a value).
    const u = b.unlisted;
    const left = u ? [u.invalidKeys && `${u.invalidKeys} entr${u.invalidKeys === 1 ? "y" : "ies"} whose key is not a workload secret key (not shown)`, u.nonStringValues && `${u.nonStringValues} key(s) whose value is not text`, u.duplicateKeys && `${u.duplicateKeys} key(s) that appear more than once (listed with the last value, which delivery uses)`].filter(Boolean) : [];
    if (left.length) lines.push(`bundle ${b.recipe}: not in the rows: ${left.join("; ")}`);
    for (const p of b.pendingOperations) lines.push(`pending: ${b.recipe}/${p.key} operation ${p.operationId} since ${p.since}, not settled: ${retryCommand({ key: p.key, recipe: b.recipe, operationId: p.operationId })}`);
  }
  return lines;
}

/** The inventory as text. detail (a selector was given): each row's usage evidence and gaps too. */
export function renderSecretList(inv: SecretInventory, opts: { detail: boolean }): string {
  const label = fingerprintLabels(inv.rows.map((r) => r.fingerprint), inv.comparison.domain);
  const out = coverageLines(inv);
  if (!inv.rows.length) out.push(opts.detail ? "no matching key" : "no workload secret is registered");
  else {
    const rows = inv.rows.map((r) => [r.recipe, r.key, label(r.fingerprint), r.stored, r.index, r.declared, r.usage, r.changedAt ?? "unknown"]);
    out.push(table(["RECIPE", "KEY", "FINGERPRINT", "STORED", "INDEX", "DECLARED", "USAGE", "CHANGED"], rows).trimEnd());
  }
  if (opts.detail) {
    for (const r of inv.rows) {
      out.push(``, `${r.recipe}/${r.key}`);
      out.push(`  secret ${r.secretId}, version ${r.versionId ?? "none readable"}`);
      out.push(`  fingerprint ${r.fingerprint ? `${r.fingerprint.algorithm} domain ${r.fingerprint.domain} digest ${r.fingerprint.digest}` : "none (no readable text value)"}`);
      out.push(`  stored ${r.stored}, index ${r.index}, declaration ${r.declared}${r.visibility ? ` (${r.visibility})` : ""}`);
      out.push(`  created ${r.createdAt ?? "unknown"}, changed ${r.changedAt ?? "unknown"}, first observed ${r.firstObservedAt ?? "unknown"}`);
      out.push(`  usage ${r.usage}`);
      for (const g of r.gaps) out.push(`    gap: ${g}`);
      for (const a of r.assignments) {
        // Observed lower bounds: a delivery whose record write failed is not counted.
        const count = a.deliveries.reduce((n, d) => n + d.deliveries, 0);
        const last = a.deliveries.reduce<string | undefined>((t, d) => (t === undefined || d.lastDeliveredAt > t ? d.lastDeliveredAt : t), undefined);
        out.push(`  assignment: devbox ${a.devboxId} (${a.owner}), authorized ${a.authorizedAt} until ${a.expiresAt}, ${count ? `at least ${count} deliver${count === 1 ? "y" : "ies"} observed, last observed ${last}` : "no delivery observed"}`);
      }
      for (const a of r.artifacts) out.push(`  artifact: ${a.artifactId} (${a.retention}), version ${a.versionId ?? "none"}${a.buildIds.length ? `, builds ${a.buildIds.join(", ")}` : ""}`);
    }
  } else {
    const unknown = inv.rows.filter((r) => r.usage === "unknown").length;
    if (unknown) out.push(`${unknown} key(s) with usage unknown: pylot secrets list KEY shows why`);
  }
  return out.join("\n") + "\n";
}

export function renderSecretSet(r: WorkloadSecretSetResponse): string {
  const fp = `${r.fingerprint.algorithm} ${r.fingerprint.digest.slice(0, ABBREVIATION_MIN)}… (abbreviated; domain ${r.fingerprint.domain})`;
  const notes = [r.created ? "created the bundle" : undefined, r.changed === false ? "same bytes as before" : undefined, r.state === "superseded" ? "a later write has since replaced it" : undefined].filter(Boolean);
  return `${r.state} ${r.recipe}/${r.key} at version ${r.versionId ?? "unknown"}${notes.length ? ` (${notes.join("; ")})` : ""}; fingerprint ${fp}; operation ${r.operationId}\n`;
}

/** Why a result is not settled, in fixed words (the reply's own detail stays in its JSON). */
export function unsettledAdvice(r: Pick<WorkloadSecretSetResponse, "state">): string {
  return r.state === "index_pending"
    ? "the provider accepted the value, but the inventory has not recorded it yet"
    : "the outcome cannot be proven from the provider or the inventory (another write may have landed during it); nothing is assumed either way";
}

/** After the same-id retry: an unconfirmed outcome can stay unconfirmed, so check before writing anew. */
export const UNCONFIRMED_NEXT = "if it stays unconfirmed, check the current value's fingerprint with pylot secrets list (MCP: secrets_list) before writing again as a new operation";
