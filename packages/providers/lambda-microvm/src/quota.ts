import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  GetMicrovmCommand,
  GetMicrovmImageVersionCommand,
  ListMicrovmsCommand,
  type GetMicrovmImageVersionOutput,
  type GetMicrovmResponse,
  type ListMicrovmsResponse,
  type MicrovmItem,
} from "@aws-sdk/client-lambda-microvms";
import { GetServiceQuotaCommand, type GetServiceQuotaResponse } from "@aws-sdk/client-service-quotas";
import type { MemoryConsumer, MemoryHeadroom } from "@pylot-devboxes/core";
import { classifyError } from "./errors.js";

/**
 * Quota preflight (KTD10). Lambda MicroVMs caps the memory allocated across
 * a region's VMs. In use is the sum of each counted VM's image version
 * `minimumMemoryInMiB`, joined through `imageArn@imageVersion` (ListMicrovms
 * carries no memory); versions are immutable, so their memory is cached for
 * good. The limit is the Service Quotas value when readable, else the
 * profile's `memoryQuotaMiB`; cached 24 h.
 */

/** Verified live (2026-10-17, both regions): service code `lambda`, not `lambda-microvms`. */
export const QUOTA_SERVICE_CODE = "lambda";
/** "Max allocated ARM_64 MicroVM memory". */
export const QUOTA_CODE = "L-CD1C0CC4";
export const QUOTA_UNIT = "Gigabytes";
export const DEFAULT_MEMORY_QUOTA_MIB = 8192;
/** A VM whose image memory cannot be read (foreign namespace, or denied) counts as the largest tier. */
export const FOREIGN_IMAGE_MIB = 8192;
export const QUOTA_CACHE_TTL_MS = 24 * 3600_000;
/**
 * States that hold memory. AWS documents RUNNING and SUSPENDED; PENDING is a
 * boot in flight and SUSPENDING is on its way to SUSPENDED. TERMINATING lasts
 * under a second, and a boot it blocks is retried (KTD10).
 */
export const COUNTED_STATES: ReadonlySet<string> = new Set(["PENDING", "RUNNING", "SUSPENDING", "SUSPENDED"]);
/** RunMicrovm's maximumDurationInSeconds cap: a VM started earlier than this plus a window cannot have ended inside the window. */
const MAX_LIFETIME_MS = 28_800_000;
const READ_CONCURRENCY = 4;
/** At most this many terminated VMs are read when looking for a recent termination. */
const MAX_TERMINATION_READS = 25;

interface Sender {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  send(command: any): Promise<any>;
}

export interface CachedLimit {
  /** Only for service-quotas; a config fallback always uses the current profile value. */
  mib?: number;
  source: "service-quotas" | "config";
  at: string;
  note?: string;
}

export interface QuotaCacheDoc {
  version: 1;
  /** By AWS region. */
  limits: Record<string, CachedLimit>;
  /** `imageArn@imageVersion` → minimumMemoryInMiB. ARNs name their region. */
  images: Record<string, number>;
}

export interface QuotaCache {
  load(): QuotaCacheDoc;
  /** Applies `change` to the freshest copy and keeps it. Best effort. */
  save(change: (doc: QuotaCacheDoc) => void): void;
}

const empty = (): QuotaCacheDoc => ({ version: 1, limits: {}, images: {} });

export function memoryQuotaCache(): QuotaCache {
  let doc = empty();
  return {
    load: () => doc,
    save(change) {
      doc = structuredClone(doc);
      change(doc);
    },
  };
}

/** A JSON file under the CLI state dir. Unreadable or malformed means empty; write errors are ignored. */
export function fileQuotaCache(path: string): QuotaCache {
  const load = (): QuotaCacheDoc => {
    try {
      const d = JSON.parse(readFileSync(path, "utf8")) as Partial<QuotaCacheDoc>;
      const limits = d.limits && typeof d.limits === "object" ? d.limits : {};
      const images = d.images && typeof d.images === "object" ? Object.fromEntries(Object.entries(d.images).filter((e): e is [string, number] => Number.isInteger(e[1]) && e[1] > 0)) : {};
      return { version: 1, limits, images };
    } catch {
      return empty();
    }
  };
  return {
    load,
    save(change) {
      const doc = load();
      change(doc);
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(doc) + "\n", { mode: 0o600 });
        renameSync(tmp, path);
      } catch {
        // A cache that cannot be written only costs a re-read next time.
      }
    },
  };
}

/** ListMicrovms: retries of transient errors (throttling under parallel `up`s), full jitter, base 500 ms, cap 4 s. */
export const LIST_ATTEMPTS = 5;
const LIST_RETRY_BASE_MS = 500;
const LIST_RETRY_CAP_MS = 4_000;

export interface ListRetryOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0, 1). */
  random?: () => number;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Every MicroVM in the account and region. Read-only, so each page retries
 * transient errors (throttling under parallel `up`s) with full jitter, up to
 * LIST_ATTEMPTS; the provider and the quota reader share it.
 */
export async function listMicrovmsWithRetry(client: Sender, opts: ListRetryOptions = {}): Promise<MicrovmItem[]> {
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  const out: MicrovmItem[] = [];
  let token: string | undefined;
  for (let i = 0; i < 10_000; i++) {
    let res: ListMicrovmsResponse;
    for (let attempt = 0; ; attempt++) {
      try {
        res = (await client.send(new ListMicrovmsCommand(token ? { nextToken: token } : {}))) as ListMicrovmsResponse;
        break;
      } catch (err) {
        if (attempt + 1 >= LIST_ATTEMPTS || classifyError(err) !== "transient") throw err;
        await sleep(Math.floor(random() * Math.min(LIST_RETRY_CAP_MS, LIST_RETRY_BASE_MS * 2 ** attempt)));
      }
    }
    out.push(...(res.items ?? []));
    token = res.nextToken ?? undefined;
    if (!token) return out;
  }
  throw new Error("ListMicrovms pagination did not terminate");
}

export interface QuotaReaderOptions {
  region: string;
  /** Image name prefix this stack's operator may read (`<namespace>-*`). */
  namespace: string;
  /** Lambda MicroVMs client. */
  client: Sender;
  /** Service Quotas client, created on first use. */
  quotas: () => Sender;
  cache: QuotaCache;
  /** The profile's memoryQuotaMiB. Default 8192. */
  fallbackMiB?: number;
  now: () => Date;
  /** Retry pacing for ListMicrovms (tests pass a fake sleep). */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface QuotaLimit {
  mib: number;
  source: "service-quotas" | "config";
  note?: string;
}

export interface QuotaReader {
  limit(refresh?: boolean): Promise<QuotaLimit>;
  /** Counted VMs, without devbox names. */
  consumers(): Promise<{ consumers: MemoryConsumer[]; notes: string[] }>;
  headroom(input: { imageArn: string; imageVersion?: string; refresh?: boolean }): Promise<MemoryHeadroom>;
  recentlyTerminated(withinMs: number): Promise<boolean>;
}

function errName(err: unknown): string {
  return (typeof err === "object" && err !== null && "name" in err ? String((err as { name: unknown }).name) : "") || "Error";
}

function imageName(arn: string): string | undefined {
  return /:microvm-image:([^:/@]+)/.exec(arn)?.[1];
}

async function mapLimited<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await f(xs[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker));
  return out;
}

export function createQuotaReader(o: QuotaReaderOptions): QuotaReader {
  const fallback = o.fallbackMiB ?? DEFAULT_MEMORY_QUOTA_MIB;
  const prefix = `${o.namespace}-`;
  const listAll = () => listMicrovmsWithRetry(o.client, { ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.random ? { random: o.random } : {}) });

  async function limit(refresh = false): Promise<QuotaLimit> {
    const cached = o.cache.load().limits[o.region];
    const age = cached ? o.now().getTime() - Date.parse(cached.at) : Number.POSITIVE_INFINITY;
    if (!refresh && cached && age >= 0 && age < QUOTA_CACHE_TTL_MS) {
      if (cached.source === "service-quotas" && cached.mib) return { mib: cached.mib, source: "service-quotas" };
      if (cached.source === "config") return { mib: fallback, source: "config", ...(cached.note ? { note: cached.note } : {}) };
    }
    const configured = (why: string, keep: boolean): QuotaLimit => {
      const note = `${o.region}: ${why}; using the configured memoryQuotaMiB (${fallback} MiB)`;
      if (keep) o.cache.save((d) => void (d.limits[o.region] = { source: "config", at: o.now().toISOString(), note }));
      return { mib: fallback, source: "config", note };
    };
    let res: GetServiceQuotaResponse;
    try {
      res = (await o.quotas().send(new GetServiceQuotaCommand({ ServiceCode: QUOTA_SERVICE_CODE, QuotaCode: QUOTA_CODE }))) as GetServiceQuotaResponse;
    } catch (err) {
      const name = errName(err);
      if (name === "AccessDeniedException") return configured("servicequotas:GetServiceQuota is denied", true);
      if (name === "NoSuchResourceException") return configured(`Service Quotas has no ${QUOTA_SERVICE_CODE}/${QUOTA_CODE} value`, true);
      // Throttling or the network: not remembered, so the next call asks again.
      return configured(`Service Quotas could not be read (${name})`, false);
    }
    const q = res.Quota;
    // Fail closed: anything but the verified quota in Gigabytes falls back to the profile.
    if (!q || q.ServiceCode !== QUOTA_SERVICE_CODE || q.QuotaCode !== QUOTA_CODE || q.Unit !== QUOTA_UNIT || typeof q.Value !== "number" || !Number.isFinite(q.Value) || q.Value <= 0) {
      return configured(`Service Quotas returned an unexpected quota (${q?.ServiceCode ?? "?"}/${q?.QuotaCode ?? "?"} = ${q?.Value ?? "?"} ${q?.Unit ?? "?"}, expected ${QUOTA_SERVICE_CODE}/${QUOTA_CODE} in ${QUOTA_UNIT})`, true);
    }
    const mib = Math.round(q.Value * 1024);
    o.cache.save((d) => void (d.limits[o.region] = { mib, source: "service-quotas", at: o.now().toISOString() }));
    return { mib, source: "service-quotas" };
  }

  /** An image version's memory; foreign or unreadable counts as FOREIGN_IMAGE_MIB. */
  async function imageMiB(imageArn: string | undefined, imageVersion: string | undefined): Promise<{ mib: number; foreign?: true; note?: string }> {
    const key = `${imageArn}@${imageVersion}`;
    if (!imageArn || !imageVersion || !imageName(imageArn)?.startsWith(prefix)) return { mib: FOREIGN_IMAGE_MIB, foreign: true };
    const hit = o.cache.load().images[key];
    if (hit) return { mib: hit };
    const short = `${imageName(imageArn)}@${imageVersion}`;
    let v: GetMicrovmImageVersionOutput;
    try {
      v = (await o.client.send(new GetMicrovmImageVersionCommand({ imageIdentifier: imageArn, imageVersion }))) as GetMicrovmImageVersionOutput;
    } catch (err) {
      const name = errName(err);
      if (name === "AccessDeniedException" || name === "ResourceNotFoundException") {
        return { mib: FOREIGN_IMAGE_MIB, foreign: true, note: `${o.region}: image ${short} is unreadable (${name}); counted as ${FOREIGN_IMAGE_MIB} MiB` };
      }
      throw err;
    }
    const mib = Math.max(0, ...(v.resources ?? []).map((r) => r.minimumMemoryInMiB ?? 0));
    if (!mib) return { mib: FOREIGN_IMAGE_MIB, foreign: true, note: `${o.region}: image ${short} declares no memory; counted as ${FOREIGN_IMAGE_MIB} MiB` };
    o.cache.save((d) => void (d.images[key] = mib));
    return { mib };
  }

  async function consumers(): Promise<{ consumers: MemoryConsumer[]; notes: string[] }> {
    const vms = (await listAll()).filter((v) => v.microvmId && v.state && COUNTED_STATES.has(v.state));
    const keys = [...new Set(vms.map((v) => `${v.imageArn}@${v.imageVersion}`))];
    const sized = new Map<string, Awaited<ReturnType<typeof imageMiB>>>();
    await mapLimited(keys, READ_CONCURRENCY, async (k) => {
      const v = vms.find((x) => `${x.imageArn}@${x.imageVersion}` === k)!;
      sized.set(k, await imageMiB(v.imageArn, v.imageVersion));
    });
    const notes = [...new Set([...sized.values()].flatMap((s) => (s.note ? [s.note] : [])))];
    return {
      consumers: vms.map((v) => {
        const s = sized.get(`${v.imageArn}@${v.imageVersion}`)!;
        return {
          providerId: v.microvmId!,
          state: v.state!,
          ...(v.imageArn ? { imageArn: v.imageArn } : {}),
          ...(v.imageVersion ? { imageVersion: v.imageVersion } : {}),
          memoryMiB: s.mib,
          ...(s.foreign ? { foreign: true } : {}),
        };
      }),
      notes,
    };
  }

  return {
    limit,
    consumers,

    async headroom(input) {
      const [lim, used, need] = await Promise.all([limit(input.refresh), consumers(), imageMiB(input.imageArn, input.imageVersion)]);
      const usedMiB = used.consumers.reduce((n, c) => n + c.memoryMiB, 0);
      const notes = [...(lim.note ? [lim.note] : []), ...used.notes, ...(need.note ? [need.note] : [])];
      return { ok: usedMiB + need.mib <= lim.mib, needMiB: need.mib, usedMiB, limitMiB: lim.mib, limitSource: lim.source, consumers: used.consumers, notes };
    },

    async recentlyTerminated(withinMs) {
      const now = o.now().getTime();
      const vms = await listAll();
      if (vms.some((v) => v.state === "TERMINATING")) return true;
      const candidates = vms
        .filter((v) => v.state === "TERMINATED" && v.microvmId)
        .filter((v) => !v.startedAt || new Date(v.startedAt).getTime() >= now - MAX_LIFETIME_MS - withinMs)
        .sort((a, b) => new Date(b.startedAt ?? 0).getTime() - new Date(a.startedAt ?? 0).getTime())
        .slice(0, MAX_TERMINATION_READS);
      const ended = await mapLimited(candidates, READ_CONCURRENCY, async (v) => {
        try {
          const vm = (await o.client.send(new GetMicrovmCommand({ microvmIdentifier: v.microvmId! }))) as GetMicrovmResponse;
          return vm.terminatedAt ? new Date(vm.terminatedAt).getTime() : undefined;
        } catch {
          return undefined;
        }
      });
      return ended.some((t) => t !== undefined && t >= now - withinMs);
    },
  };
}
