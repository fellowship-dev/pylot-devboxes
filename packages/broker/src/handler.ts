import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import {
  ABORT_PHASES,
  BROKER_API_VERSION,
  BROKER_FEATURES,
  BROKER_MIN_CLIENT_API,
  BROKER_MIN_SECRETS_CLIENT_API,
  BROKER_ROUTES,
  RECIPE_NAME_PATTERN,
  TURN_ABORT_REASONS,
  WORKLOAD_SECRET_DECLARATIONS_FEATURE,
  WORKLOAD_SECRET_MANAGEMENT_FEATURE,
  WORKLOAD_DECLARATIONS_BODY_MAX_BYTES,
  WORKLOAD_SECRET_BUILD_BODY_MAX_BYTES,
  WORKLOAD_SECRET_LIST_BODY_MAX_BYTES,
  WORKLOAD_SECRET_SET_BODY_MAX_BYTES,
  WorkloadBuildRequestSchema,
  WorkloadDeclarationSchema,
  WorkloadDeclarationsRequestSchema,
  WorkloadDeclarationsSyncRequestSchema,
  WorkloadSecretListRequestSchema,
  WorkloadSecretSetRequestSchema,
} from "@pylot-devboxes/core";
import type {
  CreateSessionRequest,
  CreateSessionResponse,
  EnvCredentialResponse,
  GitCredentialResponse,
  HarnessCredentialResponse,
  HarnessId,
  PersistUrlResponse,
  PullRequestResponse,
  SessionClaims,
  TurnRecord,
} from "@pylot-devboxes/core";
import { parseCodexAuth, type CodexAuthFile } from "./codex-auth.js";
import { BrokerError, badRequest, forbidden, notConfigured, notFound, unauthorized } from "./errors.js";
import { GitHubApp, GitHubAppError, openPullRequest, type FetchLike, type InstallationToken, type PullRequestInput, type PullRequestResult } from "./github-app.js";
import { LLM_PREFIX, proxy, type ResponseSink } from "./proxy.js";
import { consoleLogger, type Logger } from "./redact.js";
import type { NativeCustody } from "./native-custody.js";
import type { Presigner } from "./s3.js";
import type { BrokerSecrets, GitHubAppSecret } from "./secrets.js";
import { filterDeep } from "./filter.js";
import { TURN_ERROR_CLASSES, TURN_MODEL, contextKey, debugKey, truncateBytes, usageKey, type Telemetry } from "./telemetry.js";
import { signSessionToken, TokenError, verifySessionToken } from "./tokens.js";
import type { PriceTable } from "./usage.js";
import type { WorkloadSecretManager } from "./workload-secrets.js";

/**
 * One handler module, two deployments selected by BROKER_MODE:
 *
 * - `operator`: Function URL with AuthType AWS_IAM, buffered. Serves
 *   sessions, version and the metadata-only workload secret routes, and also
 *   requires the IAM authorizer context.
 * - `devbox`: Function URL with AuthType NONE and response streaming. Serves
 *   the credential, persistence and LLM proxy routes; every request carries a
 *   session token. Only scope "full" (held by the runtime) reaches the JSON
 *   routes; scope "llm" (held by the harness) reaches only the LLM proxy.
 *
 * Splitting the modes keeps the unauthenticated URL away from session minting
 * and lets each function's role read only what it needs.
 */

export type BrokerMode = "operator" | "devbox";

export type FunctionUrlEvent = APIGatewayProxyEventV2 & {
  requestContext: APIGatewayProxyEventV2["requestContext"] & { authorizer?: { iam?: { userArn?: string; accountId?: string } } };
};
export type FunctionUrlResult = APIGatewayProxyStructuredResultV2;


export interface GitHubMinter {
  mintToken(owner: string, repoNames: string[]): Promise<InstallationToken>;
}

export interface BrokerDeps {
  mode: BrokerMode;
  secrets: BrokerSecrets;
  /** Builds (or reuses) a GitHub client for the App credentials. */
  github?: (app: GitHubAppSecret) => GitHubMinter;
  /** Opens a pull request with an installation token. Defaults to the GitHub REST API. */
  openPull?: (token: string, input: PullRequestInput) => Promise<PullRequestResult>;
  /** Presigned S3 URLs under sessions/. Absent when no bucket is configured. */
  presign?: Presigner;
  /** The broker-held Codex login, refreshed as needed. */
  codexAuth?: () => Promise<CodexAuthFile>;
  nativeCustody?: NativeCustody;
  /** Upstream fetch for the LLM proxy. */
  fetch?: typeof fetch;
  /** Seconds since epoch. */
  now?: () => number;
  log?: Logger;
  /** Hard cap on session lifetime, seconds. Defaults to 8 hours (the MicroVM cap). */
  maxTtlSeconds?: number;
  /** Telemetry sinks (docs/adr/0008-telemetry.md): usage from the LLM proxy, turns from /v1/telemetry/turn. */
  telemetry?: Telemetry;
  /** Model prices for UsageRecord.costUsd. */
  prices?: PriceTable;
  /** Writes one immutable object; resolves false when the key already exists. Absent when no bucket is configured. */
  usageStore?: (key: string, body: string) => Promise<boolean>;
  /** Writes one private context object under context/ (create-only, like usageStore). Absent when no bucket is configured. */
  contextStore?: (key: string, body: string) => Promise<boolean>;
  /** Writes one debug object under debug/ (create-only). Absent when no bucket is configured. */
  debugStore?: (key: string, body: string) => Promise<boolean>;
  /**
   * Operator mode: workload secret inventory, key updates and recipe
   * declarations, which session creation then enforces and records. Devbox
   * mode: grant checks and delivery records. Absent when no bucket is
   * configured: then no session is granted, no workload secret delivered, and
   * the version route does not claim the guarded features.
   */
  workloadSecrets?: WorkloadSecretManager;
}

/** POST /v1/telemetry/turn response. */
export interface TurnTelemetryResponse {
  /** False when no bucket is configured or this turn was already stored (the first record wins). */
  stored: boolean;
  key?: string;
}

const DEVBOX_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** owner/name; dot-only segments ("." / "..") are refused so a repo can never be a path. */
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
/** A branch name: no refs/ prefix, no "..", no leading "-" or "/", git-ref-safe characters only. */
const BRANCH = /^(?!refs\/)(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!.*\.lock$)(?!.*@\{)[A-Za-z0-9._/@+-]{1,200}$/;
const MAX_TITLE = 256;
const MAX_PR_BODY = 65_536;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
// The Record makes a new HarnessId a compile error here.
const HARNESS_IDS: Record<HarnessId, true> = { claude: true, codex: true, opencode: true };
const HARNESSES: HarnessId[] = ["claude", "codex"];
const MIN_TTL = 60;
const DEFAULT_MAX_TTL = 8 * 3600;
/** Reuse a git token until this long before it expires. */
const GIT_REUSE_MARGIN_S = 5 * 60;
/** Nominal lifetime reported for a PAT, so callers re-ask (and the allowlist is re-read) hourly. */
const PAT_NOMINAL_TTL_S = 3600;
const PERSIST_TTL_S = 15 * 60;
const PERSIST_FILES = { session: "session.tgz", state: "state.json", auth: "auth.json" } as const;
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TURN_STATUSES: readonly TurnRecord["status"][] = ["done", "failed", "aborted"];
const MAX_FIELD = 200;
export const SESSIONS_PREFIX = "sessions/";

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" };

function respond(status: number, body: unknown): FunctionUrlResult {
  return { statusCode: status, headers: JSON_HEADERS, body: JSON.stringify(body) };
}

function rawBody(event: FunctionUrlEvent): Buffer<ArrayBuffer> | undefined {
  if (event.body === undefined || event.body === null) return undefined;
  return Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8");
}

function parseBody(event: FunctionUrlEvent): Record<string, unknown> {
  return parseJsonObject(rawBody(event)?.toString("utf8") ?? "");
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (raw.trim() === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw badRequest("body must be JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("body must be a JSON object");
  return v as Record<string, unknown>;
}

/**
 * A body of at most `max` bytes, decoded as exact UTF-8: invalid bytes are
 * refused rather than replaced, and a byte-order mark is kept. Then the
 * route's schema, before anything else reads it. Messages name fields, never values.
 */
function boundedBody<T>(event: FunctionUrlEvent, max: number, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } }): T {
  if ((event.body?.length ?? 0) > Math.ceil((max * 4) / 3) + 4) throw badRequest(`body is larger than ${max} bytes`);
  const raw = rawBody(event) ?? Buffer.alloc(0);
  if (raw.byteLength > max) throw badRequest(`body is larger than ${max} bytes`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw badRequest("body must be UTF-8");
  }
  const parsed = schema.safeParse(parseJsonObject(text));
  if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return parsed.data;
}

function stringList(v: unknown, field: string, re: RegExp, max: number): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && re.test(x))) throw badRequest(`${field} must be an array of valid names`);
  if (v.length > max) throw badRequest(`${field} has more than ${max} entries`);
  return [...new Set(v as string[])];
}

export function validateCreateSession(body: Record<string, unknown>, maxTtl: number, nowS: number = Math.floor(Date.now() / 1000)): CreateSessionRequest {
  const { devboxId, recipe, repos, harness, secrets, restoreFrom, ttlSeconds, harnessAccess, predecessorTerminated } = body;
  refuseIncompatibleClient(body);
  const capture = validateCaptureGrant(body.capture, nowS);
  if (predecessorTerminated !== undefined && typeof predecessorTerminated !== "boolean") throw badRequest("predecessorTerminated must be boolean");
  if (typeof devboxId !== "string" || !DEVBOX_ID.test(devboxId)) throw badRequest("devboxId is invalid");
  if (typeof recipe !== "string" || !RECIPE_NAME_PATTERN.test(recipe)) throw badRequest("recipe must be lowercase letters, digits and dashes");
  const repoList = stringList(repos, "repos", REPO, 10);
  if (repoList.length === 0) throw badRequest("repos must not be empty");
  if (typeof harness !== "string" || !HARNESSES.includes(harness as HarnessId)) throw badRequest(`harness must be one of ${HARNESSES.join(", ")}`);
  const secretList = secrets === undefined ? [] : stringList(secrets, "secrets", ENV_NAME, 100);
  if (restoreFrom !== undefined && (typeof restoreFrom !== "string" || !DEVBOX_ID.test(restoreFrom))) throw badRequest("restoreFrom is invalid");
  if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL || ttlSeconds > maxTtl) {
    throw badRequest(`ttlSeconds must be an integer between ${MIN_TTL} and ${maxTtl}`);
  }
  const declared = body.declaration === undefined ? undefined : WorkloadDeclarationSchema.safeParse(body.declaration);
  if (declared && !declared.success) throw badRequest("declaration must be a recipe secret declaration {secrets: {NAME: env|proxy}, bakeSecrets}");
  return { ...(declared ? { declaration: declared.data } : {}), devboxId, recipe, harnessAccess: "direct", ...(predecessorTerminated === true ? {predecessorTerminated:true} : {}), repos: repoList, harness: harness as HarnessId, secrets: secretList, ...(restoreFrom ? { restoreFrom } : {}), ttlSeconds, ...(capture ? { capture } : {}) };
}

const DEBUG_MAX_S = 24 * 3600;
/** A tool name a debug grant may list (a local copy of core's DEBUG_TOOL_NAME, from before the broker shipped core). */
const DEBUG_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,127}$/;

/** The operator's capture authorisation: booleans, and a debug window of at most 24 hours from now. */
function validateCaptureGrant(v: unknown, nowS: number): { context: boolean; debug?: boolean; debugUntil?: number; debugTools?: string[] } | undefined {
  if (v === undefined) return undefined;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("capture must be an object");
  const c = v as Record<string, unknown>;
  if (typeof c.context !== "boolean") throw badRequest("capture.context must be boolean");
  if (c.debug !== undefined && typeof c.debug !== "boolean") throw badRequest("capture.debug must be boolean");
  if (c.debugUntil !== undefined && (typeof c.debugUntil !== "number" || !Number.isInteger(c.debugUntil) || c.debugUntil <= nowS - 300 || c.debugUntil > nowS + DEBUG_MAX_S + 300)) {
    throw badRequest("capture.debugUntil must be within the next 24 hours");
  }
  if (c.debug === true && c.debugUntil === undefined) throw badRequest("capture.debug needs capture.debugUntil");
  // The tool list is signed with the window: debug capture is for named tools only, never "all".
  let debugTools: string[] | undefined;
  if (c.debugTools !== undefined) {
    if (!Array.isArray(c.debugTools) || c.debugTools.length < 1 || c.debugTools.length > 32 || !c.debugTools.every((t) => typeof t === "string" && DEBUG_TOOL_NAME.test(t))) throw badRequest("capture.debugTools must list 1 to 32 tool names");
    debugTools = c.debugTools as string[];
  }
  if (c.debug === true && debugTools === undefined) throw badRequest("capture.debug needs capture.debugTools");
  if (c.debug !== true && debugTools !== undefined) throw badRequest("capture.debugTools needs capture.debug");
  return { context: c.context, ...(c.debug !== undefined ? { debug: c.debug } : {}), ...(c.debugUntil !== undefined ? { debugUntil: c.debugUntil as number } : {}), ...(debugTools ? { debugTools } : {}) };
}

/**
 * Rejections caused by CLI/broker version skew say so, instead of a generic
 * bad request: which side is older and what to do. CLIs from before version
 * reporting send no clientApi, which by itself is not an error.
 */
function refuseIncompatibleClient(body: Record<string, unknown>): void {
  const { harnessAccess, clientApi, clientVersion } = body;
  if (clientApi !== undefined && (typeof clientApi !== "number" || !Number.isInteger(clientApi))) throw badRequest("clientApi must be an integer");
  if (clientVersion !== undefined && typeof clientVersion !== "string") throw badRequest("clientVersion must be a string");
  const cli = typeof clientVersion === "string" && clientVersion ? `pylot-cli ${clientVersion.slice(0, 40)}` : "the CLI";
  if (typeof clientApi === "number" && clientApi < BROKER_MIN_CLIENT_API) {
    throw new BrokerError(400, "client_incompatible", `${cli} speaks broker API ${clientApi}; this broker (API ${BROKER_API_VERSION}) needs at least ${BROKER_MIN_CLIENT_API}: upgrade pylot-cli to the release this stack was deployed from`);
  }
  if (harnessAccess !== "direct") {
    const asked = harnessAccess === undefined ? "no harnessAccess (proxy access)" : `harnessAccess ${JSON.stringify(String(harnessAccess).slice(0, 20))}`;
    const why =
      clientApi === undefined
        ? `${cli} does not report a broker API version, so it predates this broker (API ${BROKER_API_VERSION}): upgrade pylot-cli to the release this stack was deployed from, or pass --direct with the older CLI`
        : `${cli} speaks broker API ${clientApi}; this broker is API ${BROKER_API_VERSION}`;
    throw new BrokerError(400, "client_incompatible", `this broker accepts only native direct subscription access (harnessAccess "direct"), but the request asked for ${asked}. ${why}`);
  }
  // Older CLIs expect recipe secrets in the legacy tree; this broker reads only its workload prefix.
  if (Array.isArray(body.secrets) && body.secrets.length > 0 && !(typeof clientApi === "number" && clientApi >= BROKER_MIN_SECRETS_CLIENT_API)) {
    const speaks = clientApi === undefined ? "does not report a broker API version" : `speaks broker API ${clientApi}`;
    throw new BrokerError(400, "client_incompatible", `${cli} ${speaks}, but recipe secrets need API ${BROKER_MIN_SECRETS_CLIENT_API} (workload secret prefix): upgrade pylot-cli to the release this stack was deployed from`);
  }
}

function mapGitHubError(err: GitHubAppError, what: "token" | "pull" = "token"): BrokerError {
  switch (err.kind) {
    case "not_installed":
      return what === "pull"
        ? new BrokerError(404, "github_not_found", "GitHub did not find the repository or branch")
        : new BrokerError(409, "github_app_not_installed", "the GitHub App is not installed on the requested repository");
    case "rate_limited":
      return new BrokerError(429, "github_rate_limited", "GitHub rate limit reached; retry later");
    case "validation":
      return what === "pull"
        ? new BrokerError(422, "github_rejected", "GitHub rejected the pull request (is the branch pushed, with commits ahead of base?)")
        : new BrokerError(422, "github_rejected", "GitHub rejected the token request");
    case "auth":
      return what === "pull"
        ? new BrokerError(502, "github_auth_failed", "GitHub refused the pull request; the GitHub App or token needs pull_requests: write")
        : new BrokerError(502, "github_auth_failed", "the broker could not authenticate as the GitHub App");
    default:
      return new BrokerError(502, "github_unavailable", "GitHub returned an unexpected response");
  }
}

/** Memoizes one GitHubApp per App credential so the installation cache survives warm invocations. */
export function cachedGitHubFactory(fetchImpl?: FetchLike): (app: GitHubAppSecret) => GitHubMinter {
  let current: { appId: string; privateKey: string; client: GitHubApp } | undefined;
  return (app) => {
    if (!current || current.appId !== app.appId || current.privateKey !== app.privateKey) {
      current = { ...app, client: new GitHubApp({ ...app, ...(fetchImpl ? { fetch: fetchImpl } : {}) }) };
    }
    return current.client;
  };
}

/** Features served only with the workload secret metadata store: without it they are not claimed. */
const METADATA_FEATURES: readonly string[] = [WORKLOAD_SECRET_MANAGEMENT_FEATURE, WORKLOAD_SECRET_DECLARATIONS_FEATURE];

/** GET /v1/version on the operator URL. Mirrors BrokerVersionResponse in core. `metadata`: the workload secret metadata store is configured. */
export function versionInfo(metadata = true): { apiVersion: number; features: string[]; minClientApi: number } {
  return { apiVersion: BROKER_API_VERSION, features: BROKER_FEATURES.filter((f) => metadata || !METADATA_FEATURES.includes(f)), minClientApi: BROKER_MIN_CLIENT_API };
}

export interface Broker {
  /** Buffered JSON routes. */
  handle(event: FunctionUrlEvent): Promise<FunctionUrlResult>;
  /** Devbox mode: JSON routes and the streaming LLM proxy, written to `sink`. */
  stream(event: FunctionUrlEvent, sink: ResponseSink): Promise<void>;
}

export function createBroker(deps: BrokerDeps): Broker {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const log = deps.log ?? consoleLogger;
  const github = deps.github ?? cachedGitHubFactory();
  const maxTtl = deps.maxTtlSeconds ?? DEFAULT_MAX_TTL;
  /** Warm-container cache of git tokens, keyed by session and owner. */
  const gitCache = new Map<string, GitCredentialResponse>();

  async function verify(token: string): Promise<SessionClaims> {
    const keys = await deps.secrets.signingKeys();
    try {
      return verifySessionToken(token, keys, { now: now() });
    } catch (err) {
      if (err instanceof TokenError) throw unauthorized(err.message);
      throw err;
    }
  }

  /** JSON routes: a valid token with scope "full". The harness's "llm" token is refused. */
  async function authenticate(event: FunctionUrlEvent): Promise<SessionClaims> {
    const auth = Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === "authorization")?.[1];
    const m = auth?.match(/^Bearer\s+(\S+)$/i);
    if (!m) throw unauthorized();
    const claims = await verify(m[1]!);
    if (claims.scope !== "full") throw forbidden("this token may only call the LLM proxy");
    return claims;
  }

  async function createSession(event: FunctionUrlEvent): Promise<CreateSessionResponse> {
    if (!event.requestContext?.authorizer?.iam) throw forbidden("session creation requires an IAM-authenticated caller");
    // Record before grant: with no metadata store there is nothing to check the declaration against or record the grant in.
    const metadata = deps.workloadSecrets;
    if (!metadata) throw notConfigured("no workload secret metadata store (BUCKET_NAME) is configured, so no session can be checked or recorded; redeploy the stack");
    const body = parseBody(event);
    const req = validateCreateSession(body, maxTtl, now());
    // The broker cannot see recipes: it grants only the registered declaration's
    // names (when declarations are kept), and only names that exist in the bundle.
    const revision = await metadata.checkSession(req.recipe, req.secrets, req.declaration);
    let checkedVersionId: string | null = null;
    if (req.secrets.length > 0) {
      const { env: bundle, versionId } = await deps.secrets.workloadEnv(req.recipe);
      checkedVersionId = versionId;
      const missing = req.secrets.filter((s) => !(s in bundle));
      if (missing.length > 0) throw badRequest(`secrets not in the ${req.recipe} workload bundle (${deps.secrets.workloadSecretId(req.recipe)}): ${missing.join(", ")}`);
    }
    const keys = await deps.secrets.signingKeys();
    const iat = now();
    const claims: Omit<SessionClaims, "scope"> = {
      sub: req.devboxId,
      recipe: req.recipe,
      repos: req.repos,
      harness: req.harness,
      harnessAccess: req.harnessAccess ?? "proxy",
      predecessorTerminated: req.predecessorTerminated,
      secrets: req.secrets,
      restore: req.restoreFrom ? [req.devboxId, req.restoreFrom] : [req.devboxId],
      ...(req.capture ? { capture: req.capture } : {}),
      iat,
      exp: iat + req.ttlSeconds,
    };
    // Recorded before any token exists: an unrecorded session is never granted.
    {
      await metadata.recordAssignment({
        devboxId: req.devboxId,
        recipe: req.recipe,
        names: req.secrets,
        authorizedAt: new Date(iat * 1000).toISOString(),
        expiresAt: new Date(claims.exp * 1000).toISOString(),
        declarationRevision: revision,
        checkedVersionId,
        ...(req.restoreFrom ? { restoreFrom: req.restoreFrom } : {}),
      });
    }
    log({ msg: "session.created", clientApi: body.clientApi, clientVersion: typeof body.clientVersion === "string" ? body.clientVersion.slice(0, 40) : undefined, devboxId: req.devboxId, recipe: req.recipe, repos: req.repos, harness: req.harness, envNames: req.secrets, restore: claims.restore, exp: claims.exp, caller: event.requestContext.authorizer?.iam?.userArn });
    return {
      sessionToken: signSessionToken({ ...claims, scope: "full" }, keys.current),
      llmToken: signSessionToken({ ...claims, scope: "llm" }, keys.current),
      expiresAt: new Date(claims.exp * 1000).toISOString(),
    };
  }

  /**
   * One token per (session, owner), covering that owner's claimed repos: an
   * App installation token scoped to them, or (no App configured) the
   * operator's fine-grained PAT, further limited by its optional allowlist.
   */
  async function installationToken(claims: SessionClaims, repo: unknown): Promise<GitCredentialResponse & { claimed: string }> {
    if (typeof repo !== "string" || !REPO.test(repo)) throw badRequest("repo (owner/name) is required");
    const claimed = claims.repos.find((r) => r.toLowerCase() === repo.toLowerCase());
    if (!claimed) throw forbidden("repository is not in this session's claims");
    const owner = claimed.split("/")[0]!;
    let repos = claims.repos.filter((r) => r.split("/")[0]!.toLowerCase() === owner.toLowerCase());
    const key = `${claims.sub}|${claims.iat}|${owner.toLowerCase()}`;
    const hit = gitCache.get(key);
    if (hit && Date.parse(hit.expiresAt) / 1000 - now() > GIT_REUSE_MARGIN_S && hit.repos.some((r) => r.toLowerCase() === claimed.toLowerCase())) return { ...hit, claimed };

    const source = await deps.secrets.githubCredential();
    let minted: InstallationToken;
    if (source.kind === "token") {
      const allow = source.pat.repos?.map((r) => r.toLowerCase());
      if (allow) {
        repos = repos.filter((r) => allow.includes(r.toLowerCase()));
        if (!allow.includes(claimed.toLowerCase())) throw forbidden("repository is not in the GitHub token's allowlist");
      }
      minted = { token: source.pat.token, expiresAt: new Date((now() + PAT_NOMINAL_TTL_S) * 1000).toISOString() };
    } else {
      try {
        minted = await github(source.app).mintToken(owner, repos.map((r) => r.split("/")[1]!));
      } catch (err) {
        if (err instanceof GitHubAppError) {
          log({ msg: "credentials.git.failed", devboxId: claims.sub, owner, kind: err.kind, status: err.status });
          throw mapGitHubError(err);
        }
        throw err;
      }
    }
    for (const [k, v] of gitCache) if (Date.parse(v.expiresAt) / 1000 <= now()) gitCache.delete(k);
    const out: GitCredentialResponse = { username: "x-access-token", token: minted.token, expiresAt: minted.expiresAt, repos };
    gitCache.set(key, out);
    log({ msg: "credentials.git", devboxId: claims.sub, owner, repos, source: source.kind });
    return { ...out, claimed };
  }

  async function gitCredential(event: FunctionUrlEvent, claims: SessionClaims): Promise<GitCredentialResponse> {
    const { claimed: _claimed, ...cred } = await installationToken(claims, parseBody(event).repo);
    return cred;
  }

  /** Opens a PR with the session's GitHub token (App or PAT); the token never leaves the broker. */
  async function pullRequest(event: FunctionUrlEvent, claims: SessionClaims): Promise<PullRequestResponse> {
    const { repo, head, base, title, body, draft } = parseBody(event);
    if (typeof repo !== "string" || !REPO.test(repo)) throw badRequest("repo (owner/name) is required");
    if (typeof head !== "string" || !BRANCH.test(head)) throw badRequest("head must be a branch name (no refs/, no ..)");
    if (base !== undefined && (typeof base !== "string" || !BRANCH.test(base))) throw badRequest("base must be a branch name (no refs/, no ..)");
    if (typeof title !== "string" || title.trim() === "" || title.length > MAX_TITLE) throw badRequest(`title is required (at most ${MAX_TITLE} characters)`);
    if (body !== undefined && (typeof body !== "string" || body.length > MAX_PR_BODY)) throw badRequest(`body must be a string of at most ${MAX_PR_BODY} characters`);
    if (draft !== undefined && typeof draft !== "boolean") throw badRequest("draft must be a boolean");
    const cred = await installationToken(claims, repo);
    const [owner, name] = cred.claimed.split("/") as [string, string];
    const open = deps.openPull ?? ((token: string, input: PullRequestInput) => openPullRequest(token, input));
    let pr: PullRequestResult;
    try {
      pr = await open(cred.token, { owner, repo: name, head, ...(base ? { base } : {}), title, ...(body !== undefined ? { body } : {}), ...(draft ? { draft } : {}) });
    } catch (err) {
      if (err instanceof GitHubAppError) {
        log({ msg: "github.pull.failed", devboxId: claims.sub, repo: cred.claimed, head, kind: err.kind, status: err.status });
        throw mapGitHubError(err, "pull");
      }
      throw err;
    }
    log({ msg: "github.pull", devboxId: claims.sub, repo: cred.claimed, head, base, number: pr.number, existing: pr.existing ?? false });
    return pr;
  }

  /**
   * Direct mode only; proxy mode never hands provider credentials to a VM.
   * The signed claim is the only authority, checked before the body is read,
   * so no harness or body can talk a proxy-only session into a credential.
   */
  async function harnessCredential(event: FunctionUrlEvent, claims: SessionClaims): Promise<HarnessCredentialResponse> {
    if (claims.harnessAccess !== "direct") throw forbidden("native credentials require a signed direct route");
    const body = parseBody(event);
    if (body.harness !== undefined && body.harness !== claims.harness) throw forbidden("harness is not in this session's claims");
    const creds = await deps.secrets.harness(claims.harness);
    if (claims.harness === "claude") {
      if (!creds.claudeOauthToken?.trim()) throw notConfigured("native Claude subscription OAuth required");
      return {claudeOauthToken:creds.claudeOauthToken};
    }
    if (claims.harness !== "codex" || !creds.codexAuthJson || !creds.codexAuthStreamId || !deps.nativeCustody) throw notConfigured("dedicated renewable native Codex stream and protected custody storage required");
    const seed = parseCodexAuth(creds.codexAuthJson);
    const transfer = body.nativeAuth as {streamId?:unknown;from?:unknown;accountId?:unknown}|undefined;
    if (transfer) {
      if (!claims.predecessorTerminated || typeof transfer.from !== "string" || transfer.from === claims.sub || !claims.restore.includes(transfer.from) || transfer.streamId !== creds.codexAuthStreamId || transfer.accountId !== seed.tokens.account_id) throw forbidden("native transfer requires the signed terminated predecessor and matching stream");
      await deps.nativeCustody.claim(creds.codexAuthStreamId,claims.sub,transfer.from);
      return {codexAuthStreamId:creds.codexAuthStreamId};
    }
    if (claims.restore.length > 1) throw forbidden("successor must restore protected auth; stale seed reuse refused");
    await deps.nativeCustody.claim(creds.codexAuthStreamId,claims.sub);
    return {codexAuthJson:creds.codexAuthJson,codexAuthStreamId:creds.codexAuthStreamId};
  }

  async function envCredential(event: FunctionUrlEvent, claims: SessionClaims): Promise<EnvCredentialResponse> {
    const body = parseBody(event);
    let names = claims.secrets;
    if (body.names !== undefined) {
      const asked = stringList(body.names, "names", ENV_NAME, 100);
      const outside = asked.filter((n) => !claims.secrets.includes(n));
      if (outside.length > 0) throw forbidden(`secrets not in this session's claims: ${outside.join(", ")}`);
      names = asked;
    }
    if (names.length === 0) return { env: {} };
    // Only a recorded grant delivers, before any workload read: a token from before grants were recorded (or with no store to check) gets none.
    if (!deps.workloadSecrets) throw notConfigured("no workload secret metadata store (BUCKET_NAME) is configured, so no grant can be checked");
    await deps.workloadSecrets.requireGrant({ devboxId: claims.sub, recipe: claims.recipe, names, iat: claims.iat, exp: claims.exp });
    // Tokens signed before the workload prefix existed resolve here too: under the prefix, or not at all.
    const { env: bundle, versionId } = await deps.secrets.workloadEnv(claims.recipe);
    const missing = names.filter((n) => !(n in bundle));
    if (missing.length > 0) throw notFound(`secrets missing from the recipe's workload bundle: ${missing.join(", ")}`);
    const env: Record<string, string> = {};
    for (const n of names) env[n] = bundle[n]!;
    // Evidence of what was served, never the values. The session's assignment already counts it as a consumer.
    // Not gated on the record: a failed write is logged and leaves the last observed delivery unadvanced (a lower bound).
    await deps.workloadSecrets.recordDelivery({ devboxId: claims.sub, recipe: claims.recipe, names, versionId }).catch((err: unknown) => log({ msg: "credentials.env.unrecorded", devboxId: claims.sub, error: err instanceof Error ? err.name : typeof err }));
    log({ msg: "credentials.env", devboxId: claims.sub, recipe: claims.recipe, names, versionId });
    return { env };
  }

  /** Presigned URL: put only to the session's own devbox, get from any devbox in claims.restore. */
  async function persistUrl(event: FunctionUrlEvent, claims: SessionClaims): Promise<PersistUrlResponse> {
    const { op, object, devboxId = claims.sub } = parseBody(event);
    if (op !== "get" && op !== "put") throw badRequest("op must be get or put");
    if (object === "auth" && (claims.harness !== "codex" || claims.harnessAccess !== "direct")) throw forbidden("protected native auth is limited to its signed native Codex route");
    if (object !== "session" && object !== "state" && object !== "auth") throw badRequest("object must be session, state or auth");
    if (typeof devboxId !== "string" || !DEVBOX_ID.test(devboxId)) throw badRequest("devboxId is invalid");
    if (op === "put" ? devboxId !== claims.sub : !claims.restore.includes(devboxId)) {
      throw forbidden(`this session may not ${op} state of devbox ${devboxId}`);
    }
    if (!deps.presign) throw notConfigured("no persistence bucket configured");
    const url = await deps.presign(op, `${SESSIONS_PREFIX}${devboxId}/${PERSIST_FILES[object]}`, PERSIST_TTL_S);
    log({ msg: "persist.url", devboxId: claims.sub, target: devboxId, op, object });
    return { url, expiresAt: new Date((now() + PERSIST_TTL_S) * 1000).toISOString() };
  }

  /**
   * One TurnRecord per finished turn. The devbox may only report its own
   * turns; recipe and harness come from the claims, not the body. Stored as
   * usage/<day>/<devboxId>/<turnId>.json (day = broker clock, UTC), never
   * overwritten, then fanned out to the sinks.
   */
  async function telemetryTurn(event: FunctionUrlEvent, claims: SessionClaims): Promise<TurnTelemetryResponse> {
    const record = validateTurnRecord(parseBody(event), claims);
    let stored = false;
    let key: string | undefined;
    if (deps.usageStore) {
      key = usageKey(new Date(now() * 1000).toISOString().slice(0, 10), claims.sub, record.turnId);
      stored = await deps.usageStore(key, JSON.stringify(record) + "\n");
    }
    // Replays (already stored) are not re-sent to sinks.
    if (deps.telemetry && (stored || !deps.usageStore)) await deps.telemetry.turn(record);
    log({ msg: "telemetry.turn", devboxId: claims.sub, turnId: record.turnId, status: record.status, stored });
    return { stored, ...(key ? { key } : {}) };
  }

  /**
   * One private bundle per turn and correction version. `kind` "context" is the request, responses and skill
   * definitions (only when the signed claims authorised context capture); "debug" is tool input and output excerpts
   * (only while the signed debug window is open). Each is stored create-only as
   * <prefix>/<day>/<devboxId>/<turnId>.v<version>.json in the operator's own bucket and nowhere else: it is never
   * handed to a telemetry sink. Identity comes from the claims, the body is limited to the documented fields, and
   * credential filtering runs again here whatever the runtime did.
   */
  async function telemetryBundle(kind: "context" | "debug", event: FunctionUrlEvent, claims: SessionClaims): Promise<TurnTelemetryResponse & { exists?: boolean }> {
    const grant = claims.capture;
    if (kind === "context" ? grant?.context !== true : grant?.debug !== true || grant.debugUntil === undefined || !grant.debugTools?.length || grant.debugUntil + 300 < now()) {
      throw forbidden(`this session was not authorised to store ${kind} capture`);
    }
    // Refuse an oversized body before parsing it (base64 is a third larger than the bytes it carries).
    if ((event.body?.length ?? 0) > Math.ceil((MAX_BUNDLE_BYTES * 4) / 3) + 1_024) throw badRequest("bundle is too large");
    const bundle = validateBundle(kind, parseBody(event), claims);
    if (kind === "debug") {
      // The window is strict at upload: past debugUntil plus five minutes of clock grace the upload is refused above, whatever the bundle says about when it was captured.
      // Only the signed tools: an entry for any other tool means the runtime captured more than was authorised.
      const allowed = new Set(grant!.debugTools);
      if ((bundle.debug as { tool: string }[]).some((d) => !allowed.has(d.tool))) throw forbidden("debug capture includes a tool the operator did not authorise");
    }
    const version = bundle.version as number;
    const store = kind === "context" ? deps.contextStore : deps.debugStore;
    let stored = false;
    let key: string | undefined;
    if (store) {
      // The day is the bundle's own (when it was captured), not the day it arrived: a retry across midnight names the
      // same object, so create-only really means once per turn and version. A capture time far from now falls back to today.
      const day = bundleDay(bundle.capturedAt, now());
      key = (kind === "context" ? contextKey : debugKey)(day, claims.sub, bundle.turnId as string, version);
      stored = await store(key, JSON.stringify(filterDeep(bundle)) + "\n");
    }
    log({ msg: `telemetry.${kind}`, devboxId: claims.sub, turnId: bundle.turnId, version, stored });
    return { stored, ...(key ? { key } : {}) };
  }

  const devboxRoutes: Record<string, (e: FunctionUrlEvent, c: SessionClaims) => Promise<unknown>> = {
    [BROKER_ROUTES.git]: gitCredential,
    [BROKER_ROUTES.harness]: harnessCredential,
    [BROKER_ROUTES.env]: envCredential,
    [BROKER_ROUTES.persist]: persistUrl,
    [BROKER_ROUTES.pulls]: pullRequest,
    [BROKER_ROUTES.telemetryTurn]: telemetryTurn,
    [BROKER_ROUTES.telemetryContext]: (e, c) => telemetryBundle("context", e, c),
    [BROKER_ROUTES.telemetryDebug]: (e, c) => telemetryBundle("debug", e, c),
  };

  function requireIam(event: FunctionUrlEvent): void {
    if (!event.requestContext?.authorizer?.iam) throw forbidden("workload secret management requires an IAM-authenticated caller");
  }

  function workloadSecretManager(): WorkloadSecretManager {
    if (!deps.workloadSecrets) throw notConfigured("no metadata bucket configured for workload secret management");
    return deps.workloadSecrets;
  }

  const operatorRoutes: Record<string, (e: FunctionUrlEvent) => Promise<[number, unknown]>> = {
    [BROKER_ROUTES.workloadSecretsList]: async (e) => {
      requireIam(e);
      return [200, await workloadSecretManager().list(boundedBody(e, WORKLOAD_SECRET_LIST_BODY_MAX_BYTES, WorkloadSecretListRequestSchema))];
    },
    [BROKER_ROUTES.workloadDeclarations]: async (e) => {
      requireIam(e);
      boundedBody(e, WORKLOAD_SECRET_LIST_BODY_MAX_BYTES, WorkloadDeclarationsRequestSchema);
      return [200, await workloadSecretManager().declarations()];
    },
    [BROKER_ROUTES.workloadDeclarationsSync]: async (e) => {
      requireIam(e);
      const req = boundedBody(e, WORKLOAD_DECLARATIONS_BODY_MAX_BYTES, WorkloadDeclarationsSyncRequestSchema);
      return [200, await workloadSecretManager().sync(req, e.requestContext.authorizer?.iam?.userArn)];
    },
    [BROKER_ROUTES.workloadSecretsBuild]: async (e) => {
      requireIam(e);
      return [200, await workloadSecretManager().prepareBuild(boundedBody(e, WORKLOAD_SECRET_BUILD_BODY_MAX_BYTES, WorkloadBuildRequestSchema))];
    },
    [BROKER_ROUTES.workloadSecretsSet]: async (e) => {
      requireIam(e);
      const result = await workloadSecretManager().set(boundedBody(e, WORKLOAD_SECRET_SET_BODY_MAX_BYTES, WorkloadSecretSetRequestSchema));
      // Accepted but not settled: the caller retries the same operationId.
      return [result.state === "committed" || result.state === "superseded" ? 200 : 202, result];
    },
  };

  async function handle(event: FunctionUrlEvent): Promise<FunctionUrlResult> {
    const method = event.requestContext?.http?.method ?? "GET";
    const path = event.rawPath ?? "/";
    try {
      if (deps.mode === "operator") {
        if (path === BROKER_ROUTES.version) {
          if (method !== "GET") throw new BrokerError(405, "method_not_allowed", "use GET");
          if (!event.requestContext?.authorizer?.iam) throw forbidden("the version route requires an IAM-authenticated caller");
          return respond(200, versionInfo(!!deps.workloadSecrets));
        }
        const operatorRoute = operatorRoutes[path];
        if (operatorRoute) {
          if (method !== "POST") throw new BrokerError(405, "method_not_allowed", "use POST");
          const [status, body] = await operatorRoute(event);
          return respond(status, body);
        }
        if (path !== BROKER_ROUTES.sessions) throw notFound();
        if (method !== "POST") throw new BrokerError(405, "method_not_allowed", "use POST");
        return respond(201, await createSession(event));
      }
      const route = devboxRoutes[path];
      if (!route) throw notFound();
      if (method !== "POST") throw new BrokerError(405, "method_not_allowed", "use POST");
      return respond(200, await route(event, await authenticate(event)));
    } catch (err) {
      if (err instanceof BrokerError) {
        if (err.status >= 500 || err.status === 401 || err.status === 403 || err.code === "client_incompatible") log({ msg: "request.rejected", mode: deps.mode, path, status: err.status, code: err.code, detail: err.message });
        return respond(err.status, { error: { code: err.code, message: err.message } });
      }
      log({ msg: "request.failed", mode: deps.mode, path, error: err });
      return respond(500, { error: { code: "internal", message: "internal error" } });
    }
  }

  async function stream(event: FunctionUrlEvent, sink: ResponseSink): Promise<void> {
    const path = event.rawPath ?? "/";
    if (deps.mode === "devbox" && path.startsWith(LLM_PREFIX)) {
      sink.head(403, {"content-type":"application/json"});
      await sink.write(Buffer.from(JSON.stringify({error:{code:"native_route_required",message:"first release supports native direct subscription routes only"}})));
      sink.end();
      return;

    }
    const res = await handle(event);
    sink.head(res.statusCode ?? 200, JSON_HEADERS);
    await sink.write(Buffer.from(res.body ?? ""));
    sink.end();
  }

  return { handle, stream };
}

function optCount(body: Record<string, unknown>, field: string): number | undefined {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw badRequest(`${field} must be a non-negative number`);
  return v;
}

function optString(body: Record<string, unknown>, field: string, max = MAX_FIELD): string | undefined {
  const v = body[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw badRequest(`${field} must be a string`);
  return truncateBytes(v, max);
}

function isoTime(body: Record<string, unknown>, field: string): string {
  const v = body[field];
  if (typeof v !== "string" || Number.isNaN(Date.parse(v))) throw badRequest(`${field} must be an ISO timestamp`);
  return new Date(Date.parse(v)).toISOString();
}

/**
 * Body → TurnRecord. Identity fields (devboxId, recipe, harness) are the
 * session's. The record is content-free cost accounting: prompt, error text
 * and session ids sent by older runtimes are dropped, never stored; only a
 * known coarse errorClass and a plain model id are kept.
 */
const BUNDLE_FIELDS = {
  context: ["schema", "version", "devboxId", "turnId", "recipe", "harness", "region", "nativeSessionId", "capturedAt", "pylotVersion", "request", "parent", "responses", "childOutputs", "skills", "health"],
  debug: ["schema", "version", "devboxId", "turnId", "recipe", "harness", "region", "nativeSessionId", "capturedAt", "debug"],
} as const;
const MAX_BUNDLE_BYTES = 131_072;
const ACCEPTED_CAPTURE_SKEW_S = 2 * 86_400;
const MAX_CAPTURE_AGE_S = 14 * 86_400;

/**
 * The UTC day a bundle is stored under: the day it was captured, so a replay of the same turn and version on any
 * later day names the same object. A capture time that is missing, malformed, in the future or too old is refused
 * (the runtime then records an explicit failed capture): falling back to the broker's day would let a retry
 * across midnight store a second copy.
 */
function bundleDay(capturedAt: unknown, nowS: number): string {
  const t = typeof capturedAt === "string" ? Date.parse(capturedAt) : Number.NaN;
  if (!Number.isFinite(t)) throw badRequest("capturedAt is required and must be an ISO timestamp");
  const ageS = nowS - t / 1000;
  if (ageS < -ACCEPTED_CAPTURE_SKEW_S || ageS > MAX_CAPTURE_AGE_S) throw badRequest("capturedAt is outside the accepted window (at most 2 days ahead, 14 days old)");
  return new Date(t).toISOString().slice(0, 10);
}

type Shape = (v: unknown, path: string) => void;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (max: number, min = 0): Shape => (v, p) => {
  if (typeof v !== "string" || v.length < min || v.length > max) throw badRequest(`${p} must be a string of at most ${max} characters`);
};
const bool: Shape = (v, p) => {
  if (typeof v !== "boolean") throw badRequest(`${p} must be a boolean`);
};
const nat: Shape = (v, p) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1e9) throw badRequest(`${p} must be a non-negative whole number`);
};
const oneOf = (...values: string[]): Shape => (v, p) => {
  if (typeof v !== "string" || !values.includes(v)) throw badRequest(`${p} must be one of ${values.join(", ")}`);
};
/** An object with only the listed fields; required ones must be present. Nothing else may ride along. */
const shape = (fields: Record<string, Shape>, required: string[]): Shape => (v, p) => {
  if (!isObj(v)) throw badRequest(`${p} must be an object`);
  for (const k of Object.keys(v)) if (!(k in fields)) throw badRequest(`unknown field ${p}.${k}`);
  for (const k of required) if (v[k] === undefined) throw badRequest(`${p}.${k} is required`);
  for (const [k, check] of Object.entries(fields)) if (v[k] !== undefined) check(v[k], `${p}.${k}`);
};
const listOf = (max: number, item: Shape): Shape => (v, p) => {
  if (!Array.isArray(v) || v.length > max) throw badRequest(`${p} must be a list of at most ${max}`);
  v.forEach((x, i) => item(x, `${p}[${i}]`));
};

// These mirror core's ContextBundleSchema and DebugBundleSchema (context.ts), from before the broker shipped core.
const contextItem = shape(
  { role: oneOf("user", "assistant", "tool"), origin: oneOf("user_prompt", "parent_context", "agent_response", "child_agent", "tool_output"), availability: oneOf("present", "missing", "withheld"), text: str(16_384), bytes: nat, truncated: bool, redacted: bool, reason: str(64) },
  ["role", "origin", "availability", "bytes", "truncated", "redacted"],
);
const skillContext = shape(
  { skill: str(128), agentId: str(200), availability: oneOf("present", "missing"), reason: str(64), description: str(4_096), descriptionTruncated: bool, version: str(64), hash: (v, p) => { if (typeof v !== "string" || !/^[0-9a-f]{64}$/.test(v)) throw badRequest(`${p} must be a sha256 hex`); }, eventId: str(200) },
  ["skill", "availability"],
);
const debugEntry = shape({ toolInvocationId: str(200), tool: str(128), agentId: str(200), input: contextItem, output: contextItem }, ["tool"]);
const health = shape({ complete: bool, missing: listOf(64, str(160)) }, ["complete", "missing"]);

/** Shape check of a context or debug bundle. The broker only stores it; it never reads it back. */
export function validateBundle(kind: "context" | "debug", body: Record<string, unknown>, claims: SessionClaims): Record<string, unknown> {
  if (body.schema !== (kind === "context" ? "pylot.context.v1" : "pylot.debug.v1")) throw badRequest(`schema must be pylot.${kind}.v1`);
  if (body.devboxId !== claims.sub) throw forbidden("devboxId must be this session's devbox");
  if (typeof body.turnId !== "string" || !TURN_ID.test(body.turnId)) throw badRequest("turnId is invalid");
  if (typeof body.version !== "number" || !Number.isInteger(body.version) || body.version < 1 || body.version > 99) throw badRequest("version must be a whole number from 1 to 99");
  for (const k of Object.keys(body)) if (!(BUNDLE_FIELDS[kind] as readonly string[]).includes(k)) throw badRequest(`unknown field ${k}`);
  for (const [k, check] of [["region", str(32)], ["nativeSessionId", str(200)], ["pylotVersion", str(40)], ["capturedAt", str(40)]] as [string, Shape][]) if (body[k] !== undefined) check(body[k], k);
  if (body.capturedAt !== undefined && Number.isNaN(Date.parse(body.capturedAt as string))) throw badRequest("capturedAt must be an ISO timestamp");
  if (kind === "context") {
    for (const k of ["request", "parent", "health"]) if (body[k] === undefined) throw badRequest(`${k} is required`);
    contextItem(body.request, "request");
    contextItem(body.parent, "parent");
    health(body.health, "health");
    listOf(5, contextItem)(body.responses, "responses");
    listOf(5, contextItem)(body.childOutputs, "childOutputs");
    listOf(64, skillContext)(body.skills, "skills");
  } else {
    if (body.debug === undefined) throw badRequest("debug is required");
    listOf(50, debugEntry)(body.debug, "debug");
  }
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BUNDLE_BYTES) throw badRequest("bundle is too large");
  // Recipe and harness come from the claims, not the body.
  return { ...body, recipe: claims.recipe, harness: claims.harness };
}

export function validateTurnRecord(body: Record<string, unknown>, claims: SessionClaims): TurnRecord {
  if (body.devboxId !== claims.sub) throw forbidden("devboxId must be this session's devbox");
  const { turnId, status } = body;
  if (typeof turnId !== "string" || !TURN_ID.test(turnId)) throw badRequest("turnId is invalid");
  if (typeof status !== "string" || !TURN_STATUSES.includes(status as TurnRecord["status"])) throw badRequest(`status must be one of ${TURN_STATUSES.join(", ")}`);
  const durationMs = optCount(body, "durationMs");
  if (durationMs === undefined) throw badRequest("durationMs is required");
  const record: TurnRecord = {
    devboxId: claims.sub,
    turnId,
    recipe: claims.recipe,
    harness: claims.harness,
    status: status as TurnRecord["status"],
    startedAt: isoTime(body, "startedAt"),
    finishedAt: isoTime(body, "finishedAt"),
    durationMs,
  };
  if (record.harness === "codex" && body.usageBasis === "delta-v1") record.usageBasis = "delta-v1";
  const model = optString(body, "model");
  if (model && TURN_MODEL.test(model)) record.model = model;
  for (const f of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const) {
    const v = optCount(body, f);
    if (v !== undefined) record[f] = v;
  }
  const errorClass = body.errorClass;
  if (typeof errorClass === "string" && (TURN_ERROR_CLASSES as readonly string[]).includes(errorClass)) record.errorClass = errorClass as TurnRecord["errorClass"];
  // A runtime from before errorClass sends error text: keep only that the turn had one.
  else if (record.status !== "done" && body.error !== undefined) record.errorClass = record.status === "aborted" ? "aborted" : "unknown";
  const abortReason = TURN_ABORT_REASONS.find((r) => r === body.abortReason);
  if (abortReason) record.abortReason = abortReason;
  const abortPhase = ABORT_PHASES.find((p) => p === body.abortPhase);
  if (abortPhase) record.abortPhase = abortPhase;
  return record;
}
