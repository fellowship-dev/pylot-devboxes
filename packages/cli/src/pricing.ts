/**
 * Lambda MicroVM tier and cost estimates for `build`, `recipe ls`, `ls` and
 * `status` (R10). Display only: nothing here decides placement or quota.
 *
 * Prices: AWS Lambda pricing page, MicroVMs section, US East (N. Virginia),
 * Arm/Graviton list price, read 2026-10-17
 * (https://aws.amazon.com/lambda/pricing/, cross-checked against
 * https://northflank.com/blog/aws-lambda-microvms-vs-northflank-pricing).
 * No other regional price table was published, so us-east-2 is assumed to
 * match. Every figure is labelled "us-east-1 list price, est.".
 *
 * Tiers: Lambda sizes a MicroVM by baseline memory only. vCPU is GB/2 and the
 * disk follows the tier. This mirrors baselineMiBFor/diskGiBForBaseline in
 * packages/providers/lambda-microvm/src/mapping.ts (the CLI never loads a
 * provider package statically); pricing.test.ts checks they agree.
 */

/** $ per GB of baseline memory per second. */
export const USD_PER_GB_SECOND = 0.0000036667;
/** $ per vCPU per second; a tier has GB/2 vCPU. */
export const USD_PER_VCPU_SECOND = 0.0000276944;
/** Bursting can bill up to 4x the baseline (memory and vCPU, while used). */
export const BURST_FACTOR = 4;
/** Image and suspended-snapshot storage, $ per GB-month. */
export const USD_PER_GB_MONTH_STORAGE = 0.08;
export const PRICE_LABEL = "us-east-1 list price, est.";

const BASELINES_MIB = [512, 1024, 2048, 4096, 8192] as const;
const MAX_DISK_GIB = 32;

export interface Tier {
  /** Baseline memory the MicroVM is billed for. */
  baselineMiB: number;
  vcpu: number;
  /** Maximum disk at this tier. */
  diskGiB: number;
  /** Estimated $/hour while running at baseline. */
  usdPerHour: number;
  /** Estimated $/hour ceiling at full burst. */
  usdPerHourBurst: number;
  /** Estimated $/hour while suspended (snapshot storage of the baseline memory). */
  usdPerHourSuspended: number;
}

function diskGiBFor(baselineMiB: number): number {
  return baselineMiB >= 8192 ? 32 : baselineMiB >= 4096 ? 16 : 8;
}

/** The baseline Lambda bills for a recipe's resources; undefined when its disk exceeds every tier. */
export function baselineMiBFor(resources: { memoryMiB: number; diskGiB: number }): number | undefined {
  if (resources.diskGiB > MAX_DISK_GIB) return undefined;
  const memory = BASELINES_MIB.find((m) => m >= resources.memoryMiB) ?? BASELINES_MIB[BASELINES_MIB.length - 1]!;
  const disk = BASELINES_MIB.find((m) => diskGiBFor(m) >= resources.diskGiB)!;
  return Math.max(memory, disk);
}

export function tierFor(baselineMiB: number): Tier {
  const gb = baselineMiB / 1024;
  const vcpu = gb / 2;
  const usdPerHour = 3600 * (gb * USD_PER_GB_SECOND + vcpu * USD_PER_VCPU_SECOND);
  return {
    baselineMiB,
    vcpu,
    diskGiB: diskGiBFor(baselineMiB),
    usdPerHour,
    usdPerHourBurst: usdPerHour * BURST_FACTOR,
    usdPerHourSuspended: (gb * USD_PER_GB_MONTH_STORAGE) / 720,
  };
}

/** A recipe's tier, or undefined when no tier fits it. */
export function recipeTier(resources: { memoryMiB: number; diskGiB: number }): Tier | undefined {
  const b = baselineMiBFor(resources);
  return b === undefined ? undefined : tierFor(b);
}

/** "$0.13", or "$0.0002" for sub-cent figures. */
export function usd(n: number): string {
  return n >= 0.01 ? `$${n.toFixed(2)}` : `$${n.toPrecision(1)}`;
}

/** "2 GiB" / "0.5 GiB". */
export function gib(mib: number): string {
  return `${Number((mib / 1024).toFixed(1))} GiB`;
}

/** One-line description for `build`: "tier 2 GiB baseline (1 vCPU), 8 GB disk, ~$0.13/h (up to $0.50/h at full burst; us-east-1 list price, est.)". */
export function describeTier(t: Tier): string {
  return `tier ${gib(t.baselineMiB)} baseline (${t.vcpu} vCPU), ${t.diskGiB} GB disk, ~${usd(t.usdPerHour)}/h (up to ${usd(t.usdPerHourBurst)}/h at full burst; ${PRICE_LABEL})`;
}

/** Compact cell for `ls`: "2G/8G ~$0.13". */
export function tierCell(t: Tier): string {
  return `${Number((t.baselineMiB / 1024).toFixed(1))}G/${t.diskGiB}G ~${usd(t.usdPerHour)}`;
}

/** The JSON shape `recipe ls --json` and `ls --json` add. */
export function tierJson(t: Tier): Record<string, unknown> {
  return {
    baselineMiB: t.baselineMiB,
    vcpu: t.vcpu,
    diskGiB: t.diskGiB,
    estUsdPerHour: round(t.usdPerHour),
    estUsdPerHourBurst: round(t.usdPerHourBurst),
    estUsdPerHourSuspended: round(t.usdPerHourSuspended),
    priceBasis: PRICE_LABEL,
  };
}

function round(n: number): number {
  return Number(n.toPrecision(4));
}

// ---- disk (status) --------------------------------------------------------

/** Above this share used, `status` warns. */
export const DISK_WARN_RATIO = 0.85;

export interface DiskLine {
  paths: string[];
  totalBytes: number;
  usedBytes: number;
  availBytes: number;
}

/** Used share as df reports it: used / (used + available to unprivileged users). */
export function usedRatio(d: DiskLine): number {
  const denom = d.usedBytes + d.availBytes;
  return denom > 0 ? d.usedBytes / denom : 0;
}

function gb(bytes: number): string {
  return (bytes / 1e9).toFixed(1);
}

/** "/, /workspace  5.1 of 8.4 GB used (61%), 3.3 GB free". */
export function diskCell(d: DiskLine): string {
  return `${d.paths.join(", ")}  ${gb(d.usedBytes)} of ${gb(d.usedBytes + d.availBytes)} GB used (${usedPercent(d)}%), ${gb(d.availBytes)} GB free`;
}

/** Whole-percent use, df style. */
export function usedPercent(d: DiskLine): number {
  return Math.round(usedRatio(d) * 100);
}

/**
 * Above 85%: "disk / is 90% full (1.0 GB free); free space ... or use a sparse
 * clone ...". Never suggests a bigger tier (lean defaults). `findLarge` says
 * how to find what is large from where the reader is (CLI or MCP).
 */
export function diskAdvice(d: DiskLine, findLarge: string): string | undefined {
  if (usedRatio(d) <= DISK_WARN_RATIO) return undefined;
  return (
    `disk ${d.paths.join(", ")} is ${usedPercent(d)}% full (${gb(d.availBytes)} GB free). ` +
    `Free space in the box (find what is large: ${findLarge}; clear build caches, node_modules, old artifacts), ` +
    `or use a sparse clone (repos[].clone.sparse in the recipe) so less is checked out.`
  );
}

/** The CLI's stderr form of diskAdvice. */
export function diskWarning(d: DiskLine, devboxId: string): string | undefined {
  const advice = diskAdvice(d, `pylot devbox exec ${devboxId} -- du -xh -d2 /workspace`);
  return advice && `warning: ${advice}\n`;
}
