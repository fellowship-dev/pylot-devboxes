import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { S3Send } from "./s3.js";
import { BrokerError } from "./errors.js";

export interface NativeCustody {
  claim(streamId: string, owner: string, predecessor?: string): Promise<void>;
}
const status = (err: unknown) => (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
const occupied = () => new BrokerError(409, "native_auth_owned", "native stream already consumed; proven terminated predecessor and latest protected state required");

/** Non-expiring ownership; transfer requires an operator-attested terminal predecessor. */
export function s3NativeCustody(s3: S3Send, bucket: string): NativeCustody {
  return {
    async claim(streamId, owner, predecessor) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(streamId)) throw new BrokerError(503, "native_auth_invalid", "dedicated native stream ID required");
      const key = `locks/native-codex/${streamId}`;
      let etag: string | undefined;
      if (predecessor) {
        // Reads fail hard. Missing or unauthorized state is never eligible for reseeding.
        const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })) as {
          ETag?: string; Body?: { transformToString(): Promise<string> };
        };
        if (!response.Body || !response.ETag) throw new Error("native custody storage invalid");
        const previous = JSON.parse(await response.Body.transformToString()) as { owner?: string };
        if (previous.owner !== predecessor || predecessor === owner) throw occupied();
        etag = response.ETag;
      }
      try {
        // Fresh claims need no GET/ListBucket; absent S3 keys may answer 403.
        await s3.send(new PutObjectCommand({
          Bucket: bucket, Key: key, Body: JSON.stringify({ owner }), ContentType: "application/json",
          ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" }),
        }));
      } catch (err) {
        if (status(err) === 409 || status(err) === 412) throw occupied();
        throw err;
      }
    },
  };
}
