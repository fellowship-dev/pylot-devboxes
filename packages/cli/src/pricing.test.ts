import { describe, expect, it } from "vitest";
import { baselineMiBFor as providerBaseline, diskGiBForBaseline, MEMORY_BASELINES_MIB } from "@pylot-devboxes/provider-lambda-microvm";
import { baselineMiBFor, describeTier, diskCell, diskWarning, recipeTier, tierCell, tierFor, tierJson, usd } from "./pricing.js";

describe("tiers and estimated cost (U13)", () => {
  it("a 2048 recipe is 8 GB at about $0.13/h; a 4096 recipe is 16 GB at about $0.25/h", () => {
    const small = recipeTier({ memoryMiB: 2048, diskGiB: 8 })!;
    expect(small).toMatchObject({ baselineMiB: 2048, vcpu: 1, diskGiB: 8 });
    expect(usd(small.usdPerHour)).toBe("$0.13");
    expect(usd(small.usdPerHourBurst)).toBe("$0.50");
    const big = recipeTier({ memoryMiB: 4096, diskGiB: 8 })!;
    expect(big).toMatchObject({ baselineMiB: 4096, vcpu: 2, diskGiB: 16 });
    expect(usd(big.usdPerHour)).toBe("$0.25");
    expect(usd(big.usdPerHourBurst)).toBe("$1.01");
  });

  it("matches the research table: about $0.063 per GB of baseline per hour; suspended is negligible", () => {
    expect(tierFor(1024).usdPerHour).toBeCloseTo(0.0631, 4);
    expect(tierFor(8192).usdPerHour).toBeCloseTo(0.5044, 3);
    expect(tierFor(2048).usdPerHourSuspended).toBeCloseTo(0.0002, 4);
  });

  it("disk raises the tier: 2048 MiB with 16 GiB disk bills as 4096", () => {
    expect(recipeTier({ memoryMiB: 2048, diskGiB: 16 })!.baselineMiB).toBe(4096);
    expect(recipeTier({ memoryMiB: 2048, diskGiB: 33 })).toBeUndefined();
  });

  it("agrees with the provider's own tier mapping for every baseline and disk size", () => {
    for (const memoryMiB of [512, 700, 1024, 2048, 3000, 4096, 8192, 16384]) {
      for (const diskGiB of [1, 8, 9, 16, 17, 32]) {
        expect(baselineMiBFor({ memoryMiB, diskGiB })).toBe(providerBaseline({ memoryMiB, diskGiB }));
      }
    }
    for (const b of MEMORY_BASELINES_MIB) expect(tierFor(b).diskGiB).toBe(diskGiBForBaseline(b));
  });

  it("labels every figure as a us-east-1 list-price estimate", () => {
    const t = tierFor(2048);
    expect(describeTier(t)).toBe("tier 2 GiB baseline (1 vCPU), 8 GB disk, ~$0.13/h (up to $0.50/h at full burst; us-east-1 list price, est.)");
    expect(tierCell(t)).toBe("2G/8G ~$0.13");
    expect(tierJson(t)).toMatchObject({ baselineMiB: 2048, diskGiB: 8, estUsdPerHour: 0.1261, priceBasis: "us-east-1 list price, est." });
  });
});

describe("disk display (U13)", () => {
  const line = (used: number, avail: number) => ({ paths: ["/", "/workspace"], totalBytes: used + avail, usedBytes: used, availBytes: avail });

  it("prints one line per device", () => {
    expect(diskCell(line(5.1e9, 3.3e9))).toBe("/, /workspace  5.1 of 8.4 GB used (61%), 3.3 GB free");
  });

  it("warns above 85% with free-space and sparse-clone advice, never a bigger tier", () => {
    expect(diskWarning(line(8e9, 2e9), "box")).toBeUndefined();
    const w = diskWarning(line(9e9, 1e9), "box")!;
    expect(w).toContain("90% full");
    expect(w).toContain("Free space");
    expect(w).toContain("sparse clone");
    expect(w).not.toMatch(/tier|memoryMiB|diskGiB|bigger|larger/i);
  });
});
