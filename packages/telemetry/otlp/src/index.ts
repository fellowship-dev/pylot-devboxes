import { createHash, randomBytes } from "node:crypto";
import type { TelemetrySink, TelemetrySinkContext, TelemetrySinkFactory, TurnRecord, UsageRecord } from "@pylot-devboxes/core";

/**
 * OTLP/HTTP JSON trace exporter, written against fetch with no OpenTelemetry
 * SDK. Every UsageRecord becomes one CLIENT span ("chat {model}") and every
 * TurnRecord one INTERNAL span ("invoke_agent {harness}"), both with OTel
 * GenAI semantic-convention attributes, so any OTLP backend (Langfuse,
 * LangSmith, Honeycomb, an OTel Collector, …) can ingest them.
 *
 * Settings, merged with the secret winning:
 *   config (broker env TELEMETRY_OTLP_*): endpoint, headers, serviceName, timeoutMs
 *   secret `<ns>/telemetry/otlp`:          {"endpoint": "...", "headers": {"Authorization": "..."}}
 */

const SCOPE = { name: "pylot-devboxes", version: "0.1.0" };
const SETTINGS_TTL_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 3_000;

/** OTLP SpanKind values. */
export const SPAN_KIND = { internal: 1, client: 3 } as const;
/** OTLP StatusCode values. */
export const STATUS_CODE = { unset: 0, ok: 1, error: 2 } as const;

export interface OtlpAttribute {
  key: string;
  value: { stringValue: string } | { intValue: number } | { doubleValue: number } | { boolValue: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export interface OtlpSettings {
  endpoint: string;
  headers: Record<string, string>;
  serviceName: string;
  timeoutMs: number;
}

function hex(input: string, chars: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, chars);
}

/** Deterministic 16-byte trace id for a turn: every span of the turn shares it. */
export function traceIdFor(devboxId: string, turnId: string): string {
  return hex(`trace:${devboxId}:${turnId}`, 32);
}

/** Deterministic 8-byte span id of the turn's invoke_agent span, so usage spans can name it as parent. */
export function turnSpanIdFor(devboxId: string, turnId: string): string {
  return hex(`span:${devboxId}:${turnId}`, 16);
}

function nanos(ms: number): string {
  return (BigInt(Math.round(ms)) * 1_000_000n).toString();
}

function attrs(entries: Record<string, string | number | boolean | undefined>): OtlpAttribute[] {
  const out: OtlpAttribute[] = [];
  for (const [key, v] of Object.entries(entries)) {
    if (v === undefined || (typeof v === "number" && !Number.isFinite(v))) continue;
    if (typeof v === "string") out.push({ key, value: { stringValue: v } });
    else if (typeof v === "boolean") out.push({ key, value: { boolValue: v } });
    else if (Number.isInteger(v)) out.push({ key, value: { intValue: v } });
    else out.push({ key, value: { doubleValue: v } });
  }
  return out;
}

/** GenAI semconv input tokens include cached ones; ours are uncached, so add the cache fields back. */
function totalInput(r: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): number | undefined {
  if (r.inputTokens === undefined && r.cacheReadTokens === undefined && r.cacheWriteTokens === undefined) return undefined;
  return (r.inputTokens ?? 0) + (r.cacheReadTokens ?? 0) + (r.cacheWriteTokens ?? 0);
}

function usageAttributes(r: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }) {
  return {
    "gen_ai.usage.input_tokens": totalInput(r),
    "gen_ai.usage.output_tokens": r.outputTokens,
    "gen_ai.usage.cache_read.input_tokens": r.cacheReadTokens,
    "gen_ai.usage.cache_creation.input_tokens": r.cacheWriteTokens,
  };
}

/** One CLIENT span per proxied model call. */
export function usageSpan(r: UsageRecord, random: (bytes: number) => string = (n) => randomBytes(n).toString("hex")): OtlpSpan {
  const start = Date.parse(r.ts);
  const failed = r.status === 0 || r.status >= 400;
  return {
    traceId: r.turnId ? traceIdFor(r.devboxId, r.turnId) : random(16),
    spanId: random(8),
    ...(r.turnId ? { parentSpanId: turnSpanIdFor(r.devboxId, r.turnId) } : {}),
    name: `chat ${r.model ?? "unknown"}`,
    kind: SPAN_KIND.client,
    startTimeUnixNano: nanos(start),
    endTimeUnixNano: nanos(start + r.durationMs),
    attributes: attrs({
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": r.provider === "anthropic" ? "anthropic" : "openai",
      "gen_ai.request.model": r.model,
      ...usageAttributes(r),
      "gen_ai.conversation.id": r.devboxId,
      "pylot_devboxes.devbox_id": r.devboxId,
      "pylot_devboxes.recipe": r.recipe,
      "pylot_devboxes.harness": r.harness,
      "pylot_devboxes.provider_route": r.provider,
      "pylot_devboxes.route": r.route,
      "pylot_devboxes.status": r.status,
      "pylot_devboxes.turn_id": r.turnId,
      "pylot_devboxes.cost_usd": r.costUsd,
    }),
    status: failed ? { code: STATUS_CODE.error, message: r.status === 0 ? "stream failed" : `HTTP ${r.status}` } : { code: STATUS_CODE.unset },
  };
}

/** One INTERNAL span per turn; usage spans that know the turn id hang under it. */
export function turnSpan(r: TurnRecord): OtlpSpan {
  return {
    traceId: traceIdFor(r.devboxId, r.turnId),
    spanId: turnSpanIdFor(r.devboxId, r.turnId),
    name: `invoke_agent ${r.harness}`,
    kind: SPAN_KIND.internal,
    startTimeUnixNano: nanos(Date.parse(r.startedAt)),
    endTimeUnixNano: nanos(Date.parse(r.finishedAt)),
    attributes: attrs({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": r.harness,
      "gen_ai.request.model": r.model,
      ...usageAttributes(r),
      "gen_ai.conversation.id": r.devboxId,
      "pylot_devboxes.devbox_id": r.devboxId,
      "pylot_devboxes.recipe": r.recipe,
      "pylot_devboxes.harness": r.harness,
      "pylot_devboxes.turn_id": r.turnId,
      "pylot_devboxes.status": r.status,
      "pylot_devboxes.cost_usd": r.costUsd,
      "pylot_devboxes.error_class": r.errorClass,
    }),
    status:
      r.status === "done" ? { code: STATUS_CODE.ok } : { code: STATUS_CODE.error, message: r.errorClass ?? r.status },
  };
}

/** An ExportTraceServiceRequest in OTLP/JSON encoding (ids hex, int64 times as strings). */
export function otlpPayload(spans: OtlpSpan[], serviceName = "pylot-devboxes"): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: attrs({ "service.name": serviceName }) },
        scopeSpans: [{ scope: SCOPE, spans }],
      },
    ],
  };
}

/** `{"k":"v"}` JSON, or the OTEL_EXPORTER_OTLP_HEADERS form `k=v,k2=v2` (values URL-encoded). */
export function parseHeaders(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim() === "") return {};
  const t = raw.trim();
  if (t.startsWith("{")) {
    const v = JSON.parse(t) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string>;
  }
  const out: Record<string, string> = {};
  for (const part of t.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    out[decodeURIComponent(part.slice(0, i).trim())] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function resolveSettings(config: Record<string, string>, secret: Record<string, unknown> | undefined): OtlpSettings {
  const secretHeaders = secret?.headers && typeof secret.headers === "object" && !Array.isArray(secret.headers) ? (secret.headers as Record<string, unknown>) : {};
  const endpoint = typeof secret?.endpoint === "string" && secret.endpoint ? secret.endpoint : config.endpoint;
  if (!endpoint) throw new Error("otlp: no endpoint configured (secret <ns>/telemetry/otlp or TELEMETRY_OTLP_ENDPOINT)");
  const timeout = Number(config.timeoutMs);
  return {
    endpoint,
    headers: {
      ...parseHeaders(config.headers),
      ...(Object.fromEntries(Object.entries(secretHeaders).filter(([, v]) => typeof v === "string")) as Record<string, string>),
    },
    serviceName: config.serviceName || "pylot-devboxes",
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

export function createOtlpSink(config: Record<string, string>, ctx: TelemetrySinkContext = {}, clock: () => number = Date.now): TelemetrySink {
  const fetchImpl = ctx.fetch ?? fetch;
  let cached: { at: number; settings: Promise<OtlpSettings> } | undefined;

  function settings(): Promise<OtlpSettings> {
    const now = clock();
    if (cached && now - cached.at < SETTINGS_TTL_MS) return cached.settings;
    const p = (async () => resolveSettings(config, ctx.secret ? await ctx.secret() : undefined))();
    cached = { at: now, settings: p };
    p.catch(() => (cached = undefined));
    return p;
  }

  async function send(build: (s: OtlpSettings) => OtlpSpan): Promise<void> {
    const s = await settings();
    const res = await fetchImpl(s.endpoint, {
      method: "POST",
      headers: { ...s.headers, "content-type": "application/json" },
      body: JSON.stringify(otlpPayload([build(s)], s.serviceName)),
      signal: AbortSignal.timeout(s.timeoutMs),
    });
    // Drain so the connection can be reused; the body is never surfaced (it may echo headers).
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) throw new Error(`otlp export to ${new URL(s.endpoint).host} returned HTTP ${res.status}`);
  }

  return {
    name: "otlp",
    usage: (r) => send(() => usageSpan(r)),
    turn: (r) => send(() => turnSpan(r)),
  };
}

export const createSink: TelemetrySinkFactory = (config, ctx) => createOtlpSink(config, ctx);
