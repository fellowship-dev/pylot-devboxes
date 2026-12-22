import type { PersistUrlRequest, PersistUrlResponse, UsageTotals } from "@pylot-devboxes/core";
import type { FetchLike } from "./broker-client.js";

/** The two persisted objects per devbox (docs/adr/0004-persistence.md). */
export type PersistObject = PersistUrlRequest["object"];

/** Where session archives and state live. Writes always target this devbox; reads may name a restorable one. */
export interface ObjectStore {
  put(object: PersistObject, body: Uint8Array): Promise<void>;
  /** Undefined when the object does not exist. */
  get(object: PersistObject, devboxId: string): Promise<Uint8Array | undefined>;
}

/** Small JSON next to the session archive so a restored devbox can resume the harness conversation. */
export interface PersistedState {
  devboxId: string;
  harness: string;
  sessionId?: string;
  /**
   * The last running usage totals the harness reported for `sessionId`
   * (Claude Code's cost, Codex's tokens), so the restored box reports per-turn
   * usage against them. Absent for a harness with per-turn usage, or a state
   * written before it was kept. See session-usage.ts.
   */
  sessionUsage?: UsageTotals;
  /**
   * Legacy (read only): the Claude Code cost total, as written before
   * sessionUsage replaced it. Read as `sessionUsage.costUsd`.
   */
  sessionCostUsd?: number;
  savedAt: string;
  /** Repo path → pushed commit on devbox/<devboxId>. */
  commits: Record<string, string>;
  /**
   * Repo paths whose work could not be persisted (e.g. the WIP push failed). Their
   * absence from `commits` then means "unknown", not "nothing to restore", so a
   * restore from this state must fail instead of silently starting fresh.
   */
  incomplete?: string[];
}

/**
 * ObjectStore over broker-issued presigned URLs: the VM holds no storage
 * credentials and the broker decides which devbox ids it may read or write.
 * Presigned URLs are never logged; errors carry the object and status only.
 */
export class PresignedStore implements ObjectStore {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly broker: { persistUrl(request: PersistUrlRequest): Promise<PersistUrlResponse> },
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  async put(object: PersistObject, body: Uint8Array): Promise<void> {
    const { url } = await this.broker.persistUrl({ op: "put", object });
    const res = await this.fetchImpl(url, { method: "PUT", body, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`upload of ${object} returned HTTP ${res.status}`);
  }

  async get(object: PersistObject, devboxId: string): Promise<Uint8Array | undefined> {
    const { url } = await this.broker.persistUrl({ op: "get", object, devboxId });
    const res = await this.fetchImpl(url, { method: "GET", signal: AbortSignal.timeout(120_000) });
    // S3 answers 403 rather than 404 for a missing key when the signer may not list the bucket.
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`download of ${object} returned HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
