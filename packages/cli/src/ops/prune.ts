import { isAccessDenied, type BuildRef, type BuildStatus, type BuildUse, type DevboxProvider } from "@pylot-devboxes/core";
import { UserError } from "./context.js";

/**
 * `builds prune` (KTD13). Image versions count toward a per-image quota (50
 * on Lambda) and are billed for at least 7 days, so old ones are worth
 * deleting, but never one something may still boot or run:
 *  - the latest succeeded build of each recipe (`up` resolves it, I13), and
 *    of each distinct harness set within it (KTD12; a build without the
 *    marker holds both), so every harness keeps a bootable build;
 *  - a build younger than 7 days (an `up` may have just resolved it);
 *  - a build any VM that is not terminated runs (RUNNING, SUSPENDED, PENDING…);
 *  - a build still in progress;
 *  - a build in a provider state other than FAILED or SUCCESSFUL (unknown,
 *    transitional or DELETE_FAILED): its status may be a fallback guess.
 * Failed builds older than 7 days are deletable: they hold quota too.
 * A dry run is the default; deleting is a separate, explicit step.
 */

export const PRUNE_MIN_AGE_MS = 7 * 24 * 3600_000;

export type PruneAction = "keep" | "delete" | "skip";

export interface PruneRow {
  build: BuildRef;
  action: PruneAction;
  reasons: string[];
}

export interface PrunePlanOptions {
  /** Succeeded builds per recipe kept beyond the safety rules; the latest succeeded is always kept. */
  keep: number;
  now: Date;
}

/** The only provider states prune may delete, by status. A build without `providerState` is judged by its status. */
const DELETABLE_STATE: Partial<Record<BuildStatus, string>> = { failed: "FAILED", succeeded: "SUCCESSFUL" };

/** The provider state stands behind the status (or the provider reports none). */
function stateConfirmed(b: BuildRef): boolean {
  return b.providerState === undefined || b.providerState === DELETABLE_STATE[b.status];
}

/** A build's harness set as a key; a build without the marker holds both. */
function harnessKey(b: BuildRef): string {
  return (b.harnesses ? [...b.harnesses].sort() : ["claude", "codex"]).join(", ");
}

export function planPrune(builds: BuildRef[], uses: BuildUse[], o: PrunePlanOptions): PruneRow[] {
  const byRecipe = new Map<string, BuildRef[]>();
  // Newest first by parsed time; an unreadable time ranks last (and is kept anyway).
  const time = (b: BuildRef) => (Number.isFinite(Date.parse(b.createdAt)) ? Date.parse(b.createdAt) : Number.NEGATIVE_INFINITY);
  const ordered = [...builds].sort((a, b) => time(b) - time(a) || 0);
  for (const b of ordered) byRecipe.set(b.recipe, [...(byRecipe.get(b.recipe) ?? []), b]);
  const rows: PruneRow[] = [];
  for (const [recipe, group] of byRecipe) {
    const succeeded = group.filter((b) => b.status === "succeeded" && !b.removed && stateConfirmed(b));
    // The newest succeeded build of each distinct harness set.
    const latestPerSet = new Map<string, BuildRef>();
    for (const b of succeeded) if (!latestPerSet.has(harnessKey(b))) latestPerSet.set(harnessKey(b), b);
    const unknownVersion = uses.filter((u) => u.recipe === recipe && !u.buildId);
    for (const b of group) {
      if (b.removed) {
        rows.push({ build: b, action: "skip", reasons: ["already deleted or deleting"] });
        continue;
      }
      const reasons: string[] = [];
      if (b.status === "pending" || b.status === "building") reasons.push("build in progress");
      else if (!stateConfirmed(b)) reasons.push(`unknown state ${b.providerState}`);
      const rank = succeeded.indexOf(b);
      if (rank === 0) reasons.push("latest succeeded");
      else if (rank > 0 && latestPerSet.get(harnessKey(b)) === b) reasons.push(`latest succeeded with harnesses ${harnessKey(b)}`);
      else if (rank > 0 && rank < o.keep) reasons.push(`newest ${o.keep} succeeded`);
      const created = Date.parse(b.createdAt);
      if (!Number.isFinite(created)) reasons.push("creation time unknown");
      else if (o.now.getTime() - created < PRUNE_MIN_AGE_MS) reasons.push("younger than 7 days");
      for (const u of uses) if (u.buildId === b.buildId) reasons.push(`in use by ${u.providerId} (${u.state})`);
      for (const u of unknownVersion) reasons.push(`${u.providerId} (${u.state}) runs an unknown version of ${recipe}`);
      if (reasons.length) rows.push({ build: b, action: "keep", reasons });
      else rows.push({ build: b, action: "delete", reasons: [b.status === "failed" ? "failed, older than 7 days" : `beyond the newest ${o.keep} succeeded, older than 7 days`] });
    }
  }
  return rows;
}

type PruneCapable = DevboxProvider & Required<Pick<DevboxProvider, "buildsInUse" | "deleteBuild">>;

/** The provider can list VM use and delete builds; otherwise prune refuses. */
function assertPruneCapable(provider: DevboxProvider): asserts provider is PruneCapable {
  if (typeof provider.buildsInUse !== "function" || typeof provider.deleteBuild !== "function") throw new UserError(`the ${provider.name} provider cannot prune builds`);
}

/** The plan for one region: its builds (one recipe, or all) against the VMs that use them now. */
export async function readPrunePlan(provider: DevboxProvider, o: PrunePlanOptions & { recipe?: string }): Promise<PruneRow[]> {
  assertPruneCapable(provider);
  const [builds, uses] = await Promise.all([provider.listBuilds(o.recipe), provider.buildsInUse()]);
  return planPrune(builds, uses, o);
}

export type PruneResult = "deleted" | "skipped" | "failed" | "not attempted";

export interface PruneOutcome {
  build: BuildRef;
  result: PruneResult;
  message?: string;
}

/**
 * Delete a plan's DELETE rows, one at a time. VM use is read again first, so
 * a box booted from an old build since the plan was read keeps it. A conflict
 * or a version already gone is a skip; AccessDenied stops the region (`denied`).
 */
export async function applyPrune(provider: DevboxProvider, rows: PruneRow[]): Promise<{ outcomes: PruneOutcome[]; denied?: string }> {
  const todo = rows.filter((r) => r.action === "delete");
  if (!todo.length) return { outcomes: [] };
  assertPruneCapable(provider);
  const uses = await provider.buildsInUse();
  const outcomes: PruneOutcome[] = [];
  let denied: string | undefined;
  for (const { build } of todo) {
    if (denied) {
      outcomes.push({ build, result: "not attempted", message: "access denied earlier in this region" });
      continue;
    }
    const using = uses.filter((u) => u.buildId === build.buildId || (!u.buildId && u.recipe === build.recipe));
    if (using.length) {
      outcomes.push({ build, result: "skipped", message: `now in use by ${using.map((u) => `${u.providerId} (${u.state})`).join(", ")}` });
      continue;
    }
    try {
      const r = await provider.deleteBuild(build.buildId);
      outcomes.push(r.deleted ? { build, result: "deleted" } : { build, result: "skipped", message: r.reason });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcomes.push({ build, result: "failed", message });
      if (isAccessDenied(err)) denied = message;
    }
  }
  return { outcomes, ...(denied ? { denied } : {}) };
}
