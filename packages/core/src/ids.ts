import { randomUUID } from "node:crypto";

/** Devbox ids are UUIDv4 so they are safe to show, type and tag everywhere. */
export function newDevboxId(): string {
  return randomUUID();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isDevboxId(value: string): boolean {
  return UUID.test(value);
}

/** Turn ids are UUIDs too (the runtime mints them); check one before it names anything on disk. */
export function isTurnId(value: string): boolean {
  return UUID.test(value);
}

/** Resolve a user-typed prefix (like a git short SHA) against known ids. */
export function resolveIdPrefix(prefix: string, ids: readonly string[]): string {
  const p = prefix.toLowerCase();
  const matches = ids.filter((id) => id.toLowerCase().startsWith(p));
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new Error(`no devbox matches "${prefix}"`);
  throw new Error(`"${prefix}" is ambiguous: ${matches.slice(0, 5).join(", ")}`);
}
