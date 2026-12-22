import { parseRuntimeInfo, type DevboxInfo, type RuntimeStatus } from "@pylot-devboxes/core";
import type { OpsContext } from "./context.js";

/**
 * Record a ready runtime's capability report into devbox metadata the first
 * time any operation observes one (KTD4), so later callers decide without
 * waking a suspended box. A status without the field marks a legacy runtime
 * (null). No-op once recorded, before ready, or when the provider has no store.
 */
export async function observeRuntime(ctx: Pick<OpsContext, "provider">, info: DevboxInfo | undefined, status: RuntimeStatus): Promise<void> {
  if (!info || info.runtime !== undefined || status.phase !== "ready") return;
  const provider = await ctx.provider();
  if (typeof provider.recordRuntime !== "function") return;
  try {
    await provider.recordRuntime(info.devboxId, parseRuntimeInfo(status.runtime) ?? null);
  } catch {
    // Best effort: the verb's own result stands, and the next observation records it.
  }
}

/** How the runtime authenticates lifecycle hook calls (KTD17); "degraded" is weaker than intended. */
export type HookAuth = "uid" | "degraded" | "bearer";
const HOOK_AUTH: ReadonlySet<string> = new Set<HookAuth>(["uid", "degraded", "bearer"]);

/**
 * The runtime's hook authentication mode from /v1/status, read defensively:
 * undefined for a runtime that predates the field or reports an unknown value.
 */
export function hookAuthOf(status: Pick<RuntimeStatus, "runtime">): HookAuth | undefined {
  const v = (status.runtime as { hookAuth?: unknown } | undefined)?.hookAuth;
  return typeof v === "string" && HOOK_AUTH.has(v) ? (v as HookAuth) : undefined;
}
