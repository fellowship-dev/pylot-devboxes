import { createHash } from "node:crypto";
import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";
import {
  BROKER_API_VERSION,
  BROKER_ROUTES,
  type BrokerVersionResponse,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type WorkloadBuildRequest,
  type WorkloadBuildResponse,
  type WorkloadDeclarationsResponse,
  type WorkloadDeclarationsSyncRequest,
  type WorkloadDeclarationsSyncResponse,
  type WorkloadSecretListRequest,
  type WorkloadSecretListResponse,
  type WorkloadSecretSetRequest,
  type WorkloadSecretSetResponse,
} from "@pylot-devboxes/core";

/** What GET /v1/version told us. */
export type BrokerVersionProbe =
  | { kind: "ok"; info: BrokerVersionResponse }
  /** 404: the broker was deployed before it reported a version. */
  | { kind: "legacy" }
  /** Could not ask (denied, network, unexpected reply); the version is unknown. */
  | { kind: "error"; status?: number; message: string };

/** Operator-side broker API (docs/adr/0003-broker-trust-model.md). */
export interface BrokerClient {
  createSession(req: CreateSessionRequest): Promise<CreateSessionResponse>;
  /** Required: a session is created only after the broker's capabilities are verified (checkBrokerVersion). */
  version(): Promise<BrokerVersionProbe>;
  /** Metadata-only workload secret inventory, with declarations, assignments, artifacts and deliveries. */
  listWorkloadSecrets(req: WorkloadSecretListRequest): Promise<WorkloadSecretListResponse>;
  /** One-way update of one key; a reply that is not yet settled (202) is still a result. */
  setWorkloadSecret(req: WorkloadSecretSetRequest): Promise<WorkloadSecretSetResponse>;
  /** The registered recipe declaration snapshot (read-only). */
  declarations(): Promise<WorkloadDeclarationsResponse>;
  syncDeclarations(req: WorkloadDeclarationsSyncRequest): Promise<WorkloadDeclarationsSyncResponse>;
  /** Before an image build: checks the declaration and records the secrets the image will hold. */
  prepareBuild(req: WorkloadBuildRequest): Promise<WorkloadBuildResponse>;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}
export type CredentialProvider = () => Promise<AwsCredentials>;

export interface SignedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** Region of a Lambda Function URL host: `<id>.lambda-url.<region>.on.aws`. */
export function functionUrlRegion(url: string): string | undefined {
  return /\.lambda-url\.([a-z0-9-]+)\.on\.aws$/.exec(new URL(url).hostname)?.[1];
}

/**
 * Sign a request with SigV4. Defaults to service "lambda" (Function URLs with
 * AWS_IAM auth, which require the payload hash as x-amz-content-sha256 on
 * POST bodies); CloudWatch Logs passes "logs".
 */
export async function signRequest(
  req: SignedRequest,
  opts: { region: string; credentials: CredentialProvider | AwsCredentials; now?: Date; service?: string },
): Promise<SignedRequest> {
  const url = new URL(req.url);
  const signer = new SignatureV4({
    service: opts.service ?? "lambda",
    region: opts.region,
    credentials: opts.credentials,
    sha256: Sha256,
  });
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => (query[k] = v));
  const signed = await signer.sign(
    {
      method: req.method,
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: url.pathname,
      query,
      headers: { ...req.headers, host: url.host },
      ...(req.body !== undefined ? { body: req.body } : {}),
    },
    { ...(opts.now ? { signingDate: opts.now } : {}) },
  );
  return { ...req, headers: signed.headers as Record<string, string> };
}

export class BrokerError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The broker's error code (`{"error":{"code"}}`), when the reply came from the broker itself. */
    readonly code?: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

/**
 * A 403 from the Function URL layer (IAM), not from the broker: AWS answers
 * `{"Message":"Forbidden. ..."}`, the broker always `{"error":{...}}`.
 */
export function isIamDenied(status: number, text: string): boolean {
  return status === 403 && !/"error"\s*:/.test(text);
}

export const IAM_DENIED_HINT =
  "the operator URL refused this AWS identity. Right after a `cdk deploy`, IAM changes can take a few minutes to propagate: retry shortly. " +
  "Otherwise attach the stack's OperatorPolicy (lambda:InvokeFunctionUrl and lambda:InvokeFunction on the operator function) to this identity. " +
  "Check which identity this shell selects: keys left in AWS_ACCESS_KEY_ID (such as a retired bootstrap key) are used whenever AWS_PROFILE is unset; " +
  "select the operator with: unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=<namespace>-operator";

/** Retry delay for one IAM-propagation retry of session creation. */
export const IAM_RETRY_DELAY_MS = 5000;

function brokerCode(text: string): string | undefined {
  return brokerReply(text)?.code;
}

/** The broker's own `{"error":{"code","message"}}`, when the reply is one. */
function brokerReply(text: string): { code: string; message?: string } | undefined {
  try {
    const e = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }).error;
    return typeof e?.code === "string" ? { code: e.code, ...(typeof e.message === "string" ? { message: e.message } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** An operator URL as the client addresses it: trailing slashes are not part of the endpoint. */
export function brokerBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Whether two configured operator URLs are the same broker (one workload secret inventory). */
export function sameBroker(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && brokerBaseUrl(a) === brokerBaseUrl(b);
}

export function sigv4BrokerClient(opts: {
  url: string;
  region?: string;
  credentials: CredentialProvider;
  fetch?: typeof fetch;
  /** This CLI's release, sent with session requests so the broker can explain a skew. */
  clientVersion?: string;
  /** Delay before the single retry of a session request the Function URL denied (IAM propagation). */
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): BrokerClient {
  const fetchImpl = opts.fetch ?? fetch;
  const region = functionUrlRegion(opts.url) ?? opts.region;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const base = brokerBaseUrl(opts.url);

  async function send(method: "GET" | "POST", path: string, body?: string): Promise<{ status: number; ok: boolean; text: string }> {
    if (!region) throw new Error("broker region unknown: set region in config or use a Function URL");
    const signed = await signRequest(
      {
        url: base + path,
        method,
        headers: {
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          "x-amz-content-sha256": createHash("sha256").update(body ?? "").digest("hex"),
        },
        ...(body !== undefined ? { body } : {}),
      },
      { region, credentials: opts.credentials },
    );
    const headers = { ...signed.headers };
    delete headers.host; // fetch sets it
    const res = await fetchImpl(signed.url, { method, headers, ...(body !== undefined ? { body } : {}) });
    return { status: res.status, ok: res.ok, text: await res.text() };
  }

  /** A refusal the operator acts on (a stale declaration, a concurrent sync) reads as the broker's own sentence. Only the reply is quoted, never the request. */
  function failure(path: string, res: { status: number; text: string }): BrokerError {
    const reply = res.status === 409 ? brokerReply(res.text) : undefined;
    if (reply?.message) return new BrokerError(res.status, `${reply.message.slice(0, 500)} (broker POST ${path}: HTTP 409 ${reply.code})`, reply.code);
    const detail = `broker POST ${path}: HTTP ${res.status}${res.text ? `: ${res.text.slice(0, 300)}` : ""}`;
    return new BrokerError(res.status, isIamDenied(res.status, res.text) ? `${detail}\nhint: ${IAM_DENIED_HINT}` : detail, brokerCode(res.text));
  }

  /** One operator route: JSON in, JSON out, a BrokerError (with the broker's code) otherwise. */
  async function post<T>(path: string, req: unknown): Promise<T> {
    const res = await send("POST", path, JSON.stringify(req));
    if (!res.ok) throw failure(path, res);
    return JSON.parse(res.text) as T;
  }

  let probed: BrokerVersionProbe | undefined;
  return {
    listWorkloadSecrets: (req) => post(BROKER_ROUTES.workloadSecretsList, req),
    setWorkloadSecret: (req) => post(BROKER_ROUTES.workloadSecretsSet, req),
    declarations: () => post(BROKER_ROUTES.workloadDeclarations, {}),
    syncDeclarations: (req) => post(BROKER_ROUTES.workloadDeclarationsSync, req),
    prepareBuild: (req) => post(BROKER_ROUTES.workloadSecretsBuild, req),
    async createSession(req) {
      const body = JSON.stringify({ ...req, clientApi: BROKER_API_VERSION, ...(opts.clientVersion ? { clientVersion: opts.clientVersion } : {}) });
      let res = await send("POST", BROKER_ROUTES.sessions, body);
      if (isIamDenied(res.status, res.text)) {
        // Once: a stack update's IAM change may not have propagated yet.
        await sleep(opts.retryDelayMs ?? IAM_RETRY_DELAY_MS);
        res = await send("POST", BROKER_ROUTES.sessions, body);
      }
      if (!res.ok) throw failure(BROKER_ROUTES.sessions, res);
      return JSON.parse(res.text) as CreateSessionResponse;
    },
    async version() {
      // A definite answer holds for this client's lifetime; an error is asked again next time.
      if (probed) return probed;
      let res: { status: number; ok: boolean; text: string };
      try {
        res = await send("GET", BROKER_ROUTES.version);
      } catch (err) {
        return { kind: "error", message: (err as Error).message };
      }
      if (res.status === 404) return (probed = { kind: "legacy" });
      if (!res.ok) return { kind: "error", status: res.status, message: `HTTP ${res.status}${res.text ? `: ${res.text.slice(0, 200)}` : ""}` };
      try {
        const v = JSON.parse(res.text) as Partial<BrokerVersionResponse>;
        if (typeof v.apiVersion !== "number" || !Array.isArray(v.features)) throw new Error("not a version reply");
        return (probed = { kind: "ok", info: { apiVersion: v.apiVersion, features: v.features.filter((f): f is string => typeof f === "string"), minClientApi: typeof v.minClientApi === "number" ? v.minClientApi : 1 } });
      } catch {
        return { kind: "error", status: res.status, message: "unexpected version reply" };
      }
    },
  };
}

/** Default AWS credential chain (env, SSO, profiles, instance roles). Loaded lazily. */
export async function defaultCredentials(): Promise<CredentialProvider> {
  const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");
  return fromNodeProviderChain() as CredentialProvider;
}
