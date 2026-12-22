import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";

/** The one S3Client method the broker uses; tests pass a fake. */
export interface S3Send {
  send(command: unknown): Promise<unknown>;
}

/** Presigned URL for one object. */
export type Presigner = (op: "get" | "put", key: string, expiresInSeconds: number) => Promise<string>;

export function s3Presigner(client: S3Client, bucket: string): Presigner {
  return async (op, key, expiresIn) => {
    // Loaded on first use so the other routes do not depend on the presigner package.
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    const command = op === "put" ? new PutObjectCommand({ Bucket: bucket, Key: key }) : new GetObjectCommand({ Bucket: bucket, Key: key });
    return getSignedUrl(client, command, { expiresIn });
  };
}

/** Releases a held lock. */
export type Release = () => Promise<void>;
/** Try once to take the lock; `undefined` means someone else holds it. */
export type TryLock = () => Promise<Release | undefined>;

export const STALE_LOCK_MS = 60_000;

const status = (err: unknown) => (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
/** 412: the condition failed; 409: a concurrent conditional write won. */
const lost = (err: unknown) => status(err) === 412 || status(err) === 409;

/**
 * A mutex across Lambda containers: an S3 object created with
 * `If-None-Match: *`. A lock older than STALE_LOCK_MS is broken with an
 * `If-Match` delete on its ETag, so a breaker can never delete a fresh lock
 * someone else just took.
 */
export function s3Lock(s3: S3Send, bucket: string, key: string, clock: () => number = Date.now): TryLock {
  const put = async (): Promise<Release | undefined> => {
    try {
      const out = (await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: String(clock()), IfNoneMatch: "*" }))) as { ETag?: string };
      return async () => {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, ...(out.ETag ? { IfMatch: out.ETag } : {}) })).catch(() => undefined);
      };
    } catch (err) {
      if (lost(err)) return undefined;
      throw err;
    }
  };
  return async () => {
    const held = await put();
    if (held) return held;
    let head: { ETag?: string; LastModified?: Date };
    try {
      head = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }))) as typeof head;
    } catch (err) {
      if (status(err) === 404) return put();
      throw err;
    }
    if (!head.LastModified || clock() - head.LastModified.getTime() <= STALE_LOCK_MS) return undefined;
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key, ...(head.ETag ? { IfMatch: head.ETag } : {}) }));
    } catch (err) {
      if (lost(err) || status(err) === 404) return undefined;
      throw err;
    }
    return put();
  };
}

/**
 * Immutable writes for turn records: `If-None-Match: *` so a replayed or
 * forged second report for the same turn can never overwrite the first.
 * Resolves false when the object already exists.
 */
export function s3PutIfAbsent(s3: S3Send, bucket: string): (key: string, body: string) => Promise<boolean> {
  return async (key, body) => {
    try {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: "application/json", IfNoneMatch: "*" }));
      return true;
    } catch (err) {
      if (lost(err)) return false;
      throw err;
    }
  };
}

/** Revisioned metadata objects: reads return the ETag, writes are conditional on it. */
export interface ConditionalStore {
  /** Undefined when the object does not exist. */
  get(key: string): Promise<{ body: string; etag: string } | undefined>;
  /** `etag` undefined: create-only (`If-None-Match: *`). Resolves the new ETag, or undefined when the condition lost to another writer. */
  put(key: string, body: string, etag: string | undefined): Promise<string | undefined>;
  /** Every key under `prefix` (all pages). */
  list(prefix: string): Promise<string[]>;
}

/**
 * The bucket as a ConditionalStore (If-Match / If-None-Match, as s3Lock).
 * A missing object reads as 404 only with s3:ListBucket on its prefix; a 403
 * is an error, never "absent".
 */
export function s3ConditionalStore(s3: S3Send, bucket: string): ConditionalStore {
  return {
    async get(key) {
      let out: { ETag?: string; Body?: { transformToString(): Promise<string> } };
      try {
        out = (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))) as typeof out;
      } catch (err) {
        if (status(err) === 404 || (err as { name?: string })?.name === "NoSuchKey") return undefined;
        throw err;
      }
      if (!out.Body || !out.ETag) throw new Error(`s3 object ${key} has no body or ETag`);
      return { body: await out.Body.transformToString(), etag: out.ETag };
    },
    async put(key, body, etag) {
      try {
        const out = (await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: "application/json", ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" }) }))) as { ETag?: string };
        if (!out.ETag) throw new Error(`s3 put of ${key} returned no ETag`);
        return out.ETag;
      } catch (err) {
        if (lost(err)) return undefined;
        throw err;
      }
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      for (let page = 0; page < 10_000; page++) {
        const out = (await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ...(token ? { ContinuationToken: token } : {}) }))) as { Contents?: { Key?: string }[]; IsTruncated?: boolean; NextContinuationToken?: string };
        for (const o of out.Contents ?? []) if (o.Key) keys.push(o.Key);
        if (!out.IsTruncated || !out.NextContinuationToken) return keys;
        token = out.NextContinuationToken;
      }
      throw new Error(`listing ${prefix} did not terminate`);
    },
  };
}
