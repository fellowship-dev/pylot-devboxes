import { UsageError } from "../ops/index.js";

/**
 * What the MCP host can take (KTD8), detected from the `initialize`
 * clientInfo. The blocking `wait` tool returns `running` before the host's
 * tool-call limit, never letting the host abort the call:
 *
 * - Claude Code: a ~28 h wall-clock limit and a 30 min stdio idle limit that
 *   progress resets; an interactive session auto-backgrounds a call after
 *   120 s and wakes the agent when it returns. Cap 1500 s.
 * - Codex (`codex-mcp-client`): a wall-clock `tool_timeout_sec` of 300 s
 *   when unset (measured with Codex CLI 0.147.0; its docs say 60 s). Progress
 *   notifications do not extend it, and `startup_timeout_sec` does not affect
 *   it. Cap 250 s, about 17% under the limit, only for `codex-mcp-client`
 *   at or after the measured version; older or other codex-named clients
 *   (whose limit may be the documented 60 s) keep the 50 s cap.
 * - Anything else: undocumented limits, assume ~60 s. Cap 50 s.
 *
 * PYLOT_MCP_WAIT_MAX_S overrides the cap for every host (an operator who
 * changed Codex's tool_timeout_sec, up or down, changes this with it).
 *
 * Claude Code passes CLAUDE_CODE_ENTRYPOINT to the server: "cli" in the
 * interactive terminal, "sdk-cli" under -p (measured on 2.1.299 and 2.1.302).
 * Only the interactive main conversation moves a long call to the background;
 * -p, the SDK, IDE servers and subagent calls block for the whole call. The
 * host gives no sign of whether channels were enabled at launch.
 */

export const CLAUDE_CODE_WAIT_CAP_S = 1500;
export const CODEX_WAIT_CAP_S = 250;
export const DEFAULT_WAIT_CAP_S = 50;
/** The Codex CLI version the 300 s default was measured on. */
export const CODEX_MEASURED_VERSION = "0.147.0";
/** Progress notification period while `wait` blocks, when the call carries a progress token. */
export const PROGRESS_INTERVAL_S = 20;
export const WAIT_MAX_ENV = "PYLOT_MCP_WAIT_MAX_S";

export type HostKind = "claude-code" | "codex" | "other";

export interface Host {
  kind: HostKind;
  /** "name/version" from clientInfo, recorded on devboxes `up` boots; "unknown" before initialize. */
  client: string;
  /** The longest a `wait` call blocks before returning `running`. */
  waitCapS: number;
  progressIntervalS: number;
  /**
   * Whether turn ends are pushed as `notifications/claude/channel` (L1).
   * Claude Code only: it drops them unless channels are enabled, and no
   * other host knows the method.
   */
  channel: boolean;
  /** CLAUDE_CODE_ENTRYPOINT as the host passed it; null when absent. */
  entrypoint: string | null;
  /** Whether the host moves a long call to the background and wakes the agent when it returns (L2). */
  autoBackground: boolean;
  /** When a call moves to the background: CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, else Claude Code's 120 s. */
  backgroundAfterS: number;
}

/** Claude Code's default auto-background threshold. */
export const AUTO_BACKGROUND_DEFAULT_S = 120;

function backgroundAfter(env: Record<string, string | undefined>): number {
  const ms = Number(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS);
  return env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS && Number.isFinite(ms) && ms > 0 ? ms / 1000 : AUTO_BACKGROUND_DEFAULT_S;
}

/** Off unless interactive Claude Code; its documented env switches turn it off or force it on. */
export function autoBackgrounds(kind: HostKind, env: Record<string, string | undefined>): boolean {
  if (kind !== "claude-code") return false;
  if (truthy(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS) || env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS === "0") return false;
  return env.CLAUDE_CODE_ENTRYPOINT === "cli" || truthy(env.CLAUDE_AUTO_BACKGROUND_TASKS);
}

const truthy = (v: string | undefined) => v !== undefined && v !== "" && v !== "0" && v.toLowerCase() !== "false";

/** The channel launch flag a session needs before L1 pushes reach it. */
export const CHANNEL_FLAG = "--dangerously-load-development-channels server:pylot";

/**
 * What this session will do while a turn runs, for next_step; empty on hosts
 * without either wake path, whose agents just loop on wait.
 */
export function wakeAdvice(h: Host): string {
  if (h.kind !== "claude-code") return "";
  const l2 = h.autoBackground
    ? `in this session's main conversation wait moves to the background after ${h.backgroundAfterS} s and wakes you when it returns (a subagent's wait blocks instead)`
    : `this session (${h.entrypoint ?? "unknown entrypoint"}) cannot move MCP calls to the background, so each wait holds it for up to ${h.waitCapS} s and returns running while the turn goes on`;
  return `${l2}; a channel push arrives only if Claude Code was started with ${CHANNEL_FLAG}, so do not end your turn counting on one`;
}

/** PYLOT_MCP_WAIT_MAX_S as seconds, undefined when unset; a usage error when it is not a positive number. */
export function waitCapOverride(env: Record<string, string | undefined>): number | undefined {
  const raw = env[WAIT_MAX_ENV];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${WAIT_MAX_ENV} must be a positive number of seconds (got "${raw}")`);
  return n;
}

export function detectHost(clientInfo: { name?: string; version?: string } | undefined, override?: number, env: Record<string, string | undefined> = {}): Host {
  const name = clientInfo?.name ?? "";
  const kind: HostKind = name === "claude-code" ? "claude-code" : name === "codex-mcp-client" || /^codex/i.test(name) ? "codex" : "other";
  const measuredCodex = name === "codex-mcp-client" && versionAtLeast(clientInfo?.version, CODEX_MEASURED_VERSION);
  const cap = kind === "claude-code" ? CLAUDE_CODE_WAIT_CAP_S : measuredCodex ? CODEX_WAIT_CAP_S : DEFAULT_WAIT_CAP_S;
  return {
    kind,
    client: name ? `${name}${clientInfo?.version ? `/${clientInfo.version}` : ""}` : "unknown",
    waitCapS: override ?? cap,
    progressIntervalS: PROGRESS_INTERVAL_S,
    channel: kind === "claude-code",
    entrypoint: env.CLAUDE_CODE_ENTRYPOINT || null,
    autoBackground: autoBackgrounds(kind, env),
    backgroundAfterS: backgroundAfter(env),
  };
}

/** Numeric dotted-version comparison; false when `version` is missing or not numeric. */
export function versionAtLeast(version: string | undefined, min: string): boolean {
  const parse = (v: string) => v.split(/[.+-]/).slice(0, 3).map((p) => Number(p));
  if (!version) return false;
  const a = parse(version);
  const b = parse(min);
  if (a.length < 3 || a.some((n) => !Number.isInteger(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  return true;
}
