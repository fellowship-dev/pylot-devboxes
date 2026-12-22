import { describe, expect, it } from "vitest";
import { DevboxRuntime } from "./runtime.js";
import { diskUsage, nodeDiskProbe, type DiskProbe } from "./status.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, healthyGit } from "./test-support/fakes.js";

const GiB = 1024 ** 3;
const probeOf = (table: Record<string, { dev: number; total: number; free: number; avail: number }>): DiskProbe => (path) => table[path];

describe("disk usage on /v1/status (U13)", () => {
  it("reports the same device mounted at / and /workspace once", () => {
    const probe = probeOf({ "/": { dev: 7, total: 8 * GiB, free: 3 * GiB, avail: 2.5 * GiB }, "/workspace": { dev: 7, total: 8 * GiB, free: 3 * GiB, avail: 2.5 * GiB } });
    expect(diskUsage(["/", "/workspace"], probe)).toEqual([{ paths: ["/", "/workspace"], totalBytes: 8 * GiB, usedBytes: 5 * GiB, availBytes: 2.5 * GiB }]);
  });

  it("reports separate devices separately and skips paths it cannot read", () => {
    const probe = probeOf({ "/": { dev: 1, total: 8 * GiB, free: 4 * GiB, avail: 4 * GiB }, "/workspace": { dev: 2, total: 16 * GiB, free: 1 * GiB, avail: 1 * GiB } });
    expect(diskUsage(["/", "/workspace", "/missing"], probe).map((d) => d.paths)).toEqual([["/"], ["/workspace"]]);
    const throwing: DiskProbe = () => {
      throw new Error("EACCES");
    };
    expect(diskUsage(["/"], throwing)).toEqual([]);
  });

  it("the node probe reads a real filesystem", () => {
    const d = nodeDiskProbe("/");
    expect(d).toBeDefined();
    expect(d!.total).toBeGreaterThan(0);
    expect(nodeDiskProbe("/definitely/not/here")).toBeUndefined();
  });

  it("DevboxRuntime.status() carries disk for / and the workspace; omits it when nothing could be read", () => {
    const make = (diskProbe: DiskProbe) =>
      new DevboxRuntime({
        exec: new FakeExec(healthyGit).exec,
        fs: new FakeFs(),
        harnessFactory: () => new FakeHarness(),
        brokerFactory: () => fakeBroker(),
        proxyFactory: () => new FakeProxy(),
        storeFactory: () => new MemoryStore(),
        config: { home: "/home/dev" },
        idlePersistMs: 0,
        diskProbe,
      });
    const seen: string[] = [];
    const st = make((p) => (seen.push(p), { dev: 3, total: 10 * GiB, free: 1 * GiB, avail: 1 * GiB })).status();
    expect(seen).toEqual(["/", "/workspace"]);
    expect(st.disk).toEqual([{ paths: ["/", "/workspace"], totalBytes: 10 * GiB, usedBytes: 9 * GiB, availBytes: 1 * GiB }]);
    expect("disk" in make(() => undefined).status()).toBe(false);
  });
});
