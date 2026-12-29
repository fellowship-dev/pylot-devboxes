import type { CaptureSettings } from "./capture.js";
import type { HarnessEvent } from "./harness.js";
import type { GitAuthor, HarnessId, RepoSpec, SecretVisibility } from "./recipe.js";
import type { AbortPhase, AbortReason, TurnAbortReason } from "./telemetry.js";

/**
 * Wire contract between the in-VM runtime (server) and the CLI (client).
 * Version the path, not the payloads: breaking changes get /v2.
 */
export const RUNTIME_PORT = 8080;

export const RUNTIME_ROUTES = {
  status: "/v1/status",
  localAgentCredential: "/v1/local-agent-credential",
  prompt: "/v1/prompt",
  renewAuth: "/v1/native-auth/renew",
  turns: "/v1/turns",
  turnSnapshot: "/v1/turn-snapshot",
  turn: (id: string) => `/v1/turns/${encodeURIComponent(id)}`,
  /** Server-Sent Events, see TurnStream below. */
  events: (id: string) => `/v1/turns/${encodeURIComponent(id)}/events`,
  abort: (id: string) => `/v1/turns/${encodeURIComponent(id)}/abort`,
  persist: "/v1/persist",
  /** Operator-only (X-pylot-runtime-control); see ExecRequest. */
  exec: "/v1/exec",
  /** Server-Sent Events for the whole devbox (STREAM_CAPABILITY), see DevboxStream below. */
  stream: "/v1/stream",
  /** Operator-only (X-pylot-runtime-control, RERUN_CAPABILITY); see RerunRequest. */
  rerun: "/v1/rerun",
} as const;

/** Lambda MicroVM lifecycle hooks, served on RUNTIME_PORT. */
export const LIFECYCLE_HOOK_PREFIX = "/aws/lambda-microvms/runtime/v1";
export const LIFECYCLE_HOOKS = ["run", "resume", "suspend", "terminate", "ready", "validate"] as const;
export type LifecycleHook = (typeof LIFECYCLE_HOOKS)[number];

export type TurnStatus = "queued" | "running" | "done" | "failed" | "aborted";

/** Sanitized observations from native renewal, never credential or account material. */
export interface NativeAuthRenewalProof {
  accessTokenChanged: true;
  refreshTokenChanged: boolean;
  expiryAdvanced: boolean;
  expiresAtBefore: string;
  expiresAtAfter: string;
}

export interface TurnSummary {
  /**
   * Maintenance operations and operator commands are not model/tool/test work. Normal turns omit kind.
   * "exec": an operator command (ExecRequest), outside the turn queue; see ExecOutcome.
   */
  kind?: "auth-renew" | "exec";
  /** Set on a finished exec record. */
  exec?: ExecOutcome;
  nativeAuthRenewal?: NativeAuthRenewalProof;
  id: string;
  prompt: string;
  status: TurnStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  sessionId?: string;
  result?: string;
  error?: string;
  /** Set on an aborted turn or exec; absent when its runtime is older than these two fields. */
  abortReason?: TurnAbortReason;
  abortPhase?: AbortPhase;
  eventCount: number;
}

export interface Turn extends Omit<TurnSummary, "eventCount"> {
  events: HarnessEvent[];
}

/**
 * TurnStream framing (text/event-stream):
 *   id: <event index>\ndata: <HarnessEvent JSON>\n\n      one per event, replayed from the start
 *   event: end\ndata: <TurnEnd JSON>\n\n                  once, then the server closes
 * Clients resume with the Last-Event-ID header.
 */
export const TURN_STREAM_END_EVENT = "end";
export interface TurnEnd {
  turnId: string;
  status: TurnStatus;
  sessionId?: string;
  result?: string;
  error?: string;
}

/**
 * DevboxStream framing (text/event-stream, GET /v1/stream): every turn and
 * exec of the devbox, in order, from a bounded replay ring.
 *   id: <seq>\ndata: <StreamFrame JSON>\n\n     one per turn start, event and end
 *   event: gap\ndata: <StreamGap JSON>\n\n      the resume id was evicted; frames were lost
 *   event: idle\ndata: <StreamIdle JSON>\n\n     nothing is running or queued (after the replay, and on each drain)
 * Without Last-Event-ID the replay holds only turns still running or queued;
 * with it, every frame after that seq. The stream never ends by itself: close
 * it on idle, because an open stream keeps a Lambda MicroVM awake.
 */
export const STREAM_GAP_EVENT = "gap";
export const STREAM_IDLE_EVENT = "idle";

interface StreamFrameBase {
  /** Devbox-wide sequence id, from 1; the SSE id. */
  seq: number;
  /** Server time the frame was recorded (ISO 8601). */
  at: string;
  turnId: string;
  /** The turn's kind; absent for agent turns. */
  kind?: "auth-renew" | "exec";
}

export type StreamFrame =
  | (StreamFrameBase & { type: "turn.start" })
  /** index: the event's index in the turn, the same as its per-turn SSE id. */
  | (StreamFrameBase & { type: "turn.event"; index: number; event: HarnessEvent })
  | (StreamFrameBase & { type: "turn.end"; status: TurnStatus; error?: string });

export interface StreamGap {
  /** The Last-Event-ID the client sent; -1 without one. */
  after: number;
  /** The oldest seq the replay still holds (the replay starts there). */
  oldest: number;
  /** Turns with frames the client missed: read them back with GET /v1/turns/:id. */
  turnIds: string[];
}

export interface StreamIdle {
  /** The latest seq issued: resume after it to see only what comes next. */
  seq: number;
}

export interface PromptRequest {
  prompt: string;
  model?: string;
  /** Repo path under /workspace to run in. Defaults to the first repo. */
  cwd?: string;
}

export interface PromptResponse {
  turnId: string;
  status: TurnStatus;
}

/** POST /v1/turns/:id/abort. The body is optional; an older runtime ignores it. */
export interface AbortRequest {
  reason?: AbortReason;
}

/**
 * POST /v1/exec: run argv (no shell unless argv says so) in a repo as the
 * agent user, outside the agent and the turn queue. Answers 202 with a
 * PromptResponse whose turnId is the exec id; the record is a Turn with kind
 * "exec", read and streamed through the turn routes:
 *   tool_use    {id: execId, name: "exec", input: {argv, cwd, timeoutSeconds}}
 *   tool_result {id: execId, name: "stdout" | "stderr", output: <chunk>}   one per chunk, live
 *   warning     once, when output passed EXEC_OUTPUT_MAX_BYTES (later output is dropped)
 *   done        {exitCode}: the command's, 124 on timeout, 130 when aborted
 * Status: done when the command exited, with any exit code (127 when the
 * program was not found, as in a shell); failed on timeout; aborted by
 * abort(id) or a suspend/terminate.
 */
export interface ExecRequest {
  argv: string[];
  /** Repo path under /workspace, as for PromptRequest. Defaults to the first repo. */
  cwd?: string;
  /** Whole seconds, 1..EXEC_MAX_TIMEOUT_SECONDS. Default EXEC_DEFAULT_TIMEOUT_SECONDS. */
  timeoutSeconds?: number;
}

export const EXEC_DEFAULT_TIMEOUT_SECONDS = 600;
export const EXEC_MAX_TIMEOUT_SECONDS = 3600;
/** stdout and stderr together, per exec; the rest is dropped and the record marked truncated. */
export const EXEC_OUTPUT_MAX_BYTES = 1024 * 1024;

export interface ExecOutcome {
  /** The command's own exit code (128+n when a signal not sent by the runtime ended it). Absent on timeout, abort or spawn failure. */
  exitCode?: number;
  timedOut?: boolean;
  truncated: boolean;
  durationMs: number;
}

/** "ready-check" appears only when the recipe configures an application readiness check (hooks.ready). */
export type BootPhase = "waiting" | "credentials" | "clone" | "services" | "start-hook" | "ready-check" | "ready" | "failed";

/**
 * Where a boot (or a rerun) stopped, so a caller can tell the four failure
 * classes apart (a provider/VM boot failure has no runtime status at all; it
 * is the provider's state and stateReason):
 *   control  the control runtime could not come up (broker credentials,
 *            harness access, credential proxy): no agent or exec
 *   setup    repository setup: clone, services, the setup or start hook
 *   app      the application readiness check never passed
 */
export type BootFailureKind = "control" | "setup" | "app";
export type BootFailureStage = "credentials" | "clone" | "services" | "setup-hook" | "start-hook" | "ready-check";
/** The stages an operator can rerun without a rebuild; each runs the later ones too (setup → start → ready). */
export const RERUN_STAGES = ["setup", "start", "ready"] as const;
export type RerunStage = (typeof RERUN_STAGES)[number];

/** Which image, build and source a failure happened on. */
export interface BootIdentity {
  recipe: string;
  /** The build id the CLI booted (absent for payloads from an older CLI). */
  build?: string;
  /** The provider's image reference. */
  image?: string;
  /** Each repo's requested ref and the commit it was at when the stage ran (once cloned). */
  repos: { repo: string; ref?: string; sha?: string }[];
}

export interface BootFailure {
  kind: BootFailureKind;
  stage: BootFailureStage;
  /** When the stage failed (ISO 8601). */
  at: string;
  /** One line: what failed and why. Redacted. */
  message: string;
  /** The command that failed, as run (no secret values). */
  command?: string;
  /** The command's exit code; absent when it never ran to an exit (timeout, budget, spawn error). */
  exitCode?: number;
  /** The last part of the command's combined output, secret values and token-shaped strings redacted. */
  logTail?: string;
  /**
   * The VM and control runtime are healthy: prompt, exec and rerun stay
   * available to diagnose and repair. false when the control runtime itself
   * failed, or no repository is in place to work in.
   */
  diagnosable: boolean;
  identity: BootIdentity;
}

/** POST /v1/rerun: rerun a stage (and the stages after it) in the booted devbox, then the readiness check. */
export interface RerunRequest {
  stage: RerunStage;
}

/** A rerun in progress or finished; `failure` when it failed. */
export interface RerunStatus {
  stage: RerunStage;
  state: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt?: string;
  failure?: BootFailure;
}

/**
 * Application readiness: "verified" when the recipe's readiness check passed,
 * "unchecked" when the recipe has none (phase ready then means the start hook
 * exited 0, not that the app answers), "failed" when it did not pass.
 */
export type AppReadiness = "verified" | "unchecked" | "failed";

export interface PhaseTiming {
  phase: BootPhase;
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface PersistResult {
  at: string;
  ok: boolean;
  branches: string[];
  sessionArchived: boolean;
  error?: string;
}

/**
 * What a runtime build can do, named per feature. A runtime that reports no
 * `runtime` field on /v1/status predates this list: a legacy runtime.
 *   status.runtime    /v1/status carries this report
 *   turn.sse.resume   the turn event stream resumes from Last-Event-ID
 *   stream            GET /v1/stream, the devbox-wide event stream
 *   boot.failure      /v1/status reports failure/app/rerun; setup failures stay diagnosable
 *   rerun             POST /v1/rerun (operator only)
 * plus, only when the runtime can run it as a uid other than its own:
 *   exec              POST /v1/exec (EXEC_CAPABILITY)
 */
export const RUNTIME_CAPABILITIES = ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace", "telemetry.capture", "boot.failure", "rerun"] as const;
/** The runtime can emit opt-in agent traces (docs/adr/0008-telemetry.md). */
export const TRACE_CAPABILITY = "telemetry.trace";
/** The runtime writes trace v2 and honours the boot payload's `capture` settings (private context, targeted debug). */
export const CAPTURE_CAPABILITY = "telemetry.capture";
export const STREAM_CAPABILITY = "stream";
/** /v1/status carries `failure`, `app` and `rerun`, and a failed setup or readiness check keeps prompt and exec available. */
export const BOOT_FAILURE_CAPABILITY = "boot.failure";
/** POST /v1/rerun (operator control capability required, like exec). */
export const RERUN_CAPABILITY = "rerun";
export const EXEC_CAPABILITY = "exec";
export type RuntimeCapability = (typeof RUNTIME_CAPABILITIES)[number] | typeof EXEC_CAPABILITY;

/** The runtime's version (stamped into the bundle at build) and its capabilities. */
/**
 * How the runtime authenticates lifecycle hook callers (KTD17):
 * - `uid`: hooks must come from the uid that sent the first `/run` (or none has arrived yet);
 * - `degraded`: that uid could not be read, so hooks get only the public-proxy check;
 * - `bearer`: the local provider's bearer token authenticates every request.
 */
export type HookAuth = "uid" | "degraded" | "bearer";
export const HOOK_AUTH_MODES: readonly HookAuth[] = ["uid", "degraded", "bearer"];

export interface RuntimeInfo {
  version: string;
  /** Capability names; unknown names from a newer runtime are kept. */
  capabilities: string[];
  /** Lifecycle hook caller authentication. Absent from a runtime older than KTD17's status report. */
  hookAuth?: HookAuth;
}

/** A well-formed RuntimeInfo from untrusted JSON, else undefined. An unknown hookAuth is dropped. */
export function parseRuntimeInfo(v: unknown): RuntimeInfo | undefined {
  const r = v as Partial<RuntimeInfo> | null | undefined;
  if (!r || typeof r !== "object" || typeof r.version !== "string" || !Array.isArray(r.capabilities)) return undefined;
  if (!r.capabilities.every((c) => typeof c === "string")) return undefined;
  const hookAuth = HOOK_AUTH_MODES.find((m) => m === r.hookAuth);
  return { version: r.version, capabilities: [...r.capabilities], ...(hookAuth ? { hookAuth } : {}) };
}

export interface RuntimeStatus {
  phase: BootPhase;
  /** Absent while phase is "waiting" for the boot payload. */
  devboxId?: string;
  harness?: HarnessId;
  sessionId?: string;
  busy: boolean;
  turns: number;
  phases: PhaseTiming[];
  lastPersist?: PersistResult;
  /**
   * Turns or execs ran since the last successful checkpoint (KTD16): MCP
   * `down` persists first while it is set. Absent before the boot payload
   * and on runtimes that predate it.
   */
  dirtySincePersist?: boolean;
  error?: string;
  /**
   * The first stage that failed, with its command, exit code and redacted log
   * tail. Kept after a successful rerun, so the original cause stays visible.
   * Absent on runtimes that predate it (BOOT_FAILURE_CAPABILITY).
   */
  failure?: BootFailure;
  /** The latest rerun (POST /v1/rerun), if any. */
  rerun?: RerunStatus;
  /** Application readiness, once the boot got past the start hook. */
  app?: AppReadiness;
  /** Absent on a legacy runtime. */
  runtime?: RuntimeInfo;
  /**
   * Disk use of `/` and `/workspace`, one entry per device (paths sharing a
   * device are listed together). Absent on runtimes that predate it, or when
   * no path could be read: callers show "unknown".
   */
  disk?: DiskUsage[];
}

/** One filesystem's use, as df reports it: used + avail can be less than total (reserved blocks). */
export interface DiskUsage {
  paths: string[];
  totalBytes: number;
  usedBytes: number;
  /** Free to unprivileged users. */
  availBytes: number;
}

const DISK_PATH = /^\/[A-Za-z0-9._\/-]{0,127}$/;

/**
 * Well-formed DiskUsage entries from untrusted runtime JSON: only finite,
 * non-negative numbers and absolute plain paths survive, so callers can print
 * them as numbers rather than remote text. undefined when absent or malformed.
 */
export function parseDiskUsage(v: unknown): DiskUsage[] | undefined {
  if (!Array.isArray(v) || v.length > 16) return undefined;
  const out: DiskUsage[] = [];
  for (const e of v as Partial<DiskUsage>[]) {
    if (!e || typeof e !== "object" || !Array.isArray(e.paths) || !e.paths.length || e.paths.length > 8) return undefined;
    if (!e.paths.every((p) => typeof p === "string" && DISK_PATH.test(p))) return undefined;
    const nums = [e.totalBytes, e.usedBytes, e.availBytes];
    if (!nums.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return undefined;
    out.push({ paths: [...e.paths], totalBytes: e.totalBytes!, usedBytes: e.usedBytes!, availBytes: e.availBytes! });
  }
  return out.length ? out : undefined;
}

export const CLAUDE_SETUP_TOKEN = /^sk-ant-oat01-[A-Za-z0-9._-]{16,500}$/;

export type LocalWorkspaceAgent = "claude" | "codex";

export const LOCAL_CREDENTIAL_MAX_BYTES = { claude: 1024, codex: 64 * 1024 };

export const LOCAL_CREDENTIAL_HINT = {
  claude: "Pass a Claude setup token from claude setup-token on stdin.",
  codex: "Pass a fresh Codex access token or ChatGPT auth.json content on stdin.",
};

export function foreignLocalCredential(agent: LocalWorkspaceAgent, value: string): boolean {
  return agent === "codex" ? value.startsWith("sk-ant-") : /^(?:eyJ|sk-(?!ant-))/.test(value);
}

export type LocalCredential = { kind: "claude" | "access-token" | "auth-json"; secrets: string[] };

/** Recognize a single opaque access token or a complete ChatGPT sign-in file. */
export function localCredential(agent: LocalWorkspaceAgent, value: unknown): LocalCredential | undefined {
  if (typeof value !== "string" || Buffer.byteLength(value) > LOCAL_CREDENTIAL_MAX_BYTES[agent]) return;
  if (foreignLocalCredential(agent, value)) return;
  if (agent === "claude") return CLAUDE_SETUP_TOKEN.test(value) ? { kind: "claude", secrets: [value] } : undefined;
  if (/^[a-zA-Z0-9_][a-zA-Z0-9._~+/=-]{15,16383}$/.test(value)) return { kind: "access-token", secrets: [value] };
  try {
    const auth = JSON.parse(value);
    if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || !auth.tokens) return;
    const secrets = ["access_token", "id_token", "refresh_token", "account_id"].map((key) => auth.tokens[key]);
    if (secrets.every((secret) => typeof secret === "string" && secret.trim().length >= 6)) {
      return { kind: "auth-json", secrets: [value, ...secrets] };
    }
  } catch {
    // JSON parser diagnostics can quote the input.
  }
  return undefined;
}

export const LOCAL_WORKSPACE_MODE = "local-workspace";

export interface LocalWorkspaceBoot {
  mode: typeof LOCAL_WORKSPACE_MODE;
  devboxId: string;
  agent?: LocalWorkspaceAgent;
}

/**
 * What the CLI hands the runtime at boot (MicroVM run hook payload, max 16 KB,
 * or an env var locally). Carries a broker session token, never provider
 * credentials.
 */
export interface BootPayload {
  devboxId: string;
  recipe: string;
  harness: HarnessId;
  model?: string;
  repos: RepoSpec[];
  gitAuthor?: GitAuthor;
  services: string[];
  /** Hook paths relative to the first repo. Setup runs once on first boot, start on every boot and resume. */
  setupHook: string;
  startHook: string;
  /** Inline bash run after the setup script (recipe hooks.setupRun). */
  setupRun?: string;
  /** Inline bash run after the start script (recipe hooks.startRun). */
  startRun?: string;
  /** Readiness check script, relative to the first repo (recipe hooks.ready); a missing file is no check. */
  readyHook?: string;
  /** Inline bash readiness check, after readyHook (recipe hooks.readyRun). */
  readyRun?: string;
  /** How long the readiness check is retried until it exits 0. Default 120. */
  readyTimeoutSeconds?: number;
  /** Which build and image this boot came from, for failure reports. */
  build?: { buildId: string; imageRef?: string };
  /** Devbox-facing broker URL (credentials, LLM proxy, persistence URLs). */
  brokerUrl: string;
  /** scope "full". Stays in the runtime's memory; never in the agent's env or files. */
  sessionToken: string;
  /** Operator-only control capability, never exposed to agent environment or public status. */
  runtimeControlToken?: string;
  /** scope "llm". The only token the harness (and so the agent) gets. */
  llmToken: string;
  /** Visibility per claimed secret (names and proxy settings, never values). Absent: every secret is "env". */
  secrets?: Record<string, SecretVisibility>;
  /** How git reaches GitHub. Default "proxy" (the agent never holds a GitHub token); "helper" is legacy. */
  github?: "proxy" | "helper";
  /** First release requires native direct subscription access. */
  harnessAccess?: "proxy" | "direct";
  /** Codex only: route through the broker's OpenAI (API key) or ChatGPT (login) proxy. Default "openai". */
  codexBackend?: "openai" | "chatgpt";
  /** "bake": repos are already in the image; fast-forward instead of cloning. */
  source?: "clone" | "bake";
  /** Recipe env, unexpanded; the runtime expands it with EnvContext. */
  env?: Record<string, string>;
  /** Suffix of endpoint hostnames for this provider/region (DEVBOX_HOST_SUFFIX). */
  hostSuffix?: string;
  /** Devbox this one continues; the runtime restores its WIP branch and harness session. */
  restoreFrom?: string;
  /**
   * Opt-in agent traces (docs/adr/0008-telemetry.md): true only when the
   * operator enabled `telemetry` in the CLI config. Absent or false: the
   * runtime emits no trace events.
   */
  telemetry?: boolean;
  /**
   * Capture settings (docs/adr/0008-telemetry.md, Amendment 2026-10-24),
   * always sent by a CLI that knows them: named execution metadata (on by
   * default), private task context (off by default) and targeted debug capture
   * (off, expiring). Takes precedence over `telemetry`. Never grants
   * maintainer analytics, which the runtime has no way to send.
   */
  capture?: CaptureSettings;
  /** Deliver skill observations to the provider before publishing the terminal turn result. */
  skillTelemetry?: true;
}

/** Keep a possible partial match across pipe chunks. Complete matches are
 * removed before recording or truncating command output. */
export function localOutputRedactor(secrets: () => readonly string[]): (chunk: string, flush?: boolean) => string {
  let pending = "";
  return (chunk, flush = false) => {
    const literals = secrets().flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]);
    const text = literals.reduce((output, secret) => output.replaceAll(secret, "[redacted]"), pending + chunk);
    let end = text.length;
    if (!flush) {
      for (const secret of literals) {
        const first = Math.max(0, text.length - secret.length + 1);
        for (let i = text.indexOf(secret[0]!, first); i !== -1 && i < end; i = text.indexOf(secret[0]!, i + 1)) {
          if (secret.startsWith(text.slice(i))) end = i;
        }
      }
    }
    pending = text.slice(end);
    return text.slice(0, end);
  };
}
