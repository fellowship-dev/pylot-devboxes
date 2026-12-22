/**
 * Redaction for anything the broker logs. The broker handles session tokens,
 * GitHub tokens, harness credentials and recipe secrets; none of them may
 * reach CloudWatch. Log through `logEvent`, which redacts by key name and by
 * value shape before serializing.
 */

export const REDACTED = "[REDACTED]";

/** Keys whose values are always dropped, whatever they contain. */
const SENSITIVE_KEY = /token|secret|password|passwd|authorization|credential|private|apikey|api_key|signature|cookie|^key$|keys$|^env$|authjson/i;

/** Value shapes that look like credentials even under innocent keys. */
const SENSITIVE_VALUE: RegExp[] = [
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, // JWT / JWS
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI / Anthropic style keys
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
];

export function redactString(s: string): string {
  let out = s;
  for (const re of SENSITIVE_VALUE) out = out.replace(re, REDACTED);
  return out;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1);
    return out;
  }
  return value;
}

export type Logger = (entry: Record<string, unknown>) => void;

export const consoleLogger: Logger = (entry) => {
  console.log(JSON.stringify(redact(entry)));
};

/** Wrap a sink so every entry is redacted before it is written. */
export function redactingLogger(sink: (line: string) => void): Logger {
  return (entry) => sink(JSON.stringify(redact(entry)));
}
