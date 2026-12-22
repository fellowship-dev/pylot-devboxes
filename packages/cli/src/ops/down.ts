import { DevboxNotFoundError, DevboxProviderError, type DevboxInfo, type DevboxState } from "@pylot-devboxes/core";
import type { OpsContext } from "./context.js";

/** KTD5: `down` waits this long for confirmed termination unless --timeout extends it. */
export const DOWN_DEFAULT_TIMEOUT_MS = 40_000;

/** Polling backoff for providers that cannot confirm termination themselves. */
const POLL_BASE_MS = 500;
const POLL_CAP_MS = 5_000;

export interface DownOptions {
  /** How long to wait for confirmation, from the call. Default DOWN_DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Jitter source in [0, 1). */
  random?: () => number;
}

export interface DownResult {
  /** The provider confirmed the box is terminated or no longer known. */
  verified: boolean;
  /** The last state observed; "terminated" when verified. */
  state?: DevboxState;
  /** The provider's own (AWS-generated) reason for that state, when it gave one. */
  stateReason?: string;
}

/**
 * Terminate a devbox and confirm it within the deadline (KTD5). The provider
 * verifies when it can; otherwise this polls provider.get with jittered
 * backoff until the box reads terminated or unknown. Unverified is a result,
 * not an error: the caller reports exit 5.
 */
export async function down(ctx: Pick<OpsContext, "provider" | "clock">, devboxId: string, opts: DownOptions = {}): Promise<DownResult> {
  const provider = await ctx.provider();
  const timeoutMs = Math.max(0, opts.timeoutMs ?? DOWN_DEFAULT_TIMEOUT_MS);
  const random = opts.random ?? Math.random;
  const deadline = ctx.clock.now().getTime() + timeoutMs;
  let res;
  try {
    res = await provider.terminate(devboxId, { waitMs: timeoutMs });
  } catch (err) {
    if (err instanceof DevboxNotFoundError) return { verified: true, state: "terminated" };
    throw err;
  }
  if (res) return res;
  let pollMs = POLL_BASE_MS;
  let last: DevboxInfo | undefined;
  for (;;) {
    try {
      last = await provider.get(devboxId);
      if (!last || last.state === "terminated") return { verified: true, state: "terminated", ...(last?.stateReason ? { stateReason: last.stateReason } : {}) };
    } catch (err) {
      // A failed read proves nothing either way; keep polling until the deadline.
      if (!(err instanceof DevboxProviderError) || err.kind !== "transient") throw err;
    }
    const remaining = deadline - ctx.clock.now().getTime();
    if (remaining <= 0) return { verified: false, ...(last ? { state: last.state } : {}), ...(last?.stateReason ? { stateReason: last.stateReason } : {}) };
    await ctx.clock.sleep(Math.min(remaining, Math.floor(pollMs / 2 + (random() * pollMs) / 2)));
    pollMs = Math.min(POLL_CAP_MS, pollMs * 1.5);
  }
}

/**
 * Persist a terminal stateReason that `status` observed (I12): AWS forgets
 * terminated VMs after about a day. `ls` never calls this; it only displays.
 * Best effort, a no-op for live boxes or providers without the hook.
 */
export async function observeStateReason(ctx: Pick<OpsContext, "provider">, info: DevboxInfo | undefined): Promise<void> {
  if (!info?.stateReason || info.state !== "terminated") return;
  const provider = await ctx.provider();
  if (typeof provider.recordStateReason !== "function") return;
  try {
    await provider.recordStateReason(info.devboxId, info.stateReason);
  } catch {
    // The status result stands; the next observation records it.
  }
}

/**
 * down found the box already terminated (a rerun after an unverified down):
 * mark its metadata terminated, with the substrate's reason, as a verified
 * down would have. Best effort; the provider confirms the VM is gone first.
 */
export async function observeTerminated(ctx: Pick<OpsContext, "provider">, info: DevboxInfo | undefined): Promise<void> {
  if (info?.state !== "terminated") return;
  const provider = await ctx.provider();
  if (typeof provider.recordTerminated !== "function") return;
  try {
    await provider.recordTerminated(info.devboxId);
  } catch {
    // down's result stands; the next down or status records it.
  }
}

/**
 * The substrate's stateReason as a short, single-line display string. It is
 * AWS-generated text about the VM (e.g. "Run lifecycle hook timed out. ..."),
 * not text produced inside the devbox; this only bounds its size and strips
 * control characters as defense in depth.
 */
export function displayStateReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = reason.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  if (!clean) return undefined;
  return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
}
