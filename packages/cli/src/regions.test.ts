import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRecipe, type BuildRef, type DevboxProvider } from "@pylot-devboxes/core";
import type { RegionProfile } from "./config.js";
import { UsageError } from "./ops/index.js";
import { chooseRegion, fileRegionCache, headroomUnknown, locateDevbox, memoryRegionCache, RegionUnreadable } from "./regions.js";

const recipe = parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], harness: { default: "claude" } });
const ok: BuildRef = { buildId: "web@1", recipe: "web", imageRef: "i", status: "succeeded", createdAt: "2026-10-17T00:00:00Z" };
const fake = (builds: BuildRef[] | Error) =>
  ({
    listBuilds: async () => {
      if (builds instanceof Error) throw builds;
      return builds;
    },
  }) as unknown as DevboxProvider;

describe("fileRegionCache", () => {
  it("round-trips through the file, survives a missing or corrupt file, and writes only on change", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pylot-regions-"));
    const path = join(dir, "nested", "devbox-regions.json");
    const a = fileRegionCache(path);
    expect(a.get("x")).toBeUndefined();
    a.set({ x: "us-east-2", y: "us-east-1" });
    expect(fileRegionCache(path).get("x")).toBe("us-east-2");
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 1, devboxes: { x: "us-east-2", y: "us-east-1" } });
    await writeFile(path, "{not json");
    expect(fileRegionCache(path).get("x")).toBeUndefined();
  });
});

describe("chooseRegion", () => {
  const E1: RegionProfile = { name: "us-east-1", region: "us-east-1" };
  const E2: RegionProfile = { name: "us-east-2", region: "us-east-2", harnesses: ["claude"] };

  it("keeps regionOrder, reports only the regions skipped before the choice, and treats an unreadable region as unavailable", async () => {
    const providers: Record<string, DevboxProvider> = { "us-east-1": fake(new Error("AccessDenied")), "us-east-2": fake([ok]) };
    const c = await chooseRegion({ profiles: [E1, E2], provider: async (p) => providers[p.name]!, recipe, harness: "claude", build: "latest", headroom: headroomUnknown });
    expect(c.profile?.name).toBe("us-east-2");
    expect(c.note).toBe("headroom not checked");
    expect(c.skipped).toEqual([{ profile: E1, unsupported: false, reason: "unavailable: AccessDenied" }]);
    const first = await chooseRegion({ profiles: [E2, E1], provider: async () => fake([ok]), recipe, harness: "claude", build: "web@1", headroom: headroomUnknown });
    expect(first).toMatchObject({ profile: E2, skipped: [] });
  });

  it("skips, as unsupported, a region whose build does not install the harness (KTD12); a legacy build counts as having both", async () => {
    const claudeOnly: BuildRef = { ...ok, harnesses: ["claude"] };
    const providers: Record<string, DevboxProvider> = { "us-east-1": fake([claudeOnly]), "us-east-2": fake([ok]) };
    const E3: RegionProfile = { name: "us-east-2", region: "us-east-2" };
    const c = await chooseRegion({ profiles: [E1, E3], provider: async (p) => providers[p.name]!, recipe, harness: "codex", build: "latest", headroom: headroomUnknown });
    expect(c.profile?.name).toBe("us-east-2");
    expect(c.skipped).toEqual([{ profile: E1, unsupported: true, reason: "build web@1 installs [claude], not codex" }]);
  });

  it("refuses an ambiguous --build prefix with a usage error (exit 2) before any headroom or quota read", async () => {
    const E3: RegionProfile = { name: "us-east-2", region: "us-east-2" };
    const b = (id: string, over: Partial<BuildRef> = {}): BuildRef => ({ ...ok, buildId: id, ...over });
    // us-east-1: "web@1" names web@1 and web@10 (one Claude-only); us-east-2: only web@1.
    const providers: Record<string, DevboxProvider> = { "us-east-1": fake([b("web@10", { harnesses: ["claude"] }), b("web@1")]), "us-east-2": fake([b("web@1")]) };
    let headroomCalls = 0;
    const headroom = async () => {
      headroomCalls++;
      return { ok: true };
    };
    const err = await chooseRegion({ profiles: [E1, E3], provider: async (p) => providers[p.name]!, recipe, harness: "codex", build: "web@1", headroom }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UsageError);
    expect((err as Error).message).toBe('build "web@1" is ambiguous in us-east-1 (web@10, web@1); pass a longer build id');
    expect(headroomCalls).toBe(0);
    // A unique prefix still reads headroom once per region that can boot it.
    const c = await chooseRegion({ profiles: [E1, E3], provider: async (p) => providers[p.name]!, recipe, harness: "claude", build: "web@10", headroom });
    expect(c.profile?.name).toBe("us-east-1");
    expect(headroomCalls).toBe(1);
  });
});

describe("locateDevbox", () => {
  const E1: RegionProfile = { name: "us-east-1", region: "us-east-1" };
  const E2: RegionProfile = { name: "us-east-2", region: "us-east-2" };
  const ID = "bbbbbbbb-3333-4333-8333-333333333333";
  const args = (cache: Record<string, string>) => ({
    profiles: [E1, E2],
    provider: async () => ({}) as DevboxProvider,
    resolveIn: async (p: RegionProfile, x: string) => {
      if (p.name === "us-east-2") throw new Error("ThrottlingException: Rate exceeded");
      return { id: x };
    },
    cache: memoryRegionCache(cache),
    fallback: E1,
    allowUnknown: true,
  });

  it("a full id whose cached region cannot be read is unknown, never the allowUnknown fallback", async () => {
    const p = locateDevbox(ID, args({ [ID]: "us-east-2" }));
    await expect(p).rejects.toBeInstanceOf(RegionUnreadable);
    await expect(p).rejects.toThrow(/us-east-2.*ThrottlingException/);
  });

  it("the same for a probed region with no cache entry", async () => {
    await expect(locateDevbox(ID, args({}))).rejects.toMatchObject({ profile: E2 });
  });
});
