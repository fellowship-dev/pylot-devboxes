import { HarnessIdSchema, OPERATION_ID_PATTERN, type BuildSecrets, type BuildStatus, type DevboxState, type HarnessId } from "@pylot-devboxes/core";

/**
 * Substrate → core mappings. Lambda has no RESUMING state: the /resume hook
 * runs while the MicroVM still reports SUSPENDED, then it goes to RUNNING.
 */
export const MICROVM_STATE_MAP: Readonly<Record<string, DevboxState>> = {
  PENDING: "booting",
  RUNNING: "ready",
  SUSPENDING: "suspending",
  SUSPENDED: "suspended",
  TERMINATING: "terminating",
  TERMINATED: "terminated",
};

export function mapMicrovmState(state: string | undefined, warn: (msg: string) => void): DevboxState {
  const mapped = state ? MICROVM_STATE_MAP[state] : undefined;
  if (mapped) return mapped;
  warn(`unknown MicroVM state ${JSON.stringify(state)}; reporting "failed"`);
  return "failed";
}

/** MicrovmImageVersionState → BuildStatus. Deleted versions can no longer run, so they read as failed. */
export const IMAGE_VERSION_STATE_MAP: Readonly<Record<string, BuildStatus>> = {
  PENDING: "pending",
  IN_PROGRESS: "building",
  SUCCESSFUL: "succeeded",
  FAILED: "failed",
  DELETING: "failed",
  DELETED: "failed",
  DELETE_FAILED: "failed",
};

export function mapVersionState(state: string | undefined, warn: (msg: string) => void): BuildStatus {
  const mapped = state ? IMAGE_VERSION_STATE_MAP[state] : undefined;
  if (mapped) return mapped;
  warn(`unknown MicroVM image version state ${JSON.stringify(state)}; reporting "failed"`);
  return "failed";
}

/** Baseline memory sizes Lambda offers (MiB); peak is 4x baseline. */
export const MEMORY_BASELINES_MIB = [512, 1024, 2048, 4096, 8192] as const;

/** Smallest baseline that covers the request, capped at the largest. */
export function snapMemoryMiB(requested: number): number {
  return MEMORY_BASELINES_MIB.find((m) => m >= requested) ?? MEMORY_BASELINES_MIB[MEMORY_BASELINES_MIB.length - 1]!;
}

/**
 * Lambda has no disk setting: the maximum disk follows the baseline tier
 * (docs "MicroVM sizing"). 0.5-2 GiB baselines get 8 GB, 4 GiB gets 16 GB,
 * 8 GiB gets 32 GB.
 */
export function diskGiBForBaseline(baselineMiB: number): number {
  return baselineMiB >= 8192 ? 32 : baselineMiB >= 4096 ? 16 : 8;
}

export const MAX_DISK_GIB = 32;

/**
 * Baseline for a recipe: the smallest tier that covers both memoryMiB and
 * diskGiB. Disk beyond the largest tier cannot be provided and throws.
 */
export function baselineMiBFor(resources: { memoryMiB: number; diskGiB: number }): number {
  if (resources.diskGiB > MAX_DISK_GIB) {
    throw new Error(`diskGiB ${resources.diskGiB} exceeds the Lambda MicroVM maximum of ${MAX_DISK_GIB} GiB`);
  }
  const forMemory = snapMemoryMiB(resources.memoryMiB);
  const forDisk = MEMORY_BASELINES_MIB.find((m) => diskGiBForBaseline(m) >= resources.diskGiB)!;
  return Math.max(forMemory, forDisk);
}

/**
 * Build metadata lives in the image *version* description, because
 * UpdateMicrovmImage (which creates every version after the first) takes no
 * tags. Kept under DESCRIPTION_MAX characters by shortening SHAs, then
 * dropping them; the runtime version goes last, only if nothing else fits.
 * The harness set (`h`, KTD12) is never dropped: `up` refuses on it, and a
 * missing marker reads as "both harnesses". Nor is the secret marker (`k`:
 * 0 for none, else the artifact id): without it what the image holds is unknown.
 */
export const DESCRIPTION_MAX = 256;
const PREFIX = "pylot-devboxes ";

export interface BuildMeta {
  recipe: string;
  repoShas: Record<string, string>;
  /** Runtime version stamped into the image's bundle. */
  runtimeVersion?: string;
  /** Harness CLIs the image installs. Absent on builds that predate the marker. */
  harnesses?: HarnessId[];
  /** Recipe secret values the image holds. Absent on builds that predate the marker. */
  secrets?: BuildSecrets;
  truncated?: boolean;
}

export function encodeBuildMeta(meta: BuildMeta): string {
  const v = meta.runtimeVersion ? { v: meta.runtimeVersion } : {};
  const h = { ...(meta.harnesses ? { h: meta.harnesses } : {}), ...(meta.secrets ? { k: meta.secrets.kind === "none" ? 0 : meta.secrets.artifactId } : {}) };
  const short = Object.fromEntries(Object.entries(meta.repoShas).map(([k, sha]) => [k, sha.slice(0, 12)]));
  const candidates = [
    { r: meta.recipe, s: meta.repoShas, ...v, ...h },
    { r: meta.recipe, s: short, ...v, ...h, t: 1 },
    { r: meta.recipe, s: {}, ...v, ...h, t: 1 },
  ];
  for (const c of candidates) {
    const enc = PREFIX + JSON.stringify(c);
    if (enc.length <= DESCRIPTION_MAX) return enc;
  }
  return PREFIX + JSON.stringify({ r: meta.recipe, s: {}, ...h, t: 1 });
}

export function decodeBuildMeta(description: string | undefined): BuildMeta | undefined {
  if (!description?.startsWith(PREFIX)) return undefined;
  try {
    const raw = JSON.parse(description.slice(PREFIX.length)) as { r?: unknown; s?: unknown; v?: unknown; h?: unknown; k?: unknown; t?: unknown };
    if (typeof raw.r !== "string" || typeof raw.s !== "object" || raw.s === null) return undefined;
    const shas = Object.fromEntries(Object.entries(raw.s as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>;
    const harnesses = Array.isArray(raw.h) ? HarnessIdSchema.options.filter((x) => (raw.h as unknown[]).includes(x)) : undefined;
    const secrets: BuildSecrets | undefined = raw.k === 0 ? { kind: "none" } : typeof raw.k === "string" && OPERATION_ID_PATTERN.test(raw.k) ? { kind: "baked", artifactId: raw.k } : undefined;
    return {
      recipe: raw.r,
      repoShas: shas,
      ...(typeof raw.v === "string" ? { runtimeVersion: raw.v } : {}),
      ...(harnesses ? { harnesses } : {}),
      ...(secrets ? { secrets } : {}),
      ...(raw.t ? { truncated: true } : {}),
    };
  } catch {
    return undefined;
  }
}
