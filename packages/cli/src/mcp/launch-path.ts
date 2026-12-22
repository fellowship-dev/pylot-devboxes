import { realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * Which absolute paths `pylot mcp install` writes for Node and the CLI entry.
 *
 * process.execPath is the resolved binary: with Homebrew that is the versioned
 * /usr/local/Cellar/node/<version>/bin/node, which the next `brew upgrade node`
 * deletes. The `node` the shell runs (first on PATH, usually the stable
 * /usr/local/bin/node or /opt/homebrew/bin/node symlink) is written instead
 * when it resolves to the same file; failing that, Homebrew's own stable
 * <prefix>/opt/<formula>/... link for the keg. Otherwise process.execPath stays.
 *
 * The entry is the resolved dist/bin.js, which is stable for a global npm
 * install (/usr/local/lib/node_modules/...). Only when it sits in a versioned
 * package-manager directory is the invoked path (argv[1], e.g. the
 * /usr/local/bin/pylot symlink) or its opt path written instead, again only
 * when it resolves to the same file.
 */

export interface PathProbe {
  /** realpath, or undefined when the path does not exist or cannot be read. */
  real: (path: string) => string | undefined;
  /** Whether the path is a regular file (after symlinks). */
  isFile: (path: string) => boolean;
}

export const fsProbe: PathProbe = {
  real: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return undefined;
    }
  },
  isFile: (p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  },
};

/** A Homebrew Cellar keg (…/Cellar/<formula>/<version>/…): gone after the next upgrade of that formula. */
export function isVersionedPath(path: string): boolean {
  return /\/Cellar\/[^/]+\/[^/]+\//.test(path);
}

/** Homebrew's stable link for a keg path: <prefix>/Cellar/<formula>/<version>/rest -> <prefix>/opt/<formula>/rest. */
export function homebrewOptPath(path: string): string | undefined {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/(.+)$/.exec(path);
  return m ? `${m[1]}/opt/${m[2]}/${m[3]}` : undefined;
}

/** The first absolute, non-versioned candidate that resolves to the same file as `actual`. */
function sameFile(actual: string, candidates: string[], probe: PathProbe): string | undefined {
  const target = probe.real(actual);
  if (!target) return undefined;
  return candidates.find((c) => isAbsolute(c) && !isVersionedPath(c) && probe.isFile(c) && probe.real(c) === target);
}

/** The Node executable to register: the PATH `node` when it is this very binary, else execPath. */
export function stableNodePath(execPath: string, pathVar: string | undefined, probe: PathProbe = fsProbe): string {
  const onPath = (pathVar ?? "").split(delimiter).filter((d) => d && isAbsolute(d)).map((d) => join(d, "node"));
  const opt = homebrewOptPath(execPath);
  return sameFile(execPath, [...onPath, ...(opt ? [opt] : [])], probe) ?? execPath;
}

/** The CLI entry to register: the resolved entry, unless it is versioned and the invoked path is the same file. */
export function stableEntryPath(entry: string, argv1: string | undefined, probe: PathProbe = fsProbe): string {
  if (!isVersionedPath(entry)) return entry;
  const opt = homebrewOptPath(entry);
  return sameFile(entry, [...(argv1 ? [argv1] : []), ...(opt ? [opt] : [])], probe) ?? entry;
}
