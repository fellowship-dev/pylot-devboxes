import { PassThrough, type Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { SessionClaims } from "@pylot-devboxes/core";
import { createBroker, type FunctionUrlEvent } from "./handler.js";
import { writableSink } from "./lambda.js";
import { mergeBeta, upstreamUrl, proxy, type ResponseSink } from "./proxy.js";
import { redactingLogger } from "./redact.js";
import { BrokerSecrets, type SecretSource } from "./secrets.js";
import { unauthorized } from "./errors.js";
import { signSessionToken, verifySessionToken } from "./tokens.js";
import { metadataStub } from "./test-support/aws-fakes.js";

const KEY = "k".repeat(40);
const NOW = 1_800_000_000;

const token = (over: Partial<SessionClaims> = {}) =>
  signSessionToken({ sub: "box1", recipe: "r", repos: ["acme/web"], harness: "claude", harnessAccess:"direct", secrets: [], restore: ["box1"], scope: "llm", iat: NOW, exp: NOW + 3600, ...over }, KEY);

const CODEX_AUTH = { tokens: { access_token: "fake-chatgpt-access", refresh_token: "fake-chatgpt-refresh", account_id: "acct-42" }, last_refresh: "2027-01-01T00:00:00Z" };

function setup(harness: { claude?: Record<string, string>; codex?: Record<string, string> } = {}, upstream?: () => Response | Promise<Response>) {
  const data: Record<string, unknown> = {
    "pylot-devboxes/broker/signing-keys": { current: KEY },
    "pylot-devboxes/harness/claude": harness.claude ?? { anthropicApiKey: "fake-anthropic-key", claudeOauthToken:"fake-oauth" },
    "pylot-devboxes/harness/codex": harness.codex ?? { openaiApiKey: "fake-openai-key" },
  };
  const source: SecretSource = { getJson: async (n) => data[n] };
  const calls: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ url: String(url), method: init?.method ?? "GET", headers, ...(init?.body ? { body: Buffer.from(init.body as Uint8Array).toString() } : {}) });
    return upstream ? upstream() : new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  });
  const lines: string[] = [];
  const broker = createBroker({
    mode: "devbox",
    secrets: new BrokerSecrets(source),
    codexAuth: async () => structuredClone(CODEX_AUTH),
    fetch: fetch as typeof globalThis.fetch,
    now: () => NOW,
    log: redactingLogger((l) => lines.push(l)),
  });
  const released = broker;
  // Exercise deferred adapter logic directly; first-release broker registration is tested separately.
  const deferred = { ...released, stream: async (e:FunctionUrlEvent,sink:ResponseSink) => {
    if (!e.rawPath.startsWith("/v1/llm/")) return released.stream(e,sink);
    await proxy({method:e.requestContext.http.method,path:e.rawPath,rawQuery:e.rawQueryString,headers:e.headers,body:e.body?Buffer.from(e.body):undefined},{
      verify:async(raw)=>{try{return verifySessionToken(raw,{current:KEY},{now:NOW});}catch{throw unauthorized();}},
      harnessCredentials:async(h)=>new BrokerSecrets(source).harness(h),codexAuth:async()=>structuredClone(CODEX_AUTH),fetch:fetch as typeof globalThis.fetch,log:redactingLogger(l=>lines.push(l)),
    },sink);
  }};
  return { broker:deferred, released, fetch, calls, lines };
}

function event(path: string, headers: Record<string, string>, opts: { body?: string; query?: string; method?: string } = {}): FunctionUrlEvent {
  return {
    rawPath: path,
    rawQueryString: opts.query ?? "",
    headers,
    body: opts.body,
    isBase64Encoded: false,
    requestContext: { http: { method: opts.method ?? "POST", path } },
  } as unknown as FunctionUrlEvent;
}

function recorder() {
  const log: (string | number)[] = [];
  let status = 0;
  let headers: Record<string, string> = {};
  const chunks: string[] = [];
  const sink: ResponseSink = {
    head(s, h) {
      log.push("head");
      status = s;
      headers = h;
    },
    write(c) {
      log.push("write");
      chunks.push(Buffer.from(c).toString());
    },
    end() {
      log.push("end");
    },
  };
  return { sink, log, get status() { return status; }, get headers() { return headers; }, chunks, get json() { return JSON.parse(chunks.join("")); } };
}

/** What a Lambda Function URL actually delivers alongside the client's own headers. */
const NOISE = {
  host: "abc.lambda-url.us-east-1.on.aws",
  "content-length": "17",
  connection: "keep-alive",
  "accept-encoding": "gzip, br",
  expect: "100-continue",
  "x-amzn-trace-id": "Root=1-fake",
  "x-amz-date": "20270101T000000Z",
  "x-forwarded-for": "192.0.2.1",
  "x-forwarded-proto": "https",
  "transfer-encoding": "chunked",
};
const SCRUBBED = ["host", "content-length", "connection", "expect", "x-amzn-trace-id", "x-amz-date", "x-forwarded-for", "x-forwarded-proto", "transfer-encoding", "x-api-key", "authorization"];

describe("LLM proxy: per-provider header handling", () => {
  it("anthropic + API key: scrubs client headers, injects x-api-key, keeps anthropic headers", async () => {
    const { broker, calls } = setup();
    const r = recorder();
    const body = '{"model":"m","messages":[]}';
    await broker.stream(
      event("/v1/llm/anthropic/v1/messages", { ...NOISE, Authorization: `Bearer ${token()}`, "anthropic-version": "2023-06-01", "anthropic-beta": "tools-x", "content-type": "application/json" }, { body, query: "beta=true" }),
      r.sink,
    );
    expect(r.status).toBe(200);
    const [c] = calls;
    expect(c!.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(c!.body).toBe(body);
    expect(c!.headers).toEqual({
      "x-api-key": "fake-anthropic-key",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "tools-x",
      "content-type": "application/json",
      "accept-encoding": "identity",
    });
  });

  it("anthropic + OAuth token (session token sent as x-api-key): bearer auth and merged anthropic-beta", async () => {
    const { broker, calls } = setup({ claude: { claudeOauthToken: "fake-oauth-token" } });
    await broker.stream(event("/v1/llm/anthropic/v1/messages", { ...NOISE, "x-api-key": token(), "anthropic-beta": "oauth-2025-04-20, tools-x" }), recorder().sink);
    const h = calls[0]!.headers;
    expect(h.authorization).toBe("Bearer fake-oauth-token");
    expect(h["anthropic-beta"]).toBe("oauth-2025-04-20,tools-x");
    for (const k of SCRUBBED.filter((k) => k !== "authorization")) expect(h).not.toHaveProperty(k);
  });

  it("merges anthropic-beta values without duplicates", () => {
    expect(mergeBeta(undefined, "oauth-2025-04-20")).toBe("oauth-2025-04-20");
    expect(mergeBeta("a, b", "oauth-2025-04-20")).toBe("a,b,oauth-2025-04-20");
    expect(mergeBeta("oauth-2025-04-20,a", "oauth-2025-04-20")).toBe("oauth-2025-04-20,a");
  });

  it("openai: /v1 base and the API key as bearer", async () => {
    const { broker, calls } = setup();
    await broker.stream(event("/v1/llm/openai/responses", { ...NOISE, authorization: `Bearer ${token({ harness: "codex" })}` }), recorder().sink);
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0]!.headers.authorization).toBe("Bearer fake-openai-key");
    for (const k of SCRUBBED.filter((k) => k !== "authorization")) expect(calls[0]!.headers).not.toHaveProperty(k);
  });

  it("chatgpt (experimental): broker-held access token and account id", async () => {
    const { broker, calls } = setup({ codex: { codexAuthJson: JSON.stringify(CODEX_AUTH) } });
    await broker.stream(event("/v1/llm/chatgpt/responses", { authorization: `Bearer ${token({ harness: "codex" })}` }), recorder().sink);
    expect(calls[0]!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer fake-chatgpt-access", "chatgpt-account-id": "acct-42" });
  });

  it("chatgpt: replaces a client-sent account id and never forwards token refresh", async () => {
    const { broker, calls } = setup({ codex: { codexAuthJson: JSON.stringify(CODEX_AUTH) } });
    await broker.stream(event("/v1/llm/chatgpt/responses", { authorization: `Bearer ${token({ harness: "codex" })}`, "chatgpt-account-id": "devbox" }), recorder().sink);
    expect(calls[0]!.headers["chatgpt-account-id"]).toBe("acct-42");
    const r = recorder();
    await broker.stream(event("/v1/llm/chatgpt/oauth/token", { authorization: `Bearer ${token({ harness: "codex" })}` }), r.sink);
    expect(r.status).toBe(400);
    expect(calls).toHaveLength(1);
  });

  it("returns 503 when the provider credential is not configured", async () => {
    const { broker, fetch } = setup();
    const r = recorder();
    await broker.stream(event("/v1/llm/chatgpt/responses", { authorization: `Bearer ${token({ harness: "codex" })}` }), r.sink);
    expect(r.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("LLM proxy: authorization", () => {
  it("only the claimed harness's routes", async () => {
    const { broker, fetch } = setup();
    for (const [path, harness] of [
      ["/v1/llm/anthropic/v1/messages", "codex"],
      ["/v1/llm/openai/responses", "claude"],
      ["/v1/llm/chatgpt/responses", "claude"],
      ["/v1/llm/chatgpt/responses", "opencode"],
    ] as const) {
      const r = recorder();
      await broker.stream(event(path, { authorization: `Bearer ${token({ harness })}` }), r.sink);
      expect(r.status, path).toBe(harness === "opencode" ? 401 : 403);
      expect(r.json.error.code).toBe(harness === "opencode" ? "unauthorized" : "forbidden");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects OpenCode claims",async()=>{
    const {broker,calls}=setup();const r=recorder();await broker.stream(event("/v1/llm/anthropic/v1/messages",{authorization:`Bearer ${token({harness:"opencode"})}`}),r.sink);expect(r.status).toBe(401);expect(calls).toHaveLength(0);
  });
  it("first-release broker refuses all proxy model routes without upstream calls",async()=>{
    const {released,calls}=setup();for(const route of ["anthropic/v1/messages","openai/responses","chatgpt/responses"]){const r=recorder();await released.stream(event(`/v1/llm/${route}`,{authorization:`Bearer ${token()}`}),r.sink);expect(r.status).toBe(403);}expect(calls).toHaveLength(0);
  });

  it("accepts both scopes: the harness's llm token and the runtime's full token; a scopeless token is 401", async () => {
    const { broker, calls } = setup();
    for (const scope of ["llm", "full"] as const) {
      const r = recorder();
      await broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token({ scope })}` }), r.sink);
      expect(r.status, scope).toBe(200);
    }
    expect(calls).toHaveLength(2);
    const { scope: _scope, ...noScope } = JSON.parse(Buffer.from(token().split(".")[1]!, "base64url").toString());
    const r = recorder();
    await broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${signSessionToken(noScope, KEY)}` }), r.sink);
    expect(r.status).toBe(401);
  });

  it("401 without a valid session token, 404 for unknown providers and escaping paths", async () => {
    const { broker, fetch } = setup();
    const cases: [string, Record<string, string>, number][] = [
      ["/v1/llm/anthropic/v1/messages", {}, 401],
      ["/v1/llm/anthropic/v1/messages", { "x-api-key": "not-a-session-token" }, 401],
      ["/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${signSessionToken(JSON.parse(Buffer.from(token().split(".")[1]!, "base64url").toString()), "z".repeat(40))}` }, 401],
      ["/v1/llm/gemini/v1/x", { authorization: `Bearer ${token()}` }, 404],
      ["/v1/llm/openai/../../admin", { authorization: `Bearer ${token({ harness: "codex" })}` }, 404],
      ["/v1/llm/openai/%2e%2e/admin", { authorization: `Bearer ${token({ harness: "codex" })}` }, 404],
    ];
    for (const [path, headers, status] of cases) {
      const r = recorder();
      await broker.stream(event(path, headers), r.sink);
      expect(r.status, path).toBe(status);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(upstreamUrl("/v1/llm/chatgpt/responses").url.href).toBe("https://chatgpt.com/backend-api/codex/responses");
  });
});

describe("streamed JSON routes: workload secret boundary", () => {
  function workloadBroker() {
    const data: Record<string, unknown> = {
      "pylot-devboxes/broker/signing-keys": { current: KEY },
      "pylot-devboxes/harness/claude": { claudeOauthToken: "fake-oauth" },
      "pylot-devboxes/recipes/deploy": { ADMIN_KEY: "synthetic-legacy-administrator" },
      "pylot-devboxes/workloads/recipes/web": { DATABASE_URL: "postgres://fake-web" },
    };
    const names: string[] = [];
    const source: SecretSource = { getJson: async (n) => (names.push(n), data[n]) };
    const fetch = vi.fn(async () => new Response("{}"));
    const broker = createBroker({ mode: "devbox", secrets: new BrokerSecrets(source), workloadSecrets: metadataStub(), fetch: fetch as typeof globalThis.fetch, now: () => NOW, log: () => {} });
    return { broker, names, fetch };
  }
  const send = async (broker: ReturnType<typeof workloadBroker>["broker"], path: string, claims: Partial<SessionClaims>, body?: unknown) => {
    const r = recorder();
    await broker.stream(event(path, { authorization: `Bearer ${token({ scope: "full", ...claims })}` }, body === undefined ? {} : { body: JSON.stringify(body) }), r.sink);
    return r;
  };

  it("delivers the workload bundle and nothing from the legacy administrator bundle", async () => {
    const { broker, names, fetch } = workloadBroker();
    const ok = await send(broker, "/v1/credentials/env", { recipe: "web", secrets: ["DATABASE_URL"] });
    expect([ok.status, ok.json]).toEqual([200, { env: { DATABASE_URL: "postgres://fake-web" } }]);
    const legacy = await send(broker, "/v1/credentials/env", { recipe: "deploy", secrets: ["ADMIN_KEY"] });
    expect(legacy.status).toBe(404);
    for (const recipe of ["../recipes/deploy", "pylot-devboxes/recipes/deploy", "arn:aws:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes/recipes/deploy"]) {
      expect((await send(broker, "/v1/credentials/env", { recipe, secrets: ["ADMIN_KEY"] })).status, recipe).toBe(400);
    }
    // The model routes take a recipe claim too, and read no recipe secret at all.
    expect((await send(broker, "/v1/llm/anthropic/v1/messages", { recipe: "deploy", secrets: ["ADMIN_KEY"], scope: "llm" })).status).toBe(403);
    expect(names.filter((n) => n.includes("recipes/"))).toEqual(["pylot-devboxes/workloads/recipes/web", "pylot-devboxes/workloads/recipes/deploy"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify([ok, legacy])).not.toContain("synthetic-legacy-administrator");
  });

  it("the native harness route stays fixed to the claimed harness", async () => {
    const { broker, names } = workloadBroker();
    const r = await send(broker, "/v1/credentials/harness", { recipe: "deploy", secrets: ["ADMIN_KEY"] }, { recipe: "deploy", secretId: "pylot-devboxes/recipes/deploy" });
    expect([r.status, r.json]).toEqual([200, { claudeOauthToken: "fake-oauth" }]);
    expect(names).toEqual(["pylot-devboxes/broker/signing-keys", "pylot-devboxes/harness/claude"]);
  });
});

describe("LLM proxy: streaming", () => {
  it("passes status, headers (minus hop-by-hop) and each body chunk straight through", async () => {
    const parts = ["event: a\n\n", "event: b\n\n", "event: c\n\n"];
    const upstream = () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const p of parts) c.enqueue(new TextEncoder().encode(p));
            c.close();
          },
        }),
        {
          status: 201,
          headers: { "content-type": "text/event-stream", "request-id": "req-1", "content-length": "33", "content-encoding": "gzip", connection: "close", "set-cookie": "a=b" },
        },
      );
    const { broker } = setup({}, upstream);
    const r = recorder();
    await broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token()}` }), r.sink);
    expect(r.status).toBe(201);
    expect(r.headers).toEqual({ "content-type": "text/event-stream", "request-id": "req-1" });
    expect(r.chunks).toEqual(parts);
    expect(r.log).toEqual(["head", "write", "write", "write", "end"]);
  });

  it("passes upstream errors through unchanged and maps network failures to 502", async () => {
    const r1 = recorder();
    await setup({}, () => new Response('{"type":"error"}', { status: 429, headers: { "retry-after": "7" } })).broker.stream(
      event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token()}` }),
      r1.sink,
    );
    expect([r1.status, r1.headers["retry-after"], r1.chunks.join("")]).toEqual([429, "7", '{"type":"error"}']);
    const r2 = recorder();
    await setup({}, () => Promise.reject(new TypeError("fetch failed"))).broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token()}` }), r2.sink);
    expect(r2.status).toBe(502);
    expect(r2.json.error.code).toBe("upstream_unreachable");
  });

  it("logs one grant line per request and never a token", async () => {
    const { broker, lines } = setup({ claude: { claudeOauthToken: "fake-oauth-token" } });
    const t = token();
    await broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${t}` }, { body: '{"secret":"prompt-text"}' }), recorder().sink);
    await broker.stream(event("/v1/llm/openai/responses", { authorization: `Bearer ${t}` }), recorder().sink);
    const grants = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === "llm.proxy");
    expect(grants).toEqual([
      { msg: "llm.proxy", devboxId: "box1", route: "anthropic", status: 200, durationMs: expect.any(Number) },
      { msg: "llm.proxy", devboxId: "box1", route: "openai", status: 403, durationMs: expect.any(Number) },
    ]);
    const all = lines.join("\n");
    for (const v of [t, "fake-oauth-token", "prompt-text"]) expect(all).not.toContain(v);
  });

  it("serves JSON routes through the same stream", async () => {
    const { broker } = setup();
    const r = recorder();
    await broker.stream(event("/v1/credentials/harness", { authorization: `Bearer ${token({ scope: "full" })}` }), r.sink);
    expect([r.status, r.json]).toEqual([200, { claudeOauthToken: "fake-oauth" }]);
  });

  it("writableSink: metadata first, then bytes", async () => {
    const raw = new PassThrough();
    const meta = vi.fn((s: Writable) => s);
    const sink = writableSink(raw, meta);
    const got: string[] = [];
    raw.on("data", (c) => got.push(String(c)));
    sink.head(200, { "content-type": "text/plain" });
    await sink.write(new TextEncoder().encode("hi"));
    sink.end();
    expect(meta).toHaveBeenCalledWith(raw, { statusCode: 200, headers: { "content-type": "text/plain" } });
    expect(got).toEqual(["hi"]);
  });
});
