import { CapabilityError, isAccessDenied, QuotaExceededError, RecipeError, type AnalyticsFailStage, type AnalyticsRoute } from "@pylot-devboxes/core";
import { bootOf, type Reached } from "./analytics.js";
import { BrokerError } from "./broker-client.js";
import { ConfigError, type CliConfig } from "./config.js";
import { NoHeadroom, ResumeFailed, RuntimeRefused, TooManyLive, UsageError, UserError, type ReadyResult } from "./ops/index.js";

/**
 * Which stage a failure belongs to, for the opt-in counts (analytics.ts). Only
 * the stage's name is ever kept: the error itself is looked at and dropped.
 */

/** Where this configuration runs devboxes. Without any, the default provider is a guess, so the route is unknown. */
export function routeOf(config: Pick<CliConfig, "provider" | "region" | "bucket">): AnalyticsRoute {
  return config.provider === "microsandbox" ? "local" : config.region || config.bucket ? "aws" : "unknown";
}

const SETUP = new WeakSet<object>();

/** Marks a failure to build a provider or broker client from the configuration. */
export function setupFailure(err: unknown): unknown {
  if (err !== null && typeof err === "object") SETUP.add(err);
  return err;
}

const LOGIN = /^(CredentialsProviderError|TokenProviderError|ExpiredToken(Exception)?|UnrecognizedClientException|InvalidClientTokenId|InvalidSignatureException|SignatureDoesNotMatch)$/;

function isLoginFailure(err: unknown): boolean {
  if (isAccessDenied(err)) return true;
  for (let e = err as { name?: unknown; code?: unknown; cause?: unknown } | undefined, i = 0; e && typeof e === "object" && i < 5; e = e.cause as typeof e, i++) {
    if ([e.name, e.code].some((x) => typeof x === "string" && LOGIN.test(x))) return true;
    if (e instanceof BrokerError && (e.status === 401 || e.status === 403)) return true;
  }
  return false;
}

/**
 * The stage of a thrown error. `during` is what the command was doing; without
 * it only a setup or login failure counts. A usage error is a typing mistake,
 * not a failure, except while a devbox is being created.
 */
export function failStage(err: unknown, during: AnalyticsFailStage | undefined): AnalyticsFailStage | undefined {
  if (err !== null && typeof err === "object" && SETUP.has(err)) return isLoginFailure(err) ? "auth" : "setup";
  if (isLoginFailure(err)) return "auth";
  if (err instanceof ConfigError || err instanceof RecipeError) return "setup";
  if (err instanceof NoHeadroom || err instanceof TooManyLive || err instanceof QuotaExceededError) return "quota";
  if (during === "setup") return err instanceof UsageError ? undefined : "setup";
  if (during === "create") return err instanceof UserError || err instanceof CapabilityError ? "setup" : "create"; // No build, no such harness: nothing was asked of the provider yet.
  if (err instanceof UsageError || err instanceof CapabilityError) return undefined;
  if (err instanceof ResumeFailed) return "boot";
  // "No devbox matches" is a mistyped id; a runtime that refuses the request is a failure.
  if (err instanceof UserError && !(err instanceof RuntimeRefused)) return undefined;
  return during;
}

/** What waiting for a devbox to be ready showed. */
export function readyReached(devboxId: string, r: ReadyResult): Pick<Reached, "did" | "failed" | "key"> {
  if (r.status === "timeout") return { failed: "ready_timeout" };
  return { ...(r.status === "ready" ? { did: "ready" } : { failed: "boot" }), key: bootOf(devboxId) };
}
