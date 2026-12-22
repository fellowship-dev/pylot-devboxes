import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import type { GitCredentialRequest, GitCredentialResponse, PullRequestRequest, PullRequestResponse } from "@pylot-devboxes/core";
import { BrokerError } from "./broker-client.js";
import { silentLogger, type Logger } from "./system.js";

/**
 * In-VM credential proxy (ADR 0003, ADR 0005 step v1.5). Runs inside the
 * root runtime process on 127.0.0.1 and a random port. The agent (user
 * `devbox`) reaches GitHub and proxied recipe secrets through it, so it never
 * holds a GitHub token, a proxied secret or the runtime's full-scope session
 * token:
 *
 *   /github.com/<owner>/<repo>[.git]/{info/refs,git-upload-pack,git-receive-pack}
 *       git smart HTTP → https://github.com/..., Basic auth x-access-token:<token>
 *       (claimed repos only). git is pointed here with url.<proxy>/github.com/.insteadOf.
 *   /github.com/<owner>/<repo>[.git]/info/lfs/{objects/batch,locks/verify}
 *       the Git LFS batch and lock-verify APIs, same token and claims. git-lfs derives
 *       its endpoint from the rewritten remote (<remote>.git/info/lfs). The batch
 *       response's transfer hrefs (S3, lfs.github.com) carry their own short-lived
 *       headers; git-lfs calls them directly and the token never goes there.
 *   POST /broker/v1/github/pulls     → the broker's pulls route, with the full token (devbox-pr)
 *   POST /git-credential {repo}      → the repo's GitHub token; only in legacy `helper` mode
 *   /s/<NAME>/<path>                 → https://<host>/<path> with `<header>: <scheme> <value>`
 *
 * Bodies stream both ways without buffering. Client Authorization/x-api-key
 * headers are dropped before injection; values are never logged. Anything on
 * the VM can reach 127.0.0.1, so the proxy grants exactly what the devbox's
 * claims already allow; it only keeps the credentials themselves out of reach.
 */

export interface ProxiedSecret {
  /** Upstream host[:port]; reached over https. */
  host: string;
  /** Lowercase header name. */
  header: string;
  /** Prefix before the value ("" for none). */
  scheme: string;
  value: string;
}

/** What the proxy needs from the broker, called with the runtime's full-scope token. */
export interface ProxyBroker {
  gitCredential(request: GitCredentialRequest): Promise<GitCredentialResponse>;
  createPullRequest(request: PullRequestRequest): Promise<PullRequestResponse>;
}

/** The runtime side: start once per boot with the proxied secrets; resolves with the base URL. */
export interface CredentialProxyLike {
  start(opts: { secrets: Record<string, ProxiedSecret> }): Promise<string>;
}

export interface CredentialProxyOptions {
  broker: ProxyBroker;
  /** Claimed repos ("owner/name"); git routes for anything else are 403. */
  repos: string[];
  /** `helper` additionally serves POST /git-credential (legacy credential helper). */
  github: "proxy" | "helper";
  logger?: Logger;
  now?: () => number;
  /** Upstream origin for a host. Default `https://<host>`; tests point it at a local server. */
  upstream?: (host: string) => string;
  /** Idle socket timeouts (no bytes either way). Git pushes and clones can stall on large packs. */
  gitIdleTimeoutMs?: number;
  secretIdleTimeoutMs?: number;
}

export const GIT_TOKEN_MARGIN_MS = 5 * 60 * 1000;
/** The broker routes the proxy relays live under this prefix (only the pulls route today). */
export const PROXY_BROKER_PREFIX = "/broker";
export const PROXY_ROUTES = { pulls: `${PROXY_BROKER_PREFIX}/v1/github/pulls`, gitCredential: "/git-credential", secret: "/s/", github: "/github.com/" } as const;
const MAX_JSON_BYTES = 1024 * 1024;
const GIT_PATH = /^\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/objects\/batch|info\/lfs\/locks\/verify)$/;
const SECRET_PATH = /^\/s\/([A-Z_][A-Z0-9_]*)(\/.*)?$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
/** Hop-by-hop and client-auth headers never forwarded upstream; the injected header is dropped separately. */
const STRIP_REQUEST = new Set(["host", "connection", "keep-alive", "proxy-authorization", "proxy-connection", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade", "expect", "authorization", "x-api-key", "cookie"]);
const STRIP_RESPONSE = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "proxy",
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(data), "cache-control": "no-store" });
  res.end(data);
}

function sendError(res: ServerResponse, err: ProxyError): void {
  sendJson(res, err.status, { error: { code: err.code, message: err.message } });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_JSON_BYTES) throw new ProxyError(413, `body exceeds ${MAX_JSON_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  let v: unknown;
  try {
    v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new ProxyError(400, "body is not valid JSON");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ProxyError(400, "body must be a JSON object");
  return v as Record<string, unknown>;
}

/** Request headers for upstream: hop-by-hop, client auth and anything the client listed in `Connection` removed. */
export function forwardHeaders(incoming: IncomingHttpHeaders, drop: string[] = []): OutgoingHttpHeaders {
  const listed = String(incoming.connection ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined || STRIP_REQUEST.has(k) || k.startsWith("proxy-") || listed.includes(k) || drop.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

function responseHeaders(incoming: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(incoming)) if (v !== undefined && !STRIP_RESPONSE.has(k)) out[k] = v;
  return out;
}

export class CredentialProxy implements CredentialProxyLike {
  private server?: Server;
  private url?: string;
  private port = 0;
  private secrets = new Map<string, ProxiedSecret>();
  private readonly tokens = new Map<string, GitCredentialResponse>();
  private readonly inflight = new Map<string, Promise<GitCredentialResponse>>();
  private readonly claimed: Map<string, string>;
  private readonly logger: Logger;
  private readonly now: () => number;

  constructor(private readonly opts: CredentialProxyOptions) {
    this.logger = opts.logger ?? silentLogger;
    this.now = opts.now ?? Date.now;
    this.claimed = new Map(opts.repos.map((r) => [r.toLowerCase(), r]));
  }

  /** Listens on 127.0.0.1 (random port) on the first call; later calls only replace the secrets. */
  async start(opts: { secrets: Record<string, ProxiedSecret> }): Promise<string> {
    this.secrets = new Map(Object.entries(opts.secrets));
    if (this.url) return this.url;
    const server = createServer((req, res) => void this.handle(req, res));
    // Pushes and clones of large repos outlive Node's 5-minute default request timeout.
    server.requestTimeout = 0;
    server.on("connect", (_req, socket) => socket.end("HTTP/1.1 405 Method Not Allowed\r\nconnection: close\r\n\r\n"));
    server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 501 Not Implemented\r\nconnection: close\r\n\r\n"));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${this.port}`;
    this.logger.info("credential proxy listening", { url: this.url, secrets: [...this.secrets.keys()], github: this.opts.github });
    return this.url;
  }

  close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.url = undefined;
    if (!server) return Promise.resolve();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  /** The repo owner's GitHub token, cached until 5 minutes before it expires. */
  async gitToken(repo: string): Promise<GitCredentialResponse> {
    const owner = repo.split("/")[0]!.toLowerCase();
    const hit = this.tokens.get(owner);
    const covers = (c: GitCredentialResponse) => !Array.isArray(c.repos) || c.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
    if (hit && Date.parse(hit.expiresAt) - GIT_TOKEN_MARGIN_MS > this.now() && covers(hit)) return hit;
    const pending = this.inflight.get(repo.toLowerCase());
    if (pending) return pending;
    const p = this.opts.broker
      .gitCredential({ repo })
      .then((cred) => {
        this.tokens.set(owner, cred);
        return cred;
      })
      .finally(() => this.inflight.delete(repo.toLowerCase()));
    this.inflight.set(repo.toLowerCase(), p);
    return p;
  }

  private claim(owner: string, name: string): string {
    if ([owner, name].some((s) => s === "." || s === "..")) throw new ProxyError(400, "invalid repository");
    const claimed = this.claimed.get(`${owner}/${name}`.toLowerCase());
    if (!claimed) throw new ProxyError(403, `repository ${owner}/${name} is not claimed by this devbox`, "forbidden");
    return claimed;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const raw = req.url ?? "";
    let route = "unknown";
    try {
      // Origin-form only: absolute-form ("GET http://evil/ HTTP/1.1") and "//host" paths are refused,
      // and Host must name this listener (no DNS-rebinding through a browser in the VM).
      if (!raw.startsWith("/") || raw.startsWith("//")) throw new ProxyError(400, "absolute URLs are not accepted");
      const host = (req.headers.host ?? "").toLowerCase();
      if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) throw new ProxyError(403, "unexpected Host header", "forbidden");
      const q = raw.indexOf("?");
      const path = q < 0 ? raw : raw.slice(0, q);
      const search = q < 0 ? "" : raw.slice(q);

      if (path.startsWith(PROXY_ROUTES.github)) {
        route = "git";
        return await this.git(req, res, method, path, search);
      }
      if (path.startsWith(PROXY_ROUTES.secret)) {
        route = "secret";
        return await this.secret(req, res, path, search);
      }
      if (path === PROXY_ROUTES.pulls) {
        route = "pulls";
        if (method !== "POST") throw new ProxyError(405, "use POST");
        const body = await readJson(req);
        const pr = await this.opts.broker.createPullRequest(body as unknown as PullRequestRequest);
        this.logger.info("proxy", { route, repo: typeof body.repo === "string" ? body.repo : undefined, status: 200 });
        return sendJson(res, 200, pr);
      }
      if (path === PROXY_ROUTES.gitCredential && this.opts.github === "helper") {
        route = "git-credential";
        if (method !== "POST") throw new ProxyError(405, "use POST");
        const { repo } = await readJson(req);
        if (typeof repo !== "string" || !REPO.test(repo)) throw new ProxyError(400, "repo (owner/name) is required");
        const [owner, name] = repo.split("/") as [string, string];
        const cred = await this.gitToken(this.claim(owner, name));
        this.logger.info("proxy", { route, repo, status: 200 });
        return sendJson(res, 200, cred);
      }
      throw new ProxyError(404, "not found", "not_found");
    } catch (err) {
      const e =
        err instanceof ProxyError
          ? err
          : err instanceof BrokerError
            ? new ProxyError(err.status, err.body?.message ?? `broker returned HTTP ${err.status}`, err.body?.code ?? "broker")
            : new ProxyError(502, `broker unreachable: ${(err as Error).message}`, "upstream_unreachable");
      this.logger.info("proxy rejected", { route, method, status: e.status, code: e.code });
      if (res.headersSent) res.destroy();
      else sendError(res, e);
    }
  }

  private async git(req: IncomingMessage, res: ServerResponse, method: string, path: string, search: string): Promise<void> {
    const m = GIT_PATH.exec(path);
    if (!m) throw new ProxyError(404, "not a git path (/github.com/<owner>/<repo>/info/refs|git-upload-pack|git-receive-pack|info/lfs/objects/batch|info/lfs/locks/verify)", "not_found");
    const [, owner, name, dotGit, tail] = m as unknown as [string, string, string, string | undefined, string];
    if (tail === "info/refs" ? method !== "GET" : method !== "POST") throw new ProxyError(405, `${tail} takes ${tail === "info/refs" ? "GET" : "POST"}`);
    if (tail === "info/refs" && !/^\?service=git-(upload|receive)-pack$/.test(search)) throw new ProxyError(400, "info/refs needs ?service=git-upload-pack or git-receive-pack");
    if (tail !== "info/refs" && search) throw new ProxyError(400, "unexpected query");
    const repo = this.claim(owner, name);
    const cred = await this.gitToken(repo);
    const target = new URL(`${this.upstream("github.com")}/${owner}/${name}${dotGit ?? ""}/${tail}${search}`);
    const auth = `Basic ${Buffer.from(`${cred.username ?? "x-access-token"}:${cred.token}`).toString("base64")}`;
    const status = await this.forward(req, res, target, { authorization: auth }, this.opts.gitIdleTimeoutMs ?? 10 * 60 * 1000);
    // A rejected token is dropped so the next request asks the broker again.
    if (status === 401) this.tokens.delete(owner.toLowerCase());
    this.logger.info("proxy", { route: "git", repo, op: tail, status });
  }

  private async secret(req: IncomingMessage, res: ServerResponse, path: string, search: string): Promise<void> {
    const m = SECRET_PATH.exec(path);
    const s = m ? this.secrets.get(m[1]!) : undefined;
    if (!m || !s) throw new ProxyError(404, "unknown secret proxy", "not_found");
    const origin = this.upstream(s.host);
    const target = new URL(`${origin}${m[2] ?? "/"}${search}`);
    if (target.origin !== new URL(origin).origin) throw new ProxyError(400, "path escapes the upstream host");
    const value = s.scheme ? `${s.scheme} ${s.value}` : s.value;
    const status = await this.forward(req, res, target, { [s.header]: value }, this.opts.secretIdleTimeoutMs ?? 5 * 60 * 1000);
    this.logger.info("proxy", { route: "secret", name: m[1], method: req.method, status });
  }

  private upstream(host: string): string {
    return (this.opts.upstream ?? ((h) => `https://${h}`))(host).replace(/\/+$/, "");
  }

  /** Streams the request upstream and the response back. Resolves with the upstream status (0 when it never answered). */
  private forward(req: IncomingMessage, res: ServerResponse, target: URL, inject: Record<string, string>, idleMs: number): Promise<number> {
    const headers = { ...forwardHeaders(req.headers, Object.keys(inject)), ...inject, host: target.host };
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    return new Promise((resolve) => {
      let status = 0;
      const upstream = send(target, { method: req.method, headers });
      upstream.setTimeout(idleMs, () => upstream.destroy(new Error("upstream idle timeout")));
      upstream.on("response", (up) => {
        status = up.statusCode ?? 502;
        res.writeHead(status, up.statusMessage, responseHeaders(up.headers));
        up.pipe(res);
        up.on("error", () => res.destroy());
        res.on("close", () => {
          up.destroy();
          resolve(status);
        });
      });
      upstream.on("error", (err) => {
        if (res.headersSent) res.destroy();
        else sendError(res, new ProxyError(502, `could not reach ${target.host}: ${err.message}`, "upstream_unreachable"));
        resolve(status);
      });
      req.on("error", () => upstream.destroy());
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    });
  }
}
