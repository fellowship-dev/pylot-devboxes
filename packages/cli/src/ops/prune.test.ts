import { isAccessDenied, type BuildRef, type BuildUse, type DeleteBuildResult, type DevboxProvider } from "@pylot-devboxes/core";
import { describe, expect, it } from "vitest";
import { applyPrune, planPrune, PRUNE_MIN_AGE_MS, readPrunePlan } from "./prune.js";

const NOW = new Date("2026-10-17T12:00:00Z");
const days = (d: number) => new Date(NOW.getTime() - d * 24 * 3600_000).toISOString();
const build = (buildId: string, createdAt: string, status: BuildRef["status"] = "succeeded", over: Partial<BuildRef> = {}): BuildRef => ({
  buildId,
  recipe: buildId.split("@")[0]!,
  imageRef: `img-${buildId}`,
  status,
  createdAt,
  ...over,
});
const plan = (builds: BuildRef[], uses: BuildUse[] = [], keep = 1) =>
  Object.fromEntries(planPrune(builds, uses, { keep, now: NOW }).map((r) => [r.build.buildId, `${r.action}: ${r.reasons.join("; ")}`]));

describe("planPrune (KTD13)", () => {
  it("keeps the latest succeeded build, builds younger than 7 days and builds beyond --keep only when old", () => {
    expect(PRUNE_MIN_AGE_MS).toBe(7 * 24 * 3600_000);
    expect(
      plan([build("web@5", days(1)), build("web@4", days(6.9)), build("web@3", days(8)), build("web@2", days(20)), build("web@1", days(30))], [], 2),
    ).toEqual({
      "web@5": "keep: latest succeeded; younger than 7 days",
      "web@4": "keep: newest 2 succeeded; younger than 7 days",
      "web@3": "delete: beyond the newest 2 succeeded, older than 7 days",
      "web@2": "delete: beyond the newest 2 succeeded, older than 7 days",
      "web@1": "delete: beyond the newest 2 succeeded, older than 7 days",
    });
  });

  it("never deletes the latest succeeded build, however old, even with --keep 0", () => {
    expect(plan([build("web@3", days(40), "failed"), build("web@2", days(50)), build("web@1", days(60))], [], 0)).toEqual({
      "web@3": "delete: failed, older than 7 days",
      "web@2": "keep: latest succeeded",
      "web@1": "delete: beyond the newest 0 succeeded, older than 7 days",
    });
  });

  it("keeps builds in use by a RUNNING, SUSPENDED or PENDING VM, and every build when a VM's version is unknown", () => {
    const builds = [build("web@3", days(10)), build("web@2", days(20)), build("web@1", days(30)), build("api@2", days(10)), build("api@1", days(30))];
    expect(
      plan(builds, [
        { recipe: "web", buildId: "web@2", providerId: "vm-1", state: "RUNNING" },
        { recipe: "web", buildId: "web@1", providerId: "vm-2", state: "SUSPENDED" },
        { recipe: "api", providerId: "vm-3", state: "PENDING" },
      ]),
    ).toEqual({
      "web@3": "keep: latest succeeded",
      "web@2": "keep: in use by vm-1 (RUNNING)",
      "web@1": "keep: in use by vm-2 (SUSPENDED)",
      "api@2": "keep: latest succeeded; vm-3 (PENDING) runs an unknown version of api",
      "api@1": "keep: vm-3 (PENDING) runs an unknown version of api",
    });
  });

  it("deletes failed builds only once older than 7 days, keeps builds in progress and skips removed ones", () => {
    expect(
      plan([
        build("web@6", days(0.1), "building"),
        build("web@5", days(1), "failed"),
        build("web@4", days(2)),
        build("web@3", days(9), "failed"),
        build("web@2", days(10), "failed", { removed: true }),
        build("web@1", days(11), "pending"),
      ]),
    ).toEqual({
      "web@6": "keep: build in progress; younger than 7 days",
      "web@5": "keep: younger than 7 days",
      "web@4": "keep: latest succeeded; younger than 7 days",
      "web@3": "delete: failed, older than 7 days",
      "web@2": "skip: already deleted or deleting",
      "web@1": "keep: build in progress",
    });
  });

  it("keeps the latest succeeded build of each distinct harness set, a legacy build counting as both", () => {
    expect(
      plan([
        build("web@6", days(10), "succeeded", { harnesses: ["claude"] }),
        build("web@5", days(11), "succeeded", { harnesses: ["claude"] }),
        build("web@4", days(12), "succeeded", { harnesses: ["claude", "codex"] }),
        build("web@3", days(13), "succeeded", { harnesses: ["codex"] }),
        build("web@2", days(14)),
        build("web@1", days(15), "succeeded", { harnesses: ["codex"] }),
      ]),
    ).toEqual({
      "web@6": "keep: latest succeeded",
      "web@5": "delete: beyond the newest 1 succeeded, older than 7 days",
      "web@4": "keep: latest succeeded with harnesses claude, codex",
      "web@3": "keep: latest succeeded with harnesses codex",
      // A legacy build (no marker) holds both: web@4 already keeps that set.
      "web@2": "delete: beyond the newest 1 succeeded, older than 7 days",
      "web@1": "delete: beyond the newest 1 succeeded, older than 7 days",
    });
    // The only build carrying codex is a legacy one: it is kept.
    expect(plan([build("web@2", days(10), "succeeded", { harnesses: ["claude"] }), build("web@1", days(20))])).toEqual({
      "web@2": "keep: latest succeeded",
      "web@1": "keep: latest succeeded with harnesses claude, codex",
    });
  });

  it("deletes only explicit FAILED or SUCCESSFUL provider states; any other state is kept and never silently ranked", () => {
    expect(
      plan([
        build("web@5", days(10), "failed", { providerState: "WEIRD_NEW_STATE" }),
        build("web@4", days(20), "succeeded", { providerState: "SUCCESSFUL" }),
        build("web@3", days(30), "failed", { providerState: "DELETE_FAILED" }),
        build("web@2", days(40), "failed", { providerState: "FAILED" }),
        build("web@1", days(50), "succeeded", { providerState: "SUCCESSFUL" }),
      ]),
    ).toEqual({
      "web@5": "keep: unknown state WEIRD_NEW_STATE",
      "web@4": "keep: latest succeeded",
      "web@3": "keep: unknown state DELETE_FAILED",
      "web@2": "delete: failed, older than 7 days",
      "web@1": "delete: beyond the newest 1 succeeded, older than 7 days",
    });
  });

  it("plans each recipe on its own and keeps a build whose creation time is unreadable", () => {
    expect(plan([build("api@1", days(30)), build("web@2", days(30)), build("web@1", "not a date")])).toEqual({
      "api@1": "keep: latest succeeded",
      "web@2": "keep: latest succeeded",
      "web@1": "keep: creation time unknown",
    });
  });
});

/** A provider with builds, VMs and a scripted delete. */
function fakeProvider(o: { builds: BuildRef[]; uses?: BuildUse[][]; del?: (id: string) => Promise<DeleteBuildResult> }) {
  const deleted: string[] = [];
  let reads = 0;
  const p = {
    name: "fake",
    listBuilds: async (recipe?: string) => o.builds.filter((b) => !recipe || b.recipe === recipe),
    buildsInUse: async () => o.uses?.[Math.min(reads++, (o.uses?.length ?? 1) - 1)] ?? [],
    deleteBuild: async (id: string) => {
      const r = o.del ? await o.del(id) : ({ deleted: true } as const);
      if (r.deleted) deleted.push(id);
      return r;
    },
  } as unknown as DevboxProvider;
  return { p, deleted };
}

describe("readPrunePlan / applyPrune", () => {
  const builds = [build("web@3", days(10)), build("web@2", days(20)), build("web@1", days(30)), build("api@1", days(30))];

  it("reads one recipe's builds, or every recipe's, and refuses a provider that cannot prune", async () => {
    const { p } = fakeProvider({ builds });
    expect((await readPrunePlan(p, { recipe: "web", keep: 1, now: NOW })).map((r) => r.build.buildId)).toEqual(["web@3", "web@2", "web@1"]);
    expect((await readPrunePlan(p, { keep: 1, now: NOW })).map((r) => r.build.buildId).sort()).toEqual(["api@1", "web@1", "web@2", "web@3"]);
    const bare = { name: "bare", listBuilds: async () => builds } as unknown as DevboxProvider;
    await expect(readPrunePlan(bare, { keep: 1, now: NOW })).rejects.toThrow("the bare provider cannot prune builds");
  });

  it("deletes only the DELETE rows, skips a conflict, and re-checks use right before deleting", async () => {
    const { p, deleted } = fakeProvider({
      builds,
      uses: [[], [{ recipe: "web", buildId: "web@1", providerId: "vm-9", state: "PENDING" }]],
      del: async (id) => (id === "web@2" ? { deleted: false, reason: "ConflictException: busy" } : { deleted: true }),
    });
    const rows = await readPrunePlan(p, { recipe: "web", keep: 1, now: NOW });
    expect(rows.filter((r) => r.action === "delete").map((r) => r.build.buildId)).toEqual(["web@2", "web@1"]);
    const res = await applyPrune(p, rows);
    expect(deleted).toEqual([]);
    expect(res.outcomes.map((o) => [o.build.buildId, o.result, o.message])).toEqual([
      ["web@2", "skipped", "ConflictException: busy"],
      ["web@1", "skipped", "now in use by vm-9 (PENDING)"],
    ]);
    expect(res.denied).toBeUndefined();
  });

  it("stops a region at AccessDenied and reports the rest as not attempted; other failures continue", async () => {
    const denied = Object.assign(new Error("lambda-microvm deleteBuild failed: AccessDeniedException: no"), { cause: { name: "AccessDeniedException" } });
    const { p, deleted } = fakeProvider({
      builds: [build("web@4", days(10)), build("web@3", days(20)), build("web@2", days(30)), build("web@1", days(40))],
      del: async (id) => {
        if (id === "web@3") throw new Error("throttled");
        if (id === "web@2") throw denied;
        return { deleted: true };
      },
    });
    const res = await applyPrune(p, await readPrunePlan(p, { keep: 1, now: NOW }));
    expect(deleted).toEqual([]);
    expect(res.outcomes.map((o) => [o.build.buildId, o.result])).toEqual([
      ["web@3", "failed"],
      ["web@2", "failed"],
      ["web@1", "not attempted"],
    ]);
    expect(res.denied).toContain("AccessDeniedException");
  });

  it("isAccessDenied looks through wrapped provider errors", () => {
    expect(isAccessDenied(Object.assign(new Error("x"), { name: "AccessDeniedException" }))).toBe(true);
    expect(isAccessDenied(new Error("wrapped", { cause: { name: "AccessDenied" } }))).toBe(true);
    expect(isAccessDenied(new Error("lambda-microvm listBuilds failed: AccessDeniedException: User is not authorized"))).toBe(true);
    expect(isAccessDenied(new Error("ThrottlingException"))).toBe(false);
    // The same classification init uses for AWS errors: UnauthorizedOperation, NotAuthorized and HTTP 403.
    expect(isAccessDenied(Object.assign(new Error("x"), { name: "UnauthorizedOperation" }))).toBe(true);
    expect(isAccessDenied(new Error("wrapped", { cause: { name: "Error", $metadata: { httpStatusCode: 403 } } }))).toBe(true);
    expect(isAccessDenied(Object.assign(new Error("x"), { code: "NotAuthorized" }))).toBe(true);
    expect(isAccessDenied(Object.assign(new Error("x"), { name: "ExpiredToken", $metadata: { httpStatusCode: 403 } }))).toBe(false);
  });
});
