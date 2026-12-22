import { describe, expect, it } from "vitest";
import { TAGS, type DevboxInfo, type DevboxProvider, type DevboxState, type RuntimeStatus } from "@pylot-devboxes/core";
import type { CliConfig } from "../config.js";
import type { RuntimeClient } from "../runtime-client.js";
import { createOps, DevboxUnavailable } from "./index.js";

const ID = "aaaaaaaa-1111-4111-8111-111111111111";

/** One box whose provider state the test sets; logs every provider read and endpoint mint. */
function setup(state: DevboxState) {
  const log: string[] = [];
  const box = { state };
  const info = (): DevboxInfo => ({
    devboxId: ID,
    providerId: "vm-1",
    recipe: "web",
    harness: "claude",
    harnessAccess: "direct",
    state: box.state,
    createdAt: "2026-10-17T00:00:00Z",
    tags: { [TAGS.managed]: "true" },
  });
  const provider = {
    name: "fake",
    capabilities: { suspendResume: true, explicitStop: true, arch: "arm64" as const },
    async get() {
      log.push(`get:${box.state}`);
      return info();
    },
    async endpoint() {
      log.push("mint");
      return { baseUrl: "https://vm.example", headers: {} };
    },
    async resume() {
      log.push("resume");
      box.state = "resuming";
    },
  } as unknown as DevboxProvider;
  const runtime = {
    async status(): Promise<RuntimeStatus> {
      log.push("status");
      // The provider catches up once the runtime answers.
      box.state = "ready";
      return { devboxId: ID, phase: "ready", harness: "claude", busy: false, turns: 0, phases: [] };
    },
  } as unknown as RuntimeClient;
  const ops = createOps({
    provider: async () => provider,
    broker: async () => {
      throw new Error("unused");
    },
    runtimeClient: () => runtime,
    clock: { now: () => new Date(), sleep: async () => undefined },
    config: { provider: "lambda-microvm", recipesDir: "/r" } as CliConfig,
    newId: () => "unused",
  });
  return { ops, log, box, info };
}

describe("the shared runtime client source never wakes a box (KTD3, review #10)", () => {
  for (const state of ["suspended", "suspending", "terminated", "failed"] as const) {
    it(`refuses a ${state} box before minting an endpoint`, async () => {
      const t = setup(state);
      await expect(t.ops.client(ID)).rejects.toBeInstanceOf(DevboxUnavailable);
      expect(t.log).toEqual([`get:${state}`]);
    });
  }

  it("uses the caller's provider read instead of reading again", async () => {
    const t = setup("suspended");
    await expect(t.ops.client(ID, { info: t.info() })).rejects.toBeInstanceOf(DevboxUnavailable);
    expect(t.log).toEqual([]);
  });

  it("hands out a client for an awake box", async () => {
    const t = setup("ready");
    await (await t.ops.client(ID)).status();
    expect(t.log).toEqual(["get:ready", "mint", "status"]);
  });

  it("allowWake skips the check, for paths that wake on purpose", async () => {
    const t = setup("suspended");
    await (await t.ops.client(ID, { allowWake: true })).status();
    expect(t.log).toEqual(["mint", "status"]);
  });

  it("waitReady after a resume reaches a box the provider still reports asleep", async () => {
    const t = setup("suspended");
    expect(await t.ops.waitReady(ID, () => undefined)).toEqual({ status: "ready" });
  });

  it("ensureAwake with resume resumes, then waits for ready", async () => {
    const t = setup("suspended");
    const info = await t.ops.ensureAwake(ID, { resume: true });
    expect(info.state).toBe("ready");
    expect(t.log.filter((l) => l === "resume" || l === "status")).toEqual(["resume", "status"]);
  });
});
