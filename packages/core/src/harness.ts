import type { HarnessId } from "./recipe.js";

/**
 * The harness contract: one event schema for every coding agent CLI. The
 * runtime owns turn boundaries; a harness only turns one prompt into a stream
 * of events. See docs/adr/0002-harness-contract.md.
 */

/** The additive usage fields of a `usage` event. Token counts follow the event's meaning (input is uncached). */
export interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

export const USAGE_TOTAL_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd"] as const satisfies readonly (keyof UsageTotals)[];

export type HarnessEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id?: string; name: string; input?: unknown }
  | { type: "tool_result"; id?: string; name?: string; isError?: boolean; output?: string }
  | {
      type: "usage";
      /** Uncached input tokens. */
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      /** This turn's cost. */
      costUsd?: number;
      /**
       * Running totals the CLI reports for its native session, for a CLI whose
       * usage is cumulative across resumed turns: Claude Code's
       * `total_cost_usd` continues across `--resume` (`{ costUsd }`), and
       * Codex's `turn.completed` usage after `codex exec resume` is the
       * thread's running token total (`{ inputTokens, outputTokens,
       * cacheReadTokens }`). The runtime turns each field named here into
       * this turn's value of the same top-level field (the increase since the
       * last totals it saw for the resumed session) before the event is
       * stored, streamed, traced or reported, so nothing downstream ever sees
       * it. A field named here replaces the top-level one.
       */
      sessionTotal?: UsageTotals;
    }
  /**
   * Trace-only: one model (API) call seen in the harness stream, for opt-in
   * agent traces. The runtime passes it to the tracer alone (TurnQueue's
   * traceOnly hook, only when telemetry is on) and never stores it in the
   * turn, streams it (GET /v1/stream) or sums it into turn usage, so clients
   * and older CLIs never see it and nothing is counted twice. A harness may emit
   * it several times for one call as the call streams (same `callId`); the
   * latest token counts win. `callId` is a local join key, never written
   * anywhere. Token fields are whatever the harness reported for that call.
   */
  | {
      type: "model_call";
      callId: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    }
  /**
   * Trace-only: a tool call or result made by a child agent (Claude Code's
   * subagent messages, whose `parent_tool_use_id` is `agentId`). Like
   * `model_call`, the runtime hands it to the tracer alone (see
   * isTraceOnlyEvent) so the turn, its stream and its cost record are
   * unchanged. Only metadata is carried; the agent's text is not forwarded.
   */
  | { type: "child_tool_use"; agentId: string; id?: string; name: string; input?: unknown }
  | { type: "child_tool_result"; agentId: string; id?: string; name?: string; isError?: boolean; output?: string }
  /** Trace-only: text a child agent produced (origin child_agent in a context bundle). Never usage or a model call. */
  | { type: "child_text"; agentId: string; text: string }
  /** Trace-only: what the harness reported about itself at start (Claude Code's init message). Absent fields were not reported. */
  | { type: "harness_info"; version?: string; model?: string }
  /** Non-fatal problem worth surfacing; the turn continues. */
  | { type: "warning"; message: string }
  | { type: "error"; message: string }
  /** Always last. exitCode is 130 when the turn was aborted. */
  | { type: "done"; exitCode: number; sessionId?: string; result?: string };

export const ABORTED_EXIT_CODE = 130;

/** Events only the agent-trace observer sees: never stored in a turn, streamed or summed into usage. */
export type TraceOnlyEvent = Extract<HarnessEvent, { type: "model_call" | "child_tool_use" | "child_tool_result" | "child_text" | "harness_info" }>;

export function isTraceOnlyEvent(e: HarnessEvent): e is TraceOnlyEvent {
  return e.type === "harness_info" || e.type === "model_call" || e.type === "child_tool_use" || e.type === "child_tool_result" || e.type === "child_text";
}

/** Raw provider credentials. Only ever handled by the broker, or by a harness in `direct` mode. */
export interface HarnessCredentials {
  anthropicApiKey?: string;
  claudeOauthToken?: string;
  openaiApiKey?: string;
  /** Unchanged genuine native ChatGPT auth.json, including renewable credentials. */
  codexAuthJson?: string;
  /** Opaque identity of the dedicated native login, never an account token. */
  codexAuthStreamId?: string;
}

/**
 * How a harness reaches its model. `direct` hands the CLI short-lived
 * credentials from the broker. It is the only mode the broker's session
 * route accepts, and the Codex harness requires it. With `proxy` the CLI
 * talks to an LLM proxy with a scoped token and never sees a provider
 * credential (docs/adr/0003-broker-trust-model.md). The Claude harness
 * takes `proxy` only with a scoped inference grant, and a boot payload
 * that names no mode is read as `proxy`.
 */
export type HarnessAccess =
  | { mode: "proxy"; baseUrl: string; token: string }
  | { mode: "direct"; credentials: HarnessCredentials };

export interface HarnessContext {
  /** Inherited environment to start from (PATH, LANG, ...). Credential variables are stripped. */
  base: Record<string, string>;
  /** Home directory the CLI runs with. */
  home: string;
}

export interface TurnRequest {
  /** Filter private subprocess stderr before the shared harness takes its tail. */
  filterStderr?: (chunk: string, flush?: boolean) => Promise<string>;
  prompt: string;
  cwd: string;
  model?: string;
  /** Resume the harness's own session (conversation continuity across turns). */
  sessionId?: string;
  signal?: AbortSignal;
}

/** Minimal process spawner so harnesses are testable without real CLIs. */
export interface SpawnedProcess {
  stdout: AsyncIterable<string>;
  stderr: AsyncIterable<string>;
  /** Resolves only after the child has closed, including spawn failures. */
  exit: Promise<number>;
  stdin?: { write(data: string): void; end(): void };
  kill(signal?: NodeJS.Signals): void;
}

export type Spawner = (command: string, args: string[], options: { cwd: string; env: Record<string, string>; stdin?: "pipe" }) => SpawnedProcess;

export interface AgentHarness {
  readonly id: HarnessId;
  /** Clean environment for the CLI: exactly one way to reach the model, nothing inherited by accident. */
  environment(access: HarnessAccess, ctx: HarnessContext): Record<string, string>;
  /** Files to write before a turn (config, auth), keyed by absolute path. Rewritten every turn. */
  files(access: HarnessAccess, ctx: HarnessContext): Record<string, string>;
  /** Directories holding the CLI's session state, persisted across lifetime caps. */
  sessionDirs(home: string): string[];
  /** Quiescent native maintenance only; the runtime owns credential verification/persistence. */
  renewAuth?(request: { cwd: string; signal?: AbortSignal }, env: Record<string, string>): Promise<void>;
  runTurn(request: TurnRequest, env: Record<string, string>): AsyncIterable<HarnessEvent>;
}

export class HarnessCredentialError extends Error {
  constructor(harness: HarnessId, detail: string) {
    super(`${harness}: ${detail}`);
    this.name = "HarnessCredentialError";
  }
}
