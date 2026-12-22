import { randomUUID } from "node:crypto";
import type { S3Client } from "@aws-sdk/client-s3";
import type { Broker, FunctionUrlEvent } from "../handler.js";
import { brokerFromEnv } from "../lambda.js";
import type { WorkloadSecretManager } from "../workload-secrets.js";

/**
 * Test support (not shipped): Secrets Manager and S3 at the client.send()
 * level, so the real adapters' command inputs are what is exercised, and an
 * in-process fetch that serves a broker's operator URL to the real CLI client.
 */

export const NS = "pylot-devboxes";
export const PREFIX = `${NS}/workloads/recipes/`;
export const SIGNING = `${NS}/broker/signing-keys`;
export const FP_NAME = `${NS}/broker/fingerprint-key`;
export const KEY = "k".repeat(40);
export const FP_KEY = "synthetic-fingerprint-key".padEnd(48, "f");
export const ENV = { BROKER_MODE: "operator", SECRET_PREFIX: NS, BUCKET_NAME: "bucket" };
const WRITES = ["CreateSecret", "PutSecretValue", "UpdateSecretVersionStage"];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Input = Record<string, any>;
export type Hook = (op: string, input: Input) => Promise<void> | void;
export const awsError = (name: string, status = 400, message = name) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });

/**
 * Secrets Manager at the client.send() level, so the real adapter's command
 * inputs are what is exercised. Models version tokens, unique staging labels,
 * AWSPREVIOUS bookkeeping, create-if-absent and the RemoveFromVersionId compare.
 */
export class FakeAsm {
  secrets = new Map<string, { versions: Map<string, { text: string; stages: Set<string>; created: number }>; created: number; changed: number }>();
  calls: { op: string; input: Input }[] = [];
  /** Broken-control switch: false ignores RemoveFromVersionId. */
  compare = true;
  before?: Hook;
  after?: Hook;
  /** Every new version gets the same CreatedDate (the provider's timestamps need not order versions). */
  freezeCreated = false;
  /** The next n reads of a workload bundle answer not-found: an eventually consistent read that misses a fresh write. */
  staleReads = 0;
  /** The next `left` describes of a workload bundle answer this older stage map: a read that has not caught up. */
  staleDescribe?: { versions: Record<string, string[]>; left: number };
  private t = Date.parse("2026-01-01T00:00:00Z");
  /** Answers by-id reads without a CreatedDate. */
  omitCreatedDate = false;
  /** The next `left` by-id reads of `versionId` answer `text` instead (a read that does not show the stored version). */
  readOverride?: { versionId: string; text: string; left: number };
  /** Provider time: strictly increasing, and never behind the (possibly faked) test clock. */
  private tick() {
    return (this.t = Math.max(this.t + 1000, Date.now()));
  }
  private created() {
    return this.freezeCreated ? Date.parse("2026-01-01T00:00:00Z") : this.tick();
  }

  seed(name: string, value: unknown, text = JSON.stringify(value)) {
    const at = this.tick();
    this.secrets.set(name, { versions: new Map([[randomUUID(), { text, stages: new Set(["AWSCURRENT"]), created: at }]]), created: at, changed: at });
  }
  holder(name: string, stage = "AWSCURRENT") {
    return [...this.secrets.get(name)!.versions].find(([, v]) => v.stages.has(stage))?.[0];
  }
  current(name: string) {
    const s = this.secrets.get(name);
    return s && [...s.versions.values()].find((v) => v.stages.has("AWSCURRENT"))?.text;
  }
  writes() {
    return this.calls.filter((c) => WRITES.includes(c.op));
  }
  bundleCalls() {
    return this.calls.filter((c) => String(c.input.SecretId ?? c.input.Name).startsWith(PREFIX));
  }

  private move(name: string, label: string, to: string) {
    const s = this.secrets.get(name)!;
    const from = this.holder(name, label);
    if (from) s.versions.get(from)!.stages.delete(label);
    if (label === "AWSCURRENT" && from && from !== to) {
      for (const v of s.versions.values()) v.stages.delete("AWSPREVIOUS");
      s.versions.get(from)!.stages.add("AWSPREVIOUS");
    }
    s.versions.get(to)!.stages.add(label);
    s.changed = this.tick();
  }

  async send(command: { constructor: { name: string }; input: Input }) {
    const op = command.constructor.name.replace(/Command$/, "");
    const input = command.input;
    this.calls.push({ op, input });
    await this.before?.(op, input);
    if ((op === "DescribeSecret" || op === "GetSecretValue") && String(input.SecretId).startsWith(PREFIX) && this.staleReads > 0) {
      this.staleReads--;
      throw awsError("ResourceNotFoundException");
    }
    const out = this.apply(op, input);
    await this.after?.(op, input);
    return out;
  }

  private apply(op: string, i: Input): unknown {
    const s = this.secrets.get(i.SecretId ?? i.Name);
    if (op === "CreateSecret") {
      if (s) {
        if (s.versions.get(i.ClientRequestToken)?.text === i.SecretString) return {};
        throw awsError("ResourceExistsException");
      }
      const at = this.created();
      this.secrets.set(i.Name, { versions: new Map([[i.ClientRequestToken, { text: i.SecretString, stages: new Set(["AWSCURRENT"]), created: at }]]), created: at, changed: at });
      return { VersionId: i.ClientRequestToken };
    }
    if (!s) throw awsError("ResourceNotFoundException");
    switch (op) {
      case "GetSecretValue": {
        const id = i.VersionId ?? this.holder(i.SecretId, i.VersionStage ?? "AWSCURRENT");
        const v = id && s.versions.get(id);
        if (!v) throw awsError("ResourceNotFoundException");
        if (this.readOverride && this.readOverride.versionId === i.VersionId && this.readOverride.left > 0) {
          this.readOverride.left--;
          return { SecretString: this.readOverride.text, VersionId: id, VersionStages: [...v.stages], CreatedDate: new Date(v.created) };
        }
        return { SecretString: v.text, VersionId: id, VersionStages: [...v.stages], ...(this.omitCreatedDate ? {} : { CreatedDate: new Date(v.created) }) };
      }
      case "DescribeSecret":
        if (this.staleDescribe && this.staleDescribe.left > 0) {
          this.staleDescribe.left--;
          return { VersionIdsToStages: this.staleDescribe.versions, CreatedDate: new Date(s.created), LastChangedDate: new Date(s.changed) };
        }
        return {
          VersionIdsToStages: Object.fromEntries([...s.versions].filter(([, v]) => v.stages.size > 0).map(([id, v]) => [id, [...v.stages]])),
          CreatedDate: new Date(s.created),
          LastChangedDate: new Date(s.changed),
        };
      case "PutSecretValue": {
        const old = s.versions.get(i.ClientRequestToken);
        if (old) {
          if (old.text === i.SecretString) return {};
          throw awsError("ResourceExistsException");
        }
        s.versions.set(i.ClientRequestToken, { text: i.SecretString, stages: new Set(), created: this.created() });
        for (const label of i.VersionStages ?? ["AWSCURRENT"]) this.move(i.SecretId, label, i.ClientRequestToken);
        return { VersionId: i.ClientRequestToken };
      }
      case "UpdateSecretVersionStage": {
        if (!s.versions.has(i.MoveToVersionId)) throw awsError("InvalidParameterException");
        const holder = this.holder(i.SecretId, i.VersionStage);
        if (this.compare && holder && holder !== i.RemoveFromVersionId) throw awsError("InvalidParameterException");
        this.move(i.SecretId, i.VersionStage, i.MoveToVersionId);
        return {};
      }
    }
    throw new Error(`unexpected ${op}`);
  }
}

export class FakeS3 {
  objects = new Map<string, { body: string; etag: string }>();
  ops: { op: string; key: string }[] = [];
  failPut?: (key: string) => boolean;
  failList?: (prefix: string) => boolean;
  /** Runs before a put is applied (e.g. a concurrent writer settling the same object first). */
  beforePut?: (key: string, input: Input) => void;
  /** Runs after a get is answered (e.g. another writer acting between two reads). */
  afterGet?: (key: string) => Promise<void> | void;
  private n = 0;
  async send(command: { constructor: { name: string }; input: Input }) {
    const name = command.constructor.name;
    const i = command.input;
    this.ops.push({ op: name, key: i.Key });
    let o = this.objects.get(i.Key);
    if (name === "GetObjectCommand") {
      if (!o) {
        await this.afterGet?.(i.Key);
        throw awsError("NoSuchKey", 404);
      }
      const out = { ETag: o.etag, Body: { transformToString: async () => o.body } };
      await this.afterGet?.(i.Key);
      return out;
    }
    if (name === "ListObjectsV2Command") {
      if (this.failList?.(i.Prefix)) throw awsError("InternalError", 500);
      return { Contents: [...this.objects.keys()].filter((k) => k.startsWith(i.Prefix ?? "")).sort().map((Key) => ({ Key })), IsTruncated: false };
    }
    if (name === "PutObjectCommand") {
      if (this.failPut?.(i.Key)) throw awsError("InternalError", 500);
      this.beforePut?.(i.Key, i);
      o = this.objects.get(i.Key);
      if ((i.IfNoneMatch === "*" && o) || (i.IfMatch && o?.etag !== i.IfMatch)) throw awsError("PreconditionFailed", 412);
      const etag = `"e${++this.n}"`;
      this.objects.set(i.Key, { body: String(i.Body), etag });
      return { ETag: etag };
    }
    throw new Error(`unexpected ${name}`);
  }
  puts() {
    return this.ops.filter((o) => o.op === "PutObjectCommand");
  }
  dump() {
    return JSON.stringify([...this.objects]);
  }
  /** Overwrites an object as another writer would (a new ETag). */
  overwrite(key: string, body: string) {
    this.objects.set(key, { body, etag: `"e${++this.n}"` });
  }
}

/**
 * `retryingWrites`: creates go through the ordinary (retrying) client, so a refusal may answer an SDK retry of a
 * request that already succeeded. By default creates use the single-attempt client, as the Lambda wiring does: each
 * fake send is exactly one attempt.
 */
export function world(fpKey = FP_KEY, opts: { retryingWrites?: boolean } = {}) {
  const asm = new FakeAsm();
  const s3 = new FakeS3();
  asm.seed(SIGNING, { current: KEY });
  asm.seed(FP_NAME, { key: fpKey });
  const clients = { secretsManager: asm, ...(opts.retryingWrites ? {} : { secretsManagerSingleAttempt: asm }), s3: s3 as unknown as S3Client };
  // Each call is a separate Lambda container: its own warm caches, the same provider and bucket.
  return { asm, s3, operator: () => brokerFromEnv(ENV, clients), devbox: () => brokerFromEnv({ ...ENV, BROKER_MODE: "devbox", TELEMETRY_SINKS: "none" }, clients) };
}

export function event(path: string, body: unknown, opts: { iam?: boolean; method?: string; token?: string; raw?: Buffer } = {}): FunctionUrlEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    body: opts.raw ? opts.raw.toString("base64") : body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    isBase64Encoded: !!opts.raw,
    requestContext: {
      http: { method: opts.method ?? "POST", path, protocol: "HTTP/1.1", sourceIp: "192.0.2.1", userAgent: "t" },
      ...(opts.iam === false ? {} : { authorizer: { iam: { userArn: "arn:aws:iam::000000000000:user/op", accountId: "000000000000" } } }),
    },
  } as unknown as FunctionUrlEvent;
}

/** A fetch that serves `broker` (operator mode) as its IAM-authenticated Function URL would. */
export function operatorFetch(broker: () => Broker): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const res = await broker().handle(event(url.pathname, typeof init?.body === "string" ? init.body : undefined, { method: init?.method ?? "GET" }));
    return new Response(res.body ?? "", { status: res.statusCode ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/**
 * The workload secret metadata store as an explicit stub: these tests cover
 * the other routes, so every declaration matches and every grant is on
 * record. The real manager (and its refusals) is driven in workload-secrets.test.ts.
 */
export function metadataStub(): WorkloadSecretManager & { assignments: unknown[]; deliveries: unknown[] } {
  const assignments: unknown[] = [];
  const deliveries: unknown[] = [];
  const unused = async (): Promise<never> => {
    throw new Error("not used by these tests");
  };
  return {
    assignments,
    deliveries,
    list: unused,
    set: unused,
    declarations: unused,
    sync: unused,
    prepareBuild: unused,
    checkSession: async () => 1,
    recordAssignment: async (a) => void assignments.push(a),
    requireGrant: async () => undefined,
    recordDelivery: async (d) => void deliveries.push(d),
  };
}
