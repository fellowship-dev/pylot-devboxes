import type { DevboxProvider } from "@pylot-devboxes/core";
import { LogsError, type LogsClientFactory, type LogSource } from "./cloudwatch.js";
import { DEFAULT_LOG_RETENTION_DAYS } from "./config.js";

/**
 * Explicit log retention (issue #4). Lambda creates each image's MicroVM log
 * group (`/aws/lambda-microvms/<namespace>-<recipe>`: build steps, runtime
 * output and opt-in trace lines) with no expiry. After `build` and on every
 * `up`, the CLI makes sure the group has a retention:
 *
 * - `logRetentionDays` unset: the default (30 days) goes only on a group that
 *   has no retention yet. DescribeLogGroups (prefix = the exact group name)
 *   tells; a retention someone already set is kept.
 * - `logRetentionDays` set (config file or environment): that value is put,
 *   always (PutRetentionPolicy is idempotent).
 * - `logRetentionDays` 0: retention is left alone.
 *
 * Best-effort: it never throws and never fails the command. A group that does
 * not exist yet (a build that has not logged) is skipped quietly, because the
 * next `up` sets it. If the read fails (a stack from before this release lacks
 * logs:DescribeLogGroups), the default does nothing and says so; an explicit
 * value is still put. Any failure is one warning line.
 */

export interface RetentionTarget {
  /** Where the image's logs live: the provider's buildLogSource(buildId). */
  source: () => Promise<Pick<LogSource, "region" | "logGroupName">> | Pick<LogSource, "region" | "logGroupName">;
  logs?: () => Promise<LogsClientFactory>;
  /** The configured logRetentionDays (undefined: the default, only where none is set; 0: unmanaged). */
  days: number | undefined;
}

export type RetentionOutcome =
  | { result: "set"; logGroupName: string; days: number }
  /** The default was not applied: the group already has a retention. */
  | { result: "kept"; logGroupName: string; days: number }
  /** Unmanaged (0), no log reader, or a provider or client without the capability. */
  | { result: "skipped" }
  /** The group does not exist yet; the next build or up sets it. */
  | { result: "missing"; logGroupName: string }
  | { result: "failed"; warning: string };

const OPT_OUT = "set logRetentionDays 0 to manage retention yourself";

function firstLine(err: unknown): string {
  return String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 300);
}

export async function applyLogRetention(t: RetentionTarget): Promise<RetentionOutcome> {
  const explicit = t.days !== undefined;
  const days = t.days ?? DEFAULT_LOG_RETENTION_DAYS;
  if (days === 0 || !t.logs) return { result: "skipped" };
  let group: string | undefined;
  try {
    const source = await t.source();
    group = source.logGroupName;
    const client = (await t.logs())(source.region);
    if (typeof client.putRetentionPolicy !== "function") return { result: "skipped" };
    if (!explicit) {
      if (typeof client.describeLogGroups !== "function") return { result: "skipped" };
      let found: { logGroupName: string; retentionInDays?: number } | undefined;
      try {
        const res = await client.describeLogGroups({ logGroupNamePrefix: group, limit: 50 });
        found = res.logGroups?.find((g) => g.logGroupName === group);
      } catch (err) {
        return {
          result: "failed",
          warning: `warning: could not read the log retention of ${group}, so the default ${days}-day retention was not applied: ${firstLine(err)} (redeploy the stack for logs:DescribeLogGroups, or set logRetentionDays explicitly)`,
        };
      }
      if (!found) return { result: "missing", logGroupName: group };
      if (found.retentionInDays !== undefined) return { result: "kept", logGroupName: group, days: found.retentionInDays };
    }
    await client.putRetentionPolicy({ logGroupName: group, retentionInDays: days });
    return { result: "set", logGroupName: group, days };
  } catch (err) {
    if (group && err instanceof LogsError && err.type === "ResourceNotFoundException") return { result: "missing", logGroupName: group };
    const where = group ? ` on ${group}` : "";
    return { result: "failed", warning: `warning: could not set ${days}-day log retention${where}: ${firstLine(err)} (${OPT_OUT})` };
  }
}

/** The retention target for a build of a provider that exposes build logs, or undefined. */
export function buildRetentionTarget(provider: DevboxProvider, buildId: string, logs: (() => Promise<LogsClientFactory>) | undefined, days: number | undefined): RetentionTarget | undefined {
  const ext = provider as DevboxProvider & { buildLogSource?: (buildId: string) => Promise<LogSource> };
  if (typeof ext.buildLogSource !== "function") return undefined;
  return { source: () => ext.buildLogSource!(buildId), ...(logs ? { logs } : {}), days };
}
