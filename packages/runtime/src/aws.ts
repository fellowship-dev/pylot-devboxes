import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";

/**
 * Just enough AWS for the bake step: resolve credentials from the default
 * chain, sign one request with SigV4 and call Secrets Manager GetSecretValue.
 * No SDK, so the runtime bundle stays dependency-free.
 *
 * Credential chain, in the order the AWS SDKs use:
 *   1. env: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN
 *   2. container endpoint: AWS_CONTAINER_CREDENTIALS_RELATIVE_URI (on 169.254.170.2)
 *      or AWS_CONTAINER_CREDENTIALS_FULL_URI, with the Authorization header from
 *      AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE or AWS_CONTAINER_AUTHORIZATION_TOKEN
 *   3. instance metadata (IMDSv2) role credentials
 * The Lambda MicroVM docs do not say which of these the VM exposes; the M0
 * validation only showed that the default chain works.
 */

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type AwsFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface AwsEnvDeps {
  env: Record<string, string | undefined>;
  fetch: AwsFetch;
  readFile?: (path: string) => Promise<string>;
}

const ECS_HOST = "http://169.254.170.2";
const IMDS = "http://169.254.169.254";
/** Hosts a plain-http FULL_URI may name (same rule as the AWS SDK). */
const HTTP_CREDENTIAL_HOSTS = new Set(["localhost", "169.254.170.2", "169.254.170.23", "[fd00:ec2::23]", "[::1]"]);

export class AwsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AwsError";
  }
}

function fromJson(v: { AccessKeyId?: unknown; SecretAccessKey?: unknown; Token?: unknown }, source: string): AwsCredentials {
  if (typeof v.AccessKeyId !== "string" || typeof v.SecretAccessKey !== "string") throw new AwsError(`${source} returned no credentials`);
  return { accessKeyId: v.AccessKeyId, secretAccessKey: v.SecretAccessKey, ...(typeof v.Token === "string" ? { sessionToken: v.Token } : {}) };
}

function containerUrl(env: AwsEnvDeps["env"]): string | undefined {
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) return `${ECS_HOST}${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`;
  const full = env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  if (!full) return undefined;
  const url = new URL(full);
  const loopback = /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || HTTP_CREDENTIAL_HOSTS.has(url.hostname)))) {
    throw new AwsError(`AWS_CONTAINER_CREDENTIALS_FULL_URI host ${url.hostname} is not allowed over http`);
  }
  return full;
}

export async function resolveAwsCredentials(deps: AwsEnvDeps): Promise<AwsCredentials> {
  const { env } = deps;
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) };
  }
  const url = containerUrl(env);
  if (url) {
    const read = deps.readFile ?? ((p: string) => readFile(p, "utf8"));
    const token = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE ? (await read(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE)).trim() : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const res = await deps.fetch(url, { method: "GET", headers: token ? { authorization: token } : {}, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new AwsError(`container credential endpoint returned HTTP ${res.status}`);
    return fromJson((await res.json()) as object, "container credential endpoint");
  }
  // IMDSv2: session token first, then the role name, then its credentials.
  try {
    const t = await deps.fetch(`${IMDS}/latest/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "300" }, signal: AbortSignal.timeout(2_000) });
    if (!t.ok) throw new AwsError(`HTTP ${t.status}`);
    const headers = { "x-aws-ec2-metadata-token": await t.text() };
    const base = `${IMDS}/latest/meta-data/iam/security-credentials/`;
    const r = await deps.fetch(base, { method: "GET", headers, signal: AbortSignal.timeout(2_000) });
    if (!r.ok) throw new AwsError(`HTTP ${r.status}`);
    const role = (await r.text()).split("\n")[0]!.trim();
    const c = await deps.fetch(`${base}${encodeURIComponent(role)}`, { method: "GET", headers, signal: AbortSignal.timeout(2_000) });
    if (!c.ok) throw new AwsError(`HTTP ${c.status}`);
    return fromJson((await c.json()) as object, "instance metadata");
  } catch (err) {
    throw new AwsError(`no AWS credentials: env and container endpoint unset, instance metadata failed (${(err as Error).message})`);
  }
}

// ---- SigV4 ----

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as SigV4 requires. */
function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface SignInput {
  method: string;
  url: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  headers?: Record<string, string>;
  body?: string;
  /** Request time; defaults to now. */
  date?: Date;
}

/** Returns the request headers plus host, x-amz-date, x-amz-security-token (when present) and authorization. */
export function signV4(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const amzDate = (input.date ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...input.headers, host: url.host, "x-amz-date": amzDate };
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;

  const lower = Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")] as const);
  lower.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = lower.map(([k]) => k).join(";");
  const canonicalHeaders = lower.map(([k, v]) => `${k}:${v}\n`).join("");
  const path = url.pathname.split("/").map((seg) => uriEncode(decodeURIComponent(seg))).join("/") || "/";
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalRequest = [input.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, sha256(input.body ?? "")].join("\n");

  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  let key = hmac(`AWS4${input.credentials.secretAccessKey}`, day);
  for (const part of [input.region, input.service, "aws4_request"]) key = hmac(key, part);
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

// ---- Secrets Manager ----

/** Region from env, else from the secret ARN. */
export function secretRegion(secretId: string, env: AwsEnvDeps["env"]): string {
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || (secretId.startsWith("arn:") ? secretId.split(":")[3] : undefined);
  if (!region) throw new AwsError("set AWS_REGION or use a secret ARN");
  return region;
}

/**
 * GetSecretValue → SecretString: AWSCURRENT, or exactly `versionId` when given.
 * Errors carry the secret id, HTTP status and AWS error type, never the response body.
 */
export async function getSecretString(secretId: string, deps: AwsEnvDeps & { date?: Date; versionId?: string }): Promise<string> {
  const region = secretRegion(secretId, deps.env);
  const credentials = await resolveAwsCredentials(deps);
  const url = `https://secretsmanager.${region}.amazonaws.com/`;
  const body = JSON.stringify({ SecretId: secretId, ...(deps.versionId ? { VersionId: deps.versionId } : {}) });
  const headers = signV4({
    method: "POST",
    url,
    region,
    service: "secretsmanager",
    credentials,
    body,
    date: deps.date,
    headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "secretsmanager.GetSecretValue" },
  });
  delete headers.host; // fetch sets it
  const res = await deps.fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    let type = "";
    try {
      const t = ((await res.json()) as { __type?: unknown }).__type;
      if (typeof t === "string") type = ` ${t.split("#").pop()}`;
    } catch {
      /* not JSON */
    }
    throw new AwsError(`GetSecretValue ${secretId} returned HTTP ${res.status}${type}`);
  }
  const out = (await res.json()) as { SecretString?: unknown };
  if (typeof out.SecretString !== "string") throw new AwsError(`secret ${secretId} has no SecretString`);
  return out.SecretString;
}

/**
 * The recipe secrets bundle ({"ENV_NAME": "value", ...}, the broker's
 * `<workload secret prefix><recipe>` layout) narrowed to the names the recipe lists.
 */
/**
 * Where a bake reads recipe secrets: the build's secret id and the version it
 * recorded (DEVBOX_BAKE_SECRET_ID, DEVBOX_BAKE_SECRET_VERSION). Undefined when
 * the image bakes none. An id without a version is refused, never read as
 * the current version: what the image holds must be what its artifact names.
 */
export function bakeSecretPin(env: Record<string, string | undefined>): { secretId: string; versionId: string } | undefined {
  const secretId = env.DEVBOX_BAKE_SECRET_ID;
  if (!secretId) return undefined;
  const versionId = env.DEVBOX_BAKE_SECRET_VERSION;
  if (!versionId) throw new AwsError(`bake secret ${secretId} has no pinned version (DEVBOX_BAKE_SECRET_VERSION); rebuild the image with this pylot`);
  return { secretId, versionId };
}

export async function fetchRecipeSecrets(secretId: string, names: string[], deps: AwsEnvDeps & { date?: Date; versionId?: string }): Promise<Record<string, string>> {
  let bundle: unknown;
  try {
    bundle = JSON.parse(await getSecretString(secretId, deps));
  } catch (err) {
    if (err instanceof AwsError) throw err;
    throw new AwsError(`secret ${secretId} is not valid JSON`);
  }
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) throw new AwsError(`secret ${secretId} is not a JSON object`);
  const values = bundle as Record<string, unknown>;
  const missing = names.filter((n) => typeof values[n] !== "string");
  if (missing.length) throw new AwsError(`secret ${secretId} lacks ${missing.join(", ")}`);
  return Object.fromEntries(names.map((n) => [n, values[n] as string]));
}
