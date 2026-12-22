import { parseRuntimeInfo, RERUN_CAPABILITY, type BootFailure, type RerunStage, type RerunStatus } from "@pylot-devboxes/core";
import { shortId } from "../format.js";
import { RuntimeHttpError } from "../runtime-client.js";
import { UsageError, type OpsContext } from "./context.js";
import { RuntimeRefused } from "./exec.js";
import { ensureAwake, type AwakeOptions } from "./guard.js";
import { observeRuntime } from "./runtime-info.js";

/**
 * Manual recovery (#17): after a setup, start hook or readiness failure the
 * box stays diagnosable; the operator inspects and repairs it (exec, prompt),
 * then reruns the failed stage in place, without a rebuild. The runtime runs
 * that stage, the ones after it and the readiness check, and reports ready
 * only once the check passes. Never wakes a suspended box (KTD3).
 */
export async function startRerun(ctx: OpsContext, devboxId: string, stage: RerunStage, awake: AwakeOptions = {}): Promise<RerunStatus> {
  const info = await ensureAwake(ctx, devboxId, awake);
  const rc = await ctx.client(devboxId, { info });
  const status = await rc.status();
  await observeRuntime(ctx, info, status);
  const runtime = parseRuntimeInfo(status.runtime);
  if (!runtime?.capabilities.includes(RERUN_CAPABILITY)) {
    throw new UsageError(
      `devbox ${shortId(devboxId)} runs a runtime${runtime ? ` (${runtime.version})` : ""} without rerun; repair it by hand (pylot devbox exec ${shortId(devboxId)} -- bash .devbox/start.sh), or rebuild the image with this pylot (pylot devbox build ${info.recipe}) and boot a new devbox`,
    );
  }
  try {
    return await rc.rerun({ stage });
  } catch (err) {
    if (err instanceof RuntimeHttpError && (err.status === 400 || err.status === 409)) throw new RuntimeRefused(runtimeMessage(err), err.status, err.path);
    throw err;
  }
}

function runtimeMessage(err: RuntimeHttpError): string {
  const body = err.message.replace(/^runtime [^:]+: HTTP \d+: ?/, "");
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // not JSON
  }
  return body || err.message;
}

/** The stage to rerun after a failure: the failed stage itself (services are restarted with "start"). */
export function rerunStageFor(failure: Pick<BootFailure, "stage">): RerunStage {
  return failure.stage === "setup-hook" ? "setup" : failure.stage === "ready-check" ? "ready" : "start";
}

/** What failed, in words: the four classes of #17. */
export function failureClass(failure: Pick<BootFailure, "kind" | "diagnosable">): string {
  if (failure.kind === "control") return "control runtime failed (no agent or exec)";
  if (failure.kind === "app") return "application not ready (the VM and control runtime are healthy)";
  return failure.diagnosable ? "repository setup failed (the VM and control runtime are healthy)" : "repository setup failed before the repos were in place (no agent or exec)";
}
