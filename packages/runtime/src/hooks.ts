import { CaptureSettingsSchema, HarnessIdSchema, SecretVisibilitySchema, LIFECYCLE_HOOK_PREFIX, LIFECYCLE_HOOKS, type BootPayload, type LifecycleHook } from "@pylot-devboxes/core";
import type { DevboxRuntime } from "./runtime.js";
import type { Logger } from "./system.js";

/**
 * AWS Lambda MicroVMs lifecycle hooks
 * (https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html#microvms-launching-lifecycle-hooks,
 * https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html#microvms-images-build-hooks).
 *
 * Verified contract: Lambda sends `POST /aws/lambda-microvms/runtime/v1/<hook>`
 * on the configured hooks port. `/run` carries
 * `{"microvmId": "...", "runHookPayload": "<string>"}`; our string is the
 * BootPayload JSON. External traffic is forwarded only after `/run` returns
 * 200. `/ready` and `/validate` (image build) may answer 503 to be retried
 * until their timeout and must answer immediately rather than hold the request.
 *
 * Assumed (not documented): the status Lambda expects from a failed hook other
 * than 200/503, and whether `/run` may block for the whole boot. We therefore
 * return 200 from `/run` as soon as the payload is accepted and boot
 * asynchronously; clients poll GET /v1/status for the boot phase.
 *
 * The bare paths (`/run`, `/resume`, ...) are also accepted for the local
 * provider, which posts the BootPayload JSON directly.
 *
 * Who may call `run`/`resume`/`suspend`/`terminate` is decided before these
 * handlers run (hook-caller.ts, KTD17).
 */

export interface HookResponse {
  status: number;
  body: unknown;
}

export interface HookOptions {
  logger: Logger;
  /** Image-build validation (e.g. required binaries present). Return an error string to fail. */
  validate?: () => Promise<string | undefined>;
  resumeTimeoutMs?: number;
  /** How long a suspend lets running execs finish before killing them (KTD6). Default 10 s. */
  suspendExecGraceMs?: number;
}

export function matchHook(path: string): LifecycleHook | undefined {
  const name = path.startsWith(`${LIFECYCLE_HOOK_PREFIX}/`) ? path.slice(LIFECYCLE_HOOK_PREFIX.length + 1) : path.startsWith("/") ? path.slice(1) : undefined;
  return (LIFECYCLE_HOOKS as readonly string[]).includes(name ?? "") ? (name as LifecycleHook) : undefined;
}

export class BootPayloadError extends Error {}

/** Accepts the Lambda run-hook envelope or a bare BootPayload. */
export function parseRunBody(body: unknown): { payload: BootPayload; microvmId?: string } {
  if (!body || typeof body !== "object") throw new BootPayloadError("run hook body must be a JSON object");
  const envelope = body as { microvmId?: unknown; runHookPayload?: unknown };
  let candidate: unknown = body;
  if ("runHookPayload" in envelope) {
    if (typeof envelope.runHookPayload !== "string") throw new BootPayloadError("runHookPayload must be a string");
    try {
      candidate = JSON.parse(envelope.runHookPayload);
    } catch {
      throw new BootPayloadError("runHookPayload is not JSON");
    }
  }
  return { payload: validateBootPayload(candidate), microvmId: typeof envelope.microvmId === "string" ? envelope.microvmId : undefined };
}

export function validateBootPayload(v: unknown): BootPayload {
  const p = v as Partial<BootPayload> | null;
  const missing: string[] = [];
  if (!p || typeof p !== "object") throw new BootPayloadError("boot payload must be an object");
  for (const k of ["devboxId", "recipe", "harness", "brokerUrl", "sessionToken", "llmToken"] as const) if (typeof p[k] !== "string" || !p[k]) missing.push(k);
  if (!Array.isArray(p.repos) || p.repos.length === 0) missing.push("repos");
  if (missing.length) throw new BootPayloadError(`boot payload missing or invalid: ${missing.join(", ")}`);
  if (!HarnessIdSchema.safeParse(p.harness).success) throw new BootPayloadError(`unknown harness "${p.harness}"`);
  if (p.skillTelemetry !== undefined) {
    const capture = CaptureSettingsSchema.safeParse(p.capture);
    if (p.skillTelemetry !== true || !capture.success || !capture.data.metadata || capture.data.context || capture.data.debug) {
      throw new BootPayloadError("skill telemetry requires metadata-only capture");
    }
  }
  if (p.harnessAccess !== undefined && p.harnessAccess !== "proxy" && p.harnessAccess !== "direct") {
    throw new BootPayloadError(`unknown harnessAccess "${p.harnessAccess as string}"`);
  }
  if (p.github !== undefined && p.github !== "proxy" && p.github !== "helper") throw new BootPayloadError(`unknown github mode "${p.github as string}"`);
  if (p.runtimeControlToken !== undefined && (typeof p.runtimeControlToken !== "string" || !/^[a-f0-9]{64}$/.test(p.runtimeControlToken))) {
    throw new BootPayloadError("invalid runtime control capability");
  }
  for (const k of ["setupRun", "startRun", "readyHook", "readyRun"] as const) {
    if (p[k] !== undefined && typeof p[k] !== "string") throw new BootPayloadError(`${k} must be a string`);
  }
  if (p.readyTimeoutSeconds !== undefined && (typeof p.readyTimeoutSeconds !== "number" || !Number.isInteger(p.readyTimeoutSeconds) || p.readyTimeoutSeconds < 1)) {
    throw new BootPayloadError("readyTimeoutSeconds must be a positive whole number");
  }
  if (p.build !== undefined && (!p.build || typeof p.build !== "object" || typeof p.build.buildId !== "string")) throw new BootPayloadError("build must be {buildId, imageRef?}");
  if (p.secrets !== undefined) {
    if (!p.secrets || typeof p.secrets !== "object" || Array.isArray(p.secrets)) throw new BootPayloadError("secrets must be a map of NAME → visibility");
    for (const [name, vis] of Object.entries(p.secrets)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || !SecretVisibilitySchema.safeParse(vis).success) throw new BootPayloadError(`invalid visibility for secret ${name}`);
    }
  }
  return {
    ...p,
    services: p.services ?? [],
    setupHook: p.setupHook ?? ".devbox/setup.sh",
    startHook: p.startHook ?? ".devbox/start.sh",
    harnessAccess: p.harnessAccess ?? "proxy",
    github: p.github ?? "proxy",
  } as BootPayload;
}

export async function handleHook(name: LifecycleHook, body: unknown, runtime: DevboxRuntime, opts: HookOptions): Promise<HookResponse> {
  try {
    switch (name) {
      case "ready":
        // Image build. Without a bake: up and listening in phase "waiting". With one: 503 until baked.
        return runtime.readyCheck();
      case "validate": {
        const err = await opts.validate?.();
        return err ? { status: 500, body: { error: err } } : { status: 200, body: { valid: true } };
      }
      case "run": {
        let parsed;
        try {
          parsed = parseRunBody(body);
        } catch (err) {
          return { status: 400, body: { error: (err as Error).message } };
        }
        runtime.start(parsed.payload);
        opts.logger.info("run hook accepted", { devboxId: parsed.payload.devboxId, microvmId: parsed.microvmId });
        return { status: 200, body: { accepted: true, devboxId: parsed.payload.devboxId } };
      }
      case "resume":
        await runtime.onResume(opts.resumeTimeoutMs ?? 60_000);
        return { status: 200, body: { resumed: true } };
      case "suspend":
      case "terminate": {
        runtime.assertMaintenanceIdle();
        await runtime.stopExecs(name, opts.suspendExecGraceMs ?? 10_000);
        const report = await runtime.checkpoint(name);
        return { status: 200, body: { persisted: report?.ok ?? false, ...(report ? { result: report } : {}) } };
      }
    }
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 409) return { status: 409, body: { error: (err as Error).message } };
    // Lifecycle hooks never fail the transition because of our own errors.
    opts.logger.error("hook failed", { hook: name, error: (err as Error).message });
    return { status: 200, body: { error: (err as Error).message } };
  }
}
