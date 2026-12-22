import { describe, expect, it, vi } from "vitest";
import { codexAuthProvider, codexExpiresAt, codexSecretStore, directCodexAuth, parseCodexAuth, type CodexAuthFile } from "./codex-auth.js";
import { BrokerError } from "./errors.js";
import { redactingLogger } from "./redact.js";
import { s3Lock, STALE_LOCK_MS } from "./s3.js";
import type { WritableSecretSource } from "./secrets.js";

const NOW_MS = 1_800_000_000_000;
/** Unsigned JWT-shaped access token; only `exp` matters to the broker. */
const access = (expSeconds: number, tag = "a") => `h.${Buffer.from(JSON.stringify({ exp: expSeconds, tag })).toString("base64url")}.s`;

const auth = (expSeconds: number, refresh = "fake-refresh-1"): CodexAuthFile => ({
  auth_mode: "chatgpt",
  OPENAI_API_KEY: null,
  tokens: { id_token: "fake-id", access_token: access(expSeconds), refresh_token: refresh, account_id: "acct-1" },
  last_refresh: new Date(NOW_MS - 3_600_000).toISOString(),
});

/** In-memory S3 with the conditional-write semantics the lock relies on. */
class FakeS3 {
  objects = new Map<string, { etag: string; lastModified: Date }>();
  private n = 0;
  constructor(private clock: () => number) {}
  async send(cmd: { constructor: { name: string }; input: Record<string, string> }) {
    const fail = (code: number) => Object.assign(new Error(String(code)), { $metadata: { httpStatusCode: code } });
    const { Key, IfNoneMatch, IfMatch } = cmd.input;
    const o = this.objects.get(Key!);
    switch (cmd.constructor.name) {
      case "PutObjectCommand": {
        if (IfNoneMatch === "*" && o) throw fail(412);
        const etag = `"e${++this.n}"`;
        this.objects.set(Key!, { etag, lastModified: new Date(this.clock()) });
        return { ETag: etag };
      }
      case "HeadObjectCommand":
        if (!o) throw fail(404);
        return { ETag: o.etag, LastModified: o.lastModified };
      case "DeleteObjectCommand":
        if (IfMatch && o && IfMatch !== o.etag) throw fail(412);
        this.objects.delete(Key!);
        return {};
    }
    throw new Error(`unexpected ${cmd.constructor.name}`);
  }
}

function harness(initial: CodexAuthFile, opts: { upstream?: () => Promise<Response> } = {}) {
  let clock = NOW_MS;
  const secret: Record<string, unknown> = { openaiApiKey: "fake-openai-key", codexAuthJson: JSON.stringify(initial) };
  const events: string[] = [];
  const source: WritableSecretSource = {
    getJson: async () => structuredClone(secret),
    putJson: async (_n, v) => {
      events.push("write");
      Object.assign(secret, v as object);
    },
  };
  const s3 = new FakeS3(() => clock);
  const lines: string[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    events.push("fetch");
    if (opts.upstream) return opts.upstream();
    return Response.json({ access_token: access(NOW_MS / 1000 + 864_000, "new"), refresh_token: "fake-refresh-2", id_token: "fake-id-2" });
  });
  const provider = () =>
    codexAuthProvider({
      ...codexSecretStore(source, "ns/harness/codex"),
      lock: s3Lock(s3, "bucket", "locks/codex-refresh", () => clock),
      fetch: fetch as typeof globalThis.fetch,
      clock: () => clock,
      sleep: () => new Promise((r) => setTimeout(r, 5)),
      log: redactingLogger((l) => lines.push(l)),
    });
  return { provider, fetch, secret, events, s3, lines, tick: (ms: number) => (clock += ms) };
}

describe("Codex auth.json", () => {
  it("parses the ChatGPT-login shape and refuses anything else", () => {
    expect(parseCodexAuth(JSON.stringify(auth(1))).tokens.account_id).toBe("acct-1");
    expect(() => parseCodexAuth('{"OPENAI_API_KEY":"x"}')).toThrow(BrokerError);
    expect(() => parseCodexAuth("nope")).toThrow(/not valid JSON/);
  });

  it("expiry: JWT exp, else last_refresh plus an hour", () => {
    expect(codexExpiresAt(auth(1234))).toBe(1_234_000);
    const opaque = { ...auth(0), tokens: { ...auth(0).tokens, access_token: "opaque" } };
    expect(codexExpiresAt(opaque)).toBe(NOW_MS);
  });

  it("direct mode drops the refresh token and keeps everything else", () => {
    const out = JSON.parse(directCodexAuth(auth(1)));
    expect(out.tokens).not.toHaveProperty("refresh_token");
    expect(out).toMatchObject({ auth_mode: "chatgpt", last_refresh: expect.any(String), tokens: { account_id: "acct-1", id_token: "fake-id" } });
  });
});

describe("Codex central refresh", () => {
  it("does nothing while the access token has more than 5 minutes left", async () => {
    const h = harness(auth(NOW_MS / 1000 + 301));
    const got = await h.provider()();
    expect(got.tokens.refresh_token).toBe("fake-refresh-1");
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
    expect(h.s3.objects.size).toBe(0);
  });

  it("refreshes under the lock and persists the rotated tokens before returning them", async () => {
    const h = harness(auth(NOW_MS / 1000 + 299));
    const got = await h.provider()();
    h.events.push("returned");
    expect(h.events).toEqual(["fetch", "write", "returned"]);
    const [url, init] = h.fetch.mock.calls[0]!;
    expect(url).toBe("https://auth.openai.com/oauth/token");
    expect(Object.fromEntries(new URLSearchParams(String(init!.body)))).toEqual({ grant_type: "refresh_token", refresh_token: "fake-refresh-1", client_id: "app_EMoamEEZ73f0CkXaXp7hrann" });
    const stored = JSON.parse(h.secret.codexAuthJson as string);
    expect(stored).toEqual(got);
    expect(stored.tokens).toMatchObject({ refresh_token: "fake-refresh-2", id_token: "fake-id-2", account_id: "acct-1" });
    expect(stored.last_refresh).toBe(new Date(NOW_MS).toISOString());
    expect(h.secret.openaiApiKey).toBe("fake-openai-key");
    expect(h.s3.objects.size).toBe(0);
    expect(h.lines.join("\n")).not.toMatch(/fake-refresh|fake-id|h\.ey/);
  });

  it("two concurrent refreshes spend the refresh token exactly once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness(auth(NOW_MS / 1000 - 10), {
      upstream: async () => {
        await gate;
        return Response.json({ access_token: access(NOW_MS / 1000 + 3600, "new"), refresh_token: "fake-refresh-2" });
      },
    });
    const a = h.provider()();
    const b = h.provider()();
    setTimeout(release, 10);
    const [ra, rb] = await Promise.all([a, b]);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(ra.tokens.access_token).toBe(rb.tokens.access_token);
    expect(rb.tokens.refresh_token).toBe("fake-refresh-2");
  });

  it("breaks a stale lock but waits on a live one", async () => {
    const h = harness(auth(NOW_MS / 1000 - 10));
    const lock = s3Lock(h.s3, "bucket", "locks/codex-refresh", () => NOW_MS);
    await h.s3.send({ constructor: { name: "PutObjectCommand" }, input: { Key: "locks/codex-refresh" } });
    expect(await lock()).toBeUndefined();
    h.s3.objects.get("locks/codex-refresh")!.lastModified = new Date(NOW_MS - STALE_LOCK_MS - 1);
    const release = await lock();
    expect(release).toBeTypeOf("function");
    // If our lock was broken and re-taken meanwhile, our release leaves the new holder's lock alone.
    h.s3.objects.set("locks/codex-refresh", { etag: '"other"', lastModified: new Date(NOW_MS) });
    await release!();
    expect(h.s3.objects.get("locks/codex-refresh")?.etag).toBe('"other"');
    h.s3.objects.clear();
    // And the provider proceeds past a crashed holder's lock.
    await h.s3.send({ constructor: { name: "PutObjectCommand" }, input: { Key: "locks/codex-refresh" } });
    h.s3.objects.get("locks/codex-refresh")!.lastModified = new Date(NOW_MS - 2 * STALE_LOCK_MS);
    await h.provider()();
    expect(h.fetch).toHaveBeenCalledTimes(1);
  });

  it("a rejected refresh token is a 503 asking for a new login, and nothing is written", async () => {
    const h = harness(auth(NOW_MS / 1000 - 10), { upstream: async () => new Response('{"error":"invalid_grant"}', { status: 401 }) });
    const err = await h.provider()().catch((e) => e);
    expect(err).toBeInstanceOf(BrokerError);
    expect([err.status, err.code]).toEqual([503, "codex_login_required"]);
    expect(h.events).toEqual(["fetch"]);
    expect(h.s3.objects.size).toBe(0);
  });
});
