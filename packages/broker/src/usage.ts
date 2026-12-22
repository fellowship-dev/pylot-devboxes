import type { LlmProvider } from "./proxy.js";

/**
 * Usage metering for the LLM proxy (docs/adr/0008-telemetry.md). The proxy
 * streams upstream bytes to the client unchanged and hands the same chunks to
 * a meter afterwards. The meter extracts token usage and the model:
 *
 *   Anthropic Messages   SSE `message_start` (message.usage) then `message_delta` (usage, cumulative);
 *                        non-stream JSON `usage`
 *   OpenAI Responses     SSE `response.completed|incomplete|failed` (response.usage);
 *   (and ChatGPT Codex)  non-stream JSON `usage`
 *   Chat Completions     `usage` with prompt_tokens/completion_tokens (stream or not)
 *
 * A meter never throws and never holds more than MAX_LINE_CHARS of a pending
 * SSE line or MAX_JSON_BYTES of a JSON body; past that it gives up silently.
 */

export interface ParsedUsage {
  model?: string;
  /** Uncached input tokens. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface UsageMeter {
  push(chunk: Uint8Array): void;
  finish(): ParsedUsage;
}

export const MAX_LINE_CHARS = 1 << 20;
export const MAX_JSON_BYTES = 4 << 20;

/** Only generation endpoints are metered; model lists, token counting and the like are not. */
export function isMeteredRoute(provider: LlmProvider, upstreamPath: string): boolean {
  const p = upstreamPath.replace(/\/+$/, "");
  return provider === "anthropic" ? /\/v1\/messages$/.test(p) : /\/(responses|chat\/completions)$/.test(p);
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

function set(out: ParsedUsage, key: keyof Omit<ParsedUsage, "model">, v: number | undefined): void {
  if (v !== undefined) out[key] = v;
}

/** Anthropic usage: input_tokens is already uncached; cache reads and writes are separate. Later values win (message_delta is cumulative). */
function anthropicUsage(out: ParsedUsage, u: Json | undefined): void {
  if (!u) return;
  set(out, "inputTokens", num(u.input_tokens));
  set(out, "outputTokens", num(u.output_tokens));
  set(out, "cacheReadTokens", num(u.cache_read_input_tokens));
  set(out, "cacheWriteTokens", num(u.cache_creation_input_tokens));
}

/** OpenAI usage: input totals include cached tokens, reported apart in *_details.cached_tokens. */
function openaiUsage(out: ParsedUsage, u: Json | undefined): void {
  if (!u) return;
  const responses = num(u.input_tokens) !== undefined;
  const input = responses ? num(u.input_tokens) : num(u.prompt_tokens);
  const cached = num(obj(responses ? u.input_tokens_details : u.prompt_tokens_details)?.cached_tokens);
  set(out, "inputTokens", input === undefined ? undefined : Math.max(0, input - (cached ?? 0)));
  set(out, "cacheReadTokens", cached);
  set(out, "outputTokens", responses ? num(u.output_tokens) : num(u.completion_tokens));
}

function anthropicEvent(out: ParsedUsage, e: Json): void {
  if (e.type === "message_start") {
    const m = obj(e.message);
    out.model = str(m?.model) ?? out.model;
    anthropicUsage(out, obj(m?.usage));
  } else if (e.type === "message_delta") {
    anthropicUsage(out, obj(e.usage));
  } else if (e.type === "message" || (e.type === undefined && obj(e.usage))) {
    out.model = str(e.model) ?? out.model;
    anthropicUsage(out, obj(e.usage));
  }
}

function openaiEvent(out: ParsedUsage, e: Json): void {
  // Responses stream events wrap the response; a non-stream body is the response itself.
  const r = obj(e.response) ?? e;
  out.model = str(r.model) ?? out.model;
  openaiUsage(out, obj(r.usage));
}

export function createUsageMeter(provider: LlmProvider, contentType: string | null | undefined): UsageMeter {
  const out: ParsedUsage = {};
  const handle = (e: Json) => (provider === "anthropic" ? anthropicEvent(out, e) : openaiEvent(out, e));
  const parse = (text: string) => {
    try {
      const v = obj(JSON.parse(text));
      if (v) handle(v);
    } catch {
      // Not JSON, or not ours: metering is best effort.
    }
  };

  if (/text\/event-stream/i.test(contentType ?? "")) {
    const decoder = new TextDecoder();
    let pending = "";
    let overflow = false;
    const line = (raw: string) => {
      const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      // Only events that can carry usage are parsed; text deltas are skipped cheaply.
      if (l.startsWith("data:") && l.includes('"usage"')) parse(l.slice(5).trimStart());
    };
    return {
      push(chunk) {
        try {
          const text = decoder.decode(chunk, { stream: true });
          let start = 0;
          for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
            if (!overflow) line(pending + text.slice(start, nl));
            pending = "";
            overflow = false;
            start = nl + 1;
          }
          if (!overflow) {
            pending += text.slice(start);
            if (pending.length > MAX_LINE_CHARS) {
              pending = "";
              overflow = true;
            }
          }
        } catch {
          // never let metering break the stream
        }
      },
      finish() {
        try {
          if (!overflow && pending) line(pending + decoder.decode());
        } catch {
          // ignore
        }
        return out;
      },
    };
  }

  if (/json/i.test(contentType ?? "")) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let overflow = false;
    return {
      push(chunk) {
        if (overflow) return;
        size += chunk.byteLength;
        if (size > MAX_JSON_BYTES) {
          overflow = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      },
      finish() {
        if (!overflow && chunks.length) parse(Buffer.concat(chunks).toString("utf8"));
        return out;
      },
    };
  }

  return { push() {}, finish: () => out };
}

/** The request's model, from the start of its JSON body (clients put it first); a fallback when the response names none. */
export function requestModel(body: Uint8Array | undefined): string | undefined {
  if (!body) return undefined;
  const head = Buffer.from(body.buffer, body.byteOffset, Math.min(body.byteLength, 4096)).toString("utf8");
  return /"model"\s*:\s*"([^"\\]{1,200})"/.exec(head)?.[1];
}

/** USD per million tokens. Missing cache prices fall back to the input price. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}
export type PriceTable = Record<string, ModelPrice>;

/** Exact model match, else the longest key that prefixes the model ("claude-sonnet-4-5" matches dated ids). */
export function priceFor(model: string | undefined, prices: PriceTable | undefined): ModelPrice | undefined {
  if (!model || !prices) return undefined;
  if (prices[model]) return prices[model];
  let best: string | undefined;
  for (const k of Object.keys(prices)) if (model.startsWith(k) && (!best || k.length > best.length)) best = k;
  return best ? prices[best] : undefined;
}

export function costUsd(u: ParsedUsage, prices: PriceTable | undefined): number | undefined {
  const p = priceFor(u.model, prices);
  if (!p) return undefined;
  if (u.inputTokens === undefined && u.outputTokens === undefined && u.cacheReadTokens === undefined && u.cacheWriteTokens === undefined) return undefined;
  const usd =
    ((u.inputTokens ?? 0) * p.input +
      (u.outputTokens ?? 0) * p.output +
      (u.cacheReadTokens ?? 0) * (p.cacheRead ?? p.input) +
      (u.cacheWriteTokens ?? 0) * (p.cacheWrite ?? p.input)) /
    1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

/** TELEMETRY_PRICES: JSON `{"<model or prefix>": {"input": 3, "output": 15, "cacheRead"?: 0.3, "cacheWrite"?: 3.75}}`. Invalid entries are dropped. */
export function parsePrices(raw: string | undefined): PriceTable | undefined {
  if (!raw || raw.trim() === "") return undefined;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const table: PriceTable = {};
  for (const [model, p] of Object.entries(obj(v) ?? {})) {
    const e = obj(p);
    const input = num(e?.input);
    const output = num(e?.output);
    if (input === undefined || output === undefined) continue;
    table[model] = { input, output, ...(num(e?.cacheRead) !== undefined ? { cacheRead: num(e?.cacheRead)! } : {}), ...(num(e?.cacheWrite) !== undefined ? { cacheWrite: num(e?.cacheWrite)! } : {}) };
  }
  return Object.keys(table).length ? table : undefined;
}
