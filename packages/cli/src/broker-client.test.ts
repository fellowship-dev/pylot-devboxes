import { describe, expect, it } from "vitest";
import { BROKER_API_VERSION } from "@pylot-devboxes/core";
import { BrokerError, functionUrlRegion, isIamDenied, signRequest, sigv4BrokerClient } from "./broker-client.js";

const creds = { accessKeyId: "FAKE-ACCESS-KEY-ID", secretAccessKey: "fake-secret-access-key" };
const URL_ = "https://abc123.lambda-url.us-east-1.on.aws";

describe("signRequest", () => {
  it("produces a SigV4 Authorization header for service lambda", async () => {
    const signed = await signRequest(
      { url: `${URL_}/v1/sessions`, method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      { region: "us-east-1", credentials: creds, now: new Date("2026-10-11T12:00:00Z") },
    );
    const auth = signed.headers.authorization!;
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=FAKE-ACCESS-KEY-ID\/20261011\/us-east-1\/lambda\/aws4_request, SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$/);
    expect(signed.headers["x-amz-date"]).toBe("20261011T120000Z");
    // Deterministic for the same inputs.
    const again = await signRequest(
      { url: `${URL_}/v1/sessions`, method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      { region: "us-east-1", credentials: creds, now: new Date("2026-10-11T12:00:00Z") },
    );
    expect(again.headers.authorization).toBe(auth);
  });

  it("includes the session token header for temporary credentials", async () => {
    const signed = await signRequest(
      { url: `${URL_}/v1/sessions`, method: "POST", headers: {}, body: "{}" },
      { region: "us-east-1", credentials: { ...creds, sessionToken: "SESSION" } },
    );
    expect(signed.headers["x-amz-security-token"]).toBe("SESSION");
  });
});

describe("sigv4BrokerClient", () => {
  it("POSTs a signed session request and parses the response", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return Response.json({ sessionToken: "tok", expiresAt: "2026-10-11T20:00:00Z" });
    }) as unknown as typeof fetch;
    const broker = sigv4BrokerClient({ url: URL_ + "/", credentials: async () => creds, fetch: fakeFetch });
    const res = await broker.createSession({ devboxId: "d", recipe: "web", repos: ["acme/web"], harness: "claude", secrets: [], ttlSeconds: 60 });
    expect(res.sessionToken).toBe("tok");
    expect(seen!.url).toBe(`${URL_}/v1/sessions`);
    const h = seen!.init.headers as Record<string, string>;
    expect(h.authorization).toContain("/us-east-1/lambda/aws4_request");
    expect(h["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(h.host).toBeUndefined();
  });

  it("a workload secret set: a 202 (not settled yet) is a result; an error quotes the reply, never the value it sent", async () => {
    const state = { status: 202, body: "" };
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body)) as { operationId: string };
      return new Response(state.body || JSON.stringify({ state: "index_pending", operationId: req.operationId }), { status: state.status });
    }) as unknown as typeof fetch;
    const broker = sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: fakeFetch });
    const req = { recipe: "web", key: "API_KEY", value: "synthetic-sent-value", operationId: "00000000-0000-4000-8000-000000000000" };
    expect(await broker.setWorkloadSecret(req)).toMatchObject({ state: "index_pending", operationId: req.operationId });
    for (const [status, body] of [[500, '{"error":{"code":"internal","message":"internal error"}}'], [409, '{"error":{"code":"workload_secret_conflict","message":"the bundle changed"}}'], [502, "Bad Gateway"]] as const) {
      Object.assign(state, { status, body });
      const err = await broker.setWorkloadSecret(req).catch((e: BrokerError) => e);
      expect(err).toBeInstanceOf(BrokerError);
      expect((err as BrokerError).status).toBe(status);
      expect((err as BrokerError).message).not.toContain("synthetic-sent-value");
      expect((err as BrokerError).message).not.toMatch(/AWS4-HMAC|FAKE-ACCESS-KEY-ID/);
    }
  });

  it("surfaces HTTP errors", async () => {
    const fakeFetch = (async () => new Response("forbidden", { status: 403 })) as unknown as typeof fetch;
    const broker = sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: fakeFetch, sleep: async () => {} });
    await expect(broker.createSession({ devboxId: "d", recipe: "r", repos: [], harness: "codex", secrets: [], ttlSeconds: 1 })).rejects.toThrow(/403/);
  });

  it("reads the region from a Function URL host", () => {
    expect(functionUrlRegion(URL_)).toBe("us-east-1");
    expect(functionUrlRegion("https://broker.example.com")).toBeUndefined();
  });

  const REQ = { devboxId: "d", recipe: "r", repos: ["acme/web"], harness: "claude" as const, harnessAccess: "direct" as const, secrets: [], ttlSeconds: 60 };
  const IAM_403 = '{"Message":"Forbidden. For troubleshooting Function URL authorization issues, see: https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html"}';
  const scripted = (...replies: Response[]) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return replies.shift() ?? new Response("no more replies", { status: 500 });
    }) as unknown as typeof fetch;
    return { f, calls };
  };

  it("sends its broker API level and release with session requests", async () => {
    const { f, calls } = scripted(Response.json({ sessionToken: "t", llmToken: "l", expiresAt: "x" }));
    await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: f, clientVersion: "2.6.0" }).createSession(REQ);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ ...REQ, clientApi: BROKER_API_VERSION, clientVersion: "2.6.0" });
  });

  it("retries once when the Function URL denies the identity (IAM propagation), then succeeds", async () => {
    const { f, calls } = scripted(new Response(IAM_403, { status: 403 }), Response.json({ sessionToken: "t", llmToken: "l", expiresAt: "x" }));
    const slept: number[] = [];
    const res = await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: f, retryDelayMs: 7, sleep: async (ms) => void slept.push(ms) }).createSession(REQ);
    expect(res.sessionToken).toBe("t");
    expect(calls).toHaveLength(2);
    expect(slept).toEqual([7]);
  });

  it("after the retry, a persistent IAM 403 carries a propagation and policy hint", async () => {
    const { f, calls } = scripted(new Response(IAM_403, { status: 403 }), new Response(IAM_403, { status: 403 }));
    const err = await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: f, sleep: async () => {} }).createSession(REQ).catch((e: unknown) => e);
    expect(calls).toHaveLength(2);
    expect(err).toBeInstanceOf(BrokerError);
    expect((err as BrokerError).status).toBe(403);
    expect((err as Error).message).toMatch(/hint: .*propagate.*OperatorPolicy/s);
  });

  it("does not retry the broker's own 403 or 400, and keeps the broker error code", async () => {
    const body = { error: { code: "client_incompatible", message: "this broker accepts only native direct subscription access" } };
    for (const status of [400, 403]) {
      const { f, calls } = scripted(Response.json(body, { status }));
      const err = (await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: f, sleep: async () => { throw new Error("slept"); } }).createSession(REQ).catch((e: unknown) => e)) as BrokerError;
      expect(calls).toHaveLength(1);
      expect(err.code).toBe("client_incompatible");
      expect(err.message).not.toMatch(/hint/);
    }
  });

  it("tells IAM denials from broker denials", () => {
    expect(isIamDenied(403, IAM_403)).toBe(true);
    expect(isIamDenied(403, '{"error":{"code":"forbidden","message":"m"}}')).toBe(false);
    expect(isIamDenied(400, IAM_403)).toBe(false);
  });

  it("version: GETs /v1/version signed, and keeps a definite answer for the client's lifetime", async () => {
    const { f, calls } = scripted(Response.json({ apiVersion: 3, features: ["version", "native-direct", 7], minClientApi: 1 }));
    const broker = sigv4BrokerClient({ url: URL_ + "/", credentials: async () => creds, fetch: f });
    expect(await broker.version!()).toEqual({ kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct"], minClientApi: 1 } });
    expect(await broker.version!()).toEqual({ kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct"], minClientApi: 1 } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${URL_}/v1/version`);
    expect(calls[0]!.init.method).toBe("GET");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toContain("/us-east-1/lambda/aws4_request");
  });

  it("version: a broker from before version reporting (404) is legacy; denials and junk are errors, asked again", async () => {
    const legacy = scripted(Response.json({ error: { code: "not_found", message: "not found" } }, { status: 404 }));
    expect(await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: legacy.f }).version!()).toEqual({ kind: "legacy" });
    const denied = scripted(new Response(IAM_403, { status: 403 }), Response.json({ unexpected: true }), Response.json({ apiVersion: 1, features: [] }));
    const b = sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: denied.f });
    expect(await b.version!()).toMatchObject({ kind: "error", status: 403 });
    expect(await b.version!()).toMatchObject({ kind: "error", message: "unexpected version reply" });
    expect(await b.version!()).toEqual({ kind: "ok", info: { apiVersion: 1, features: [], minClientApi: 1 } });
    const down = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch;
    expect(await sigv4BrokerClient({ url: URL_, credentials: async () => creds, fetch: down }).version!()).toEqual({ kind: "error", message: "fetch failed" });
  });
});
