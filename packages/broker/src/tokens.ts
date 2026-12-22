import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { HarnessId, SessionClaims } from "@pylot-devboxes/core";

/**
 * Session tokens: HS256 JWTs signed with a key from Secrets Manager.
 * node:crypto only. The algorithm is pinned; the header's `alg` must be
 * exactly "HS256" or the token is rejected before any signature work. The
 * header's `kid` is derived from the key itself, so a token keeps verifying
 * after its key moves from `current` to `previous`.
 */

export interface SigningKeys {
  current: string;
  /** Previous key, still accepted for verification during rotation. */
  previous?: string;
}

export type TokenErrorReason = "malformed" | "bad_alg" | "bad_signature" | "expired" | "not_yet_valid" | "bad_claims";

export class TokenError extends Error {
  constructor(readonly reason: TokenErrorReason) {
    super(`session token rejected: ${reason}`);
    this.name = "TokenError";
  }
}

export const MIN_KEY_LENGTH = 32;
export const DEFAULT_CLOCK_SKEW_SECONDS = 30;
// Type-only on purpose (no zod in the broker bundle); the Record makes a new HarnessId a compile error here.
const HARNESS_IDS: Record<HarnessId, true> = { claude: true, codex: true, opencode: true };
const HARNESSES: HarnessId[] = ["claude", "codex"];

export function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** Key id: a short, non-reversible fingerprint of the key. */
export function keyId(key: string): string {
  return createHash("sha256").update(key).digest("base64url").slice(0, 12);
}

function hmac(key: string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function assertKey(key: string | undefined): asserts key is string {
  if (typeof key !== "string" || key.length < MIN_KEY_LENGTH) {
    throw new Error(`signing key must be at least ${MIN_KEY_LENGTH} characters`);
  }
}

export function signSessionToken(claims: SessionClaims, key: string): string {
  assertKey(key);
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT", kid: keyId(key) }));
  const body = b64url(JSON.stringify(claims));
  const input = `${head}.${body}`;
  return `${input}.${b64url(hmac(key, input))}`;
}

export interface VerifyOptions {
  /** Seconds since epoch. */
  now?: number;
  skewSeconds?: number;
}

function parseJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new TokenError("malformed");
  }
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function assertClaims(v: unknown): asserts v is SessionClaims {
  const c = v as Record<string, unknown> | null;
  const ok =
    !!c &&
    typeof c === "object" &&
    typeof c.sub === "string" &&
    c.sub.length > 0 &&
    typeof c.recipe === "string" &&
    isStringArray(c.repos) &&
    typeof c.harness === "string" &&
    HARNESSES.includes(c.harness as HarnessId) &&
    (c.harnessAccess === undefined || c.harnessAccess === "proxy" || c.harnessAccess === "direct") &&
    (c.predecessorTerminated === undefined || typeof c.predecessorTerminated === "boolean") &&
    isStringArray(c.secrets) &&
    isStringArray(c.restore) &&
    (c.capture === undefined || (!!c.capture && typeof c.capture === "object" && typeof (c.capture as Record<string, unknown>).context === "boolean")) &&
    (c.scope === "full" || c.scope === "llm") &&
    Number.isInteger(c.iat) &&
    Number.isInteger(c.exp);
  if (!ok) throw new TokenError("bad_claims");
}

/** Verify algorithm, signature (the key named by `kid`), and time claims. */
export function verifySessionToken(token: string, keys: SigningKeys, opts: VerifyOptions = {}): SessionClaims {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const skew = opts.skewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (typeof token !== "string") throw new TokenError("malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) throw new TokenError("malformed");
  const [head, body, sig] = parts as [string, string, string];

  const header = parseJson(head) as Record<string, unknown> | null;
  if (!header || typeof header !== "object") throw new TokenError("malformed");
  if (header.alg !== "HS256") throw new TokenError("bad_alg");
  if (header.typ !== undefined && header.typ !== "JWT") throw new TokenError("malformed");
  if (typeof header.kid !== "string") throw new TokenError("malformed");

  const key = [keys.current, keys.previous].find((k) => typeof k === "string" && k.length >= MIN_KEY_LENGTH && keyId(k) === header.kid);
  if (!key) throw new TokenError("bad_signature");
  const given = Buffer.from(sig, "base64url");
  const expected = hmac(key, `${head}.${body}`);
  // Length check first: timingSafeEqual throws on unequal lengths.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new TokenError("bad_signature");

  const claims = parseJson(body);
  assertClaims(claims);
  // Access is what the operator signed; a token without the claim is proxy-only.
  claims.harnessAccess ??= "proxy";
  if (claims.exp <= now - skew) throw new TokenError("expired");
  if (claims.iat > now + skew) throw new TokenError("not_yet_valid");
  if (claims.exp <= claims.iat) throw new TokenError("bad_claims");
  return claims;
}
