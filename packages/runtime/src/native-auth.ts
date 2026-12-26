import { createHash } from "node:crypto";
import { join } from "node:path";
import type { HarnessCredentials, NativeAuthRenewalProof } from "@pylot-devboxes/core";
import type { ObjectStore } from "./store.js";
import type { AgentUser, Fs } from "./system.js";

interface AuthState {
  version: 1;
  recoverable: boolean;
  harness: "codex";
  streamId: string;
  accountId: string;
  generation: number;
  digest: string;
  auth: string;
  devboxId: string;
}
interface Deps {
  fs: Fs;
  store: ObjectStore;
  broker: { harnessCredentials(nativeAuth?: { streamId: string; from: string; accountId: string }): Promise<HarnessCredentials> };
  home: string;
  devboxId: string;
  restoreFrom?: string;
  user?: AgentUser;
  /** Called with every login read from auth.json, so a refreshed one is known as soon as it is seen. */
  onLogin?: (credentials: HarnessCredentials) => void;
}
/** The members of auth.json's `tokens` that sign in. `account_id` is an identifier, not a secret. */
const TOKENS = ["id_token", "access_token", "refresh_token"] as const;
/** The secret values inside a model login: the one place that says which they are. Never throws. */
export function loginSecrets(credentials: HarnessCredentials): string[] {
  let tokens: Record<string, unknown> = {};
  try {
    tokens = JSON.parse(credentials.codexAuthJson ?? "{}")?.tokens ?? {};
  } catch {
    // Not a login: nothing to name.
  }
  return [credentials.claudeOauthToken, credentials.anthropicApiKey, credentials.openaiApiKey, ...TOKENS.map((key) => tokens[key])]
    .flatMap((value) => (typeof value === "string" && value.trim() ? [value.trim()] : []));
}
const digest = (raw: string) => createHash("sha256").update(raw).digest("hex");
function account(raw: string): string {
  try {
    const auth = JSON.parse(raw);
    const tokens = auth.tokens;
    if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || !tokens ||
      [...TOKENS, "account_id"].some(key => typeof tokens[key] !== "string" || !tokens[key].trim()) ||
      tokens.refresh_token === "devbox-no-refresh" || tokens.account_id === "devbox") throw new Error();
    return tokens.account_id;
  } catch {
    throw new Error("native Codex auth invalid; explicit dedicated-stream reauthentication required");
  }
}

/** One runtime owns the native writer. Session tarballs never contain this artifact. */
export class NativeAuth {
  private state?: AuthState;
  private failure = false;
  private pending: Promise<void> = Promise.resolve();
  private readonly path: string;

  constructor(private readonly deps: Deps) {
    this.path = join(deps.home, ".codex", "auth.json");
  }

  async prepare(): Promise<void> {
    if (this.failure) throw new Error("native auth recoverability failed; explicit operator recovery required");
    if (this.state) {
      // Invalidate the last safe snapshot before a native writer can rotate.
      const marker = this.pending.then(async () => {
        try {
          await this.credentials();
          await this.deps.store.put("auth", Buffer.from(JSON.stringify({ ...this.state, recoverable: false })));
        } catch (err) {
          this.failure = true;
          throw err;
        }
      });
      this.pending = marker;
      await marker;
      return;
    }
    const { restoreFrom, store, broker, fs } = this.deps;
    try {
      if (restoreFrom) {
        const bytes = await store.get("auth", restoreFrom);
        if (!bytes) throw new Error("native auth missing; explicit reauthentication required");
        let restored: AuthState;
        try {
          restored = JSON.parse(Buffer.from(bytes).toString());
        } catch {
          throw new Error("native auth artifact invalid; reauthentication required");
        }
        if (restored.version !== 1 || restored.recoverable !== true || restored.harness !== "codex" || restored.devboxId !== restoreFrom ||
          !restored.streamId || !Number.isSafeInteger(restored.generation) || restored.generation < 1 ||
          digest(restored.auth) !== restored.digest || account(restored.auth) !== restored.accountId) {
          throw new Error("native auth binding invalid; reauthentication required");
        }
        const transferred = await broker.harnessCredentials({ streamId: restored.streamId, from: restoreFrom, accountId: restored.accountId });
        if (transferred.codexAuthStreamId !== restored.streamId || transferred.codexAuthJson) throw new Error("native auth custody transfer invalid");
        this.state = { ...restored, devboxId: this.deps.devboxId };
      } else {
        // Do not adopt auth baked into an image or silently fall back to it.
        if (await fs.exists(this.path)) throw new Error("unexpected existing native auth; explicit reauthentication required");
        const seed = await broker.harnessCredentials();
        if (!seed.codexAuthJson || !seed.codexAuthStreamId) throw new Error("dedicated native auth stream is not configured");
        this.state = {
          version: 1, recoverable: true, harness: "codex", streamId: seed.codexAuthStreamId,
          accountId: account(seed.codexAuthJson), generation: 0,
          digest: digest(seed.codexAuthJson), auth: seed.codexAuthJson, devboxId: this.deps.devboxId,
        };
      }
      await fs.writeFile(this.path, this.state.auth, 0o600, this.deps.user);
      await this.persist();
    } catch (err) {
      this.failure = true;
      throw err;
    }
  }

  /** The file as it is now, whatever its state: Codex may have refreshed the login since the last turn. */
  async read(): Promise<string> {
    const raw = Buffer.from(await this.deps.fs.readFile(this.path)).toString();
    this.deps.onLogin?.({ codexAuthJson: raw });
    return raw;
  }

  async credentials(): Promise<HarnessCredentials> {
    if (!this.state || this.failure) throw new Error("native auth recoverability unavailable");
    const raw = await this.read();
    if (account(raw) !== this.state.accountId) throw new Error("native auth account changed; reauthentication required");
    return { codexAuthJson: raw, codexAuthStreamId: this.state.streamId };
  }

  /** Observe native-written bytes privately; neither RPC account data nor generation proves a grant. */
  async renew(writer: () => Promise<void>): Promise<NativeAuthRenewalProof> {
    const observe = async () => {
      const raw = (await this.credentials()).codexAuthJson!;
      try {
        const auth = JSON.parse(raw);
        const encoded = auth.tokens.access_token.split(".")[1];
        const claims = JSON.parse(Buffer.from(encoded, "base64url").toString());
        if (!Number.isSafeInteger(claims.exp) || claims.exp <= 0) throw new Error();
        return { access: digest(auth.tokens.access_token), refresh: digest(auth.tokens.refresh_token), expiry: claims.exp as number };
      } catch {
        throw new Error("native auth renewal unproved: access expiry unavailable");
      }
    };
    const before = await observe();
    await writer(); // Must settle only after the one native child has closed.
    const after = await observe();
    if (after.access === before.access || after.expiry < before.expiry || after.expiry <= Date.now() / 1000) {
      throw new Error("native auth renewal unproved: new valid access credentials not observed");
    }
    // The caller's normal beforeFinish hook must persist even on writer/proof failure.
    return {
      accessTokenChanged: true,
      refreshTokenChanged: after.refresh !== before.refresh,
      expiryAdvanced: after.expiry > before.expiry,
      expiresAtBefore: new Date(before.expiry * 1000).toISOString(),
      expiresAtAfter: new Date(after.expiry * 1000).toISOString(),
    };
  }

  /** Serialize reads and uploads: an older snapshot can never finish after a newer upload. */
  persist(): Promise<void> {
    const next = this.pending.then(async () => {
      if (!this.state) return;
      try {
        const raw = (await this.credentials()).codexAuthJson!;
        const nextState = { ...this.state, recoverable: true, auth: raw, digest: digest(raw), generation: this.state.generation + 1 };
        await this.deps.store.put("auth", Buffer.from(JSON.stringify(nextState)));
        this.state = nextState;
      } catch (err) {
        this.failure = true;
        throw err;
      }
    });
    this.pending = next;
    return next;
  }
}
