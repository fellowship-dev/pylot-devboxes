import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildHasHarness, DevboxProviderError, isDevboxId, isLiveDevbox, resolveIdPrefix, type BuildRef, type DevboxInfo, type DevboxProvider, type HarnessId, type MemoryHeadroom, type Recipe } from "@pylot-devboxes/core";
import { profileSupports, type RegionProfile } from "./config.js";
import { headroomSummary, newest, ResolutionReadExhausted, resolveBuild, UsageError, UserError } from "./ops/index.js";

/**
 * Region profiles at run time (KTD11): which region holds a devbox, and which
 * region `up --region auto` boots in. A region that fails (AccessDenied, an
 * outage) means that region is unavailable for the call, never a global
 * failure, unless every region failed.
 */

/** Local devbox id → profile name cache, refreshed by ls and written by up and lookups. Best effort. */
export interface RegionCache {
  get(devboxId: string): string | undefined;
  set(entries: Record<string, string>): void;
}

export function memoryRegionCache(initial: Record<string, string> = {}): RegionCache & { entries: Record<string, string> } {
  const entries = { ...initial };
  return {
    entries,
    get: (id) => entries[id],
    set(more) {
      Object.assign(entries, more);
    },
  };
}

/** Entries kept; the oldest go first. Ids are random, so a stale entry only costs one wasted read. */
const CACHE_MAX = 2000;

/** A JSON file cache: `{"version":1,"devboxes":{"<id>":"<profile>"}}`. Read and write errors are ignored. */
export function fileRegionCache(path: string): RegionCache {
  let memo: Record<string, string> | undefined;
  const load = (): Record<string, string> => {
    if (memo) return memo;
    try {
      const doc = JSON.parse(readFileSync(path, "utf8")) as { devboxes?: unknown };
      const d = doc.devboxes;
      memo = d && typeof d === "object" && !Array.isArray(d) ? Object.fromEntries(Object.entries(d).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
    } catch {
      memo = {};
    }
    return memo;
  };
  return {
    get: (id) => load()[id],
    set(more) {
      const cur = load();
      if (Object.entries(more).every(([k, v]) => cur[k] === v)) return;
      // Re-inserting moves an id to the end, so the cap drops the least recently seen.
      for (const k of Object.keys(more)) delete cur[k];
      Object.assign(cur, more);
      const keys = Object.keys(cur);
      for (const k of keys.slice(0, Math.max(0, keys.length - CACHE_MAX))) delete cur[k];
      try {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ version: 1, devboxes: cur }) + "\n", { mode: 0o600 });
        renameSync(tmp, path);
      } catch {
        // A cache that cannot be written only means the next lookup probes.
      }
    },
  };
}

/** KTD10 headroom: whether a region has quota for the recipe now. `ok` with a reason when it cannot tell. */
export interface Headroom {
  ok: boolean;
  reason?: string;
  /** The quota read behind the answer, handed to up so the chosen region is not read again. */
  memory?: MemoryHeadroom;
}

export type HeadroomCheck = (input: {
  profile: RegionProfile;
  provider: DevboxProvider;
  recipe: Recipe;
  harness: HarnessId;
  /** The build up will boot: "latest" or a build id prefix. */
  build: string;
  /** Re-read the quota instead of the cached value (up --refresh). */
  refresh?: boolean;
  /** The build the chooser already resolved, when it could. */
  buildRef?: BuildRef;
}) => Promise<Headroom>;

/** Headroom is unknown, and the region is allowed. */
export const headroomUnknown: HeadroomCheck = async () => ({ ok: true, reason: "headroom not checked" });

/**
 * The quota preflight (KTD10) as the auto check: the build's memory against
 * the region's quota and its RUNNING, SUSPENDED and PENDING VMs. A provider
 * without a memory quota is unknown, so allowed.
 */
export const providerHeadroom: HeadroomCheck = async ({ provider, recipe, build, refresh, buildRef }) => {
  if (!provider.memoryHeadroom) return { ok: true, reason: "headroom not checked" };
  const b = buildRef ?? (await resolveBuild(provider, recipe, build));
  const h = await provider.memoryHeadroom({ imageRef: b.imageRef, ...(refresh ? { refresh: true } : {}) });
  if (!h.ok) return { ok: false, reason: `no memory headroom: ${headroomSummary(h)}`, memory: h };
  return { ok: true, reason: `${h.usedMiB} of ${h.limitMiB} MiB in use, needs ${h.needMiB}`, memory: h };
};

/**
 * A full id was not found in the regions that answered, and a region that
 * could hold it failed to read. Its state there is unknown, never "gone":
 * exit 4 when that read was transient (retries exhausted), else 1.
 */
export class RegionUnreadable extends Error {
  readonly exitCode: 1 | 4;
  constructor(
    readonly devboxId: string,
    readonly profile: RegionProfile,
    cause: unknown,
  ) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`region ${profile.name} could not be read for devbox ${devboxId}: ${why}. Its state there is unknown and nothing was changed; retry, or name that region (--region ${profile.name})`, { cause });
    this.exitCode = cause instanceof ResolutionReadExhausted || (cause instanceof DevboxProviderError && cause.kind === "transient") ? 4 : 1;
  }
}

export interface Located {
  profile: RegionProfile;
  id: string;
  info?: DevboxInfo;
}

export interface LocateArgs {
  profiles: RegionProfile[];
  provider(p: RegionProfile): Promise<DevboxProvider>;
  /** The per-region resolver (a targeted read with retries for a full id). */
  resolveIn(p: RegionProfile, prefix: string, opts: { allowUnknown?: boolean }): Promise<{ id: string; info?: DevboxInfo }>;
  cache?: RegionCache;
  /** Where an unknown full id goes with allowUnknown. */
  fallback: RegionProfile;
  allowUnknown?: boolean;
  warn?(message: string): void;
}

/**
 * Find the region holding a devbox (I9): a full id tries the cached region,
 * then reads every other region in parallel; a prefix lists every region in
 * parallel. A prefix matching in more than one region is a usage error
 * (exit 2) asking for --region; a full id found nowhere is "no devbox".
 */
export async function locateDevbox(prefix: string, a: LocateArgs): Promise<Located> {
  if (isDevboxId(prefix)) return locateId(prefix.toLowerCase(), a);
  const listed = await Promise.allSettled(a.profiles.map(async (p) => ({ p, boxes: await (await a.provider(p)).list() })));
  const failed: { p: RegionProfile; err: unknown }[] = [];
  const all: { p: RegionProfile; d: DevboxInfo }[] = [];
  listed.forEach((r, i) => {
    if (r.status === "fulfilled") for (const d of r.value.boxes) all.push({ p: r.value.p, d });
    else failed.push({ p: a.profiles[i]!, err: r.reason });
  });
  if (failed.length === a.profiles.length) throw failed[0]!.err;
  a.cache?.set(Object.fromEntries(all.filter(({ d }) => !isUnmanagedLike(d)).map(({ p, d }) => [d.devboxId, p.name])));
  const lp = prefix.toLowerCase();
  const matches = all.filter(({ d }) => d.devboxId.toLowerCase().startsWith(lp));
  // list() keeps terminated history; live matches win, as within one region.
  const live = matches.filter(({ d }) => isLiveDevbox(d.state));
  const pool = live.length ? live : matches;
  const regions = [...new Set(pool.map(({ p }) => p.name))];
  const skipped = failed.length ? ` (not searched: ${failed.map(({ p, err }) => `${p.name}: ${(err as Error).message}`).join("; ")})` : "";
  if (regions.length > 1) {
    const where = regions.map((r) => `${r} (${pool.filter(({ p }) => p.name === r).slice(0, 3).map(({ d }) => d.devboxId).join(", ")})`).join(", ");
    throw new UsageError(`"${prefix}" matches devboxes in more than one region: ${where}. Pass --region <name> or a longer prefix`);
  }
  if (!regions.length) throw new UserError(`no devbox matches "${prefix}" in any region${skipped}`);
  if (failed.length) for (const { p, err } of failed) a.warn?.(`region ${p.name} was not searched: ${(err as Error).message}`);
  const p = pool[0]!.p;
  const inRegion = newest(pool.filter((m) => m.p.name === p.name).map(({ d }) => d));
  let id: string;
  try {
    id = resolveIdPrefix(prefix, inRegion.map((d) => d.devboxId));
  } catch (err) {
    throw new UserError((err as Error).message);
  }
  return { profile: p, id, info: inRegion.find((d) => d.devboxId === id)! };
}

async function locateId(id: string, a: LocateArgs): Promise<Located> {
  const cachedName = a.cache?.get(id);
  const cached = a.profiles.find((p) => p.name === cachedName);
  const failed: { p: RegionProfile; err: unknown }[] = [];
  if (cached) {
    try {
      const r = await a.resolveIn(cached, id, { allowUnknown: true });
      if (r.info) return { profile: cached, ...r };
    } catch (err) {
      // Probe the other regions; if nothing is found there, this failure is the answer.
      failed.push({ p: cached, err });
    }
  }
  const rest = a.profiles.filter((p) => p !== cached);
  const read = await Promise.allSettled(rest.map(async (p) => ({ p, r: await a.resolveIn(p, id, { allowUnknown: true }) })));
  const found: Located[] = [];
  read.forEach((r, i) => {
    if (r.status === "rejected") failed.push({ p: rest[i]!, err: r.reason });
    else if (r.value.r.info) found.push({ profile: r.value.p, ...r.value.r });
  });
  if (found.length > 1) throw new UsageError(`devbox ${id} is known in more than one region (${found.map((f) => f.profile.name).join(", ")}); pass --region <name>`);
  if (found.length === 1) {
    a.cache?.set({ [id]: found[0]!.profile.name });
    return found[0]!;
  }
  // Nothing found while some region could not be read: unknown, never "gone" (allowUnknown does not apply).
  if (failed.length) {
    const { p, err } = failed[0]!;
    if (err instanceof UsageError) throw err;
    throw new RegionUnreadable(id, p, err);
  }
  if (a.allowUnknown) return { profile: a.fallback, id };
  throw new UserError(`no devbox matches "${id}" in any region (searched ${a.profiles.map((p) => p.name).join(", ")})`);
}

function isUnmanagedLike(d: DevboxInfo): boolean {
  return !d.recipe;
}

export interface RegionSkip {
  profile: RegionProfile;
  reason: string;
  /** The region can never boot this (its profile lacks the harness), as opposed to not now. */
  unsupported: boolean;
}

export interface RegionChoice {
  profile?: RegionProfile;
  /** The chosen region's headroom note: its usage, or why it could not tell (e.g. "headroom not checked"). */
  note?: string;
  /** What the chooser already read in the chosen region, so up need not read it again. */
  build?: BuildRef;
  memory?: MemoryHeadroom;
  skipped: RegionSkip[];
}

/**
 * `up --region auto` (KTD11, the htd flowchart): the first profile in
 * regionOrder that offers the harness, has a succeeded build of the recipe
 * (or the --build id) and has headroom. Regions are checked in parallel.
 */
export async function chooseRegion(a: {
  profiles: RegionProfile[];
  provider(p: RegionProfile): Promise<DevboxProvider>;
  recipe: Recipe;
  harness: HarnessId;
  build: string;
  headroom: HeadroomCheck;
  refresh?: boolean;
  /** up --force: try a region without checking headroom (harness and build still filter). */
  force?: boolean;
}): Promise<RegionChoice> {
  type Check = { profile: RegionProfile; skip?: RegionSkip; note?: string; build?: BuildRef; memory?: MemoryHeadroom };
  type Resolved = Check & { provider?: DevboxProvider; ambiguous?: string[] };
  // Phase 1, every region in parallel: the harness, and the build up would resolve. No quota is read yet.
  const resolved = await Promise.all(
    a.profiles.map(async (profile): Promise<Resolved> => {
      if (!profileSupports(profile, a.harness)) {
        return { profile, skip: { profile, unsupported: true, reason: `no ${a.harness} harness (profile offers ${profile.harnesses!.join(", ")})` } };
      }
      try {
        const provider = await a.provider(profile);
        const builds = newest(await provider.listBuilds(a.recipe.name));
        // The build up would resolve (resolveBuild): the newest succeeded, or the one build a prefix names.
        const named = a.build === "latest" ? [] : builds.filter((b) => b.buildId.startsWith(a.build));
        if (named.length > 1) return { profile, ambiguous: named.map((b) => b.buildId) };
        const matching = builds.filter((b) => b.status === "succeeded" && (a.build === "latest" || b.buildId.startsWith(a.build)));
        if (!matching.length) return { profile, skip: { profile, unsupported: false, reason: a.build === "latest" ? `no succeeded build of ${a.recipe.name}` : `no succeeded build matching "${a.build}"` } };
        const build = a.build === "latest" ? matching[0]! : named[0]!;
        if (build.recipe !== a.recipe.name) return { profile, skip: { profile, unsupported: true, reason: `build ${build.buildId} is for recipe ${build.recipe}, not ${a.recipe.name}` } };
        // KTD12: a build without the harness can never boot it here; up would refuse it with exit 2.
        if (!buildHasHarness(build, a.harness)) {
          return { profile, skip: { profile, unsupported: true, reason: `build ${build.buildId} installs [${build.harnesses!.join(", ")}], not ${a.harness}` } };
        }
        return { profile, provider, build };
      } catch (err) {
        return { profile, skip: { profile, unsupported: false, reason: `unavailable: ${(err as Error).message}` } };
      }
    }),
  );
  // A prefix naming several builds is the operator's to fix, in any region: exit 2 before any quota read.
  const ambiguous = resolved.find((r) => r.ambiguous);
  if (ambiguous) throw new UsageError(`build "${a.build}" is ambiguous in ${ambiguous.profile.name} (${ambiguous.ambiguous!.join(", ")}); pass a longer build id`);
  // Phase 2: headroom, only for regions that can boot the build.
  const checks = await Promise.all(
    resolved.map(async (r): Promise<Check> => {
      if (r.skip) return { profile: r.profile, skip: r.skip };
      const { profile, provider, build } = r;
      if (a.force) return { profile, note: "headroom not checked (--force)", build };
      try {
        const h = await a.headroom({ profile, provider: provider!, recipe: a.recipe, harness: a.harness, build: a.build, ...(a.refresh ? { refresh: true } : {}), buildRef: build });
        if (!h.ok) return { profile, skip: { profile, unsupported: false, reason: h.reason ?? "no headroom" } };
        return { profile, ...(h.reason ? { note: h.reason } : {}), build, ...(h.memory ? { memory: h.memory } : {}) };
      } catch (err) {
        return { profile, skip: { profile, unsupported: false, reason: `headroom unavailable: ${(err as Error).message}` } };
      }
    }),
  );
  const chosen = checks.find((c) => !c.skip);
  const skipped = checks.filter((c) => c.skip && (!chosen || a.profiles.indexOf(c.profile) < a.profiles.indexOf(chosen.profile))).map((c) => c.skip!);
  if (!chosen) return { skipped };
  return { profile: chosen.profile, ...(chosen.note ? { note: chosen.note } : {}), ...(chosen.build ? { build: chosen.build } : {}), ...(chosen.memory ? { memory: chosen.memory } : {}), skipped };
}

/** The refusal when auto finds no region: exit 2 when no region could ever boot it, else 1. */
export function noRegionError(recipe: string, harness: string, skipped: RegionSkip[]): UserError {
  const table = skipped.map((s) => `  ${s.profile.name}: ${s.reason}`).join("\n");
  const msg = `no region can boot ${recipe} (${harness}) now:\n${table}`;
  return skipped.every((s) => s.unsupported) ? new UsageError(msg) : new UserError(msg);
}
