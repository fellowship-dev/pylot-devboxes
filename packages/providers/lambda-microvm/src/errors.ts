import {
  AccessDeniedException,
  ConflictException,
  InsufficientCapacityException,
  InternalServerException,
  InvalidParameterValueException,
  ResourceConflictException,
  ResourceNotFoundException,
  ServiceException,
  ServiceQuotaExceededException,
  ThrottlingException,
  TooManyRequestsException,
  ValidationException,
} from "@aws-sdk/client-lambda-microvms";
import { DevboxNotFoundError, DevboxProviderError, QuotaExceededError, type ProviderErrorKind } from "@pylot-devboxes/core";

/**
 * Error classification for the Lambda MicroVMs SDK. Only transient errors are
 * retried by callers (ADR 0001), so anything we are unsure about is permanent.
 */

const TRANSIENT_CLASSES = [
  ThrottlingException,
  TooManyRequestsException,
  InternalServerException,
  ServiceException,
  InsufficientCapacityException,
  // A concurrent state change (e.g. suspend while suspending) settles on its own.
  ConflictException,
  ResourceConflictException,
  // The memory quota (KTD10): a box terminated moments ago may still be
  // releasing memory. `up` retries once only after a recent termination,
  // so this never loops.
  ServiceQuotaExceededException,
] as const;

const PERMANENT_CLASSES = [
  ValidationException,
  InvalidParameterValueException,
  AccessDeniedException,
  ResourceNotFoundException,
] as const;

const TRANSIENT_NAMES = new Set<string>([
  ...TRANSIENT_CLASSES.map((c) => c.name),
  // Smithy / Node transport failures.
  "TimeoutError",
  "RequestTimeout",
  "RequestTimeoutException",
  "NetworkingError",
  "ServiceUnavailable",
  "ServiceUnavailableException",
  "SlowDown",
]);

const TRANSIENT_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_SOCKET"]);

interface SdkLikeError {
  name?: string;
  code?: string;
  $fault?: "client" | "server";
  $retryable?: unknown;
  $metadata?: { httpStatusCode?: number };
}

function shape(err: unknown): SdkLikeError {
  return typeof err === "object" && err !== null ? (err as SdkLikeError) : {};
}

export function isNotFound(err: unknown): boolean {
  return err instanceof ResourceNotFoundException || shape(err).name === "ResourceNotFoundException" || shape(err).name === "NoSuchKey";
}

/** The resource is busy or changed under the call (ConflictException, ResourceConflictException). */
export function isConflict(err: unknown): boolean {
  const name = shape(err).name;
  return err instanceof ConflictException || err instanceof ResourceConflictException || name === "ConflictException" || name === "ResourceConflictException";
}

export function isQuotaExceeded(err: unknown): boolean {
  return err instanceof QuotaExceededError || err instanceof ServiceQuotaExceededException || shape(err).name === "ServiceQuotaExceededException";
}

export function classifyError(err: unknown): ProviderErrorKind {
  if (err instanceof DevboxProviderError) return err.kind;
  if (TRANSIENT_CLASSES.some((c) => err instanceof c)) return "transient";
  if (PERMANENT_CLASSES.some((c) => err instanceof c)) return "permanent";
  const e = shape(err);
  if (e.name && TRANSIENT_NAMES.has(e.name)) return "transient";
  if (e.code && TRANSIENT_CODES.has(e.code)) return "transient";
  if (e.$fault === "server" || e.$retryable) return "transient";
  const status = e.$metadata?.httpStatusCode;
  if (status !== undefined && (status >= 500 || status === 429)) return "transient";
  return "permanent";
}

/** Wrap any thrown value as a DevboxProviderError; not-found becomes DevboxNotFoundError when a devbox is in scope. */
export function toProviderError(err: unknown, action: string, devboxId?: string): DevboxProviderError {
  if (err instanceof DevboxProviderError) return err;
  if (devboxId !== undefined && isNotFound(err)) return new DevboxNotFoundError(devboxId);
  const name = shape(err).name ?? "Error";
  const msg = err instanceof Error ? err.message : String(err);
  if (isQuotaExceeded(err)) return new QuotaExceededError(`lambda-microvm ${action} failed: ${name}: ${msg}`, err);
  return new DevboxProviderError(`lambda-microvm ${action} failed: ${name}: ${msg}`, classifyError(err), err);
}
