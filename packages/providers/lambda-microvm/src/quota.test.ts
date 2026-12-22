import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessDeniedException, ServiceQuotaExceededException, ThrottlingException } from "@aws-sdk/client-lambda-microvms";
import { QuotaExceededError } from "@pylot-devboxes/core";
import { describe, expect, it } from "vitest";
import { classifyError, toProviderError } from "./errors.js";
import { createLambdaMicrovmProvider, type CommandSender } from "./provider.js";
import { createQuotaReader, fileQuotaCache, LIST_ATTEMPTS, memoryQuotaCache, QUOTA_CACHE_TTL_MS, type QuotaCache } from "./quota.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Handler = (input: any) => unknown;
interface Call {
  name: string;
  input: any;
}

function fakeClient(handlers: Record<string, Handler>): CommandSender & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async send(cmd: { constructor: { name: string }; input: unknown }) {
      const name = cmd.constructor.name.replace(/Command$/, "");
      calls.push({ name, input: cmd.input });
      const h = handlers[name];
      if (!h) throw new Error(`unexpected command ${name}`);
      return h(cmd.input);
    },
  };
}

const ACCOUNT = "000000000000";
const arn = (name: string, region = "us-east-2") => `arn:aws:lambda:${region}:${ACCOUNT}:microvm-image:${name}`;
const WEB = arn("pylot-devboxes-web");
const API = arn("pylot-devboxes-api");
const FOREIGN = arn("someone-else");
const meta = { $metadata: {} };
const NOW = new Date("2026-10-17T12:00:00.000Z");

interface Vm {
  microvmId: string;
  state: string;
  imageArn: string;
  imageVersion: string;
  startedAt?: Date;
  terminatedAt?: Date;
}

/** A region: VMs (listed `pageSize` per page), image version memory, and the Service Quotas answer. */
function region(opts: { vms?: Vm[]; memory?: Record<string, number>; pageSize?: number; quota?: Handler } = {}) {
  const vms = opts.vms ?? [];
  const memory = opts.memory ?? {};
  const pageSize = opts.pageSize ?? 10;
  const client = fakeClient({
    ListMicrovms: (input) => {
      const start = input.nextToken ? Number(input.nextToken) : 0;
      const items = vms.slice(start, start + pageSize).map(({ terminatedAt: _t, ...v }) => v);
      return { items, ...(start + pageSize < vms.length ? { nextToken: String(start + pageSize) } : {}) };
    },
    GetMicrovmImageVersion: (input) => {
      const key = `${input.imageIdentifier}@${input.imageVersion}`;
      if (!(key in memory)) throw new AccessDeniedException({ message: "not authorized", ...meta });
      return { imageArn: input.imageIdentifier, imageVersion: input.imageVersion, resources: [{ minimumMemoryInMiB: memory[key] }] };
    },
    GetMicrovm: (input) => {
      const vm = vms.find((v) => v.microvmId === input.microvmIdentifier);
      return { ...vm };
    },
  });
  const quotas = fakeClient({
    GetServiceQuota: opts.quota ?? (() => ({ Quota: { ServiceCode: "lambda", QuotaCode: "L-CD1C0CC4", Value: 8, Unit: "Gigabytes" } })),
  });
  return { client, quotas };
}

function reader(r: ReturnType<typeof region>, extra: { cache?: QuotaCache; fallbackMiB?: number; now?: () => Date; sleep?: (ms: number) => Promise<void> } = {}) {
  return createQuotaReader({
    region: "us-east-2",
    namespace: "pylot-devboxes",
    client: r.client,
    quotas: () => r.quotas,
    cache: extra.cache ?? memoryQuotaCache(),
    now: extra.now ?? (() => NOW),
    ...(extra.fallbackMiB ? { fallbackMiB: extra.fallbackMiB } : {}),
    ...(extra.sleep ? { sleep: extra.sleep } : {}),
    random: () => 0.5,
  });
}

/** Wrap a region's client so the ListMicrovms page at `token` throws ThrottlingException `times` times. */
function throttleList(r: ReturnType<typeof region>, times: number, token?: string) {
  const real = r.client.send.bind(r.client);
  let left = times;
  r.client.send = async (cmd: any) => {
    if (cmd.constructor.name === "ListMicrovmsCommand" && cmd.input.nextToken === token && left > 0) {
      left--;
      r.client.calls.push({ name: "ListMicrovms", input: cmd.input });
      throw new ThrottlingException({ message: "Rate exceeded", ...meta });
    }
    return real(cmd);
  };
}

const running = (id: string, imageArn = WEB, imageVersion = "1.0", state = "RUNNING"): Vm => ({ microvmId: id, state, imageArn, imageVersion, startedAt: new Date(NOW.getTime() - 3600_000) });

describe("quota preflight (KTD10)", () => {
  it("allows 4096 MiB used + 4096 MiB needed on an 8192 MiB quota", async () => {
    const r = region({ vms: [running("microvm-a")], memory: { [`${WEB}@1.0`]: 4096, [`${API}@2.0`]: 4096 } });
    const h = await reader(r).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: true, usedMiB: 4096, needMiB: 4096, limitMiB: 8192, limitSource: "service-quotas" });
    expect(h.consumers).toEqual([{ providerId: "microvm-a", state: "RUNNING", imageArn: WEB, imageVersion: "1.0", memoryMiB: 4096 }]);
    // The verified quota: ServiceCode lambda, quota L-CD1C0CC4, 8 Gigabytes.
    expect(r.quotas.calls).toEqual([{ name: "GetServiceQuota", input: { ServiceCode: "lambda", QuotaCode: "L-CD1C0CC4" } }]);
  });

  it("refuses 4096 MiB used + 8192 MiB needed, listing the consumers", async () => {
    const r = region({ vms: [running("microvm-a")], memory: { [`${WEB}@1.0`]: 4096, [`${API}@2.0`]: 8192 } });
    const h = await reader(r).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: false, usedMiB: 4096, needMiB: 8192, limitMiB: 8192 });
    expect(h.consumers.map((c) => c.providerId)).toEqual(["microvm-a"]);
  });

  it("counts RUNNING, SUSPENDING, SUSPENDED and PENDING, across pages, and not TERMINATED or TERMINATING", async () => {
    const vms = [
      running("microvm-1"),
      running("microvm-2", WEB, "1.0", "SUSPENDED"),
      running("microvm-3", WEB, "1.0", "PENDING"),
      running("microvm-4", WEB, "1.0", "SUSPENDING"),
      running("microvm-5", WEB, "1.0", "TERMINATED"),
      running("microvm-6", WEB, "1.0", "TERMINATING"),
    ];
    const r = region({ vms, pageSize: 2, memory: { [`${WEB}@1.0`]: 1024, [`${API}@2.0`]: 1024 } });
    const h = await reader(r, { fallbackMiB: 1 }).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h.usedMiB).toBe(4096);
    expect(h.consumers.map((c) => c.state)).toEqual(["RUNNING", "SUSPENDED", "PENDING", "SUSPENDING"]);
    expect(r.client.calls.filter((c) => c.name === "ListMicrovms")).toHaveLength(3);
    // One version read for the shared image version, one for the build.
    expect(r.client.calls.filter((c) => c.name === "GetMicrovmImageVersion")).toHaveLength(2);
  });

  it("counts a foreign-image VM as 8192 MiB without reading its image", async () => {
    const r = region({ vms: [running("microvm-f", FOREIGN, "1")], memory: { [`${API}@2.0`]: 512 } });
    const h = await reader(r).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: false, usedMiB: 8192, needMiB: 512 });
    expect(h.consumers).toEqual([{ providerId: "microvm-f", state: "RUNNING", imageArn: FOREIGN, imageVersion: "1", memoryMiB: 8192, foreign: true }]);
    expect(r.client.calls.filter((c) => c.name === "GetMicrovmImageVersion").map((c) => c.input.imageIdentifier)).toEqual([API]);
  });

  it("an unreadable image version in the namespace also counts as 8192 MiB, with a note", async () => {
    const r = region({ vms: [running("microvm-x", WEB, "9.0")], memory: { [`${API}@2.0`]: 512 } });
    const h = await reader(r).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h.usedMiB).toBe(8192);
    expect(h.consumers[0]).toMatchObject({ foreign: true });
    expect(h.notes.join("\n")).toMatch(/pylot-devboxes-web@9.0.*8192 MiB/);
  });

  it("servicequotas AccessDenied: the profile's memoryQuotaMiB, with a one-line note", async () => {
    const r = region({
      memory: { [`${API}@2.0`]: 4096 },
      quota: () => {
        throw Object.assign(new Error("User is not authorized to perform: servicequotas:GetServiceQuota"), { name: "AccessDeniedException" });
      },
    });
    const h = await reader(r, { fallbackMiB: 16384 }).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: true, limitMiB: 16384, limitSource: "config" });
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]).toMatch(/^us-east-2: servicequotas:GetServiceQuota is denied; using the configured memoryQuotaMiB \(16384 MiB\)$/);
    // Without a profile value the default is 8192.
    expect((await reader(r).headroom({ imageArn: API, imageVersion: "2.0" })).limitMiB).toBe(8192);
  });

  it("fails closed to the configured value when the quota is not the expected one in Gigabytes", async () => {
    for (const q of [
      { ServiceCode: "lambda", QuotaCode: "L-CD1C0CC4", Value: 8192, Unit: "Megabytes" },
      { ServiceCode: "lambda", QuotaCode: "L-OTHER", Value: 8, Unit: "Gigabytes" },
      { ServiceCode: "lambda", QuotaCode: "L-CD1C0CC4", Unit: "Gigabytes" },
    ]) {
      const r = region({ memory: { [`${API}@2.0`]: 4096 }, quota: () => ({ Quota: q }) });
      const h = await reader(r, { fallbackMiB: 6144 }).headroom({ imageArn: API, imageVersion: "2.0" });
      expect(h).toMatchObject({ limitMiB: 6144, limitSource: "config" });
      expect(h.notes[0]).toMatch(/unexpected/);
    }
  });

  it("caches the quota 24 h and image versions for good, on disk; refresh re-reads the quota", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pylot-quota-"));
    const path = join(dir, "quota.json");
    const r = region({ vms: [running("microvm-a")], memory: { [`${WEB}@1.0`]: 4096, [`${API}@2.0`]: 4096 } });
    let now = NOW;
    await reader(r, { cache: fileQuotaCache(path), now: () => now }).headroom({ imageArn: API, imageVersion: "2.0" });
    const doc = JSON.parse(await readFile(path, "utf8"));
    expect(doc.limits["us-east-2"]).toMatchObject({ mib: 8192, source: "service-quotas" });
    expect(doc.images).toEqual({ [`${WEB}@1.0`]: 4096, [`${API}@2.0`]: 4096 });
    // A second process: nothing re-read but the VM list.
    const r2 = region({ vms: [running("microvm-a")], quota: () => ({ Quota: { ServiceCode: "lambda", QuotaCode: "L-CD1C0CC4", Value: 16, Unit: "Gigabytes" } }) });
    const h = await reader(r2, { cache: fileQuotaCache(path), now: () => now }).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: true, usedMiB: 4096, limitMiB: 8192 });
    expect(r2.client.calls.map((c) => c.name)).toEqual(["ListMicrovms"]);
    expect(r2.quotas.calls).toEqual([]);
    // --refresh, or 24 h later: the quota is read again.
    expect((await reader(r2, { cache: fileQuotaCache(path), now: () => now }).headroom({ imageArn: API, imageVersion: "2.0", refresh: true })).limitMiB).toBe(16384);
    now = new Date(NOW.getTime() + QUOTA_CACHE_TTL_MS + 1);
    await reader(r2, { cache: fileQuotaCache(path), now: () => now }).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(r2.quotas.calls).toHaveLength(2);
  });

  it("recentlyTerminated: a termination within the window, read from GetMicrovm", async () => {
    const old = { ...running("microvm-old", WEB, "1.0", "TERMINATED"), terminatedAt: new Date(NOW.getTime() - 10 * 60_000) };
    const fresh = { ...running("microvm-new", WEB, "1.0", "TERMINATED"), terminatedAt: new Date(NOW.getTime() - 30_000) };
    expect(await reader(region({ vms: [old] })).recentlyTerminated(120_000)).toBe(false);
    expect(await reader(region({ vms: [old, fresh] })).recentlyTerminated(120_000)).toBe(true);
    expect(await reader(region({ vms: [running("microvm-t", WEB, "1.0", "TERMINATING")] })).recentlyTerminated(120_000)).toBe(true);
    // A VM started before the lifetime cap plus the window cannot have terminated inside it: never read.
    const ancient = region({ vms: [{ ...old, startedAt: new Date(NOW.getTime() - 9 * 3600_000) }] });
    expect(await reader(ancient).recentlyTerminated(120_000)).toBe(false);
    expect(ancient.client.calls.map((c) => c.name)).toEqual(["ListMicrovms"]);
  });
});

describe("quota reader: throttled ListMicrovms (issue 8)", () => {
  it("headroom retries a throttled page with jitter instead of failing up", async () => {
    const vms = [running("microvm-1"), running("microvm-2"), running("microvm-3")];
    const r = region({ vms, pageSize: 2, memory: { [`${WEB}@1.0`]: 1024, [`${API}@2.0`]: 1024 } });
    throttleList(r, 2, "2");
    const sleeps: number[] = [];
    const h = await reader(r, { sleep: async (ms) => void sleeps.push(ms) }).headroom({ imageArn: API, imageVersion: "2.0" });
    expect(h).toMatchObject({ ok: true, usedMiB: 3072 });
    // Full jitter at random 0.5: half of 500 ms, then half of 1000 ms.
    expect(sleeps).toEqual([250, 500]);
    expect(r.client.calls.filter((c) => c.name === "ListMicrovms")).toHaveLength(4);
  });

  it("recentlyTerminated retries too, so up's quota retry is not lost to a throttle", async () => {
    const fresh = { ...running("microvm-new", WEB, "1.0", "TERMINATED"), terminatedAt: new Date(NOW.getTime() - 30_000) };
    const r = region({ vms: [fresh] });
    throttleList(r, 1);
    expect(await reader(r, { sleep: async () => undefined }).recentlyTerminated(120_000)).toBe(true);
  });

  it("gives up after the attempt cap, and never retries a permanent error", async () => {
    const r = region({ vms: [running("microvm-1")] });
    throttleList(r, LIST_ATTEMPTS);
    await expect(reader(r, { sleep: async () => undefined }).consumers()).rejects.toThrow(/Rate exceeded/);
    expect(r.client.calls.filter((c) => c.name === "ListMicrovms")).toHaveLength(LIST_ATTEMPTS);
    const denied = region();
    denied.client.send = async () => {
      throw new AccessDeniedException({ message: "not authorized", ...meta });
    };
    const sleeps: number[] = [];
    await expect(reader(denied, { sleep: async (ms) => void sleeps.push(ms) }).consumers()).rejects.toThrow(/not authorized/);
    expect(sleeps).toEqual([]);
  });
});

describe("ServiceQuotaExceeded (KTD10)", () => {
  it("is transient, as a QuotaExceededError", () => {
    const err = new ServiceQuotaExceededException({ message: "The account has reached its memory quota for concurrent MicroVMs.", ...meta });
    expect(classifyError(err)).toBe("transient");
    const wrapped = toProviderError(err, "create");
    expect(wrapped).toBeInstanceOf(QuotaExceededError);
    expect(wrapped).toMatchObject({ kind: "transient" });
  });
});

describe("provider.memoryHeadroom", () => {
  it("names each consumer's devbox and recipe with detail, and warns each note once", async () => {
    const r = region({
      vms: [running("microvm-a"), running("microvm-f", FOREIGN, "1"), running("microvm-u", API, "2.0", "SUSPENDED")],
      memory: { [`${WEB}@1.0`]: 4096, [`${API}@2.0`]: 4096 },
      quota: () => {
        throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
      },
    });
    const box = { devboxId: "0b8f6c1e-3d1a-4c2b-9e7f-1a2b3c4d5e6f", providerId: "microvm-a", recipe: "web", harness: "claude", createdAt: NOW.toISOString(), expiresAt: NOW.toISOString(), imageArn: WEB };
    const s3 = fakeClient({
      ListObjectsV2: () => ({ Contents: [{ Key: `devboxes/${box.devboxId}.json` }] }),
      GetObject: () => ({ Body: { transformToString: async () => JSON.stringify(box) }, ETag: '"1"' }),
    });
    const warnings: string[] = [];
    const p = createLambdaMicrovmProvider({
      client: r.client,
      s3,
      serviceQuotas: r.quotas,
      bucket: "b",
      executionRoleArn: `arn:aws:iam::${ACCOUNT}:role/Exec`,
      region: "us-east-2",
      memoryQuotaMiB: 8192,
      now: () => NOW,
      onWarning: (m) => warnings.push(m),
    });
    const h = await p.memoryHeadroom!({ imageRef: `${API}@2.0`, detail: true });
    expect(h).toMatchObject({ ok: false, usedMiB: 16384, needMiB: 4096, limitMiB: 8192, limitSource: "config" });
    expect(h.consumers).toEqual([
      { providerId: "microvm-a", devboxId: box.devboxId, recipe: "web", state: "RUNNING", imageArn: WEB, imageVersion: "1.0", memoryMiB: 4096 },
      { providerId: "microvm-f", state: "RUNNING", imageArn: FOREIGN, imageVersion: "1", memoryMiB: 8192, foreign: true },
      { providerId: "microvm-u", recipe: "api", state: "SUSPENDED", imageArn: API, imageVersion: "2.0", memoryMiB: 4096 },
    ]);
    await p.memoryHeadroom!({ imageRef: `${API}@2.0` });
    expect(warnings.filter((w) => /GetServiceQuota/.test(w))).toHaveLength(1);
  });
});
