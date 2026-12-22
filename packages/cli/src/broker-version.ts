import { BROKER_API_VERSION, WORKLOAD_SECRET_DECLARATIONS_FEATURE, WORKLOAD_SECRETS_FEATURE } from "@pylot-devboxes/core";
import type { BrokerClient, BrokerVersionProbe } from "./broker-client.js";

/**
 * CLI/broker skew check (`init`, and before `up`). The broker reports an API
 * level and feature names on GET /v1/version; this CLI needs a minimum level
 * and named features. A broker that is newer in a compatible way, or merely a
 * different release, passes silently. A broker from before version reporting
 * predates the workload secret prefix, so it is refused like an older API.
 * A version that cannot be read is unverified and refused too: an old broker
 * would accept the session and serve the legacy recipe tree.
 */

/**
 * Oldest broker API this CLI works with. broker-version.test.ts checks it, and
 * REQUIRED_BROKER_FEATURES, against the broker package's own versionInfo(), so
 * `npm test` fails before a release could ship a CLI this tree's broker cannot serve.
 */
export const MIN_BROKER_API = 3;
/** Broker features this CLI relies on. Add one when the CLI starts depending on a new broker capability. */
export const REQUIRED_BROKER_FEATURES: readonly string[] = ["native-direct", WORKLOAD_SECRETS_FEATURE, WORKLOAD_SECRET_DECLARATIONS_FEATURE];

export const REDEPLOY = "redeploy the stack from the release that matches this CLI (`cd packages/infra && npx cdk deploy`)";

export type VersionVerdict =
  | { level: "ok"; detail?: string }
  /** Unknown (the version could not be read): never enough to create a session. */
  | { level: "unverified"; message: string }
  /** The broker cannot serve this CLI (or the reverse): stop with a clear instruction. */
  | { level: "error"; message: string };

export function assessBrokerVersion(
  probe: BrokerVersionProbe | undefined,
  cli: { api: number; minBrokerApi: number; required: readonly string[] } = { api: BROKER_API_VERSION, minBrokerApi: MIN_BROKER_API, required: REQUIRED_BROKER_FEATURES },
): VersionVerdict {
  if (!probe) return { level: "unverified", message: "this broker client cannot report the broker's version, so its capabilities are unverified; use a pylot-cli build whose broker client reads GET /v1/version" };
  // A broker without GET /v1/version reads recipe secrets from the legacy tree: never boot against it.
  if (probe.kind === "legacy") {
    return { level: "error", message: `the broker does not report its version, so it predates the workload secret prefix this CLI needs: ${REDEPLOY}` };
  }
  if (probe.kind === "error") {
    return { level: "unverified", message: `could not verify the broker's capabilities (${probe.message.slice(0, 160)}); nothing was started. Check the operator URL and this identity, then retry; if the stack is older than this CLI, ${REDEPLOY}` };
  }
  const { apiVersion, features, minClientApi } = probe.info;
  const missing = cli.required.filter((f) => !features.includes(f));
  if (apiVersion < cli.minBrokerApi || missing.length > 0) {
    const why = [apiVersion < cli.minBrokerApi ? `broker API ${apiVersion}, this CLI needs ${cli.minBrokerApi}` : undefined, missing.length ? `missing ${missing.join(", ")}` : undefined].filter(Boolean).join("; ");
    return { level: "error", message: `the broker is older than this CLI (${why}): ${REDEPLOY}` };
  }
  if (minClientApi > cli.api) {
    return { level: "error", message: `this CLI is older than the broker (broker needs CLI API ${minClientApi}, this CLI speaks ${cli.api}): upgrade pylot-cli to the release the stack was deployed from` };
  }
  return { level: "ok", detail: `broker API ${apiVersion}` };
}

/**
 * Before any session: throws unless the broker's capabilities are verified
 * compatible. A failed probe, or a client that cannot ask, is refused, never
 * treated as compatible; there is no bypass. `features`: what this operation
 * needs beyond REQUIRED_BROKER_FEATURES.
 */
export async function checkBrokerVersion(broker: BrokerClient, fail: (message: string) => Error, features: readonly string[] = []): Promise<BrokerVersionProbe> {
  const probe = typeof broker.version === "function" ? await broker.version() : undefined;
  const verdict = assessBrokerVersion(probe, { api: BROKER_API_VERSION, minBrokerApi: MIN_BROKER_API, required: [...REQUIRED_BROKER_FEATURES, ...features] });
  if (verdict.level !== "ok") throw fail(verdict.message);
  return probe!;
}
