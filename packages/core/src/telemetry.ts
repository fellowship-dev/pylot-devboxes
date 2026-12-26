/**
 * Telemetry contract (docs/adr/0008-telemetry.md). The broker meters every
 * proxied model call (UsageRecord) and receives one TurnRecord per finished
 * turn from the runtime. Both fan out to sinks: plugins under
 * packages/telemetry/*, selected by the broker's TELEMETRY_SINKS. There is no
 * database: turn records also land as immutable JSON objects in the bucket.
 *
 * Both records are cost accounting and stay content-free: token counts,
 * timing, status, model and the operator's own devbox/recipe names. They never
 * carry prompt or response text, paths, repository or branch names, URLs,
 * native session ids or raw error messages. Content-bearing diagnostics, if
 * any, belong in the opt-in agent traces (trace.ts), which are themselves
 * metadata-only.
 */

/** Which LLM proxy route a call went through. */
export type TelemetryProvider = "anthropic" | "openai" | "chatgpt";

/** One proxied model call, metered by the broker from the upstream response. */
export interface UsageRecord {
  /** ISO time the request reached the broker. */
  ts: string;
  devboxId: string;
  recipe: string;
  harness: string;
  provider: TelemetryProvider;
  /** From the upstream response, else the request body. */
  model?: string;
  /** Upstream path, e.g. "/v1/messages" or "/responses". */
  route: string;
  /** Upstream HTTP status (0 when the stream broke before a status was known). */
  status: number;
  durationMs: number;
  /** Set only when the client sent `x-devbox-turn-id`; lets sinks group calls under their turn. */
  turnId?: string;
  /** Uncached input tokens. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Only when upstream reports it or the broker's price table has the model. */
  costUsd?: number;
}

export type TurnRecordStatus = "done" | "failed" | "aborted";

/** One finished turn, built by the runtime from the harness's events. */
export interface TurnRecord {
  /** Present only after runtime session counter normalization. */
  usageBasis?: "delta-v1";
  devboxId: string;
  turnId: string;
  recipe: string;
  harness: string;
  model?: string;
  status: TurnRecordStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** Uncached input tokens, summed over the turn's usage events. */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** This turn's cost as reported by the harness (Claude Code reports it; Codex does not). */
  costUsd?: number;
  /** Coarse class of a failed or aborted turn; never the error text. */
  errorClass?: TurnErrorClass;
  /** Set on an aborted turn; absent when its runtime is older than these two fields. */
  abortReason?: TurnAbortReason;
  abortPhase?: AbortPhase;
}

/** Why a caller stops a turn: this fixed set only, never free text, because the reason leaves the devbox. */
export const ABORT_REASONS = ["caller_cancel", "superseded", "client_timeout", "operator_stop", "other"] as const;
export type AbortReason = (typeof ABORT_REASONS)[number];
/** What an aborted turn records: the caller's reason, or `unspecified` when none was given. */
export const TURN_ABORT_REASONS = [...ABORT_REASONS, "unspecified"] as const;
export type TurnAbortReason = (typeof TURN_ABORT_REASONS)[number];
/** Whether the turn was still waiting or had started when it was aborted. */
export const ABORT_PHASES = ["queued", "running"] as const;
export type AbortPhase = (typeof ABORT_PHASES)[number];

/** The value as a caller's reason; throws, without repeating the value, when it is not one. */
export function checkAbortReason(value: unknown): AbortReason {
  const reason = ABORT_REASONS.find((r) => r === value);
  if (!reason) throw new Error(`reason must be one of ${ABORT_REASONS.join(", ")}`);
  return reason;
}

/** Coarse, content-free classes of turn failure. */
export const TURN_ERROR_CLASSES = ["aborted", "auth", "rate_limit", "timeout", "network", "model", "harness_exit", "harness_protocol", "unknown"] as const;
export type TurnErrorClass = (typeof TURN_ERROR_CLASSES)[number];

/**
 * Maps a finished turn's status and error text to a coarse class. Only the
 * class leaves the devbox; the text never does.
 */
export function classifyTurnError(status: string, error: string | undefined): TurnErrorClass | undefined {
  if (status === "done") return undefined;
  if (status === "aborted") return "aborted";
  const e = error ?? "";
  if (/\b(401|403)\b|unauthori[sz]ed|forbidden|not logged in|log ?in required|please (run )?\S*\s?login|authentication (failed|required|error)|failed to authenticate|invalid (api[ _-]?key|token|credentials?|grant)|(token|credentials?|session) (has )?(expired|revoked|invalid)/i.test(e)) return "auth";
  if (/\b429\b|rate.?limit|overloaded|quota|\b529\b/i.test(e)) return "rate_limit";
  if (/timed? ?out|timeout|deadline/i.test(e)) return "timeout";
  if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network/i.test(e)) return "network";
  // The requested model does not exist or the account may not use it (a bad --model or recipe model).
  // Bounded shapes only: "model" directly before the verdict, or with a quoted/bracketed name between, so a
  // path or "model file not found" stays unknown.
  if (/issue with the selected model|model_not_found|\b(unknown|invalid|unsupported) model\b|\bmodel(?: [`'"(][^`'"()\n]{1,64}[`'")])? (?:is |was )?(?:not found|does not exist|not supported|not available)\b|does not exist or you do not have access/i.test(e)) return "model";
  if (/without a done event|without a result|without turn\.completed/i.test(e)) return "harness_protocol";
  if (/exited \d+|exit code|exited with/i.test(e)) return "harness_exit";
  return "unknown";
}

/**
 * A telemetry destination. Every method is optional and may throw: the
 * broker isolates sinks from each other and from the request, with a
 * timeout per call.
 */
export interface TelemetrySink {
  name: string;
  usage?(r: UsageRecord): Promise<void>;
  turn?(r: TurnRecord): Promise<void>;
  flush?(): Promise<void>;
}

/** What the host (the broker) offers a sink besides its string config. */
export interface TelemetrySinkContext {
  /** JSON secret `<ns>/telemetry/<sink>`, read lazily; undefined when it does not exist. */
  secret?(): Promise<Record<string, unknown> | undefined>;
  fetch?: typeof fetch;
  /** Structured, redacted diagnostics. Never pass record contents here. */
  log?(entry: Record<string, unknown>): void;
}

/**
 * `config` comes from the broker environment: `TELEMETRY_<SINK>_<KEY>=value`
 * becomes `{ <key in camelCase>: value }`.
 */
export type TelemetrySinkFactory = (config: Record<string, string>, ctx?: TelemetrySinkContext) => TelemetrySink;

/** Bucket prefix for turn records: `usage/<YYYY-MM-DD>/<devboxId>/<turnId>.json`, one immutable object per turn. */
export const USAGE_PREFIX = "usage/";

export function usageDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function usageObjectKey(day: string, devboxId: string, turnId: string): string {
  return `${USAGE_PREFIX}${day}/${devboxId}/${turnId}.json`;
}

/** Cut `s` to at most `maxBytes` of UTF-8 without splitting a character. */
export function truncateUtf8(s: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(s);
  if (bytes.length <= maxBytes) return s;
  let end = maxBytes;
  // Back off continuation bytes (10xxxxxx) so the cut lands on a character boundary.
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}
