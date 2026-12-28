import { CapabilityError, type DevboxEndpoint, type DevboxInfo, type DevboxProvider, type DevboxState } from "@pylot-devboxes/core";
import { EXIT } from "../exit-codes.js";
import { endpointCache } from "../forward.js";
import { shortId } from "../format.js";
import type { RuntimeClient } from "../runtime-client.js";
import type { ClientOptions, EventSink, OpsContext, OpsDeps } from "./context.js";
import { waitReady, type ReadyResult } from "./up.js";

/**
 * Never wake implicitly (KTD3). Lambda MicroVMs auto-resume on any proxied
 * request, so every per-id path that would call the runtime checks provider
 * state first and refuses a box that is not awake. `--resume` opts in.
 */

/** States in which the runtime is awake or already waking: runtime calls cannot wake anything. */
const AWAKE: ReadonlySet<DevboxState> = new Set(["booting", "ready", "resuming"]);
const ASLEEP: ReadonlySet<DevboxState> = new Set(["suspending", "suspended"]);

/** The box is suspended or gone; no runtime call was made. Exits EXIT.GONE. */
export class DevboxUnavailable extends Error {
  readonly exitCode = EXIT.GONE;
  constructor(
    readonly devboxId: string,
    readonly state: DevboxState | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "DevboxUnavailable";
  }
}

/** --resume resumed the box but its runtime did not come back ready. */
export class ResumeFailed extends Error {
  /** Gone (3) if the box stopped being live, else failed (1); `resume --wait` and `up --wait` exit the same way. */
  readonly exitCode: number;
  constructor(
    readonly devboxId: string,
    readonly ready: Exclude<ReadyResult, { status: "ready" }>,
  ) {
    super(`devbox ${shortId(devboxId)} did not become ready after resume (${ready.status === "not-live" ? ready.state : ready.status})${ready.status === "failed" && ready.error ? `: ${ready.error}` : ""}`);
    this.name = "ResumeFailed";
    this.exitCode = ready.status === "not-live" ? EXIT.GONE : EXIT.FAILED;
  }
}

export interface AwakeOptions {
  /** The caller's provider read, when it just made one; otherwise the guard reads state itself. */
  info?: DevboxInfo;
  /** Resume a suspended box instead of refusing it. */
  resume?: boolean;
  /** Whether the verb accepts --resume, for the hint. */
  resumable?: boolean;
  onEvent?: EventSink;
}

function unavailable(id: string, state: DevboxState | "unknown", resumable: boolean): DevboxUnavailable {
  const s = shortId(id);
  if (ASLEEP.has(state as DevboxState)) {
    return new DevboxUnavailable(id, state, `devbox ${s} is ${state}; its runtime was not contacted, so it stays asleep. Resume it first: pylot devbox resume ${s} --wait${resumable ? " (or pass --resume)" : ""}`);
  }
  if (state === "failed") return new DevboxUnavailable(id, state, `devbox ${s} is failed; there is no runtime to reach. See why: pylot devbox logs ${s}`);
  return new DevboxUnavailable(id, state, `devbox ${s} is ${state}; its turns are gone with it. Continue its session in a new devbox: pylot devbox resume ${s}`);
}

/** The box's provider state when it is awake; DevboxUnavailable otherwise. */
function assertAwake(provider: DevboxProvider, id: string, info: DevboxInfo | undefined, resumable: boolean): DevboxInfo {
  if (!info) throw new DevboxUnavailable(id, "unknown", `devbox ${shortId(id)} is not known to the ${provider.name} provider`);
  if (!AWAKE.has(info.state)) throw unavailable(id, info.state, resumable);
  return info;
}

/**
 * Throws DevboxUnavailable unless the box is awake. With resume, a suspended
 * box is resumed and waited on until its runtime reports ready.
 */
export async function ensureAwake(ctx: OpsContext, id: string, opts: AwakeOptions = {}): Promise<DevboxInfo> {
  const provider = await ctx.provider();
  const info = opts.info ?? (await provider.get(id));
  if (!opts.resume || !info || !ASLEEP.has(info.state)) return assertAwake(provider, id, info, opts.resumable ?? false);
  if (!provider.capabilities.suspendResume || !provider.resume) throw new CapabilityError(provider.name, "resume");
  const onEvent = opts.onEvent ?? (() => undefined);
  onEvent({ type: "devbox.phase", devboxId: id, phase: "resuming" });
  await provider.resume(id);
  const ready = await waitReady(ctx, id, onEvent);
  if (ready.status !== "ready") throw new ResumeFailed(id, ready);
  return (await provider.get(id)) ?? info;
}

/**
 * The one runtime client source every operation uses (KTD3, KTD9): one
 * endpoint/token cache per devbox, kept in process only and refreshed before
 * the endpoint's expiresAt, and the never-wake check in front of it, so no
 * verb can reach the runtime of a sleeping box by accident (Lambda MicroVMs
 * auto-resume on any proxied request). Only opts.allowWake skips the check.
 * Header handling (the runtime-control header only on renewal and exec
 * requests) stays in the client.
 */
export function runtimeClients(deps: Pick<OpsDeps, "provider" | "runtimeClient" | "clock">): (devboxId: string, opts?: ClientOptions) => Promise<RuntimeClient> {
  const endpoints = new Map<string, (refresh?: boolean) => Promise<DevboxEndpoint>>();
  return async (devboxId, opts = {}) => {
    const provider = await deps.provider();
    if (!opts.allowWake) assertAwake(provider, devboxId, opts.info ?? (await provider.get(devboxId)), opts.resumable ?? false);
    let endpoint = endpoints.get(devboxId);
    if (!endpoint) {
      endpoint = endpointCache(async () => provider.endpoint(devboxId), () => deps.clock.now());
      endpoints.set(devboxId, endpoint);
    }
    return deps.runtimeClient(await endpoint(opts.fresh), opts.fetchImpl);
  };
}
