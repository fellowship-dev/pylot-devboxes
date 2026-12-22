import type { DevboxState } from "./provider.js";
import type { TurnStatus } from "./runtime-api.js";

/**
 * Pure state machines. Providers map substrate states onto DevboxState; the
 * runtime drives TurnStatus. Illegal transitions throw so bugs surface early.
 */

const DEVBOX_TRANSITIONS: Record<DevboxState, readonly DevboxState[]> = {
  booting: ["ready", "failed", "terminating"],
  ready: ["suspending", "terminating", "failed"],
  suspending: ["suspended", "failed", "terminating"],
  suspended: ["resuming", "terminating", "terminated"],
  resuming: ["ready", "failed", "terminating"],
  terminating: ["terminated", "failed"],
  terminated: [],
  failed: ["terminating", "terminated"],
};

const TURN_TRANSITIONS: Record<TurnStatus, readonly TurnStatus[]> = {
  queued: ["running", "aborted"],
  running: ["done", "failed", "aborted"],
  done: [],
  failed: [],
  aborted: [],
};

export class TransitionError extends Error {
  constructor(kind: string, from: string, to: string) {
    super(`illegal ${kind} transition ${from} -> ${to}`);
    this.name = "TransitionError";
  }
}

export function canTransitionDevbox(from: DevboxState, to: DevboxState): boolean {
  return from === to || DEVBOX_TRANSITIONS[from].includes(to);
}

export function transitionDevbox(from: DevboxState, to: DevboxState): DevboxState {
  if (!canTransitionDevbox(from, to)) throw new TransitionError("devbox", from, to);
  return to;
}

export function transitionTurn(from: TurnStatus, to: TurnStatus): TurnStatus {
  if (!TURN_TRANSITIONS[from].includes(to)) throw new TransitionError("turn", from, to);
  return to;
}

export function isTerminalTurn(s: TurnStatus): boolean {
  return TURN_TRANSITIONS[s].length === 0;
}

export function isLiveDevbox(s: DevboxState): boolean {
  return s !== "terminated" && s !== "failed";
}

/**
 * Decide how `resume` should proceed. Before the lifetime cap a suspended
 * devbox resumes natively; after it, a fresh devbox restores from persisted
 * session state (docs/adr/0004-persistence.md).
 */
export function resumeStrategy(input: {
  state: DevboxState;
  createdAt: string;
  maxLifetimeSeconds: number;
  now: Date;
  supportsSuspendResume: boolean;
  /** Seconds of headroom required to make a native resume worthwhile. */
  minHeadroomSeconds?: number;
}): "native" | "restore" | "noop" {
  if (input.state === "ready" || input.state === "resuming" || input.state === "booting") return "noop";
  const ageSeconds = (input.now.getTime() - new Date(input.createdAt).getTime()) / 1000;
  const headroom = input.maxLifetimeSeconds - ageSeconds;
  const min = input.minHeadroomSeconds ?? 600;
  if (input.state === "suspended" && input.supportsSuspendResume && headroom > min) return "native";
  return "restore";
}
