/**
 * The one exit-code table (KTD2) for wait, prompt --wait, watch, exec, down
 * and MCP results. Verbs return these names; run() maps thrown errors onto
 * them: DevboxUnavailable 3, ResumeFailed 3 or 1, UsageError, CapabilityError
 * and commander parse errors 2, anything else 1. `up --wait` and `resume
 * --wait` exit 3 when the box stops being live.
 *
 * `turn` keeps its historical codes (done/running/queued 0, failed/aborted 1)
 * because scripts/live-release-check.mjs pins them. `down` exits TIMEOUT when
 * termination was requested but not verified within its deadline (KTD5).
 */
export const EXIT = {
  /** The operation or turn finished successfully. */
  DONE: 0,
  /** The turn or operation failed. */
  FAILED: 1,
  /** Usage error, or a capability this provider or runtime does not have. */
  USAGE: 2,
  /** The devbox is gone or suspended; the outcome is unknown and nothing was woken. */
  GONE: 3,
  /** The runtime stayed unreachable after retries. */
  UNREACHABLE: 4,
  /** Still running at --timeout, or `down` requested but not verified. */
  TIMEOUT: 5,
  /** exec: the command ran past its timeout (GNU timeout convention). */
  EXEC_TIMEOUT: 124,
  /** The turn or command was aborted. */
  ABORTED: 130,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];
