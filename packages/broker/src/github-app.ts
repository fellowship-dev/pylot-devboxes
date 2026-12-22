import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { b64url } from "./tokens.js";

/**
 * GitHub App credentials: an RS256 App JWT (node:crypto only) exchanged for
 * installation tokens restricted to the session's claimed repositories.
 */

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export type GitHubErrorKind = "not_installed" | "auth" | "rate_limited" | "validation" | "upstream" | "bad_response";

export class GitHubAppError extends Error {
  constructor(
    readonly kind: GitHubErrorKind,
    readonly status: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = "GitHubAppError";
  }
}

/** Permissions every installation token gets. Fixed by ADR 0003. */
export const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" } as const;

const APP_JWT_BACKDATE_SECONDS = 60;
/** GitHub caps App JWTs at 10 minutes; stay under it measured from `now`. */
const APP_JWT_LIFETIME_SECONDS = 540;

export function createAppJwt(appId: string, privateKey: string | KeyObject, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(
    JSON.stringify({ iat: nowSeconds - APP_JWT_BACKDATE_SECONDS, exp: nowSeconds + APP_JWT_LIFETIME_SECONDS, iss: appId }),
  );
  const input = `${head}.${body}`;
  const sig = createSign("RSA-SHA256").update(input).end().sign(key);
  return `${input}.${b64url(sig)}`;
}

export interface InstallationToken {
  token: string;
  expiresAt: string;
}

export interface GitHubAppOptions {
  appId: string;
  privateKey: string;
  fetch?: FetchLike;
  apiBase?: string;
  now?: () => number;
}

interface CallOptions {
  fetch: FetchLike;
  apiBase: string;
}

/** One GitHub REST call. Errors carry the method, path and status only; GitHub bodies are never echoed. */
async function githubCall(opts: CallOptions, authorization: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "pylot-devboxes-broker",
    authorization,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await opts.fetch(`${opts.apiBase}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  } catch {
    throw new GitHubAppError("upstream", undefined, `GitHub ${method} ${path}: network error`);
  }
  if (res.status >= 200 && res.status < 300) {
    try {
      return await res.json();
    } catch {
      throw new GitHubAppError("bad_response", res.status, `GitHub ${method} ${path}: invalid JSON`);
    }
  }
  const where = `GitHub ${method} ${path}: HTTP ${res.status}`;
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    throw new GitHubAppError("rate_limited", res.status, where);
  }
  if (res.status === 404) throw new GitHubAppError("not_installed", res.status, where);
  if (res.status === 401 || res.status === 403) throw new GitHubAppError("auth", res.status, where);
  if (res.status === 422) throw new GitHubAppError("validation", res.status, where);
  throw new GitHubAppError("upstream", res.status, where);
}

export interface PullRequestInput {
  owner: string;
  repo: string;
  /** Branch in the same repository. */
  head: string;
  /** Defaults to the repository's default branch. */
  base?: string;
  title: string;
  body?: string;
  draft?: boolean;
}

export interface PullRequestResult {
  number: number;
  url: string;
  existing?: boolean;
}

function toPull(data: unknown, existing: boolean): PullRequestResult {
  const pr = data as { number?: unknown; html_url?: unknown };
  if (typeof pr?.number !== "number" || typeof pr.html_url !== "string") throw new GitHubAppError("bad_response", 200, "pull request response has no number or html_url");
  return { number: pr.number, url: pr.html_url, ...(existing ? { existing: true } : {}) };
}

/**
 * Open a pull request with an installation token. When GitHub refuses with
 * 422 because an open PR for `head` already exists, that PR is returned.
 */
export async function openPullRequest(token: string, input: PullRequestInput, opts: { fetch?: FetchLike; apiBase?: string } = {}): Promise<PullRequestResult> {
  const call = { fetch: opts.fetch ?? (globalThis.fetch as unknown as FetchLike), apiBase: (opts.apiBase ?? "https://api.github.com").replace(/\/$/, "") };
  const auth = `Bearer ${token}`;
  const repoPath = `/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}`;
  let base = input.base;
  if (!base) {
    const repo = (await githubCall(call, auth, "GET", repoPath)) as { default_branch?: unknown };
    if (typeof repo?.default_branch !== "string") throw new GitHubAppError("bad_response", 200, "repository response has no default_branch");
    base = repo.default_branch;
  }
  try {
    const created = await githubCall(call, auth, "POST", `${repoPath}/pulls`, {
      title: input.title,
      head: input.head,
      base,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.draft ? { draft: true } : {}),
    });
    return toPull(created, false);
  } catch (err) {
    if (!(err instanceof GitHubAppError) || err.kind !== "validation") throw err;
    // "A pull request already exists for owner:head": return that one.
    const q = new URLSearchParams({ head: `${input.owner}:${input.head}`, state: "open" });
    const open = await githubCall(call, auth, "GET", `${repoPath}/pulls?${q}`);
    if (Array.isArray(open) && open.length > 0) return toPull(open[0], true);
    throw err;
  }
}

export class GitHubApp {
  private readonly key: KeyObject;
  private readonly fetch: FetchLike;
  private readonly apiBase: string;
  private readonly now: () => number;
  private readonly installations = new Map<string, number>();

  constructor(private readonly opts: GitHubAppOptions) {
    try {
      this.key = createPrivateKey(opts.privateKey);
    } catch {
      throw new GitHubAppError("auth", undefined, "GitHub App private key is not a valid PEM key");
    }
    this.fetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.apiBase = (opts.apiBase ?? "https://api.github.com").replace(/\/$/, "");
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private call(method: string, path: string, body?: unknown): Promise<unknown> {
    return githubCall({ fetch: this.fetch, apiBase: this.apiBase }, `Bearer ${createAppJwt(this.opts.appId, this.key, this.now())}`, method, path, body);
  }

  /** Installation id for an owner, discovered via one of its repos and cached per owner. */
  async installationId(owner: string, repo: string): Promise<number> {
    const k = owner.toLowerCase();
    const hit = this.installations.get(k);
    if (hit !== undefined) return hit;
    const data = (await this.call("GET", `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/installation`)) as { id?: unknown };
    if (typeof data?.id !== "number") throw new GitHubAppError("bad_response", 200, "installation response has no id");
    this.installations.set(k, data.id);
    return data.id;
  }

  /** Mint one installation token for `owner`, restricted to `repoNames`. */
  async mintToken(owner: string, repoNames: string[]): Promise<InstallationToken> {
    if (repoNames.length === 0) throw new GitHubAppError("validation", undefined, "no repositories to scope the token to");
    const id = await this.installationId(owner, repoNames[0]!);
    const data = (await this.call("POST", `/app/installations/${id}/access_tokens`, {
      repositories: repoNames,
      permissions: TOKEN_PERMISSIONS,
    })) as { token?: unknown; expires_at?: unknown };
    if (typeof data?.token !== "string" || typeof data.expires_at !== "string") {
      throw new GitHubAppError("bad_response", 201, "access token response is missing token or expires_at");
    }
    return { token: data.token, expiresAt: data.expires_at };
  }
}
