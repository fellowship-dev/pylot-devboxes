import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AnalyticsPayloadSchema, evaluateAnalyticsConsent, type AnalyticsConsent, type AnalyticsDisclosure, type AnalyticsPayload } from "@pylot-devboxes/core";

/**
 * Maintainer analytics, CLI side (docs/adr/0008-telemetry.md). Consent is a
 * separate record from every capture setting; the payload comes from core's
 * allowlist builder; sending is an explicit command and never blocks anything.
 * This release designates NO recipient, so `sendAnalytics` can only report
 * `no_recipient`.
 */

export interface AnalyticsStore {
  read(): AnalyticsConsent | undefined;
  /** undefined removes the record (opt-out). */
  write(consent: AnalyticsConsent | undefined): void;
}

/** A JSON consent file in the CLI's state directory. */
export function fileAnalyticsStore(path: string): AnalyticsStore {
  return {
    read() {
      try {
        const v = JSON.parse(readFileSync(path, "utf8")) as Partial<AnalyticsConsent>;
        if (typeof v.schemaVersion !== "number" || typeof v.consentedAt !== "string") return undefined;
        const text = (x: unknown) => (typeof x === "string" && x.length <= 2_048 ? x : undefined);
        const [recipient, endpoint, binding] = [text(v.recipient), text(v.endpoint), text(v.binding)];
        return { schemaVersion: v.schemaVersion, consentedAt: v.consentedAt, ...(recipient ? { recipient } : {}), ...(endpoint ? { endpoint } : {}), ...(binding ? { binding } : {}) };
      } catch {
        return undefined;
      }
    },
    write(consent) {
      if (!consent) {
        rmSync(path, { force: true });
        return;
      }
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(consent) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
  };
}

export type SendOutcome =
  | { delivered: true }
  | { delivered: false; reason: "consent_off" | "renewal_required" | "no_recipient" | "endpoint_invalid" | "invalid_payload" | "endpoint_failed"; detail?: string };

/** https only (plain http only to this machine, for a local receiver), no credentials in the URL. */
export function endpointProblem(endpoint: string): string | undefined {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "not a URL";
  }
  if (u.username || u.password) return "credentials in the URL";
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return "must be https";
  return undefined;
}

/**
 * Sends one payload when, and only when, consent is current for this very recipient and endpoint, the endpoint is
 * acceptable and the payload validates against the allowlist schema (what is sent is the validated copy). A redirect
 * is never followed. Never throws.
 */
export async function sendAnalytics(payload: AnalyticsPayload, opts: { consent: AnalyticsConsent | undefined; disclosure: AnalyticsDisclosure; fetch?: typeof fetch; timeoutMs?: number }): Promise<SendOutcome> {
  const consent = evaluateAnalyticsConsent(opts.consent, opts.disclosure);
  if (consent.state === "off") return { delivered: false, reason: "consent_off" };
  if (consent.state === "renewal_required") return { delivered: false, reason: "renewal_required" };
  if (!opts.disclosure.endpoint || !opts.disclosure.recipient) return { delivered: false, reason: "no_recipient" };
  const problem = endpointProblem(opts.disclosure.endpoint);
  if (problem) return { delivered: false, reason: "endpoint_invalid", detail: problem };
  const checked = AnalyticsPayloadSchema.safeParse(payload);
  if (!checked.success) return { delivered: false, reason: "invalid_payload", detail: checked.error.issues.slice(0, 3).map((i) => i.path.join(".") || "(root)").join(", ") };
  try {
    const res = await (opts.fetch ?? fetch)(opts.disclosure.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checked.data),
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
    });
    if (res.status >= 300 && res.status < 400) return { delivered: false, reason: "endpoint_failed", detail: "redirect refused" };
    if (!res.ok) return { delivered: false, reason: "endpoint_failed", detail: `HTTP ${res.status}` };
    return { delivered: true };
  } catch (err) {
    return { delivered: false, reason: "endpoint_failed", detail: String((err as Error).message ?? err).slice(0, 200) };
  }
}
