import { once } from "node:events";
import type { Writable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createBroker, type Broker, type FunctionUrlEvent, type FunctionUrlResult } from "./handler.js";
import type { ResponseSink } from "./proxy.js";
import { consoleLogger } from "./redact.js";
import { s3NativeCustody } from "./native-custody.js";
import { s3ConditionalStore, s3Presigner, s3PutIfAbsent } from "./s3.js";
import { BrokerSecrets, CachedSecretSource, DEFAULT_SECRET_PREFIX, SecretsManagerSource } from "./secrets.js";
import { telemetryFromEnv } from "./telemetry.js";
import { parsePrices } from "./usage.js";
import { createWorkloadSecrets } from "./workload-secrets.js";

/**
 * Lambda entry points, configured from the environment the stack sets:
 *   operator function → `handler` (buffered)
 *   devbox function   → `streamHandler` (Function URL InvokeMode RESPONSE_STREAM)
 *
 * SECRET_PREFIX is the stack namespace; WORKLOAD_SECRET_PREFIX (default
 * <SECRET_PREFIX>/workloads/recipes/) is the only place recipe secrets are read.
 * BUCKET_NAME: devbox mode presigns, stores telemetry and records credential
 * deliveries there; operator mode keeps the workload secret catalog, recipe
 * declarations, assignments and artifacts under workload-secrets/.
 *
 * Telemetry (devbox mode): TELEMETRY_SINKS (comma list, default "log"),
 * TELEMETRY_<SINK>_<KEY> per-sink config, TELEMETRY_PRICES (JSON price table).
 */

export const CODEX_LOCK_KEY = "locks/codex-refresh";

/** AWS clients, injectable so tests can run several containers against one provider. */
export interface BrokerClients {
  secretsManager?: Pick<SecretsManagerClient, "send">;
  /** Without retries, for creates whose refusal must answer the one request sent. Default: a client with maxAttempts 1. */
  secretsManagerSingleAttempt?: Pick<SecretsManagerClient, "send">;
  s3?: S3Client;
}

export function brokerFromEnv(env: NodeJS.ProcessEnv = process.env, clients: BrokerClients = {}): Broker {
  const mode = env.BROKER_MODE;
  if (mode !== "operator" && mode !== "devbox") throw new Error("BROKER_MODE must be operator or devbox");
  const ttl = Number(env.SECRET_CACHE_TTL_MS ?? "");
  const raw = new SecretsManagerSource(clients.secretsManager, clients.secretsManagerSingleAttempt ?? (clients.secretsManager ? undefined : new SecretsManagerClient({ maxAttempts: 1 })));
  // Protected fixed-purpose secrets are cached per container; workload bundles are read uncached on every
  // request, so no container's cache serves an older bundle (visibility follows Secrets Manager's reads).
  const secrets = new BrokerSecrets(new CachedSecretSource(raw, Number.isFinite(ttl) && ttl > 0 ? ttl : undefined), env.SECRET_PREFIX || DEFAULT_SECRET_PREFIX, env.WORKLOAD_SECRET_PREFIX || undefined, raw);
  const maxTtl = Number(env.MAX_SESSION_TTL_SECONDS ?? "");
  const bucket = env.BUCKET_NAME;
  const s3 = bucket ? (clients.s3 ?? new S3Client({})) : undefined;
  const prices = parsePrices(env.TELEMETRY_PRICES);
  return createBroker({
    mode,
    secrets,
    ...(mode === "devbox" ? { telemetry: telemetryFromEnv(env, { log: consoleLogger, secret: (sink) => secrets.telemetry(sink) }) } : {}),
    ...(prices ? { prices } : {}),
    ...(Number.isInteger(maxTtl) && maxTtl > 0 ? { maxTtlSeconds: maxTtl } : {}),
    ...(mode === "operator" && s3 && bucket ? { workloadSecrets: createWorkloadSecrets({ secrets, provider: raw, store: s3ConditionalStore(s3, bucket), log: consoleLogger }) } : {}),
    ...(mode === "devbox" && s3 && bucket
      ? {
          // Delivery records only: the devbox role may create objects under workload-secrets/deliveries/, nothing else there.
          workloadSecrets: createWorkloadSecrets({ secrets, provider: raw, store: s3ConditionalStore(s3, bucket), log: consoleLogger }),
          presign: s3Presigner(s3, bucket),
          nativeCustody: s3NativeCustody(s3, bucket),
          usageStore: s3PutIfAbsent(s3, bucket),
          contextStore: s3PutIfAbsent(s3, bucket),
          debugStore: s3PutIfAbsent(s3, bucket),
        }
      : {}),
  });
}

/** Adapts a Lambda response stream to a ResponseSink, honoring backpressure. */
export function writableSink(stream: Writable, withMeta: (s: Writable, meta: { statusCode: number; headers: Record<string, string> }) => Writable): ResponseSink {
  let out: Writable | undefined;
  return {
    head(statusCode, headers) {
      out = withMeta(stream, { statusCode, headers });
    },
    async write(chunk) {
      if (out && !out.write(chunk)) await once(out, "drain");
    },
    end() {
      (out ?? stream).end();
    },
  };
}

let broker: Broker | undefined;

export async function handler(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
  broker ??= brokerFromEnv();
  return broker.handle(event);
}

/** Globals the Node.js Lambda runtime provides for response streaming. */
interface AwsLambdaGlobal {
  streamifyResponse(fn: (event: FunctionUrlEvent, stream: Writable) => Promise<void>): unknown;
  HttpResponseStream: { from(stream: Writable, meta: { statusCode: number; headers: Record<string, string> }): Writable };
}
const awslambda = (globalThis as { awslambda?: Partial<AwsLambdaGlobal> }).awslambda;

/** Undefined outside the Lambda runtime. */
export const streamHandler =
  typeof awslambda?.streamifyResponse === "function"
    ? awslambda.streamifyResponse(async (event, stream) => {
        broker ??= brokerFromEnv();
        await broker.stream(event, writableSink(stream, (s, meta) => awslambda.HttpResponseStream!.from(s, meta)));
      })
    : undefined;
