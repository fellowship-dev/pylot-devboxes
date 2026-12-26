import { describe, expect, it, vi } from "vitest";
import { BROKER_FEATURES, BROKER_ROUTES, filterCredentials, USAGE_PREFIX as CORE_USAGE_PREFIX, SAFE_MODEL_NAME, TURN_ERROR_CLASSES as CORE_TURN_ERROR_CLASSES, truncateUtf8, usageObjectKey, type SessionClaims, type TelemetrySink, type TurnRecord, type UsageRecord } from "@pylot-devboxes/core";
import { createBroker, type FunctionUrlEvent } from "./handler.js";
import { filterText } from "./filter.js";
import { proxy, type ResponseSink } from "./proxy.js";
import { redactingLogger } from "./redact.js";
import { s3PutIfAbsent } from "./s3.js";
import { BrokerSecrets, type SecretSource } from "./secrets.js";
import { fanOut, sinkConfig, TURN_ERROR_CLASSES, TURN_MODEL, sinkNames, telemetryFromEnv, truncateBytes, USAGE_PREFIX, usageKey } from "./telemetry.js";
import { unauthorized } from "./errors.js";
import { signSessionToken, verifySessionToken } from "./tokens.js";
import { costUsd, createUsageMeter, isMeteredRoute, parsePrices, priceFor, requestModel, type ParsedUsage } from "./usage.js";

const enc = (s: string) => new TextEncoder().encode(s);

/** Feeds `body` to a meter in chunks of `size` bytes (so multi-byte characters and lines get split). */
function meter(provider: "anthropic" | "openai" | "chatgpt", contentType: string, body: string, size = 1 << 20): ParsedUsage {
  const m = createUsageMeter(provider, contentType);
  const bytes = enc(body);
  for (let i = 0; i < bytes.length; i += size) m.push(bytes.subarray(i, i + size));
  return m.finish();
}

const ANTHROPIC_SSE = [
  "event: message_start",
  'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[],"usage":{"input_tokens":12,"cache_creation_input_tokens":100,"cache_read_input_tokens":2000,"output_tokens":1}}}',
  "",
  "event: content_block_delta",
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ñandú ✓ \\"usage\\": not real"}}',
  "",
  "event: message_delta",
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
  "",
  "event: message_stop",
  'data: {"type":"message_stop"}',
  "",
  "",
].join("\n");

const ANTHROPIC_USAGE = { model: "claude-sonnet-4-5-20250929", inputTokens: 12, outputTokens: 42, cacheReadTokens: 2000, cacheWriteTokens: 100 };

const RESPONSES_SSE = [
  "event: response.created",
  'data: {"type":"response.created","response":{"id":"r1","model":"gpt-5-codex","usage":null}}',
  "",
  "event: response.output_text.delta",
  'data: {"type":"response.output_text.delta","delta":"hi ✓"}',
  "",
  "event: response.completed",
  'data: {"type":"response.completed","response":{"id":"r1","model":"gpt-5-codex","usage":{"input_tokens":1000,"input_tokens_details":{"cached_tokens":800},"output_tokens":50,"output_tokens_details":{"reasoning_tokens":10},"total_tokens":1050}}}',
  "",
  "",
].join("\r\n");

describe("usage meter: Anthropic", () => {
  it("reads message_start then the cumulative message_delta", () => {
    expect(meter("anthropic", "text/event-stream; charset=utf-8", ANTHROPIC_SSE)).toEqual(ANTHROPIC_USAGE);
  });

  it("gives the same answer however the stream is chunked (lines and UTF-8 characters split)", () => {
    for (const size of [1, 2, 3, 7, 64, 333]) expect(meter("anthropic", "text/event-stream", ANTHROPIC_SSE, size)).toEqual(ANTHROPIC_USAGE);
  });

  it("parses a final line without a trailing newline", () => {
    expect(meter("anthropic", "text/event-stream", ANTHROPIC_SSE.trimEnd()).outputTokens).toBe(42);
  });

  it("reads a non-stream JSON body", () => {
    const body = JSON.stringify({ id: "m", type: "message", model: "claude-haiku-4-5", usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 } });
    expect(meter("anthropic", "application/json", body, 5)).toEqual({ model: "claude-haiku-4-5", inputTokens: 5, outputTokens: 6, cacheReadTokens: 7, cacheWriteTokens: 0 });
  });

  it("ignores garbage, truncated JSON and oversize lines without throwing", () => {
    const m = createUsageMeter("anthropic", "text/event-stream");
    m.push(enc('data: {"usage": nope\n'));
    m.push(enc(`data: ${"x".repeat(1_100_000)}`));
    m.push(enc(`still the same huge line "usage"\n`));
    m.push(enc('data: {"type":"message_delta","usage":{"output_tokens":3}}\n'));
    expect(m.finish()).toEqual({ outputTokens: 3 });
    expect(meter("anthropic", "application/json", '{"usage": {"input_tok')).toEqual({});
    expect(meter("anthropic", "text/plain", ANTHROPIC_SSE)).toEqual({});
  });
});

describe("usage meter: OpenAI Responses and ChatGPT", () => {
  it("reads response.completed usage and subtracts cached tokens from input (CRLF framing)", () => {
    const want = { model: "gpt-5-codex", inputTokens: 200, cacheReadTokens: 800, outputTokens: 50 };
    expect(meter("openai", "text/event-stream", RESPONSES_SSE)).toEqual(want);
    for (const size of [1, 5, 17]) expect(meter("chatgpt", "text/event-stream", RESPONSES_SSE, size)).toEqual(want);
  });

  it("reads a non-stream Responses body", () => {
    const body = JSON.stringify({ id: "r", object: "response", model: "gpt-5", output: [], usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4 } });
    expect(meter("openai", "application/json", body)).toEqual({ model: "gpt-5", inputTokens: 30, cacheReadTokens: 0, outputTokens: 4 });
  });

  it("reads Chat Completions usage too", () => {
    const body = JSON.stringify({ model: "gpt-4.1", usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } });
    expect(meter("openai", "application/json", body)).toEqual({ model: "gpt-4.1", inputTokens: 6, cacheReadTokens: 4, outputTokens: 2 });
  });
});

describe("metering helpers", () => {
  it("meters generation routes only", () => {
    expect(isMeteredRoute("anthropic", "/v1/messages")).toBe(true);
    expect(isMeteredRoute("anthropic", "/v1/messages/count_tokens")).toBe(false);
    expect(isMeteredRoute("openai", "/v1/responses")).toBe(true);
    expect(isMeteredRoute("openai", "/v1/chat/completions")).toBe(true);
    expect(isMeteredRoute("openai", "/v1/models")).toBe(false);
    expect(isMeteredRoute("chatgpt", "/backend-api/codex/responses")).toBe(true);
  });

  it("finds the request model at the start of the body", () => {
    expect(requestModel(enc('{"model":"claude-opus-4-1","messages":[]}'))).toBe("claude-opus-4-1");
    expect(requestModel(enc("{}"))).toBeUndefined();
    expect(requestModel(undefined)).toBeUndefined();
  });

  it("prices by exact model or longest prefix, and only when an entry exists", () => {
    const prices = parsePrices('{"claude-sonnet-4-5":{"input":3,"output":15,"cacheRead":0.3,"cacheWrite":3.75},"claude":{"input":1,"output":1},"bad":{"input":"x"}}')!;
    expect(Object.keys(prices)).toEqual(["claude-sonnet-4-5", "claude"]);
    expect(priceFor("claude-sonnet-4-5-20250929", prices)!.input).toBe(3);
    expect(costUsd(ANTHROPIC_USAGE, prices)).toBeCloseTo((12 * 3 + 42 * 15 + 2000 * 0.3 + 100 * 3.75) / 1e6, 9);
    expect(costUsd({ ...ANTHROPIC_USAGE, model: "gpt-5" }, prices)).toBeUndefined();
    expect(costUsd({ model: "claude-x" }, prices)).toBeUndefined();
    expect(parsePrices("not json")).toBeUndefined();
  });
});

describe("telemetry fan-out", () => {
  const usage: UsageRecord = { ts: "2026-10-12T00:00:00.000Z", devboxId: "b", recipe: "r", harness: "claude", provider: "anthropic", route: "/v1/messages", status: 200, durationMs: 1 };

  it("isolates sinks: one throwing or hanging never stops the others or rejects", async () => {
    const lines: string[] = [];
    const got: string[] = [];
    const sinks: TelemetrySink[] = [
      { name: "boom", usage: async () => Promise.reject(new Error("exporter down")) },
      { name: "sync-throw", usage: () => { throw new Error("sync"); } },
      { name: "hang", usage: () => new Promise(() => {}) },
      { name: "ok", usage: async (r) => void got.push(r.devboxId) },
      { name: "turn-only", turn: async () => {} },
    ];
    await expect(fanOut(sinks, { log: redactingLogger((l) => lines.push(l)), timeoutMs: 20 }).usage(usage)).resolves.toBeUndefined();
    expect(got).toEqual(["b"]);
    const failed = lines.map((l) => JSON.parse(l)).filter((e) => e.msg === "telemetry.sink_failed").map((e) => e.sink);
    expect(failed.sort()).toEqual(["boom", "hang", "sync-throw"]);
  });

  it("builds sinks from TELEMETRY_SINKS with per-sink config, skipping unknown and broken ones", async () => {
    const lines: string[] = [];
    const seen: { config: Record<string, string>; secret?: unknown }[] = [];
    const tel = telemetryFromEnv(
      { TELEMETRY_SINKS: "mem, nope ,broken,mem", TELEMETRY_MEM_ENDPOINT: "https://x", TELEMETRY_MEM_SERVICE_NAME: "svc", TELEMETRY_OTHER_X: "y" },
      {
        log: redactingLogger((l) => lines.push(l)),
        secret: async (sink) => ({ sink }),
        registry: {
          mem: async () => (config, ctx) => {
            const entry: { config: Record<string, string>; secret?: unknown } = { config };
            seen.push(entry);
            return { name: "mem", usage: async () => void (entry.secret = await ctx!.secret!()) };
          },
          broken: async () => {
            throw new Error("cannot load");
          },
        },
      },
    );
    await tel.usage(usage);
    await tel.usage(usage);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ config: { endpoint: "https://x", serviceName: "svc" }, secret: { sink: "mem" } });
    const msgs = lines.map((l) => JSON.parse(l).msg);
    expect(msgs).toContain("telemetry.unknown_sink");
    expect(msgs).toContain("telemetry.sink_load_failed");
  });

  it("defaults to the log sink; none disables", () => {
    expect(sinkNames(undefined)).toEqual(["log"]);
    expect(sinkNames("LOG,otlp,log")).toEqual(["log", "otlp"]);
    expect(sinkConfig({ TELEMETRY_OTLP_TIMEOUT_MS: "500" }, "otlp")).toEqual({ timeoutMs: "500" });
  });

  it("the real registry loads the log sink", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      await telemetryFromEnv({}, { log: () => {} }).usage(usage);
      expect(String(write.mock.calls[0]?.[0])).toContain('"telemetry":"usage"');
    } finally {
      write.mockRestore();
    }
  });

  it("keeps the broker's local copies in step with core", () => {
    expect(USAGE_PREFIX).toBe(CORE_USAGE_PREFIX);
    expect(usageKey("2026-10-12", "b1", "t1")).toBe(usageObjectKey("2026-10-12", "b1", "t1"));
    expect(TURN_ERROR_CLASSES).toEqual(CORE_TURN_ERROR_CLASSES);
    expect(TURN_MODEL.source).toBe(SAFE_MODEL_NAME.source);
    const s = "añ✓".repeat(1000);
    for (const n of [1, 2, 3, 4, 5, 2048]) expect(truncateBytes(s, n)).toBe(truncateUtf8(s, n));
  });
});

// ---- broker integration ------------------------------------------------------

const KEY = "k".repeat(40);
const NOW = 1_800_000_000;

const token = (over: Partial<SessionClaims> = {}) =>
  signSessionToken({ sub: "box1", recipe: "web", repos: ["acme/web"], harness: "claude", harnessAccess:"direct", secrets: [], restore: ["box1"], scope: "full", iat: NOW, exp: NOW + 3600, ...over }, KEY);

function event(path: string, headers: Record<string, string>, body?: string): FunctionUrlEvent {
  return { rawPath: path, rawQueryString: "", headers, body, isBase64Encoded: false, requestContext: { http: { method: "POST", path } } } as unknown as FunctionUrlEvent;
}

function recorder() {
  const chunks: Uint8Array[] = [];
  let status = 0;
  const sink: ResponseSink = {
    head(s) {
      status = s;
    },
    write(c) {
      chunks.push(new Uint8Array(c));
    },
    end() {},
  };
  return { sink, chunks, get status() { return status; }, get bytes() { return Buffer.concat(chunks); } };
}

function setup(opts: { now?: () => number; upstream?: () => Response; sinks?: TelemetrySink[]; store?: Map<string, string>; contextStore?: Map<string, string>; debugStore?: Map<string, string>; prices?: string } = {}) {
  const data: Record<string, unknown> = {
    "pylot-devboxes/broker/signing-keys": { current: KEY },
    "pylot-devboxes/harness/claude": { anthropicApiKey: "fake-anthropic-key" },
    "pylot-devboxes/harness/codex": { openaiApiKey: "fake-openai-key" },
  };
  const source: SecretSource = { getJson: async (n) => data[n] };
  const calls: { headers: Record<string, string> }[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push({ headers: init?.headers as Record<string, string> });
    return opts.upstream ? opts.upstream() : new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  });
  const lines: string[] = [];
  const log = redactingLogger((l) => lines.push(l));
  const store = opts.store;
  const prices = parsePrices(opts.prices);
  const broker = createBroker({
    mode: "devbox",
    secrets: new BrokerSecrets(source),
    fetch: fetch as typeof globalThis.fetch,
    now: opts.now ?? (() => NOW),
    log,
    telemetry: fanOut(opts.sinks ?? [], { log, timeoutMs: 50 }),
    ...(prices ? { prices } : {}),
    ...(store
      ? {
          usageStore: async (key: string, body: string) => {
            if (store.has(key)) return false;
            store.set(key, body);
            return true;
          },
        }
      : {}),
    ...(opts.debugStore
      ? {
          debugStore: async (key: string, body: string) => {
            if (opts.debugStore!.has(key)) return false;
            opts.debugStore!.set(key, body);
            return true;
          },
        }
      : {}),
    ...(opts.contextStore
      ? {
          contextStore: async (key: string, body: string) => {
            if (opts.contextStore!.has(key)) return false;
            opts.contextStore!.set(key, body);
            return true;
          },
        }
      : {}),
  });
  const released=broker;
  const deferred={...released,stream:async(e:FunctionUrlEvent,sink:ResponseSink)=>{
    if(!e.rawPath.startsWith("/v1/llm/"))return released.stream(e,sink);
    await proxy({method:e.requestContext.http.method,path:e.rawPath,rawQuery:e.rawQueryString,headers:e.headers,body:e.body?Buffer.from(e.body):undefined},{
      verify:async(raw)=>{try{return verifySessionToken(raw,{current:KEY},{now:NOW});}catch{throw unauthorized();}},harnessCredentials:async(h)=>new BrokerSecrets(source).harness(h),codexAuth:async()=>{throw new Error("deferred ChatGPT unused");},fetch:fetch as typeof globalThis.fetch,log,usage:fanOut(opts.sinks??[],{log,timeoutMs:50}).usage,...(prices?{prices}:{}),
    },sink);
  }};
  return { broker:deferred, calls, lines };
}

/** An upstream body delivered in uneven chunks. */
function chunkedResponse(body: string, contentType: string, sizes = [1, 9, 40, 3, 1000]): Response {
  const bytes = enc(body);
  const parts: Uint8Array[] = [];
  for (let i = 0, k = 0; i < bytes.length; k++) {
    const n = sizes[k % sizes.length]!;
    parts.push(bytes.slice(i, i + n));
    i += n;
  }
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(p);
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": contentType } });
}

describe("LLM proxy metering", () => {
  it("streams the upstream body through byte for byte and emits one UsageRecord after it ends", async () => {
    const records: UsageRecord[] = [];
    const order: string[] = [];
    const { broker, calls } = setup({
      upstream: () => chunkedResponse(ANTHROPIC_SSE, "text/event-stream"),
      sinks: [{ name: "mem", usage: async (r) => void (records.push(r), order.push("usage")) }, { name: "bad", usage: async () => Promise.reject(new Error("x")) }],
      prices: '{"claude-sonnet-4-5":{"input":3,"output":15}}',
    });
    const rec = recorder();
    const end = rec.sink.end;
    rec.sink.end = () => (order.push("end"), end());
    await broker.stream(
      event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token()}`, "x-devbox-turn-id": "turn-7" }, '{"model":"claude-sonnet-4-5","stream":true}'),
      rec.sink,
    );
    expect(rec.status).toBe(200);
    expect(rec.bytes.equals(Buffer.from(ANTHROPIC_SSE, "utf8"))).toBe(true);
    expect(order).toEqual(["end", "usage"]);
    expect(calls[0]!.headers).not.toHaveProperty("x-devbox-turn-id");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      devboxId: "box1",
      recipe: "web",
      harness: "claude",
      provider: "anthropic",
      model: "claude-sonnet-4-5-20250929",
      route: "/v1/messages",
      status: 200,
      turnId: "turn-7",
      ...ANTHROPIC_USAGE,
    });
    expect(records[0]!.costUsd).toBeCloseTo((12 * 3 + 42 * 15 + 2000 * 3 + 100 * 3) / 1e6, 9);
  });

  it("records upstream errors and non-metered routes differently", async () => {
    const records: UsageRecord[] = [];
    const sinks = [{ name: "mem", usage: async (r: UsageRecord) => void records.push(r) }];
    const err = setup({ upstream: () => new Response('{"type":"error"}', { status: 529, headers: { "content-type": "application/json" } }), sinks });
    await err.broker.stream(event("/v1/llm/anthropic/v1/messages", { authorization: `Bearer ${token()}` }, '{"model":"claude-opus-4-1"}'), recorder().sink);
    expect(records).toEqual([expect.objectContaining({ status: 529, model: "claude-opus-4-1" })]);
    expect(records[0]).not.toHaveProperty("costUsd");
    expect(records[0]).not.toHaveProperty("inputTokens");

    await err.broker.stream(event("/v1/llm/anthropic/v1/messages/count_tokens", { authorization: `Bearer ${token()}` }, "{}"), recorder().sink);
    // Rejected before upstream: nothing metered.
    await err.broker.stream(event("/v1/llm/openai/responses", { authorization: `Bearer ${token()}` }, "{}"), recorder().sink);
    expect(records).toHaveLength(1);
  });

  it("meters Codex Responses streams", async () => {
    const records: UsageRecord[] = [];
    const { broker } = setup({ upstream: () => chunkedResponse(RESPONSES_SSE, "text/event-stream"), sinks: [{ name: "mem", usage: async (r) => void records.push(r) }] });
    const rec = recorder();
    await broker.stream(event("/v1/llm/openai/responses", { authorization: `Bearer ${token({ harness: "codex" })}` }, '{"model":"gpt-5-codex"}'), rec.sink);
    expect(rec.bytes.toString("utf8")).toBe(RESPONSES_SSE);
    expect(records[0]).toMatchObject({ provider: "openai", harness: "codex", route: "/v1/responses", model: "gpt-5-codex", inputTokens: 200, cacheReadTokens: 800, outputTokens: 50 });
  });
});

describe("POST /v1/telemetry/turn", () => {
  const turn = (over: Record<string, unknown> = {}) => ({
    devboxId: "box1",
    turnId: "turn-1",
    recipe: "lies",
    harness: "codex",
    status: "done",
    startedAt: "2026-10-12T10:00:00Z",
    finishedAt: "2026-10-12T10:00:03Z",
    durationMs: 3000,
    model: "claude-sonnet-4-5",
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.01,
    // What a runtime from before content-free turn records sent.
    prompt: "use sk-abcdefghijklmnopqrstuv please " + "✓".repeat(2000),
    sessionId: "native-session-1",
    ...over,
  });

  it("stores one immutable object per turn and fans out; identity comes from the claims", async () => {
    const store = new Map<string, string>();
    const turns: TurnRecord[] = [];
    const { broker } = setup({ store, sinks: [{ name: "mem", turn: async (r) => void turns.push(r) }] });
    const res = await broker.handle(event("/v1/telemetry/turn", { authorization: `Bearer ${token()}` }, JSON.stringify(turn())));
    expect(res.statusCode).toBe(200);
    const key = `usage/${new Date(NOW * 1000).toISOString().slice(0, 10)}/box1/turn-1.json`;
    expect(JSON.parse(res.body!)).toEqual({ stored: true, key });
    const saved = JSON.parse(store.get(key)!) as TurnRecord;
    expect(saved).toMatchObject({ devboxId: "box1", recipe: "web", harness: "claude", status: "done", inputTokens: 10, costUsd: 0.01, startedAt: "2026-10-12T10:00:00.000Z" });
    // Content sent by an older runtime is dropped, never stored or exported.
    expect(saved).not.toHaveProperty("prompt");
    expect(saved).not.toHaveProperty("sessionId");
    expect(store.get(key)).not.toContain("sk-abcdefghijklmnopqrstuv");
    expect(turns).toEqual([saved]);

    // A replay never overwrites and is not re-sent.
    const again = await broker.handle(event("/v1/telemetry/turn", { authorization: `Bearer ${token()}` }, JSON.stringify(turn({ status: "failed" }))));
    expect(JSON.parse(again.body!)).toEqual({ stored: false, key });
    expect(JSON.parse(store.get(key)!).status).toBe("done");
    expect(turns).toHaveLength(1);
  });

  it("refuses another devbox's turn, missing auth and bad bodies", async () => {
    const { broker } = setup({ store: new Map() });
    const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${token()}` }) =>
      broker.handle(event("/v1/telemetry/turn", headers, JSON.stringify(body)));
    expect((await post(turn({ devboxId: "box2" }))).statusCode).toBe(403);
    expect((await post(turn(), {})).statusCode).toBe(401);
    expect((await post(turn({ turnId: "../x" }))).statusCode).toBe(400);
    expect((await post(turn({ status: "running" }))).statusCode).toBe(400);
    expect((await post(turn({ startedAt: "yesterday" }))).statusCode).toBe(400);
    expect((await post(turn({ inputTokens: -1 }))).statusCode).toBe(400);
    expect((await post(turn({ durationMs: undefined }))).statusCode).toBe(400);
  });

  it("keeps a known abort reason and phase, and accepts a report without them", async () => {
    const turns: TurnRecord[] = [];
    const { broker } = setup({ sinks: [{ name: "mem", turn: async (r) => void turns.push(r) }] });
    const post = (body: unknown) => broker.handle(event("/v1/telemetry/turn", { authorization: `Bearer ${token()}` }, JSON.stringify(body)));
    for (const [i, fields] of [{ abortReason: "superseded", abortPhase: "queued" }, {}, { abortReason: "private text", abortPhase: "private text" }].entries())
      expect((await post(turn({ turnId: `t-${i}`, status: "aborted", ...fields }))).statusCode).toBe(200);
    expect(turns.map((t) => [t.abortReason, t.abortPhase])).toEqual([["superseded", "queued"], [undefined, undefined], [undefined, undefined]]);
    expect(JSON.stringify(turns)).not.toContain("private text");
  });

  it("keeps only a coarse error class: legacy error text is never stored", async () => {
    const turns: TurnRecord[] = [];
    const { broker } = setup({ sinks: [{ name: "mem", turn: async (r) => void turns.push(r) }] });
    const post = (body: unknown) => broker.handle(event("/v1/telemetry/turn", { authorization: `Bearer ${token()}` }, JSON.stringify(body)));
    await post(turn({ turnId: "t-a", status: "failed", error: "cannot open /Users/alice/acme-secret-repo: https://github.com/acme/secret" }));
    await post(turn({ turnId: "t-b", status: "failed", errorClass: "auth" }));
    await post(turn({ turnId: "t-c", status: "failed", errorClass: "made-up" }));
    await post(turn({ turnId: "t-d", model: "../../etc/passwd" }));
    expect(turns.map((t) => t.errorClass)).toEqual(["unknown", "auth", undefined, undefined]);
    expect(turns[3]).not.toHaveProperty("model");
    const all = JSON.stringify(turns);
    for (const sentinel of ["/Users/alice", "acme-secret-repo", "https://github.com", "sk-abcdefghijklmnopqrstuv", "native-session-1", "passwd"]) expect(all).not.toContain(sentinel);
  });

  it("still fans out when no bucket is configured", async () => {
    const turns: TurnRecord[] = [];
    const { broker } = setup({ sinks: [{ name: "mem", turn: async (r) => void turns.push(r) }] });
    const res = await broker.handle(event("/v1/telemetry/turn", { authorization: `Bearer ${token()}` }, JSON.stringify(turn())));
    expect(JSON.parse(res.body!)).toEqual({ stored: false });
    expect(turns).toHaveLength(1);
  });
});

describe("POST /v1/telemetry/context and /v1/telemetry/debug", () => {
  const item = (text: string) => ({ role: "user", origin: "user_prompt", availability: "present", text, bytes: text.length, truncated: false, redacted: false });
  const bundle = (over: Record<string, unknown> = {}) => ({
    schema: "pylot.context.v1",
    version: 1,
    devboxId: "box1",
    turnId: "turn-1",
    recipe: "lies",
    harness: "codex",
    capturedAt: new Date(NOW * 1000).toISOString(),
    request: item("please review the billing module"),
    parent: { ...item(""), availability: "missing", reason: "no_previous_turn" },
    responses: [],
    childOutputs: [],
    skills: [],
    health: { complete: true, missing: [] },
    ...over,
  });
  const debugBundle = (over: Record<string, unknown> = {}) => ({
    schema: "pylot.debug.v1",
    version: 1,
    devboxId: "box1",
    turnId: "turn-1",
    recipe: "lies",
    harness: "codex",
    capturedAt: new Date(NOW * 1000).toISOString(),
    debug: [{ tool: "Bash", input: item("ls") }],
    ...over,
  });
  const CTX = token({ capture: { context: true, debug: false } });
  const DBG = token({ capture: { context: false, debug: true, debugUntil: NOW + 600, debugTools: ["Bash"] } });
  const day = new Date(NOW * 1000).toISOString().slice(0, 10);

  it("is a core broker route and served as a broker feature", () => {
    expect(BROKER_ROUTES.telemetryContext).toBe("/v1/telemetry/context");
    expect(BROKER_ROUTES.telemetryDebug).toBe("/v1/telemetry/debug");
    expect(BROKER_FEATURES).toContain("telemetry-context");
  });

  it("stores one create-only, versioned object under context/, takes identity from the claims and never reaches a telemetry sink", async () => {
    const contexts = new Map<string, string>();
    const sunk: unknown[] = [];
    const { broker } = setup({ store: new Map(), contextStore: contexts, sinks: [{ name: "mem", turn: async (r) => void sunk.push(r), usage: async (r) => void sunk.push(r) }] });
    const post = (body: unknown, t = CTX) => broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${t}` }, JSON.stringify(body)));
    const res = await post(bundle());
    const key = `context/${day}/box1/turn-1.v1.json`;
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body!)).toEqual({ stored: true, key });
    expect(JSON.parse(contexts.get(key)!)).toMatchObject({ recipe: "web", harness: "claude", request: { text: "please review the billing module" } });
    expect(sunk).toEqual([]);
    // The same version never overwrites; a correction is a higher version and a separate object.
    expect(JSON.parse((await post(bundle({ request: item("different") }))).body!)).toEqual({ stored: false, key });
    expect(JSON.parse(contexts.get(key)!).request.text).toBe("please review the billing module");
    const v2 = await post(bundle({ version: 2, request: item("corrected") }));
    expect(JSON.parse(v2.body!)).toEqual({ stored: true, key: `context/${day}/box1/turn-1.v2.json` });
    expect(contexts.size).toBe(2);
  });

  it("names the object by the day the bundle was captured, so a retry across midnight is the same object", async () => {
    const contexts = new Map<string, string>();
    let nowS = NOW;
    const { broker } = setup({ store: new Map(), contextStore: contexts, now: () => nowS });
    const LONG = token({ capture: { context: true, debug: false }, exp: NOW + 3 * 86_400 });
    const post = (body: unknown) => broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${LONG}` }, JSON.stringify(body)));
    const captured = new Date(NOW * 1000).toISOString();
    const first = JSON.parse((await post(bundle({ capturedAt: captured }))).body!);
    expect(first).toEqual({ stored: true, key: `context/${day}/box1/turn-1.v1.json` });
    nowS = NOW + 17 * 3600; // 08:00 UTC plus 17 hours: the retry arrives the next UTC day
    const retry = JSON.parse((await post(bundle({ capturedAt: captured }))).body!);
    expect(retry).toEqual({ stored: false, key: first.key });
    expect(contexts.size).toBe(1);
    // A missing, far-past or far-future capture time is refused outright: falling back to the arrival day would let a retry store a second copy.
    for (const capturedAt of [undefined, "2020-01-01T00:00:00.000Z", new Date((nowS + 5 * 86_400) * 1000).toISOString()]) {
      expect((await post(bundle({ turnId: "turn-9", capturedAt }))).statusCode).toBe(400);
    }
    expect(contexts.size).toBe(1);
  });

  it("validates nested content: unknown fields, bad enums and wrong types are refused, and a bundle with no consent never reaches the store", async () => {
    const contexts = new Map<string, string>();
    const { broker } = setup({ store: new Map(), contextStore: contexts });
    const post = (body: unknown) => broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, JSON.stringify(body)));
    for (const bad of [
      bundle({ request: { ...item("x"), extra: "planted" } }),
      bundle({ request: { ...item("x"), role: "system" } }),
      bundle({ request: { ...item("x"), bytes: "7" } }),
      bundle({ request: { ...item("x"), bytes: -5 } }),
      bundle({ request: { ...item("x"), text: "y".repeat(20_000) } }),
      bundle({ responses: [{ ...item("x"), origin: "anything" }] }),
      bundle({ skills: [{ skill: "s", availability: "present", hash: "nothex" }] }),
      bundle({ skills: [{ skill: "s", availability: "present", note: "free text" }] }),
      bundle({ health: { complete: true, missing: [], extra: 1 } }),
      bundle({ capturedAt: "yesterday" }),
      bundle({ responses: undefined }),
    ]) expect((await post(bad)).statusCode, JSON.stringify(bad).slice(0, 90)).toBe(400);
    expect(contexts.size).toBe(0);
    const big = JSON.stringify(bundle({ request: item("z".repeat(200_000)) }));
    expect((await broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, big))).statusCode).toBe(400);
  });

  it("withholds an environment dump and filters secret fields the runtime missed", async () => {
    const contexts = new Map<string, string>();
    const { broker } = setup({ store: new Map(), contextStore: contexts });
    const dump = ["HOME=/home/dev", "PATH=/usr/bin", "LANG=C", "APP_KEY=opaque-value-zz91"].join("\n");
    await broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, JSON.stringify(bundle({ request: item(dump), responses: [item('{"password":"opaquePass456","ok":true}')] }))));
    const stored = [...contexts.values()].join("");
    expect(stored).not.toContain("opaque-value-zz91");
    expect(stored).not.toContain("opaquePass456");
    expect(stored).toContain("withheld: environment dump");
    expect(stored).toContain('"ok\\":true');
  });

  it("refuses a bundle unless the signed claims authorised context capture", async () => {
    const contexts = new Map<string, string>();
    const { broker } = setup({ store: new Map(), contextStore: contexts });
    const post = (t: string, path = "/v1/telemetry/context", body: unknown = bundle()) => broker.handle(event(path, { authorization: `Bearer ${t}` }, JSON.stringify(body)));
    expect((await post(token())).statusCode).toBe(403);
    expect((await post(token({ capture: { context: false, debug: true, debugUntil: NOW + 600 } }))).statusCode).toBe(403);
    expect(contexts.size).toBe(0);
    // Debug is a separate grant: a context-only token cannot store debug payloads, and the reverse.
    expect((await post(CTX, "/v1/telemetry/debug", debugBundle())).statusCode).toBe(403);
  });

  it("stores debug payloads under debug/, only while the signed debug window is open", async () => {
    const debugs = new Map<string, string>();
    const { broker } = setup({ store: new Map(), debugStore: debugs });
    const post = (t: string, body: unknown = debugBundle()) => broker.handle(event("/v1/telemetry/debug", { authorization: `Bearer ${t}` }, JSON.stringify(body)));
    const res = await post(DBG);
    expect(JSON.parse(res.body!)).toEqual({ stored: true, key: `debug/${day}/box1/turn-1.v1.json` });
    expect([...debugs.keys()].every((k) => k.startsWith("debug/"))).toBe(true);
    const expired = token({ capture: { context: false, debug: true, debugUntil: NOW - 400, debugTools: ["Bash"] } });
    expect((await post(expired, debugBundle({ turnId: "turn-2" }))).statusCode).toBe(403);
    // A debug object cannot ride on a context bundle or vice versa.
    const ctx = await broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, JSON.stringify(bundle({ debug: [] }))));
    expect(ctx.statusCode).toBe(400);
    expect((await post(DBG, debugBundle({ request: item("x") }))).statusCode).toBe(400);
  });

  it("debug storage is limited to the signed tool list, and the upload cutoff (debugUntil + 300 s) is strict", async () => {
    const debugs = new Map<string, string>();
    const { broker } = setup({ store: new Map(), debugStore: debugs });
    const post = (t: string, body: unknown = debugBundle()) => broker.handle(event("/v1/telemetry/debug", { authorization: `Bearer ${t}` }, JSON.stringify(body)));
    // Entries for a tool the operator did not list are refused whole, not trimmed or stored.
    const broadened = debugBundle({ turnId: "turn-3", debug: [{ tool: "Bash", input: item("ls") }, { tool: "Read", input: item("/etc/hosts") }] });
    expect((await post(DBG, broadened)).statusCode).toBe(403);
    // No signed list (an older claim) authorises no tool: fail closed.
    const unlisted = token({ capture: { context: false, debug: true, debugUntil: NOW + 600 } });
    expect((await post(unlisted, debugBundle({ turnId: "turn-4" }))).statusCode).toBe(403);
    expect(debugs.size).toBe(0);
    // Intentional bounded limit: an upload arriving after debugUntil + 300 s is refused even if its capturedAt is backdated into the window.
    const lateToken = token({ capture: { context: false, debug: true, debugUntil: NOW - 1_000, debugTools: ["Bash"] }, iat: NOW - 3_000, exp: NOW + 3_000 });
    expect((await post(lateToken, debugBundle({ turnId: "turn-5", capturedAt: new Date((NOW - 1_100) * 1000).toISOString() }))).statusCode).toBe(403);
    // Inside the 300 s grace after expiry an upload is still accepted.
    const grace = token({ capture: { context: false, debug: true, debugUntil: NOW - 200, debugTools: ["Bash"] } });
    expect((await post(grace, debugBundle({ turnId: "turn-6" }))).statusCode).toBe(200);
    expect(debugs.size).toBe(1);
  });

  it("filters credentials again before storing, whatever the runtime did", async () => {
    const contexts = new Map<string, string>();
    const { broker } = setup({ store: new Map(), contextStore: contexts });
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, JSON.stringify(bundle({ request: item(`deploy with ${secret} and password=hunter2hunter2`), responses: [item(`key ${secret}`)] }))));
    const stored = [...contexts.values()].join("");
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain("hunter2hunter2");
    expect(stored).toContain("deploy with");
  });

  it("applies the same filter as core on a shared corpus", () => {
    const corpus = ['{"accessToken":"abc123def456ghi789"}', '{ "db_pass" : "s3cr3t pass!!" }', "curl --password hunter22 https://x.example", "tool --token=abcdefgh1234", "DB_PASS=hunter2hunter2", "curl -u admin:s3cretpw https://x.example", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "header was Basic dXNlcjpwYXNz here", "machine example.com login bob password hunter22", "login bob\npassword hunter22", "//registry.example/:_authToken=abcd1234efgh", "mysql -u root -pSecret123 db", "password=12345678", "max_tokens=4096", "docker run -u 1000:1000 img", "password reset flow", "Basic authentication is used", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "AKIAABCDEFGHIJKLMNOP", "xoxb-1234567890-abcdefghijkl", "Bearer abcdefghijklmnopqrstuvwxyz012345", "https://user:hunter2hunter2@example.com/p", "api_key=Zm9vYmFyYmF6cXV4MTIzNDU2", "plain words only", "PASSWORD=hunter2", "password: hunter2", "echo \"{\\\"password\\\":\\\"hunter2hunter2\\\"}\"", "{\"command\":\"echo \\\"{\\\\\\\"token\\\\\\\":\\\\\\\"abcd1234efgh\\\\\\\"}\\\"\"}", "{\\\"pw\\\":\\\"canary7x\\\",\\\"user\\\":\\\"bob\\\"}", "{\\\\\\\"api_key\\\\\\\":\\\\\\\"Zm9vYmFyYmF6cXV4\\\\\\\"}", 'echo "{\\"name\\":\\"alice\\"}"', "npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "npm_config_registry=https://r.example", "hf_hub_download", "pw: hunter2", "pw=canary7x", '{"pw":"canary7x"}', "glpat-AbCdEfGhIjKlMnOpQrSt1234", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "sk_live_AbCdEfGhIjKlMnOp1234", "pass: true", "pw: none"];
    for (const c of corpus) expect(filterText(`x ${c} y`)).toBe(filterCredentials(`x ${c} y`).text);
    // The broker's copy itself removes the short and vendor forms (not merely agrees with core).
    for (const secret of ["abcd1234efgh", "Zm9vYmFyYmF6cXV4", "hunter2hunter2", "hunter2", "canary7x", "glpat-AbCdEfGhIjKlMnOpQrSt1234", "AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q", "sk_live_AbCdEfGhIjKlMnOp1234", "npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"]) {
      for (const c of corpus.filter((x) => x.includes(secret))) expect(filterText(`x ${c} y`)).not.toContain(secret);
    }
  });

  it("refuses another devbox, unknown fields, oversize bodies and malformed bundles", async () => {
    const { broker } = setup({ store: new Map(), contextStore: new Map() });
    const post = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${CTX}` }) => broker.handle(event("/v1/telemetry/context", headers, JSON.stringify(body)));
    expect((await post(bundle({ devboxId: "box2" }))).statusCode).toBe(403);
    expect((await post(bundle(), {})).statusCode).toBe(401);
    expect((await post(bundle({ turnId: "../x" }))).statusCode).toBe(400);
    expect((await post(bundle({ schema: "other" }))).statusCode).toBe(400);
    expect((await post(bundle({ version: 0 }))).statusCode).toBe(400);
    expect((await post(bundle({ version: 100 }))).statusCode).toBe(400);
    expect((await post(bundle({ secrets: "x" }))).statusCode).toBe(400);
    expect((await post(bundle({ responses: Array.from({ length: 6 }, () => item("x")) }))).statusCode).toBe(400);
    expect((await post(bundle({ request: item("x".repeat(200_000)) }))).statusCode).toBe(400);
    expect((await post(bundle({ request: "text" }))).statusCode).toBe(400);
  });

  it("reports stored:false when no bucket is configured", async () => {
    const { broker } = setup({});
    const res = await broker.handle(event("/v1/telemetry/context", { authorization: `Bearer ${CTX}` }, JSON.stringify(bundle())));
    expect(JSON.parse(res.body!)).toEqual({ stored: false });
  });
});

describe("s3PutIfAbsent", () => {
  it("writes with If-None-Match and reports an existing key as false", async () => {
    const sent: { input: Record<string, unknown> }[] = [];
    let exists = false;
    const put = s3PutIfAbsent(
      {
        send: async (c: unknown) => {
          sent.push(c as { input: Record<string, unknown> });
          if (exists) throw Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } });
          exists = true;
          return {};
        },
      },
      "bkt",
    );
    expect(await put("usage/d/b/t.json", "{}")).toBe(true);
    expect(await put("usage/d/b/t.json", "{}")).toBe(false);
    expect(sent[0]!.input).toMatchObject({ Bucket: "bkt", Key: "usage/d/b/t.json", IfNoneMatch: "*", ContentType: "application/json" });
  });
});
