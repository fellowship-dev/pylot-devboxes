/**
 * Every failure the broker returns maps to one of these. The handler turns a
 * BrokerError into a uniform JSON body: `{ "error": { "code", "message" } }`.
 * Messages must never contain token or secret values.
 */
export class BrokerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BrokerError";
  }
}

export const badRequest = (message: string) => new BrokerError(400, "bad_request", message);
export const unauthorized = (message = "missing or invalid session token") => new BrokerError(401, "unauthorized", message);
export const forbidden = (message: string) => new BrokerError(403, "forbidden", message);
export const notFound = (message = "not found") => new BrokerError(404, "not_found", message);
export const notConfigured = (message: string) => new BrokerError(503, "not_configured", message);
