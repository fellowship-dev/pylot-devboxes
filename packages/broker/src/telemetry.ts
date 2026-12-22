import type { TelemetrySink, TelemetrySinkContext, TelemetrySinkFactory, TurnRecord, UsageRecord } from "@pylot-devboxes/core";
import type { Logger } from "./redact.js";

/**
 * Telemetry fan-out (docs/adr/0008-telemetry.md). The broker is the meter:
 * the LLM proxy emits one UsageRecord per model call and the runtime posts one
 * TurnRecord per turn. Both go to every configured sink, each isolated and
 * bounded by a timeout, so a slow or broken sink never fails or stalls a
 * request.
 *
 * Sinks are packages under packages/telemetry/*. Adding one is one package
 * plus one line in SINKS. They load lazily, so an unused sink costs nothing.
 */

/** Every sink the broker can load, by TELEMETRY_SINKS name. */
export const SINKS: Record<string, () => Promise<TelemetrySinkFactory>> = {
  log: async () => (await import("@pylot-devboxes/telemetry-log")).createSink,
  otlp: async () => (await import("@pylot-devboxes/telemetry-otlp")).createSink,
};

export const DEFAULT_SINKS = "log";
export const DEFAULT_SINK_TIMEOUT_MS = 2_000;

export interface Telemetry {
  usage(r: UsageRecord): Promise<void>;
  turn(r: TurnRecord): Promise<void>;
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<void>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

/** Calls every sink concurrently; never rejects. */
export function fanOut(sinks: TelemetrySink[] | (() => Promise<TelemetrySink[]>), opts: { log: Logger; timeoutMs?: number }): Telemetry {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SINK_TIMEOUT_MS;
  const load = typeof sinks === "function" ? sinks : async () => sinks;
  async function emit(kind: "usage" | "turn", record: UsageRecord | TurnRecord): Promise<void> {
    let list: TelemetrySink[];
    try {
      list = await load();
    } catch (err) {
      opts.log({ msg: "telemetry.unavailable", error: err });
      return;
    }
    await Promise.all(
      list.map(async (sink) => {
        const fn = kind === "usage" ? sink.usage : sink.turn;
        if (!fn) return;
        try {
          await withTimeout(Promise.resolve().then(() => fn.call(sink, record as never)), timeoutMs);
        } catch (err) {
          opts.log({ msg: "telemetry.sink_failed", sink: sink.name, kind, error: err });
        }
      }),
    );
  }
  return { usage: (r) => emit("usage", r), turn: (r) => emit("turn", r) };
}

/** `TELEMETRY_OTLP_TIMEOUT_MS=500` → otlp's config `{ timeoutMs: "500" }`. */
export function sinkConfig(env: Record<string, string | undefined>, sink: string): Record<string, string> {
  const prefix = `TELEMETRY_${sink.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_`;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith(prefix) || v === undefined) continue;
    const key = k
      .slice(prefix.length)
      .toLowerCase()
      .replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
    if (key) out[key] = v;
  }
  return out;
}

export function sinkNames(raw: string | undefined): string[] {
  return [...new Set((raw ?? DEFAULT_SINKS).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

export interface TelemetryEnvOptions {
  log: Logger;
  /** JSON secret `<ns>/telemetry/<sink>`. */
  secret?: (sink: string) => Promise<Record<string, unknown> | undefined>;
  fetch?: typeof fetch;
  registry?: Record<string, () => Promise<TelemetrySinkFactory>>;
  timeoutMs?: number;
}

/**
 * Sinks from TELEMETRY_SINKS (comma list, default "log"; "none" or empty
 * disables telemetry). Loaded once, on first use. Unknown or failing sinks
 * are logged and skipped.
 */
export function telemetryFromEnv(env: Record<string, string | undefined>, opts: TelemetryEnvOptions): Telemetry {
  const registry = opts.registry ?? SINKS;
  const names = sinkNames(env.TELEMETRY_SINKS).filter((n) => n !== "none");
  let loaded: Promise<TelemetrySink[]> | undefined;
  const load = () =>
    (loaded ??= (async () => {
      const sinks: TelemetrySink[] = [];
      for (const name of names) {
        const factory = registry[name];
        if (!factory) {
          opts.log({ msg: "telemetry.unknown_sink", sink: name, known: Object.keys(registry) });
          continue;
        }
        try {
          const ctx: TelemetrySinkContext = {
            ...(opts.secret ? { secret: () => opts.secret!(name) } : {}),
            ...(opts.fetch ? { fetch: opts.fetch } : {}),
            log: opts.log,
          };
          sinks.push((await factory())(sinkConfig(env, name), ctx));
        } catch (err) {
          opts.log({ msg: "telemetry.sink_load_failed", sink: name, error: err });
        }
      }
      return sinks;
    })());
  return fanOut(load, { log: opts.log, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
}

// ---- turn records ----------------------------------------------------------
// Kept local from before the broker shipped core; a test pins them to
// core's USAGE_PREFIX / usageObjectKey.

export const USAGE_PREFIX = "usage/";
/** Pinned to core's TURN_ERROR_CLASSES by a test. */
export const TURN_ERROR_CLASSES = ["aborted", "auth", "rate_limit", "timeout", "network", "model", "harness_exit", "harness_protocol", "unknown"] as const;
/** A plain model id; anything else is dropped from the turn record. Pinned to core's SAFE_MODEL_NAME by a test. */
export const TURN_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function usageKey(day: string, devboxId: string, turnId: string): string {
  return `${USAGE_PREFIX}${day}/${devboxId}/${turnId}.json`;
}

/** Private context objects live under their own prefix so they can have their own read permission and retention. */
export const CONTEXT_PREFIX = "context/";
/** Debug excerpts (tool input and output) live under another, with a short lifecycle and a third read grant. */
export const DEBUG_PREFIX = "debug/";

/** `context/<day>/<devboxId>/<turnId>.v<version>.json`: create-only; a correction is a higher version. */
export function contextKey(day: string, devboxId: string, turnId: string, version: number): string {
  return `${CONTEXT_PREFIX}${day}/${devboxId}/${turnId}.v${version}.json`;
}

export function debugKey(day: string, devboxId: string, turnId: string, version: number): string {
  return `${DEBUG_PREFIX}${day}/${devboxId}/${turnId}.v${version}.json`;
}

export function truncateBytes(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}
