import type { DevboxInfo, DevboxProvider, DevboxProviderError, HarnessEvent, HarnessId } from "@pylot-devboxes/core";
import type { BrokerClient } from "../broker-client.js";
import type { CliConfig } from "../config.js";
import type { RuntimeClient, RuntimeClientFactory } from "../runtime-client.js";

/**
 * Operations are the devbox verbs as callable functions: they write nothing to
 * stdout or stderr, return typed results and report progress through an
 * {@link EventSink}. The CLI renders both; an in-process caller (MCP) can too.
 */

export interface Clock {
  now(): Date;
  /** Resolves after ms, or early (possibly rejecting) once signal aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The longest delay a Node timer holds (2^31-1 ms, ~24.8 days); a longer one fires after 1 ms instead. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** ms clamped into what a timer can hold: [0, MAX_TIMER_MS]; NaN becomes 0. */
export function timerMs(ms: number): number {
  return Number.isNaN(ms) ? 0 : Math.min(MAX_TIMER_MS, Math.max(0, ms));
}

/** What operations need, injected so tests and long-lived callers share one shape. */
export interface OpsDeps {
  /** Resolved lazily by the caller so verbs without AWS never construct a provider. */
  provider: () => Promise<DevboxProvider>;
  broker: () => Promise<BrokerClient>;
  runtimeClient: RuntimeClientFactory;
  clock: Clock;
  config: CliConfig;
  newId: () => string;
  /** The other configured regions' providers (region profiles), for guardrails that span regions (maxConcurrent). */
  peers?: () => {
    name: string;
    /** The profile's provider region. */
    region?: string;
    provider: () => Promise<DevboxProvider>;
    /** Same operator broker (one workload secret inventory). */
    sharesBroker?: boolean;
  }[];
}

/** How the shared runtime client source hands out a client. */
export interface ClientOptions {
  /** Request transport for operations with their own cancellation deadline. */
  fetchImpl?: typeof fetch;
  /** Mint new endpoint credentials instead of using the cached ones. */
  fresh?: boolean;
  /**
   * Skip the never-wake check (KTD3): only for paths that wake the box on
   * purpose (waiting for ready after up or resume). Everything else is
   * refused with DevboxUnavailable before any endpoint or runtime call when
   * the box is not awake.
   */
  allowWake?: boolean;
  /** The caller's own fresh provider read, so the check reads no state again. */
  info?: DevboxInfo;
  /** Whether the refusing verb accepts --resume, for the hint. */
  resumable?: boolean;
}

/** The deps plus the shared runtime client source (endpoint/token cache) every operation uses. */
export interface OpsContext extends OpsDeps {
  /** A runtime client, only for an awake box unless opts.allowWake (KTD3). */
  client(devboxId: string, opts?: ClientOptions): Promise<RuntimeClient>;
}

/** Progress an operation reports while it runs, in the order it happens. */
export type OpsEvent =
  | { type: "devbox.created"; devboxId: string; buildId: string; harness: HarnessId; model?: string; localWorkspace?: true }
  /** Runtime boot phase, reported once per change; "waiting" is reported as "booting". */
  | { type: "devbox.phase"; devboxId: string; phase: string }
  /** A one-line progress note, e.g. a quota retry's wait. */
  | { type: "devbox.notice"; message: string }
  /** index: the event's index in the turn (its SSE id), when the stream reported one. */
  | { type: "turn.event"; turnId: string; index?: number; event: HarnessEvent };

export type EventSink = (event: OpsEvent) => void;

/** A caller mistake or a refusal with an operator-facing message. */
export class UserError extends Error {}

/** A malformed invocation (bad option value): exits EXIT.USAGE (2) instead of 1. */
export class UsageError extends UserError {}

/** Only a targeted read exhausted its retries; no runtime mutation was attempted. */
export class ResolutionReadExhausted extends Error {
  constructor(cause: DevboxProviderError) {
    super(cause.message, { cause });
  }
}

export function newest<T extends { createdAt: string }>(xs: T[]): T[] {
  return [...xs].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
