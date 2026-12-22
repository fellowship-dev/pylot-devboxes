import { createHmac, createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BROKER_API_VERSION, BROKER_FEATURES, BROKER_MIN_CLIENT_API, BROKER_ROUTES, type SessionClaims } from "@pylot-devboxes/core";
import { createAppJwt, GitHubApp, GitHubAppError, openPullRequest, type FetchLike } from "./github-app.js";
import { createBroker, type BrokerDeps, type FunctionUrlEvent, type GitHubMinter } from "./handler.js";
import type { ResponseSink } from "./proxy.js";
import { REDACTED, redact, redactingLogger } from "./redact.js";
import { BrokerSecrets, CachedSecretSource, PLACEHOLDER, type SecretSource } from "./secrets.js";
import { keyId, signSessionToken, TokenError, verifySessionToken } from "./tokens.js";
import { metadataStub } from "./test-support/aws-fakes.js";

const KEY = "k".repeat(40);
const OLD_KEY = "o".repeat(40);
const NOW = 1_800_000_000;

function claims(over: Partial<SessionClaims> = {}): SessionClaims {
  return {
    sub: "box1",
    recipe: "web-app",
    repos: ["acme/web", "acme/api"],
    harness: "claude",
    harnessAccess: "direct",
    secrets: ["DATABASE_URL"],
    restore: ["box1"],
    scope: "full",
    iat: NOW,
    exp: NOW + 3600,
    ...over,
  };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const decode = (seg: string) => JSON.parse(Buffer.from(seg, "base64url").toString("utf8"));

describe("session tokens", () => {
  it("round-trips claims", () => {
    const t = signSessionToken(claims(), KEY);
    expect(verifySessionToken(t, { current: KEY }, { now: NOW + 10 })).toEqual(claims());
    expect(decode(t.split(".")[0]!)).toEqual({ alg: "HS256", typ: "JWT", kid: keyId(KEY) });
    expect(keyId(KEY)).not.toContain(KEY.slice(0, 8));
  });

  it("rejects tampered payloads and signatures", () => {
    const t = signSessionToken(claims(), KEY);
    const [h, , s] = t.split(".");
    const forged = `${h}.${b64(claims({ repos: ["evil/repo"] }))}.${s}`;
    expect(() => verifySessionToken(forged, { current: KEY }, { now: NOW })).toThrow(/bad_signature/);
    expect(() => verifySessionToken(`${t.slice(0, -2)}AA`, { current: KEY }, { now: NOW })).toThrow(TokenError);
    expect(() => verifySessionToken(t, { current: "x".repeat(40) }, { now: NOW })).toThrow(/bad_signature/);
    expect(() => verifySessionToken("a.b", { current: KEY }, { now: NOW })).toThrow(/malformed/);
  });

  it("pins the algorithm", () => {
    const body = b64(claims());
    const none = `${b64({ alg: "none", typ: "JWT" })}.${body}.`;
    expect(() => verifySessionToken(none, { current: KEY }, { now: NOW })).toThrow(/bad_alg/);
    // HS512 signed with the right key is still refused.
    const h512 = b64({ alg: "HS512", typ: "JWT" });
    const sig = createHmac("sha512", KEY).update(`${h512}.${body}`).digest("base64url");
    expect(() => verifySessionToken(`${h512}.${body}.${sig}`, { current: KEY }, { now: NOW })).toThrow(/bad_alg/);
    const rs = b64({ alg: "RS256", typ: "JWT" });
    expect(() => verifySessionToken(`${rs}.${body}.xx`, { current: KEY }, { now: NOW })).toThrow(/bad_alg/);
  });

  it("enforces exp and iat with small skew", () => {
    const t = signSessionToken(claims(), KEY);
    expect(() => verifySessionToken(t, { current: KEY }, { now: NOW + 3600 + 31 })).toThrow(/expired/);
    expect(verifySessionToken(t, { current: KEY }, { now: NOW + 3600 + 5 }).sub).toBe("box1");
    expect(() => verifySessionToken(t, { current: KEY }, { now: NOW - 120 })).toThrow(/not_yet_valid/);
    expect(verifySessionToken(t, { current: KEY }, { now: NOW - 10 }).sub).toBe("box1");
  });

  it("selects the key by kid: previous keeps verifying during rotation, nothing once it is dropped", () => {
    const old = signSessionToken(claims(), OLD_KEY);
    expect(verifySessionToken(old, { current: KEY, previous: OLD_KEY }, { now: NOW }).sub).toBe("box1");
    expect(() => verifySessionToken(old, { current: KEY }, { now: NOW })).toThrow(/bad_signature/);
    // A kid that names one key cannot be satisfied by a signature from the other.
    const [h, b] = signSessionToken(claims(), KEY).split(".");
    const crossSig = createHmac("sha256", OLD_KEY).update(`${h}.${b}`).digest("base64url");
    expect(() => verifySessionToken(`${h}.${b}.${crossSig}`, { current: KEY, previous: OLD_KEY }, { now: NOW })).toThrow(/bad_signature/);
    const noKid = `${b64({ alg: "HS256", typ: "JWT" })}.${b}`;
    expect(() => verifySessionToken(`${noKid}.${createHmac("sha256", KEY).update(noKid).digest("base64url")}`, { current: KEY }, { now: NOW })).toThrow(/malformed/);
  });

  it("refuses short signing keys and malformed claims", () => {
    expect(() => signSessionToken(claims(), "short")).toThrow(/at least/);
    const h = b64({ alg: "HS256", typ: "JWT", kid: keyId(KEY) });
    const body = b64({ sub: "x", harness: "gpt" });
    const sig = createHmac("sha256", KEY).update(`${h}.${body}`).digest("base64url");
    expect(() => verifySessionToken(`${h}.${body}.${sig}`, { current: KEY }, { now: NOW })).toThrow(/bad_claims/);
  });
});

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

describe("GitHub App", () => {
  it("builds an RS256 App JWT GitHub accepts", () => {
    const jwt = createAppJwt("12345", PEM, NOW);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    expect(decode(h)).toEqual({ alg: "RS256", typ: "JWT" });
    const payload = decode(p);
    expect(payload).toEqual({ iat: NOW - 60, exp: payload.exp, iss: "12345" });
    expect(payload.exp - NOW).toBeLessThanOrEqual(600);
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(createPublicKey(PEM), Buffer.from(s, "base64url"));
    expect(ok).toBe(true);
  });

  function fakeFetch(handlers: Record<string, () => { status: number; body: unknown; headers?: Record<string, string> }>) {
    const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, ...init });
      const key = `${init.method} ${url.replace("https://api.github.com", "")}`;
      const h = handlers[key];
      if (!h) return { status: 500, headers: { get: () => null }, json: async () => ({}) };
      const r = h();
      return { status: r.status, headers: { get: (n: string) => r.headers?.[n] ?? null }, json: async () => r.body };
    };
    return { fetch, calls };
  }

  it("mints a token scoped to the claimed repos and caches the installation per owner", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /repos/acme/web/installation": () => ({ status: 200, body: { id: 77 } }),
      "POST /app/installations/77/access_tokens": () => ({ status: 201, body: { token: "fake-installation-token", expires_at: "2027-01-01T00:00:00Z" } }),
    });
    const app = new GitHubApp({ appId: "12345", privateKey: PEM, fetch, now: () => NOW });
    const t = await app.mintToken("acme", ["web", "api"]);
    expect(t).toEqual({ token: "fake-installation-token", expiresAt: "2027-01-01T00:00:00Z" });
    await app.mintToken("ACME", ["web"]);
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(1);
    const mint = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(mint.body!)).toEqual({
      repositories: ["web", "api"],
      permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });
    expect(mint.headers.authorization).toMatch(/^Bearer eyJ/);
  });

  it("openPullRequest: defaults base to the repo's default branch", async () => {
    const { fetch, calls } = fakeFetch({
      "GET /repos/acme/web": () => ({ status: 200, body: { default_branch: "trunk" } }),
      "POST /repos/acme/web/pulls": () => ({ status: 201, body: { number: 5, html_url: "https://github.com/acme/web/pull/5" } }),
    });
    const pr = await openPullRequest("inst-token", { owner: "acme", repo: "web", head: "feat", title: "T", draft: true }, { fetch });
    expect(pr).toEqual({ number: 5, url: "https://github.com/acme/web/pull/5" });
    const post = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({ title: "T", head: "feat", base: "trunk", draft: true });
    expect(post.headers.authorization).toBe("Bearer inst-token");
  });

  it("openPullRequest: returns the open PR when one already exists for head", async () => {
    const { fetch, calls } = fakeFetch({
      "POST /repos/acme/web/pulls": () => ({ status: 422, body: { message: "A pull request already exists for acme:feat." } }),
      "GET /repos/acme/web/pulls?head=acme%3Afeat&state=open": () => ({ status: 200, body: [{ number: 3, html_url: "https://github.com/acme/web/pull/3" }] }),
    });
    expect(await openPullRequest("t", { owner: "acme", repo: "web", head: "feat", base: "main", title: "T" }, { fetch })).toEqual({ number: 3, url: "https://github.com/acme/web/pull/3", existing: true });
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);

    const none = fakeFetch({
      "POST /repos/acme/web/pulls": () => ({ status: 422, body: {} }),
      "GET /repos/acme/web/pulls?head=acme%3Afeat&state=open": () => ({ status: 200, body: [] }),
    });
    await expect(openPullRequest("t", { owner: "acme", repo: "web", head: "feat", base: "main", title: "T" }, { fetch: none.fetch })).rejects.toMatchObject({ kind: "validation" });
  });

  it("maps GitHub failures to typed errors", async () => {
    const cases: [number, Record<string, string>, string][] = [
      [404, {}, "not_installed"],
      [401, {}, "auth"],
      [403, { "x-ratelimit-remaining": "0" }, "rate_limited"],
      [429, {}, "rate_limited"],
      [422, {}, "validation"],
      [503, {}, "upstream"],
    ];
    for (const [status, headers, kind] of cases) {
      const { fetch } = fakeFetch({ "GET /repos/acme/web/installation": () => ({ status, body: { message: "x" }, headers }) });
      const app = new GitHubApp({ appId: "1", privateKey: PEM, fetch });
      const err = await app.mintToken("acme", ["web"]).catch((e) => e);
      expect(err).toBeInstanceOf(GitHubAppError);
      expect(err.kind).toBe(kind);
    }
  });
});

class MemorySource implements SecretSource {
  reads = 0;
  names: string[] = [];
  constructor(public data: Record<string, unknown>) {}
  async getJson(name: string) {
    this.reads++;
    this.names.push(name);
    return this.data[name];
  }
}

const CODEX_AUTH = { auth_mode: "chatgpt", tokens: { access_token: "fake-access", refresh_token: "fake-refresh-must-stay", account_id: "acct-1" }, last_refresh: new Date(NOW * 1000).toISOString() };

const DATA = {
  "pylot-devboxes/broker/signing-keys": { current: KEY },
  "pylot-devboxes/github-app": { appId: "1", privateKey: PEM },
  "pylot-devboxes/harness/claude": { claudeOauthToken:"fake-claude-oauth", anthropicApiKey: "fake-anthropic-key", openaiApiKey: "fake-openai-not-for-claude" },
  "pylot-devboxes/harness/codex": { openaiApiKey: "fake-openai-key" },
  "pylot-devboxes/workloads/recipes/web-app": { DATABASE_URL: "postgres://fake", STRIPE_KEY: "fake-stripe" },
  // The legacy tree: never read, whatever it holds.
  "pylot-devboxes/recipes/web-app": { DATABASE_URL: "synthetic-legacy-web", LEGACY_ONLY: "synthetic-legacy-only" },
};

function setup(over: { data?: Record<string, unknown>; github?: GitHubMinter; deps?: Partial<BrokerDeps>; clock?: () => number; workloadPrefix?: string } = {}) {
  const mint = vi.fn(async (owner: string, names: string[]) => ({ token: `fake-token-${owner}-${names.join("-")}`, expiresAt: new Date((NOW + 3600) * 1000).toISOString() }));
  const github = over.github ?? { mintToken: mint };
  const presign = vi.fn(async (op: "get" | "put", key: string, ttl: number) => `https://bucket.example/${key}?op=${op}&ttl=${ttl}`);
  const lines: string[] = [];
  const source = new MemorySource(over.data ?? DATA);
  const common = {
    secrets: new BrokerSecrets(source, undefined, over.workloadPrefix),
    github: () => github,
    presign,
    codexAuth: async () => structuredClone(CODEX_AUTH),
    now: over.clock ?? (() => NOW),
    log: redactingLogger((l) => lines.push(l)),
    workloadSecrets: metadataStub(),
    ...over.deps,
  };
  const devboxBroker = createBroker({ mode: "devbox", ...common });
  return { operator: createBroker({ mode: "operator", ...common }).handle, devbox: devboxBroker.handle, devboxStream: devboxBroker.stream, mint, presign, lines, source };
}

function event(path: string, opts: { body?: unknown; token?: string; iam?: boolean; method?: string } = {}): FunctionUrlEvent {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
    requestContext: {
      http: { method: opts.method ?? "POST", path, protocol: "HTTP/1.1", sourceIp: "192.0.2.1", userAgent: "t" },
      ...(opts.iam ? { authorizer: { iam: { userArn: "arn:aws:iam::000000000000:user/op", accountId: "000000000000" } } } : {}),
    },
  } as unknown as FunctionUrlEvent;
}

const json = (r: { body?: string }) => JSON.parse(r.body ?? "{}");
const token = (over: Partial<SessionClaims> = {}) => signSessionToken(claims(over), KEY);
const SESSION = { devboxId: "box1", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess:"direct", secrets: ["DATABASE_URL"], ttlSeconds: 3600, clientApi: BROKER_API_VERSION };

describe("broker handler: operator", () => {
  it("never resolves a legacy administrator bundle as a workload through session or env requests", async () => {
    const { operator, devbox } = setup({ data: {
      ...DATA,
      "pylot-devboxes/recipes/deploy": { ADMIN_KEY: "synthetic-legacy-administrator" },
    } });
    const session = await operator(event("/v1/sessions", {
      iam: true,
      body: { ...SESSION, recipe: "deploy", secrets: ["ADMIN_KEY"] },
    }));
    expect(session.statusCode).toBe(400);
    const response = await devbox(event("/v1/credentials/env", {
      token: token({ recipe: "deploy", secrets: ["ADMIN_KEY"] }),
    }));
    expect(response.statusCode).toBe(404);
    expect(JSON.stringify([session, response])).not.toContain("synthetic-legacy-administrator");
  });

  it("mints a full and an llm token with the same claims for an IAM caller", async () => {
    const { operator } = setup();
    const res = await operator(event("/v1/sessions", { body: SESSION, iam: true }));
    expect(res.statusCode).toBe(201);
    const out = json(res);
    const c = verifySessionToken(out.sessionToken, { current: KEY }, { now: NOW });
    expect(c).toMatchObject({ sub: "box1", repos: ["acme/web"], harness: "claude", harnessAccess:"direct", secrets: ["DATABASE_URL"], restore: ["box1"], scope: "full", exp: NOW + 3600 });
    const l = verifySessionToken(out.llmToken, { current: KEY }, { now: NOW });
    expect(l).toEqual({ ...c, scope: "llm" });
    expect(out.llmToken).not.toBe(out.sessionToken);
    expect(out.expiresAt).toBe(new Date((NOW + 3600) * 1000).toISOString());
  });

  it("signs the operator's capture authorisation into the claims; without it nothing is authorised", async () => {
    const { operator } = setup();
    const claimsOf = async (body: Record<string, unknown>) => verifySessionToken(json(await operator(event("/v1/sessions", { body: { ...SESSION, ...body }, iam: true }))).sessionToken, { current: KEY }, { now: NOW });
    expect(await claimsOf({})).not.toHaveProperty("capture");
    expect(await claimsOf({ capture: { context: true, debug: false } })).toMatchObject({ capture: { context: true, debug: false } });
    const withDebug = await claimsOf({ capture: { context: false, debug: true, debugUntil: NOW + 600, debugTools: ["Bash", "Read"] } });
    expect(withDebug.capture).toEqual({ context: false, debug: true, debugUntil: NOW + 600, debugTools: ["Bash", "Read"] });
    // The tool allowlist is part of the grant: debug without one, or with a malformed one, is refused rather than widened.
    for (const bad of [{ debug: true, debugUntil: NOW + 600 }, { debug: true, debugUntil: NOW + 600, debugTools: [] }, { debug: true, debugUntil: NOW + 600, debugTools: [1] }, { debug: true, debugUntil: NOW + 600, debugTools: ["*"] }, { debug: false, debugTools: ["Bash"] }]) {
      expect((await operator(event("/v1/sessions", { body: { ...SESSION, capture: { context: false, ...bad } }, iam: true }))).statusCode).toBe(400);
    }
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, capture: { context: "yes" } }, iam: true }))).statusCode).toBe(400);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, capture: { context: false, debug: true, debugUntil: NOW + 999_999, debugTools: ["Bash"] } }, iam: true }))).statusCode).toBe(400);
  });

  it("restoreFrom becomes a restore claim", async () => {
    const { operator } = setup();
    const out = json(await operator(event("/v1/sessions", { body: { ...SESSION, restoreFrom: "box0" }, iam: true })));
    expect(verifySessionToken(out.sessionToken, { current: KEY }, { now: NOW }).restore).toEqual(["box1", "box0"]);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, restoreFrom: "../x" }, iam: true }))).statusCode).toBe(400);
  });

  it("refuses callers without IAM context, unknown secrets, bad input, and devbox routes", async () => {
    const { operator } = setup();
    expect((await operator(event("/v1/sessions", { body: SESSION }))).statusCode).toBe(403);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, secrets: ["NOPE"] }, iam: true }))).statusCode).toBe(400);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, ttlSeconds: 9 * 3600 }, iam: true }))).statusCode).toBe(400);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, harness: "gpt" }, iam: true }))).statusCode).toBe(400);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, repos: ["../x"] }, iam: true }))).statusCode).toBe(400);
    expect((await operator(event("/v1/credentials/git", { token: token(), iam: true }))).statusCode).toBe(404);
    const bad = await operator(event("/v1/sessions", { body: "{", iam: true }));
    expect(json(bad)).toEqual({ error: { code: "bad_request", message: expect.any(String) } });
  });
});

describe("broker handler: version and skew (issue 9)", () => {
  it("reports its API level and features to IAM callers on the operator URL only", async () => {
    const { operator, devbox } = setup();
    const res = await operator(event("/v1/version", { method: "GET", iam: true }));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ apiVersion: BROKER_API_VERSION, features: [...BROKER_FEATURES], minClientApi: BROKER_MIN_CLIENT_API });
    expect(json(res).features).toContain("native-direct");
    expect((await operator(event("/v1/version", { method: "GET" }))).statusCode).toBe(403);
    expect((await operator(event("/v1/version", { method: "POST", iam: true }))).statusCode).toBe(405);
    expect((await devbox(event("/v1/version", { method: "GET", token: token() }))).statusCode).toBe(404);
  });

  it("explains a proxy request from a CLI that predates version reporting", async () => {
    const { operator } = setup();
    const { harnessAccess: _h, clientApi: _c, ...legacy } = SESSION;
    const res = await operator(event("/v1/sessions", { body: legacy, iam: true }));
    expect(res.statusCode).toBe(400);
    const err = json(res).error;
    expect(err.code).toBe("client_incompatible");
    expect(err.message).toMatch(/accepts only native direct subscription access/);
    expect(err.message).toMatch(/does not report a broker API version/);
    expect(err.message).toMatch(/upgrade pylot-cli/);
    expect(err.message).toMatch(/--direct/);
    const proxy = json(await operator(event("/v1/sessions", { body: { ...SESSION, harnessAccess: "proxy", clientApi: 1, clientVersion: "9.9.9" }, iam: true }))).error;
    expect(proxy.message).toMatch(/harnessAccess "proxy"/);
    expect(proxy.message).toMatch(/pylot-cli 9\.9\.9 speaks broker API 1/);
  });

  it("refuses a CLI below the minimum client API, and malformed client fields", async () => {
    const { operator } = setup();
    const old = json(await operator(event("/v1/sessions", { body: { ...SESSION, clientApi: BROKER_MIN_CLIENT_API - 1 }, iam: true }))).error;
    expect(old.code).toBe("client_incompatible");
    expect(old.message).toMatch(/upgrade pylot-cli/);
    expect(json(await operator(event("/v1/sessions", { body: { ...SESSION, clientApi: "1" }, iam: true }))).error.code).toBe("bad_request");
    expect(json(await operator(event("/v1/sessions", { body: { ...SESSION, clientVersion: 2 }, iam: true }))).error.code).toBe("bad_request");
  });

  it("accepts the client fields and logs them; older CLIs without them still work when they name no secrets", async () => {
    const { operator, lines } = setup();
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, clientApi: BROKER_API_VERSION, clientVersion: "2.6.0" }, iam: true }))).statusCode).toBe(201);
    expect(lines.map((l) => JSON.parse(l)).find((l) => l.msg === "session.created")).toMatchObject({ clientApi: BROKER_API_VERSION, clientVersion: "2.6.0" });
    const { clientApi: _c, ...older } = SESSION;
    expect((await operator(event("/v1/sessions", { body: { ...older, secrets: [] }, iam: true }))).statusCode).toBe(201);
    expect((await operator(event("/v1/sessions", { body: { ...SESSION, clientApi: 1, secrets: [] }, iam: true }))).statusCode).toBe(201);
  });

  it("tells a CLI that predates the workload prefix to upgrade before it reads any recipe secret", async () => {
    const { operator, source } = setup();
    const { clientApi: _c, ...older } = SESSION;
    for (const [body, speaks] of [[older, /does not report a broker API version/], [{ ...SESSION, clientApi: 1, clientVersion: "2.8.0" }, /pylot-cli 2\.8\.0 speaks broker API 1/]] as const) {
      const res = await operator(event("/v1/sessions", { body, iam: true }));
      expect(res.statusCode).toBe(400);
      const err = json(res).error;
      expect(err.code).toBe("client_incompatible");
      expect(err.message).toMatch(speaks);
      expect(err.message).toMatch(/recipe secrets need API 2 \(workload secret prefix\): upgrade pylot-cli/);
    }
    // Refused, not resolved some other way: no secret (not even the signing keys) was read.
    expect(source.names).toEqual([]);
  });
});

const LEGACY_ADMIN = { "pylot-devboxes/recipes/deploy": { ADMIN_KEY: "synthetic-legacy-administrator" } };
const PROTECTED_VALUES = ["synthetic-legacy-administrator", "synthetic-legacy-web", "synthetic-legacy-only", "fake-claude-oauth", "fake-anthropic-key", "fake-openai-key", KEY];
const SIGNING = "pylot-devboxes/broker/signing-keys";
// The workload prefix is its own setting: any root of two or more segments, as long as it stays clear of every
// installation's platform paths (a reserved name as the second segment), not only this one's.
const GOOD_PREFIXES = [
  "pylot-devboxes/workloads/recipes/",
  "pylot-devboxes/workloads/team-a/",
  "pylot-devboxes/apps/",
  "pylot-devboxes/recipes-v2/",
  "pylot-devboxes/harness-x/",
  "pylot/xyz/",
  "other-stack/workloads/recipes/",
  "pylot-devboxes-evil/workloads/recipes/",
  "team/apps/",
  "other-stack/harness-x/",
];
const BAD_PREFIXES = [
  "",
  // A one-segment root can encompass another installation's platform tree.
  "pylot/",
  "other-stack/",
  // Another installation's platform and legacy trees, whatever this namespace is.
  "other-stack/harness/",
  "other-stack/broker/",
  "other-stack/recipes/",
  "other-stack/github-app/",
  "other-stack/github-token/",
  "other-stack/telemetry/",
  "other-stack/harness/claude/",
  "other-stack/broker/signing-keys/",
  "pylot-devboxes",
  "pylot-devboxes/",
  "pylot-devboxes/recipes/",
  "pylot-devboxes/harness/",
  "pylot-devboxes/broker/",
  "pylot-devboxes/github-app/",
  "pylot-devboxes/github-token/",
  "pylot-devboxes/telemetry/",
  "pylot-devboxes/recipes/workloads/",
  // Inside a protected path, or a parent that would encompass one.
  "pylot-devboxes/harness/claude/",
  "pylot-devboxes/broker/signing-keys/",
  "pylot-devboxes/recipes/team/",
  "pylot-devboxes/github-token/x/",
  "pylot-devboxes/workloads/recipes",
  "pylot-devboxes/workloads/../recipes/",
  "pylot-devboxes/./recipes/",
  "pylot-devboxes//recipes/",
  "/pylot-devboxes/workloads/",
  "pylot-devboxes/workloads/*/",
  "pylot-devboxes/workloads/recipes/*",
  "pylot-devboxes/workloads?/",
  "pylot-devboxes/Workloads/",
  "arn:aws:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes/workloads/recipes/",
  "secret:pylot-devboxes/workloads/recipes/",
  `pylot-devboxes/${"a/".repeat(130)}`,
];
const BAD_RECIPES = [
  "../recipes/deploy",
  "../../harness/claude",
  "deploy/../../harness/claude",
  "pylot-devboxes/recipes/deploy",
  "recipes/deploy",
  "arn:aws:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes/recipes/deploy-AbCdEf",
  "",
  "Deploy",
  "deploy/",
  "%2e%2e/deploy",
  "deploy*",
  "a".repeat(64),
];

describe("broker handler: workload secret boundary", () => {
  it("serves the recipe's workload bundle and never falls back to the legacy tree", async () => {
    const { operator, devbox, source } = setup();
    const legacyOnly = await operator(event("/v1/sessions", { body: { ...SESSION, secrets: ["LEGACY_ONLY"] }, iam: true }));
    expect(legacyOnly.statusCode).toBe(400);
    expect(json(legacyOnly).error.message).toBe("secrets not in the web-app workload bundle (pylot-devboxes/workloads/recipes/web-app): LEGACY_ONLY");
    expect(json(await devbox(event("/v1/credentials/env", { token: token() })))).toEqual({ env: { DATABASE_URL: "postgres://fake" } });
    expect((await devbox(event("/v1/credentials/env", { token: token({ secrets: ["LEGACY_ONLY"] }) }))).statusCode).toBe(404);
    expect(source.names).toContain("pylot-devboxes/workloads/recipes/web-app");
    expect(source.names).not.toContain("pylot-devboxes/recipes/web-app");
  });

  it("refuses recipe selectors that are paths, ARNs or other trees before reading any recipe secret", async () => {
    for (const recipe of BAD_RECIPES) {
      const { operator, devbox, source } = setup({ data: { ...DATA, ...LEGACY_ADMIN } });
      const session = await operator(event("/v1/sessions", { body: { ...SESSION, recipe, secrets: ["ADMIN_KEY"] }, iam: true }));
      expect(session.statusCode, recipe).toBe(400);
      const env = await devbox(event("/v1/credentials/env", { token: token({ recipe, secrets: ["ADMIN_KEY"] }) }));
      expect(env.statusCode, recipe).toBe(400);
      expect(json(env).error.code).toBe("bad_request");
      // Only the token check read anything.
      expect(source.names, recipe).toEqual([SIGNING]);
      for (const v of PROTECTED_VALUES) expect(JSON.stringify([session, env])).not.toContain(v);
    }
  });

  it("old signed tokens and restore claims naming the legacy administrator bundle get nothing", async () => {
    const { operator, devbox, source } = setup({ data: { ...DATA, ...LEGACY_ADMIN } });
    const restored = await operator(event("/v1/sessions", { body: { ...SESSION, recipe: "deploy", secrets: ["ADMIN_KEY"], restoreFrom: "box0", predecessorTerminated: true }, iam: true }));
    expect(restored.statusCode).toBe(400);
    // A token signed before the upgrade, for a successor of box0.
    const old = token({ recipe: "deploy", secrets: ["ADMIN_KEY"], restore: ["box1", "box0"], predecessorTerminated: true });
    const env = await devbox(event("/v1/credentials/env", { token: old }));
    expect(env.statusCode).toBe(404);
    const named = await devbox(event("/v1/credentials/env", { token: old, body: { names: ["ADMIN_KEY"] } }));
    expect(named.statusCode).toBe(404);
    expect(source.names).not.toContain("pylot-devboxes/recipes/deploy");
    expect(source.names).toContain("pylot-devboxes/workloads/recipes/deploy");
    expect(JSON.stringify([restored, env, named])).not.toContain("synthetic-legacy-administrator");
  });

  it("a custom workload prefix is the only tree read", async () => {
    const { operator, devbox, source } = setup({
      workloadPrefix: "pylot-devboxes/workloads/team-a/",
      data: { ...DATA, "pylot-devboxes/workloads/team-a/web-app": { DATABASE_URL: "postgres://team-a" } },
    });
    expect((await operator(event("/v1/sessions", { body: SESSION, iam: true }))).statusCode).toBe(201);
    expect(json(await devbox(event("/v1/credentials/env", { token: token() })))).toEqual({ env: { DATABASE_URL: "postgres://team-a" } });
    expect(source.names.filter((n) => n !== SIGNING)).toEqual(["pylot-devboxes/workloads/team-a/web-app", "pylot-devboxes/workloads/team-a/web-app"]);
  });

  it("serves a fixed different-root workload prefix, with the resource namespace unchanged", async () => {
    const { operator, devbox, source } = setup({
      workloadPrefix: "pylot/xyz/",
      data: { ...DATA, "pylot/xyz/web-app": { DATABASE_URL: "postgres://xyz" } },
    });
    expect((await operator(event("/v1/sessions", { body: SESSION, iam: true }))).statusCode).toBe(201);
    expect(json(await devbox(event("/v1/credentials/env", { token: token() })))).toEqual({ env: { DATABASE_URL: "postgres://xyz" } });
    // A request cannot move it: a recipe that names another tree is refused, never resolved under the request's choice.
    expect((await devbox(event("/v1/credentials/env", { token: token({ recipe: "pylot-devboxes/workloads/recipes/web-app" }) }))).statusCode).toBe(400);
    expect(source.names.filter((n) => n !== SIGNING)).toEqual(["pylot/xyz/web-app", "pylot/xyz/web-app"]);
    // Platform secrets stay at the resource namespace.
    expect((await devbox(event("/v1/credentials/harness", { token: token() }))).statusCode).toBe(200);
    expect(source.names).toContain("pylot-devboxes/harness/claude");
  });

  it("refuses a misconfigured workload prefix when the broker starts", () => {
    for (const bad of BAD_PREFIXES) expect(() => new BrokerSecrets(new MemorySource({}), "pylot-devboxes", bad), bad).toThrow(/WORKLOAD_SECRET_PREFIX/);
    for (const good of GOOD_PREFIXES) expect(new BrokerSecrets(new MemorySource({}), "pylot-devboxes", good).workloadPrefix).toBe(good);
    // The default follows the namespace.
    expect(new BrokerSecrets(new MemorySource({}), "team-a").workloadPrefix).toBe("team-a/workloads/recipes/");
  });

  it("dedicated GitHub and native harness routes keep their fixed secrets and take no selector", async () => {
    const { devbox, source, mint } = setup({ workloadPrefix: "pylot-devboxes/workloads/team-a/", data: { ...DATA, ...LEGACY_ADMIN } });
    const harness = await devbox(event("/v1/credentials/harness", { token: token(), body: { secretId: "pylot-devboxes/recipes/deploy", recipe: "deploy" } }));
    expect([harness.statusCode, json(harness)]).toEqual([200, { claudeOauthToken: "fake-claude-oauth" }]);
    expect((await devbox(event("/v1/credentials/harness", { token: token(), body: { harness: "codex" } }))).statusCode).toBe(403);
    const git = await devbox(event("/v1/credentials/git", { token: token(), body: { repo: "acme/web", secretId: "pylot-devboxes/recipes/deploy" } }));
    expect(git.statusCode).toBe(200);
    expect(mint).toHaveBeenCalledTimes(1);
    // The env route cannot be pointed at a platform tree: "harness" is just a recipe name under the workload prefix.
    expect((await devbox(event("/v1/credentials/env", { token: token({ recipe: "harness", secrets: ["claudeOauthToken"] }) }))).statusCode).toBe(404);
    expect(new Set(source.names)).toEqual(new Set([SIGNING, "pylot-devboxes/harness/claude", "pylot-devboxes/github-app", "pylot-devboxes/workloads/team-a/harness"]));
  });
});

describe("broker handler: devbox authz matrix", () => {
  it("rejects missing, malformed, expired and foreign tokens with 401", async () => {
    const { devbox } = setup();
    for (const t of [undefined, "garbage", token({ iat: NOW - 7200, exp: NOW - 3600 }), signSessionToken(claims(), "z".repeat(40))]) {
      const res = await devbox(event("/v1/credentials/git", { body: { repo: "acme/web" }, ...(t ? { token: t } : {}) }));
      expect(res.statusCode).toBe(401);
      expect(json(res).error.code).toBe("unauthorized");
    }
  });

  it("an llm-scoped token is 403 on every JSON route; the same claims with scope full pass", async () => {
    const openPull = vi.fn(async () => ({ number: 1, url: "u" }));
    const { devbox, mint, presign } = setup({ deps: { openPull } });
    const routes: [string, unknown][] = [
      [BROKER_ROUTES.git, { repo: "acme/web" }],
      [BROKER_ROUTES.env, {}],
      [BROKER_ROUTES.harness, {}],
      [BROKER_ROUTES.persist, { op: "put", object: "session" }],
      [BROKER_ROUTES.pulls, { repo: "acme/web", head: "x", title: "t" }],
      [BROKER_ROUTES.telemetryTurn, { devboxId: "box1", turnId: "t1", status: "done", startedAt: new Date(NOW * 1000).toISOString(), finishedAt: new Date(NOW * 1000).toISOString(), durationMs: 1 }],
    ];
    for (const [path, body] of routes) {
      const res = await devbox(event(path, { token: token({ scope: "llm" }), body }));
      expect(res.statusCode, path).toBe(403);
      expect(json(res).error.message).toMatch(/LLM proxy/);
    }
    expect(mint).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
    expect(openPull).not.toHaveBeenCalled();
    for (const [path, body] of routes) expect((await devbox(event(path, { token: token({ scope: "full" }), body }))).statusCode, path).toBe(200);
    // Unknown scopes do not verify at all.
    expect((await devbox(event(BROKER_ROUTES.env, { token: token({ scope: "admin" as never }) }))).statusCode).toBe(401);
  });

  it("does not serve sessions on the devbox URL", async () => {
    const { devbox } = setup();
    expect((await devbox(event("/v1/sessions", { body: SESSION, iam: true }))).statusCode).toBe(404);
  });

  it("git: one token per owner, scoped to that owner's claimed repos", async () => {
    const { devbox, mint } = setup();
    const t = token({ repos: ["acme/web", "beta/lib", "acme/api"] });
    const res = await devbox(event("/v1/credentials/git", { token: t, body: { repo: "ACME/web" } }));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ username: "x-access-token", token: "fake-token-acme-web-api", expiresAt: expect.any(String), repos: ["acme/web", "acme/api"] });
    expect(mint).toHaveBeenLastCalledWith("acme", ["web", "api"]);
    const beta = json(await devbox(event("/v1/credentials/git", { token: t, body: { repo: "beta/lib" } })));
    expect(beta.repos).toEqual(["beta/lib"]);
    expect(mint).toHaveBeenLastCalledWith("beta", ["lib"]);
  });

  it("git: out-of-claim repos are 403, a missing repo is 400", async () => {
    const { devbox, mint } = setup();
    expect((await devbox(event("/v1/credentials/git", { token: token(), body: { repo: "other/repo" } }))).statusCode).toBe(403);
    expect((await devbox(event("/v1/credentials/git", { token: token(), body: { repo: "acme/secret" } }))).statusCode).toBe(403);
    expect((await devbox(event("/v1/credentials/git", { token: token() }))).statusCode).toBe(400);
    expect(mint).not.toHaveBeenCalled();
  });

  it("git: reuses a token per (session, owner) until 5 minutes before expiry", async () => {
    let now = NOW;
    const { devbox, mint } = setup({ clock: () => now });
    const t = token();
    await devbox(event("/v1/credentials/git", { token: t, body: { repo: "acme/web" } }));
    await devbox(event("/v1/credentials/git", { token: t, body: { repo: "acme/api" } }));
    expect(mint).toHaveBeenCalledTimes(1);
    await devbox(event("/v1/credentials/git", { token: token({ sub: "box2" }), body: { repo: "acme/web" } }));
    expect(mint).toHaveBeenCalledTimes(2);
    now = NOW + 3600 - 299;
    await devbox(event("/v1/credentials/git", { token: t, body: { repo: "acme/web" } }));
    expect(mint).toHaveBeenCalledTimes(3);
  });

  it("git: refuses the deploy placeholder App secret and maps GitHub errors", async () => {
    const placeholder = setup({
      data: {
        "pylot-devboxes/broker/signing-keys": { current: KEY },
        "pylot-devboxes/github-app": { appId: PLACEHOLDER, privateKey: PLACEHOLDER },
      },
    });
    const res = await placeholder.devbox(event("/v1/credentials/git", { token: token(), body: { repo: "acme/web" } }));
    expect(res.statusCode).toBe(503);
    expect(json(res).error.code).toBe("not_configured");

    const failing = setup({ github: { mintToken: async () => Promise.reject(new GitHubAppError("not_installed", 404, "x")) } });
    const r2 = await failing.devbox(event("/v1/credentials/git", { token: token(), body: { repo: "acme/web" } }));
    expect(r2.statusCode).toBe(409);
    expect(json(r2).error.code).toBe("github_app_not_installed");
  });

  describe("fine-grained token (PAT) mode", () => {
    const PAT = "github_pat_fake_0123456789";
    const patData = (pat: unknown, app: unknown = { appId: PLACEHOLDER, privateKey: PLACEHOLDER }) => ({
      ...DATA,
      "pylot-devboxes/github-app": app,
      "pylot-devboxes/github-token": pat,
    });

    it("uses the PAT when the App secret is the placeholder or missing, with a nominal 1h expiry", async () => {
      for (const app of [{ appId: PLACEHOLDER, privateKey: PLACEHOLDER }, undefined]) {
        const { devbox, mint } = setup({ data: patData({ token: PAT }, app) });
        const res = await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "acme/web" } }));
        expect(res.statusCode).toBe(200);
        expect(json(res)).toEqual({ username: "x-access-token", token: PAT, expiresAt: new Date((NOW + 3600) * 1000).toISOString(), repos: ["acme/web", "acme/api"] });
        expect(mint).not.toHaveBeenCalled();
      }
    });

    it("prefers the App when both are configured", async () => {
      const { devbox, mint } = setup({ data: patData({ token: PAT }, { appId: "1", privateKey: PEM }) });
      const out = json(await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "acme/web" } })));
      expect(out.token).toBe("fake-token-acme-web-api");
      expect(mint).toHaveBeenCalledTimes(1);
    });

    it("still enforces claims, and the optional repos allowlist on top", async () => {
      const { devbox } = setup({ data: patData({ token: PAT, repos: ["ACME/web"] }) });
      expect((await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "other/x" } }))).statusCode).toBe(403);
      const ok = json(await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "acme/web" } })));
      expect(ok.repos).toEqual(["acme/web"]);
      // A cached token for the owner does not open a repo outside the allowlist.
      const res = await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "acme/api" } }));
      expect(res.statusCode).toBe(403);
      expect(json(res).error.message).toMatch(/allowlist/);
    });

    it("pulls go through the PAT too, which is never returned", async () => {
      const openPull = vi.fn(async () => ({ number: 2, url: "https://github.com/acme/web/pull/2" }));
      const { devbox, lines } = setup({ data: patData({ token: PAT }), deps: { openPull } });
      const res = await devbox(event(BROKER_ROUTES.pulls, { token: token(), body: { repo: "acme/web", head: "feat", title: "T" } }));
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain(PAT);
      expect(openPull).toHaveBeenCalledWith(PAT, { owner: "acme", repo: "web", head: "feat", title: "T" });
      expect(lines.join("\n")).not.toContain(PAT);
    });

    it("503 when neither credential is configured, or the PAT is malformed", async () => {
      for (const pat of [undefined, { token: PLACEHOLDER }, { nope: 1 }, { token: PAT, repos: ["bad"] }]) {
        const { devbox } = setup({ data: patData(pat) });
        const res = await devbox(event(BROKER_ROUTES.git, { token: token(), body: { repo: "acme/web" } }));
        expect(res.statusCode, JSON.stringify(pat)).toBe(503);
        expect(json(res).error.message).not.toContain(PAT);
      }
    });
  });

  it("pulls: opens a PR with the owner's installation token, never returning it", async () => {
    const openPull = vi.fn(async () => ({ number: 7, url: "https://github.com/acme/web/pull/7" }));
    const { devbox, mint, lines } = setup({ deps: { openPull } });
    const res = await devbox(event("/v1/github/pulls", { token: token(), body: { repo: "ACME/web", head: "feat/x", title: "Add x", body: "why", draft: true } }));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ number: 7, url: "https://github.com/acme/web/pull/7" });
    expect(res.body).not.toContain("fake-token");
    expect(mint).toHaveBeenCalledWith("acme", ["web", "api"]);
    expect(openPull).toHaveBeenCalledWith("fake-token-acme-web-api", { owner: "acme", repo: "web", head: "feat/x", title: "Add x", body: "why", draft: true });
    expect(lines.join("\n")).not.toContain("fake-token");
  });

  it("pulls: out-of-claim repos are 403, bad heads and missing titles are 400", async () => {
    const openPull = vi.fn();
    const { devbox, mint } = setup({ deps: { openPull } });
    const pr = (body: unknown) => devbox(event("/v1/github/pulls", { token: token(), body }));
    expect((await pr({ repo: "other/repo", head: "x", title: "t" })).statusCode).toBe(403);
    for (const head of ["refs/heads/x", "a..b", "-x", "/x", "x/", "x.lock", "a b", "", 3]) {
      expect((await pr({ repo: "acme/web", head, title: "t" })).statusCode).toBe(400);
    }
    expect((await pr({ repo: "acme/web", head: "x", base: "refs/heads/main", title: "t" })).statusCode).toBe(400);
    expect((await pr({ repo: "acme/web", head: "x", title: "  " })).statusCode).toBe(400);
    expect((await pr({ repo: "acme/web", head: "x", title: "t", draft: "yes" })).statusCode).toBe(400);
    expect(mint).not.toHaveBeenCalled();
    expect(openPull).not.toHaveBeenCalled();
  });

  it("pulls: maps GitHub errors without echoing them", async () => {
    const { devbox } = setup({ deps: { openPull: async () => Promise.reject(new GitHubAppError("validation", 422, "x")) } });
    const res = await devbox(event("/v1/github/pulls", { token: token(), body: { repo: "acme/web", head: "x", title: "t" } }));
    expect(res.statusCode).toBe(422);
    expect(json(res).error.code).toBe("github_rejected");
  });

    it("harness (direct mode): only the claimed harness and only its fields", async () => {
    const { devbox } = setup();
    const res = await devbox(event("/v1/credentials/harness", { token: token() }));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ claudeOauthToken: "fake-claude-oauth" });
    expect((await devbox(event("/v1/credentials/harness", { token: token(), body: { harness: "codex" } }))).statusCode).toBe(403);
    const codex = await devbox(event("/v1/credentials/harness", { token: token({ harness: "codex" }) }));
    expect(codex.statusCode).toBe(503);
  });

  it("native Codex seed is unchanged and never centrally refreshed", async()=>{
    const nativeCustody={claim:vi.fn(async()=>{})};const codexAuth=vi.fn(async()=>CODEX_AUTH);
    const {devbox}=setup({data:{...DATA,"pylot-devboxes/harness/codex":{codexAuthJson:JSON.stringify(CODEX_AUTH),codexAuthStreamId:"stream-a"}},deps:{nativeCustody,codexAuth}});
    const res=await devbox(event("/v1/credentials/harness",{token:token({harness:"codex"})}));
    expect(res.statusCode).toBe(200);expect(json(res).codexAuthJson).toBe(JSON.stringify(CODEX_AUTH));expect(codexAuth).not.toHaveBeenCalled();expect(nativeCustody.claim).toHaveBeenCalledWith("stream-a","box1");
  });

  it("env: only claimed secret names", async () => {
    const { devbox } = setup();
    const res = await devbox(event("/v1/credentials/env", { token: token() }));
    expect(json(res)).toEqual({ env: { DATABASE_URL: "postgres://fake" } });
    expect((await devbox(event("/v1/credentials/env", { token: token(), body: { names: ["STRIPE_KEY"] } }))).statusCode).toBe(403);
    const missing = await devbox(event("/v1/credentials/env", { token: token({ secrets: ["GONE"] }) }));
    expect(missing.statusCode).toBe(404);
  });

  it("persist: put only for itself, get for any devbox in restore", async () => {
    const { devbox, presign } = setup();
    const t = token({ restore: ["box1", "box0"] });
    const call = (body: unknown) => devbox(event("/v1/persist", { token: t, body }));
    const matrix: [unknown, number][] = [
      [{ op: "put", object: "session" }, 200],
      [{ op: "put", object: "state", devboxId: "box1" }, 200],
      [{ op: "put", object: "session", devboxId: "box0" }, 403],
      [{ op: "get", object: "session", devboxId: "box0" }, 200],
      [{ op: "get", object: "state" }, 200],
      [{ op: "get", object: "state", devboxId: "box9" }, 403],
      [{ op: "delete", object: "state" }, 400],
      [{ op: "get", object: "secrets" }, 400],
      [{ op: "get", object: "state", devboxId: "../box0" }, 400],
    ];
    for (const [body, status] of matrix) expect((await call(body)).statusCode, JSON.stringify(body)).toBe(status);
    expect(presign.mock.calls.map((c) => c.slice(0, 2))).toEqual([
      ["put", "sessions/box1/session.tgz"],
      ["put", "sessions/box1/state.json"],
      ["get", "sessions/box0/session.tgz"],
      ["get", "sessions/box1/state.json"],
    ]);
    expect(presign.mock.calls.every((c) => c[2] === 900)).toBe(true);
    const out = json(await call({ op: "get", object: "state" }));
    expect(out).toEqual({ url: expect.stringContaining("sessions/box1/state.json"), expiresAt: new Date((NOW + 900) * 1000).toISOString() });
  });

  it("never logs token or secret values", async () => {
    const { operator, devbox, lines } = setup();
    const t = token();
    const s = json(await operator(event("/v1/sessions", { body: SESSION, iam: true })));
    await devbox(event("/v1/credentials/git", { token: t, body: { repo: "acme/web" } }));
    await devbox(event("/v1/credentials/harness", { token: t }));
    await devbox(event("/v1/credentials/env", { token: t }));
    await devbox(event("/v1/persist", { token: t, body: { op: "put", object: "session" } }));
    await devbox(event("/v1/credentials/git", { token: `${t}x`, body: { repo: "acme/web" } }));
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(4);
    for (const v of [t, s.sessionToken, "fake-token-acme-web-api", "fake-claude-oauth", "fake-anthropic-key", "postgres://fake", "bucket.example", KEY]) expect(all).not.toContain(v);
  });
});

/** Collects what the streaming entrypoint writes. */
function recorder() {
  const out = { status: 0, body: "" };
  const sink: ResponseSink = {
    head: (status) => { out.status = status; },
    write: (chunk) => { out.body += Buffer.from(chunk).toString("utf8"); },
    end: () => {},
  };
  return { out, sink };
}

/** A broker-signed token whose claims lack harnessAccess (an operator that never authorized direct). */
function tokenWithoutAccess(over: Partial<SessionClaims> = {}): string {
  const { harnessAccess: _omitted, ...rest } = claims(over);
  return signSessionToken(rest as SessionClaims, KEY);
}

describe("issue #2: broker-enforced credential access", () => {
  const SEEDED = { ...DATA, "pylot-devboxes/harness/codex": { codexAuthJson: JSON.stringify(CODEX_AUTH), codexAuthStreamId: "stream-a", openaiApiKey: "fake-openai-key" } };
  const CREDENTIAL_VALUES = ["fake-claude-oauth", "fake-anthropic-key", "fake-openai-key", "fake-access", "fake-refresh-must-stay", "fake-openai-not-for-claude"];
  const BODIES: [string, string | undefined][] = [
    ["no body", undefined],
    ["{}", "{}"],
    ["claude", JSON.stringify({ harness: "claude" })],
    ["codex", JSON.stringify({ harness: "codex" })],
    ["opencode", JSON.stringify({ harness: "opencode" })],
    ["transfer", JSON.stringify({ nativeAuth: { streamId: "stream-a", from: "box0", accountId: "acct-1" } })],
    ["direct ask", JSON.stringify({ harnessAccess: "direct" })],
    ["invalid JSON", "{"],
  ];
  const harnessEvent = (t: string, raw: string | undefined): FunctionUrlEvent => {
    const e = event(BROKER_ROUTES.harness, { token: t });
    return { ...e, body: raw } as FunctionUrlEvent;
  };

  for (const harness of ["claude", "codex"] as const) {
    for (const [access, mk] of [["proxy", () => token({ harness, harnessAccess: "proxy", restore: ["box1", "box0"], predecessorTerminated: true })], ["omitted", () => tokenWithoutAccess({ harness, restore: ["box1", "box0"], predecessorTerminated: true })]] as const) {
      it(`a ${access} ${harness} session gets 403 from ${BROKER_ROUTES.harness} for every body, buffered and streaming`, async () => {
        const nativeCustody = { claim: vi.fn(async () => {}) };
        const { devbox, devboxStream } = setup({ data: SEEDED, deps: { nativeCustody } });
        for (const [label, raw] of BODIES) {
          const buffered = await devbox(harnessEvent(mk(), raw));
          expect(buffered.statusCode, `buffered ${label}`).toBe(403);
          const streamed = recorder();
          await devboxStream(harnessEvent(mk(), raw), streamed.sink);
          expect(streamed.out.status, `streaming ${label}`).toBe(403);
          for (const v of CREDENTIAL_VALUES) {
            expect(buffered.body).not.toContain(v);
            expect(streamed.out.body).not.toContain(v);
          }
        }
        expect(nativeCustody.claim).not.toHaveBeenCalled();
      });
    }
  }

  it("a direct-authorized session still gets its credential through both entrypoints", async () => {
    const nativeCustody = { claim: vi.fn(async () => {}) };
    const { devbox, devboxStream } = setup({ data: SEEDED, deps: { nativeCustody } });
    expect(json(await devbox(harnessEvent(token(), undefined)))).toEqual({ claudeOauthToken: "fake-claude-oauth" });
    const streamed = recorder();
    await devboxStream(harnessEvent(token(), "{}"), streamed.sink);
    expect(streamed.out.status).toBe(200);
    expect(JSON.parse(streamed.out.body)).toEqual({ claudeOauthToken: "fake-claude-oauth" });
    const codex = await devbox(harnessEvent(token({ harness: "codex" }), undefined));
    expect(codex.statusCode).toBe(200);
    expect(json(codex)).toEqual({ codexAuthJson: JSON.stringify(CODEX_AUTH), codexAuthStreamId: "stream-a" });
  });

  it("a session minted without the claim verifies as proxy-only; an unknown mode is refused", () => {
    expect(verifySessionToken(tokenWithoutAccess(), { current: KEY }, { now: NOW }).harnessAccess).toBe("proxy");
    expect(verifySessionToken(token({ harnessAccess: "proxy" }), { current: KEY }, { now: NOW }).harnessAccess).toBe("proxy");
    expect(verifySessionToken(token(), { current: KEY }, { now: NOW }).harnessAccess).toBe("direct");
    expect(() => verifySessionToken(token({ harnessAccess: "admin" as never }), { current: KEY }, { now: NOW })).toThrow(/bad_claims/);
  });

  it("session creation grants direct only when the operator asks for it, including on restore", async () => {
    const { operator } = setup();
    const { harnessAccess: _a, ...omitted } = SESSION;
    for (const body of [omitted, { ...SESSION, harnessAccess: "proxy" }, { ...omitted, restoreFrom: "box0" }, { ...SESSION, harnessAccess: "proxy", restoreFrom: "box0", predecessorTerminated: true }]) {
      const res = await operator(event("/v1/sessions", { body, iam: true }));
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.body).not.toMatch(/sessionToken|llmToken/);
    }
  });

  it("a restored proxy-only session stays proxy-only: no credential, no protected auth", async () => {
    const { devbox } = setup({ data: SEEDED, deps: { nativeCustody: { claim: vi.fn(async () => {}) } } });
    const t = token({ harness: "codex", harnessAccess: "proxy", restore: ["box1", "box0"], predecessorTerminated: true });
    expect((await devbox(event(BROKER_ROUTES.harness, { token: t, body: { nativeAuth: { streamId: "stream-a", from: "box0", accountId: "acct-1" } } }))).statusCode).toBe(403);
    expect((await devbox(event(BROKER_ROUTES.persist, { token: t, body: { op: "get", object: "auth", devboxId: "box0" } }))).statusCode).toBe(403);
  });
});

describe("redaction", () => {
  it("drops sensitive keys and credential-shaped values", () => {
    const jwt = signSessionToken(claims(), KEY);
    const out = redact({
      authorization: "Bearer abc",
      token: "x",
      env: { A: "b" },
      privateKey: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      nested: { note: `got ${jwt} and ghp_abcdefghijklmnopqrstuvwxyz and sk-ant-abcdefghijklmnopqrstuv`, keep: 3 },
      list: ["Bearer zzz.yyy", "plain"],
      err: new Error(`failed with ${jwt}`),
    }) as Record<string, any>;
    expect(out.authorization).toBe(REDACTED);
    expect(out.token).toBe(REDACTED);
    expect(out.env).toBe(REDACTED);
    expect(out.privateKey).toBe(REDACTED);
    expect(out.nested.keep).toBe(3);
    expect(out.nested.note).not.toMatch(/eyJ|ghp_|sk-ant/);
    expect(out.list).toEqual([REDACTED, "plain"]);
    expect(out.err.message).not.toContain(jwt);
    expect(JSON.stringify(redact("-----BEGIN RSA PRIVATE KEY-----\nMIIE"))).not.toContain("MIIE");
  });
});

describe("secret cache", () => {
  it("serves warm reads from cache until the TTL elapses", async () => {
    const src = new MemorySource({ a: { v: 1 } });
    let t = 0;
    const cached = new CachedSecretSource(src, 1000, () => t);
    await cached.getJson("a");
    await cached.getJson("a");
    expect(src.reads).toBe(1);
    t = 1500;
    await cached.getJson("a");
    expect(src.reads).toBe(2);
  });
});

describe("normalizePem", () => {
  it("turns literal \\n sequences into newlines and leaves real PEMs alone", async () => {
    const { normalizePem } = await import("./secrets.js");
    const real = "-----BEGIN KEY-----\nabc\n-----END KEY-----\n";
    expect(normalizePem(real)).toBe(real);
    expect(normalizePem("-----BEGIN KEY-----\\nabc\\n-----END KEY-----")).toBe(real);
  });
});
