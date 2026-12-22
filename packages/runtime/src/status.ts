import { statfsSync, statSync } from "node:fs";
import type { DiskUsage } from "@pylot-devboxes/core";

/**
 * Disk use for GET /v1/status (U13). A MicroVM usually has one disk mounted
 * at both `/` and `/workspace`, so paths are grouped by device and each
 * device is reported once.
 */

/** One path's filesystem: its device and sizes in bytes. undefined when the path cannot be read. */
export type DiskProbe = (path: string) => { dev: number; total: number; free: number; avail: number } | undefined;

/** statfs(2) through node:fs; synchronous because it is a cheap syscall and /v1/status is synchronous. */
export const nodeDiskProbe: DiskProbe = (path) => {
  try {
    const dev = statSync(path).dev;
    const s = statfsSync(path);
    return { dev, total: s.blocks * s.bsize, free: s.bfree * s.bsize, avail: s.bavail * s.bsize };
  } catch {
    return undefined;
  }
};

/** One entry per device, in first-seen path order. Unreadable paths are skipped. */
export function diskUsage(paths: readonly string[], probe: DiskProbe): DiskUsage[] {
  const byDev = new Map<number, DiskUsage>();
  for (const path of paths) {
    let d;
    try {
      d = probe(path);
    } catch {
      d = undefined;
    }
    if (!d) continue;
    const seen = byDev.get(d.dev);
    if (seen) seen.paths.push(path);
    else byDev.set(d.dev, { paths: [path], totalBytes: d.total, usedBytes: Math.max(0, d.total - d.free), availBytes: d.avail });
  }
  return [...byDev.values()];
}
