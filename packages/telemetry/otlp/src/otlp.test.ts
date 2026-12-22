import { describe, expect, it, vi } from "vitest";
import type { TurnRecord, UsageRecord } from "@pylot-devboxes/core";
import { createOtlpSink, otlpPayload, parseHeaders, resolveSettings, traceIdFor, turnSpan, turnSpanIdFor, usageSpan, type OtlpSpan } from "./index.js";

const USAGE: UsageRecord = {
  ts: "2026-10-12T10:00:00.000Z",
  devboxId: "box1",
  recipe: "web",
  harness: "claude",
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  route: "/v1/messages",
  status: 200,
  durationMs: 1500,
  inputTokens: 10,
  outputTokens: 20,
  cacheReadTokens: 100,
  cacheWriteTokens: 5,
};

const TURN: TurnRecord = {
  devboxId: "box1",
  turnId: "turn-1",
  recipe: "web",
  harness: "codex",
  model: "gpt-5-codex",
  status: "failed",
  startedAt: "2026-10-12T10:00:00.000Z",
  finishedAt: "2026-10-12T10:00:02.000Z",
  durationMs: 2000,
  inputTokens: 7,
  outputTokens: 3,
  errorClass: "harness_exit",
};

const attr = (s: OtlpSpan) => Object.fromEntries(s.attributes.map((a) => [a.key, Object.values(a.value)[0]]));

describe("usageSpan", () => {
  it("is a CLIENT chat span with GenAI semconv and pylot_devboxes attributes", () => {
    const s = usageSpan({ ...USAGE, costUsd: 0.0123 });
    expect(s.name).toBe("chat claude-sonnet-4-5");
    expect(s.kind).toBe(3);
    expect(s.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(s.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(s.parentSpanId).toBeUndefined();
    expect(s.startTimeUnixNano).toBe(String(Date.parse(USAGE.ts) * 1e6));
    expect(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)).toBe(1_500_000_000n);
    expect(attr(s)).toEqual({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": "anthropic",
      "gen_ai.request.model": "claude-sonnet-4-5",
      "gen_ai.usage.input_tokens": 115,
      "gen_ai.usage.output_tokens": 20,
      "gen_ai.usage.cache_read.input_tokens": 100,
      "gen_ai.usage.cache_creation.input_tokens": 5,
      "gen_ai.conversation.id": "box1",
      "pylot_devboxes.devbox_id": "box1",
      "pylot_devboxes.recipe": "web",
      "pylot_devboxes.harness": "claude",
      "pylot_devboxes.provider_route": "anthropic",
      "pylot_devboxes.route": "/v1/messages",
      "pylot_devboxes.status": 200,
      "pylot_devboxes.cost_usd": 0.0123,
    });
    expect(s.attributes.find((a) => a.key === "pylot_devboxes.cost_usd")!.value).toEqual({ doubleValue: 0.0123 });
    expect(s.status).toEqual({ code: 0 });
  });

  it("maps chatgpt/openai routes to the openai provider, omits unknown usage, flags errors", () => {
    const s = usageSpan({ ...USAGE, provider: "chatgpt", model: undefined, inputTokens: undefined, outputTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined, status: 429 });
    expect(s.name).toBe("chat unknown");
    const a = attr(s);
    expect(a["gen_ai.provider.name"]).toBe("openai");
    expect(a).not.toHaveProperty("gen_ai.usage.input_tokens");
    expect(a).not.toHaveProperty("pylot_devboxes.cost_usd");
    expect(s.status).toEqual({ code: 2, message: "HTTP 429" });
  });

  it("joins the turn's trace under the turn span when the turn id is known", () => {
    const s = usageSpan({ ...USAGE, turnId: "turn-1" });
    expect(s.traceId).toBe(traceIdFor("box1", "turn-1"));
    expect(s.parentSpanId).toBe(turnSpanIdFor("box1", "turn-1"));
    expect(turnSpan({ ...TURN }).traceId).toBe(s.traceId);
  });
});

describe("turnSpan", () => {
  it("is an invoke_agent span with a deterministic trace, error status and no content", () => {
    const s = turnSpan(TURN);
    expect(s.name).toBe("invoke_agent codex");
    expect(s.kind).toBe(1);
    expect(s.traceId).toBe(traceIdFor("box1", "turn-1"));
    expect(s.spanId).toBe(turnSpanIdFor("box1", "turn-1"));
    expect(s.status).toEqual({ code: 2, message: "harness_exit" });
    const a = attr(s);
    expect(a["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(a["gen_ai.agent.name"]).toBe("codex");
    expect(a["gen_ai.usage.input_tokens"]).toBe(7);
    expect(a).not.toHaveProperty("pylot_devboxes.prompt");
    expect(a).not.toHaveProperty("pylot_devboxes.session_id");
    expect(a["pylot_devboxes.error_class"]).toBe("harness_exit");
    // A legacy capturePrompt setting no longer exports anything.
    expect(resolveSettings({ endpoint: "https://e", capturePrompt: "true" }, undefined)).not.toHaveProperty("capturePrompt");
    expect(turnSpan({ ...TURN, status: "done" }).status).toEqual({ code: 1 });
  });
});

describe("otlpPayload", () => {
  it("wraps spans in resourceSpans/scopeSpans with service.name", () => {
    const p = otlpPayload([turnSpan(TURN)], "svc") as { resourceSpans: { resource: unknown; scopeSpans: { scope: { name: string }; spans: unknown[] }[] }[] };
    expect(p.resourceSpans[0]!.resource).toEqual({ attributes: [{ key: "service.name", value: { stringValue: "svc" } }] });
    expect(p.resourceSpans[0]!.scopeSpans[0]!.scope.name).toBe("pylot-devboxes");
    expect(p.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);
  });
});

describe("settings", () => {
  it("parses JSON and k=v header forms", () => {
    expect(parseHeaders('{"a":"1","b":2}')).toEqual({ a: "1" });
    expect(parseHeaders("x-api-key=abc,Langsmith-Project=my%20proj")).toEqual({ "x-api-key": "abc", "Langsmith-Project": "my proj" });
    expect(parseHeaders(undefined)).toEqual({});
  });

  it("merges config and secret with the secret winning, and requires an endpoint", () => {
    const s = resolveSettings({ endpoint: "https://env/v1/traces", headers: "a=1,b=2" }, { endpoint: "https://secret/v1/traces", headers: { b: "s" } });
    expect(s).toEqual({ endpoint: "https://secret/v1/traces", headers: { a: "1", b: "s" }, serviceName: "pylot-devboxes", timeoutMs: 3000 });
    expect(() => resolveSettings({}, undefined)).toThrow(/no endpoint/);
  });
});

describe("createOtlpSink", () => {
  it("POSTs one OTLP/JSON request per record with the configured headers, reading the secret once", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    const secret = vi.fn(async () => ({ endpoint: "https://cloud.langfuse.com/api/public/otel/v1/traces", headers: { Authorization: "Basic xyz" } }));
    const sink = createOtlpSink({ headers: "x-langfuse-ingestion-version=4" }, { fetch: fetch as unknown as typeof globalThis.fetch, secret });
    await sink.usage!(USAGE);
    await sink.turn!(TURN);
    expect(secret).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.langfuse.com/api/public/otel/v1/traces");
    expect(init.headers).toEqual({ Authorization: "Basic xyz", "x-langfuse-ingestion-version": "4", "content-type": "application/json" });
    const body = JSON.parse(init.body as string);
    expect(body.resourceSpans[0].scopeSpans[0].spans[0].name).toBe("chat claude-sonnet-4-5");
  });

  it("throws on a non-2xx export without echoing the response body", async () => {
    const fetch = vi.fn(async () => new Response("secret-echo", { status: 401 }));
    const sink = createOtlpSink({ endpoint: "https://otel.example/v1/traces" }, { fetch: fetch as unknown as typeof globalThis.fetch });
    await expect(sink.usage!(USAGE)).rejects.toThrow("otlp export to otel.example returned HTTP 401");
  });
});
