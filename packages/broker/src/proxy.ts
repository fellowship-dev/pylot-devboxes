import type { HarnessCredentials, HarnessId, SessionClaims, UsageRecord } from "@pylot-devboxes/core";
import type { CodexAuthFile } from "./codex-auth.js";
import { BrokerError, forbidden, notConfigured, notFound, unauthorized } from "./errors.js";
import type { Logger } from "./redact.js";
import { costUsd, createUsageMeter, isMeteredRoute, requestModel, type PriceTable, type UsageMeter } from "./usage.js";

/**
 * LLM proxy: the harness CLI in a devbox calls `<broker>/v1/llm/<provider>/…`
 * with its session token as the API key. The broker swaps in the provider
 * credential and streams the upstream response back unchanged. No retries.
 */

export type LlmProvider = "anthropic" | "openai" | "chatgpt";

export const LLM_PREFIX = "/v1/llm/";

const UPSTREAM: Record<LlmProvider, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  chatgpt: "https://chatgpt.com/backend-api/codex",
};

/** Whose harness credentials (secrets `harness/<id>`) each route spends upstream. */
const HARNESS: Record<LlmProvider, HarnessId> = { anthropic: "claude", openai: "codex", chatgpt: "codex" };
/** Session harnesses allowed on each route. OpenCode reaches Anthropic and OpenAI models; the ChatGPT backend stays Codex-only. */
const ALLOWED: Record<LlmProvider, readonly HarnessId[]> = { anthropic: ["claude", "opencode"], openai: ["codex", "opencode"], chatgpt: ["codex"] };

/** Never forwarded upstream: the client's auth, hop-by-hop headers and AWS/proxy metadata. */
const SCRUB_REQUEST = /^(authorization|x-api-key|host|content-length|connection|keep-alive|transfer-encoding|te|upgrade|expect|accept-encoding|cookie|proxy-.*|x-amz-.*|x-amzn-.*|x-forwarded-.*)$/i;
/**
 * Never forwarded back. fetch() decodes compressed bodies, so the original
 * content-encoding and content-length no longer describe the bytes we stream.
 */
const SCRUB_RESPONSE = /^(connection|keep-alive|transfer-encoding|te|trailer|upgrade|proxy-.*|content-length|content-encoding|set-cookie)$/i;

export const OAUTH_BETA = "oauth-2025-04-20";

export interface ProxyRequest {
  method: string;
  path: string;
  rawQuery?: string;
  headers: Record<string, string | undefined>;
  body?: Uint8Array<ArrayBuffer>;
}

/** Where the response goes. `head` is called exactly once, before any `write`. */
export interface ResponseSink {
  head(status: number, headers: Record<string, string>): void;
  write(chunk: Uint8Array): Promise<void> | void;
  end(): void;
}

export interface ProxyDeps {
  verify(token: string): Promise<SessionClaims>;
  harnessCredentials(harness: HarnessId): Promise<HarnessCredentials>;
  codexAuth(): Promise<CodexAuthFile>;
  fetch?: typeof fetch;
  clock?: () => number;
  log: Logger;
  /** Receives one UsageRecord per metered call after the response ends; must not reject (see telemetry.ts fanOut). */
  usage?: (r: UsageRecord) => Promise<void>;
  /** Model prices for costUsd; without an entry, cost stays unknown. */
  prices?: PriceTable;
}

/** Optional client header naming the runtime turn, so sinks can group a turn's calls. Never forwarded upstream. */
export const TURN_ID_HEADER = "x-devbox-turn-id";
const TURN_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function sendJson(sink: ResponseSink, status: number, body: unknown): void {
  sink.head(status, { "content-type": "application/json", "cache-control": "no-store" });
  sink.write(new TextEncoder().encode(JSON.stringify(body)));
  sink.end();
}

export function sendError(sink: ResponseSink, err: BrokerError): void {
  sendJson(sink, err.status, { error: { code: err.code, message: err.message } });
}

/** Comma-joins `add` onto an existing anthropic-beta value without duplicates. */
export function mergeBeta(existing: string | undefined, add: string): string {
  const all = [...(existing ?? "").split(","), add].map((s) => s.trim()).filter(Boolean);
  return [...new Set(all)].join(",");
}

function lower(headers: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) if (typeof v === "string") out[k.toLowerCase()] = v;
  return out;
}

function sessionToken(h: Record<string, string>): string | undefined {
  return h.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? h["x-api-key"];
}

/** Provider credential headers for one request. */
async function credentialHeaders(provider: LlmProvider, deps: ProxyDeps, clientBeta: string | undefined): Promise<Record<string, string>> {
  const creds = await deps.harnessCredentials(HARNESS[provider]);
  switch (provider) {
    case "anthropic":
      if (creds.anthropicApiKey) return { "x-api-key": creds.anthropicApiKey };
      if (creds.claudeOauthToken) return { authorization: `Bearer ${creds.claudeOauthToken}`, "anthropic-beta": mergeBeta(clientBeta, OAUTH_BETA) };
      throw notConfigured("no Anthropic credential configured");
    case "openai":
      if (creds.openaiApiKey) return { authorization: `Bearer ${creds.openaiApiKey}` };
      throw notConfigured("no OpenAI API key configured");
    case "chatgpt": {
      if (!creds.codexAuthJson) throw notConfigured("no Codex ChatGPT login configured");
      const { tokens } = await deps.codexAuth();
      return { authorization: `Bearer ${tokens.access_token}`, ...(tokens.account_id ? { "chatgpt-account-id": tokens.account_id } : {}) };
    }
  }
}

/** `/v1/llm/<provider>/<rest>` → provider and upstream URL. The URL must stay under the provider's base. */
export function upstreamUrl(path: string, rawQuery?: string): { provider: LlmProvider; url: URL } {
  const m = path.match(/^\/v1\/llm\/([a-z]+)(\/.*)?$/);
  const provider = m?.[1] as LlmProvider | undefined;
  if (!provider || !(provider in UPSTREAM)) throw notFound();
  const base = new URL(UPSTREAM[provider]);
  const url = new URL(`${base.pathname.replace(/\/$/, "")}${m![2] ?? "/"}${rawQuery ? `?${rawQuery}` : ""}`, base.origin);
  const basePath = base.pathname.replace(/\/$/, "");
  if (url.origin !== base.origin || (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) || /%2e|%2f/i.test(m![2] ?? "")) {
    throw notFound();
  }
  return { provider, url };
}

export async function proxy(req: ProxyRequest, deps: ProxyDeps, sink: ResponseSink): Promise<void> {
  const clock = deps.clock ?? Date.now;
  const started = clock();
  let route = "unknown";
  let devboxId: string | undefined;
  let status = 0;
  let metered: { meter: UsageMeter; base: Omit<UsageRecord, "status" | "durationMs"> } | undefined;
  try {
    const { provider, url } = upstreamUrl(req.path, req.rawQuery);
    route = provider;
    const h = lower(req.headers);
    const token = sessionToken(h);
    if (!token) throw unauthorized();
    const claims = await deps.verify(token);
    devboxId = claims.sub;
    if (!ALLOWED[provider].includes(claims.harness)) throw forbidden(`the ${provider} route is not available to a ${claims.harness} session`);

    // Codex never refreshes through us: the broker is the single refresher (ADR 0003).
    if (provider === "chatgpt" && url.pathname.endsWith("/oauth/token")) {
      status = 400;
      sendJson(sink, 400, { error: "invalid_grant", error_description: "token refresh is handled by the devbox broker" });
      return;
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(h)) if (!SCRUB_REQUEST.test(k)) headers[k] = v;
    // The VM's account id is a placeholder; only the broker's stored login decides it.
    delete headers["chatgpt-account-id"];
    delete headers[TURN_ID_HEADER];
    Object.assign(headers, await credentialHeaders(provider, deps, h["anthropic-beta"]), { "accept-encoding": "identity" });

    const hasBody = req.body !== undefined && req.method !== "GET" && req.method !== "HEAD";
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(url, { method: req.method, headers, ...(hasBody ? { body: req.body } : {}) });
    } catch {
      throw new BrokerError(502, "upstream_unreachable", `could not reach ${url.host}`);
    }
    status = res.status;
    if (deps.usage && isMeteredRoute(provider, url.pathname)) {
      const turnId = h[TURN_ID_HEADER];
      metered = {
        meter: createUsageMeter(provider, res.headers.get("content-type")),
        base: {
          ts: new Date(started).toISOString(),
          devboxId: claims.sub,
          recipe: claims.recipe,
          harness: claims.harness,
          provider,
          route: url.pathname,
          ...(turnId && TURN_ID.test(turnId) ? { turnId } : {}),
        },
      };
      const model = requestModel(req.body);
      if (model) metered.base.model = model;
    }
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (!SCRUB_RESPONSE.test(k)) out[k] = v;
    });
    sink.head(res.status, out);
    if (res.body) {
      for await (const chunk of res.body) {
        await sink.write(chunk);
        // After the write, so metering never delays the client; push() never throws.
        metered?.meter.push(chunk);
      }
    }
    sink.end();
  } catch (err) {
    if (status !== 0) {
      // Headers already sent: all we can do is stop.
      sink.end();
    } else {
      const e = err instanceof BrokerError ? err : new BrokerError(500, "internal", "internal error");
      status = e.status;
      sendError(sink, e);
      if (!(err instanceof BrokerError)) deps.log({ msg: "llm.failed", route, error: err });
    }
  } finally {
    const durationMs = clock() - started;
    deps.log({ msg: "llm.proxy", devboxId, route, status, durationMs });
    // The response is already ended; the function stays alive until this settles.
    if (metered && deps.usage) await emitUsage(metered, status, durationMs, deps);
  }
}

async function emitUsage(
  metered: { meter: UsageMeter; base: Omit<UsageRecord, "status" | "durationMs"> },
  status: number,
  durationMs: number,
  deps: ProxyDeps,
): Promise<void> {
  try {
    const parsed = metered.meter.finish();
    const model = parsed.model ?? metered.base.model;
    const record: UsageRecord = { ...metered.base, ...(model ? { model } : {}), status, durationMs };
    for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) if (parsed[k] !== undefined) record[k] = parsed[k];
    const cost = costUsd({ ...parsed, ...(model ? { model } : {}) }, deps.prices);
    if (cost !== undefined) record.costUsd = cost;
    await deps.usage!(record);
  } catch (err) {
    deps.log({ msg: "telemetry.usage_failed", error: err });
  }
}
