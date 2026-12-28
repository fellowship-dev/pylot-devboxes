import { existsSync, lstatSync } from "node:fs";
import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const legacyHome = () => join(homedir(), ".microsandbox");

function storageAdvice(path: string, root: string): string {
  const fallback = "Set MSB_HOME to an absolute directory under a trusted, user-owned path.";
  try {
    const info = lstatSync(path);
    if (info.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o022)) {
      const quoted = "'" + path.replace(/'/g, "'\\''") + "'";
      return `Microsandbox storage is under ${root}. Run chmod go-w ${quoted}, or pick another location. ${fallback}`;
    }
  } catch {
    // The rejected path may have disappeared since the native check.
  }
  return `Microsandbox storage is under ${root}. ${fallback}`;
}

/** Prepare these permissions before the native SDK can create any directories. */
export async function prepareStorage(defaultHome?: string): Promise<void> {
  // Deny shared writes without stripping read access to files copied into
  // brokered images, where credential helpers run as the unprivileged user.
  process.umask(process.umask() | 0o022);
  // Continue using existing catalogs when upgrading a setup without MSB_HOME.
  const oldHome = legacyHome();
  const root = resolve(process.env.MSB_HOME || (existsSync(join(oldHome, "msb.db")) ? oldHome : defaultHome ?? oldHome));
  let existing = root;
  let canonical: string;
  for (;;) {
    try {
      canonical = await realpath(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === dirname(existing)) throw error;
      existing = dirname(existing);
    }
  }
  const ancestors = [canonical];
  while (ancestors[0] !== dirname(ancestors[0]!)) ancestors.unshift(dirname(ancestors[0]!));
  const uid = process.getuid?.();
  let privateParent = false;
  for (const path of ancestors) {
    const info = await stat(path);
    const writable = (info.mode & 0o022) !== 0;
    const sticky = (info.mode & 0o1000) !== 0;
    const isRoot = existing === root && path === canonical;
    const unsafeWrites = writable && (isRoot || (!sticky && !privateParent));
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0) || unsafeWrites) {
      throw new Error(`catalog ancestor ${path} permits path substitution. ${storageAdvice(path, root)}`);
    }
    privateParent ||= info.uid === uid && (info.mode & 0o077) === 0;
  }
  await mkdir(root, { mode: 0o700, recursive: true });
  process.env.MSB_HOME = root;
}

export function microsandboxErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const path = /catalog ancestor (.+?) permits path substitution/i.exec(message)?.[1];
  if (!path || message.includes("Set MSB_HOME")) return message;
  return `${message}. ${storageAdvice(path, process.env.MSB_HOME || legacyHome())}`;
}
