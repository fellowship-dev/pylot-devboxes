import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type ListObjectsV2CommandOutput } from "@aws-sdk/client-s3";
import { parseRuntimeInfo, type HarnessId, type RuntimeInfo } from "@pylot-devboxes/core";
import { isNotFound } from "./errors.js";

/**
 * Devbox state without tags (ADR 0006): running MicroVMs cannot be tagged, so
 * each devbox gets one JSON object, `devboxes/<devboxId>.json`, in the state
 * bucket. `list()` joins these with the substrate's live state.
 */

export const STATE_PREFIX = "devboxes/";

export interface DevboxMetadata {
  devboxId: string;
  /** The MicroVM id. */
  providerId: string;
  /** Recipe name. */
  recipe: string;
  harness: HarnessId;
  harnessAccess?: "direct" | "proxy";
  model?: string;
  restoreFrom?: string;
  createdAt: string;
  expiresAt: string;
  imageArn: string;
  imageVersion?: string;
  /** The AWS region the MicroVM runs in (KTD11), so a devbox id resolves to its region. Absent on older objects. */
  region?: string;
  /** Endpoint hostname reported by RunMicrovm; stable for the VM's life. */
  endpointHost?: string;
  /** Operator-only runtime capability; private metadata, never tags or DevboxInfo. */
  runtimeControlToken?: string;
  /** Caller tags from CreateDevboxConfig. */
  tags?: Record<string, string>;
  /** The runtime's capability report, recorded once a ready runtime was observed; null = legacy runtime. */
  runtime?: RuntimeInfo | null;
  /** Set by terminate() once termination is confirmed; the object stays so history survives. */
  terminatedAt?: string;
  /** The substrate's terminal stateReason, persisted by status and down because AWS forgets terminated VMs after about a day. */
  stateReason?: string;
}

interface S3Like {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any): Promise<any>;
}

const ID = /^[A-Za-z0-9_.-]{1,128}$/;

/** Ids are used as S3 keys; anything else is never looked up. */
export function isStateKeySafe(id: string): boolean {
  return ID.test(id) && id !== "." && id !== "..";
}

/** A top-level `devboxes/<id>.json` key with a usable id; anything else under the prefix is not metadata. */
export function isMetadataKey(key: string): boolean {
  if (!key.startsWith(STATE_PREFIX) || !key.endsWith(".json")) return false;
  const id = key.slice(STATE_PREFIX.length, -".json".length);
  return isStateKeySafe(id);
}

export function metadataKey(devboxId: string): string {
  if (!isStateKeySafe(devboxId)) throw new Error(`devbox id "${devboxId}" is not usable as a state key`);
  return `${STATE_PREFIX}${devboxId}.json`;
}

async function bodyText(body: unknown): Promise<string> {
  const b = body as { transformToString?: () => Promise<string> } | string | Uint8Array | undefined;
  if (typeof b === "string") return b;
  if (b instanceof Uint8Array) return new TextDecoder().decode(b);
  if (b && typeof b.transformToString === "function") return b.transformToString();
  throw new Error("S3 object has no readable body");
}

/** S3 rejected a conditional write: the object changed (412) or a concurrent conditional write raced it (409). */
function isWriteConflict(err: unknown): boolean {
  const e = (typeof err === "object" && err !== null ? err : {}) as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === "PreconditionFailed" || e.name === "ConditionalRequestConflict" || e.$metadata?.httpStatusCode === 412 || e.$metadata?.httpStatusCode === 409;
}

function parse(text: string): DevboxMetadata | undefined {
  try {
    const m = JSON.parse(text) as Partial<DevboxMetadata>;
    if (typeof m.devboxId !== "string" || typeof m.providerId !== "string" || typeof m.recipe !== "string") return undefined;
    if (m.runtimeControlToken !== undefined && (typeof m.runtimeControlToken !== "string" || !/^[a-f0-9]{64}$/.test(m.runtimeControlToken))) return undefined;
    if (m.region !== undefined && typeof m.region !== "string") delete m.region;
    // A malformed capability report reads as never observed; the rest of the object stays usable.
    if (m.runtime !== undefined && m.runtime !== null) {
      const runtime = parseRuntimeInfo(m.runtime);
      if (runtime) m.runtime = runtime;
      else delete m.runtime;
    }
    if (m.stateReason !== undefined && typeof m.stateReason !== "string") delete m.stateReason;
    return m as DevboxMetadata;
  } catch {
    return undefined;
  }
}

export interface MetadataStore {
  read(devboxId: string): Promise<DevboxMetadata | undefined>;
  write(meta: DevboxMetadata): Promise<void>;
  /**
   * Best-effort conditional read-modify-write: reads the object with its ETag
   * and writes `change(meta)` with If-Match, so a concurrent writer is never
   * overwritten. On a conflict it re-reads and retries once; if it still
   * conflicts it gives up. `change` returning undefined means "nothing to
   * write". Resolves true only when this call's write landed.
   */
  update(devboxId: string, change: (meta: DevboxMetadata) => DevboxMetadata | undefined): Promise<boolean>;
  /** Every metadata object under the prefix, including terminated ones. */
  list(): Promise<DevboxMetadata[]>;
}

export function createMetadataStore(s3: S3Like, bucket: string, concurrency = 8, warn: (m: string) => void = () => undefined): MetadataStore {
  async function read(devboxId: string): Promise<DevboxMetadata | undefined> {
    if (!isStateKeySafe(devboxId)) return undefined;
    return readKey(metadataKey(devboxId));
  }

  async function readKey(key: string): Promise<DevboxMetadata | undefined> {
    return (await readVersioned(key))?.meta;
  }

  async function readVersioned(key: string): Promise<{ meta?: DevboxMetadata; etag?: string } | undefined> {
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const meta = parse(await bodyText(res.Body));
      if (!meta) warn(`ignoring malformed devbox metadata s3://${bucket}/${key}`);
      return { meta, etag: typeof res.ETag === "string" ? res.ETag : undefined };
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw err;
    }
  }

  function body(meta: DevboxMetadata): string {
    return JSON.stringify(meta, null, 2) + "\n";
  }

  return {
    read,

    async write(meta) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: metadataKey(meta.devboxId),
          Body: body(meta),
          ContentType: "application/json",
        }),
      );
    },

    async update(devboxId, change) {
      if (!isStateKeySafe(devboxId)) return false;
      const key = metadataKey(devboxId);
      for (let attempt = 0; attempt < 2; attempt++) {
        const cur = await readVersioned(key);
        // Without an ETag there is no safe conditional write; skip rather than clobber.
        if (!cur?.meta || !cur.etag) return false;
        const next = change(cur.meta);
        if (!next) return false;
        try {
          await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body(next), ContentType: "application/json", IfMatch: cur.etag }));
          return true;
        } catch (err) {
          if (!isWriteConflict(err)) throw err;
        }
      }
      return false;
    },

    async list() {
      const keys: string[] = [];
      let token: string | undefined;
      for (let i = 0; i < 10_000; i++) {
        const res = (await s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: STATE_PREFIX, Delimiter: "/", ...(token ? { ContinuationToken: token } : {}) }),
        )) as Pick<ListObjectsV2CommandOutput, "Contents" | "NextContinuationToken" | "IsTruncated">;
        // KTD14: only top-level devboxes/<id>.json is metadata. The delimiter rolls nested evidence
        // objects up into CommonPrefixes, which are ignored, so they are never read or warned about.
        for (const o of res.Contents ?? []) if (o.Key && isMetadataKey(o.Key)) keys.push(o.Key);
        token = res.IsTruncated === false ? undefined : (res.NextContinuationToken ?? undefined);
        if (!token) break;
      }
      const out: (DevboxMetadata | undefined)[] = new Array(keys.length);
      let next = 0;
      const worker = async () => {
        while (next < keys.length) {
          const i = next++;
          out[i] = await readKey(keys[i]!);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, keys.length) }, worker));
      return out.filter((m): m is DevboxMetadata => m !== undefined);
    },
  };
}
