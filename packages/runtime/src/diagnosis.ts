import { tail, type ExecResult } from "./system.js";

/**
 * Failure evidence that is safe to keep in status and logs: the failing
 * command, its exit code and a redacted tail of its output. Secret values the
 * runtime knows (recipe secrets, its own tokens) and token-shaped strings are
 * replaced before anything leaves the process.
 */

/** Bytes of combined output kept in a failure record (status, logs). */
export const LOG_TAIL_MAX = 4096;
/** Bytes of a bake script's output written to the build log, per stream. */
export const BAKE_OUTPUT_LOG_MAX = 256 * 1024;
/** One log line's share of that output (CloudWatch events stay far below their 256 KiB cap). */
export const LOG_CHUNK = 16 * 1024;

export const REDACTED = "[redacted]";

const TOKEN_PATTERNS: [RegExp, string][] = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/(authorization:\s*(?:bearer|basic|token)\s+)\S+/gi, `$1${REDACTED}`],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, `$1${REDACTED}@`],
];

/** Replace known secret values (6+ characters) and token-shaped strings. */
/** Redact structured text before it reaches the turn record or live stream. */
export function redactLocalEvent<T>(value: T, secrets: readonly string[]): T {
  if (!secrets.length) return value;
  const escaped = secrets.map((secret) => JSON.stringify(secret).slice(1, -1));
  return JSON.parse(escaped.reduce((text, secret) => text.replaceAll(secret, REDACTED), JSON.stringify(value)));
}

/** Keep a possible partial match across pipe chunks. Complete matches are
 * removed before recording or truncating command output. */
export function localOutputRedactor(secrets: readonly string[]): (chunk: string, flush?: boolean) => string {
  if (!secrets.length) return (chunk) => chunk;
  const literals = [...new Set(secrets.flatMap((secret) => [secret, JSON.stringify(secret).slice(1, -1)]))];
  let pending = "";
  return (chunk, flush = false) => {
    const text = literals.reduce((output, secret) => output.replaceAll(secret, REDACTED), pending + chunk);
    let end = text.length;
    if (!flush) {
      for (const secret of literals) {
        const first = Math.max(0, text.length - secret.length + 1);
        for (let i = text.indexOf(secret[0]!, first); i !== -1 && i < end; i = text.indexOf(secret[0]!, i + 1)) {
          if (secret.startsWith(text.slice(i))) end = i;
        }
      }
    }
    pending = text.slice(end);
    return text.slice(0, end);
  };
}

export function redact(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  const values = [...new Set([...secrets].filter((s) => typeof s === "string" && s.length >= 6))].sort((a, b) => b.length - a.length);
  for (const v of values) out = out.split(v).join(REDACTED);
  for (const [re, sub] of TOKEN_PATTERNS) out = out.replace(re, sub);
  return out;
}

/** The end of a command's output: stdout's tail, then stderr's, within max characters. */
export function outputTail(r: Pick<ExecResult, "stdout" | "stderr">, max = LOG_TAIL_MAX): string {
  const out = r.stdout.trim();
  const err = r.stderr.trim();
  if (!out) return tail(err, max);
  if (!err) return tail(out, max);
  // stderr usually holds the cause: give it the larger share, and any budget stdout leaves unused.
  const outShare = Math.min(out.length, Math.floor(max / 3));
  return `${tail(out, outShare)}\n[stderr]\n${tail(err, max - outShare)}`;
}

/** A shell-ish one-line rendering of a command, for failure records (never carries secret values: argv holds none). */
export function commandLine(command: string, args: string[], max = 200): string {
  const line = [command, ...args].map((a) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ").replace(/\s+/g, " ");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A stage command that exited non-zero, with what a failure record needs. */
export class StageError extends Error {
  constructor(
    readonly command: string,
    readonly result: ExecResult,
    message?: string,
  ) {
    super(message ?? `${command} exited ${result.code}: ${tail(result.stderr || result.stdout)}`);
    this.name = "StageError";
  }
}

/** Split text into log-sized chunks (the tail when it exceeds max). */
export function logChunks(text: string, max = BAKE_OUTPUT_LOG_MAX, chunk = LOG_CHUNK): { chunks: string[]; truncated: boolean } {
  const truncated = text.length > max;
  const kept = truncated ? text.slice(text.length - max) : text;
  const chunks: string[] = [];
  for (let i = 0; i < kept.length; i += chunk) chunks.push(kept.slice(i, i + chunk));
  return { chunks, truncated };
}
