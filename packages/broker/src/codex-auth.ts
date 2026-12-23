import { BrokerError, notConfigured } from "./errors.js";
import type { Logger } from "./redact.js";
import type { TryLock } from "./s3.js";
import type { WritableSecretSource } from "./secrets.js";

/**
 * Deferred proxy-only refresher implementation; not wired in the first-release broker.
 * A proxy deployment would own one Codex ChatGPT login as its only refresher. OpenAI
 * rotates refresh tokens, so two writers would invalidate each other; every
 * refresh therefore runs under a cross-container lock and is written back to
 * Secrets Manager before the new access token is used.
 */

/**
 * OAuth endpoint and public client id of the Codex CLI. The endpoint appears
 * in the Codex binary (it also honors CODEX_REFRESH_TOKEN_URL_OVERRIDE); both
 * values match Open-Inspect's control plane (MIT). No environment variable
 * overrides them: the only override is the optional `tokenUrl` and
 * `clientId` in CodexAuthDeps.
 */
export const CODEX_OAUTH = {
  tokenUrl: "https://auth.openai.com/oauth/token",
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
} as const;

export const REFRESH_MARGIN_MS = 5 * 60_000;
/** Assumed access-token lifetime when the token is not a decodable JWT. */
const FALLBACK_LIFETIME_MS = 60 * 60_000;
const WAIT_MS = 500;
const WAIT_ATTEMPTS = 20;

/** Codex's auth.json (ChatGPT login). Unknown fields are preserved. */
export interface CodexAuthFile {
  tokens: { id_token?: string; access_token: string; refresh_token: string; account_id?: string };
  last_refresh?: string;
  [field: string]: unknown;
}

export function parseCodexAuth(raw: string): CodexAuthFile {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw notConfigured("codexAuthJson is not valid JSON");
  }
  const t = (v as { tokens?: Record<string, unknown> } | null)?.tokens;
  if (!t || typeof t.access_token !== "string" || typeof t.refresh_token !== "string") {
    throw notConfigured("codexAuthJson must be a ChatGPT-login auth.json with tokens.access_token and tokens.refresh_token");
  }
  return v as CodexAuthFile;
}

function jwtPayload(jwt: string | undefined): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(Buffer.from(jwt!.split(".")[1]!, "base64url").toString("utf8"));
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Access-token expiry in ms: the JWT `exp`, else `last_refresh` plus an hour. */
export function codexExpiresAt(auth: CodexAuthFile): number {
  const exp = jwtPayload(auth.tokens.access_token)?.exp;
  if (typeof exp === "number") return exp * 1000;
  const last = Date.parse(auth.last_refresh ?? "");
  return Number.isFinite(last) ? last + FALLBACK_LIFETIME_MS : 0;
}

/** Deferred legacy proxy projection. Native bootstrap never calls this helper. */
export function directCodexAuth(auth: CodexAuthFile): string {
  const { refresh_token: _drop, ...tokens } = auth.tokens;
  return JSON.stringify({ ...auth, tokens });
}

export interface CodexAuthDeps {
  /** Uncached read of the stored auth.json. */
  read(): Promise<string | undefined>;
  write(raw: string): Promise<void>;
  lock: TryLock;
  fetch?: typeof fetch;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tokenUrl?: string;
  clientId?: string;
  log?: Logger;
}

/** Reads and writes `codexAuthJson` inside the `<ns>/harness/codex` secret. */
export function codexSecretStore(source: WritableSecretSource, name: string): Pick<CodexAuthDeps, "read" | "write"> {
  const get = async () => {
    const v = await source.getJson(name);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  };
  return {
    read: async () => {
      const raw = (await get()).codexAuthJson;
      return typeof raw === "string" ? raw : undefined;
    },
    write: async (raw) => source.putJson(name, { ...(await get()), codexAuthJson: raw }),
  };
}

/** Returns a getter for a Codex auth whose access token is valid for at least REFRESH_MARGIN_MS. */
export function codexAuthProvider(deps: CodexAuthDeps): () => Promise<CodexAuthFile> {
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const doFetch = deps.fetch ?? fetch;
  const fresh = (a: CodexAuthFile) => codexExpiresAt(a) - clock() > REFRESH_MARGIN_MS;
  let memo: CodexAuthFile | undefined;

  const load = async () => {
    const raw = await deps.read();
    if (raw === undefined) throw notConfigured("no Codex auth.json configured");
    return parseCodexAuth(raw);
  };

  async function refresh(auth: CodexAuthFile): Promise<CodexAuthFile> {
    const res = await doFetch(deps.tokenUrl ?? CODEX_OAUTH.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: auth.tokens.refresh_token, client_id: deps.clientId ?? CODEX_OAUTH.clientId }).toString(),
    });
    // Status only; OAuth error bodies are never echoed or logged.
    if (res.status === 400 || res.status === 401) throw new BrokerError(503, "codex_login_required", "the Codex refresh token was rejected; log in again and update the codex secret");
    if (!res.ok) throw new BrokerError(502, "codex_refresh_failed", `Codex token refresh failed: HTTP ${res.status}`);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof data.access_token !== "string") throw new BrokerError(502, "codex_refresh_failed", "Codex token refresh returned no access token");
    const idToken = typeof data.id_token === "string" ? data.id_token : auth.tokens.id_token;
    const claim = jwtPayload(idToken)?.["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
    return {
      ...auth,
      tokens: {
        ...auth.tokens,
        access_token: data.access_token,
        refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : auth.tokens.refresh_token,
        ...(idToken ? { id_token: idToken } : {}),
        ...(typeof claim?.chatgpt_account_id === "string" ? { account_id: claim.chatgpt_account_id } : {}),
      },
      last_refresh: new Date(clock()).toISOString(),
    };
  }

  return async () => {
    if (memo && fresh(memo)) return memo;
    let auth = await load();
    for (let attempt = 0; !fresh(auth); attempt++) {
      if (attempt >= WAIT_ATTEMPTS) throw new BrokerError(503, "codex_refresh_busy", "another broker is refreshing the Codex login; retry");
      const release = await deps.lock();
      if (release) {
        try {
          auth = await load(); // someone may have refreshed between our read and the lock
          if (!fresh(auth)) {
            const next = await refresh(auth);
            // Persist first: the old refresh token is now spent.
            await deps.write(JSON.stringify(next));
            deps.log?.({ msg: "codex.refreshed", expiresAt: new Date(codexExpiresAt(next)).toISOString() });
            return (memo = next);
          }
        } finally {
          await release();
        }
      } else {
        await sleep(WAIT_MS);
        auth = await load();
      }
    }
    memo = auth;
    return auth;
  };
}
