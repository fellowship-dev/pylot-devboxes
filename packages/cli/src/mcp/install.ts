import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, link, lstat, mkdir, open, readFile, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { checkRegion, configPath, launchFor, McpSetupError, plan, preview, readRegistration, registeredRegion, type ClientId, type FieldChange, type Launch } from "./client-config.js";

/**
 * `pylot mcp install <client>`: register this CLI as an MCP server in the
 * client's user-level config. Never touches an auth store or a permission
 * settings file, and never installs skills or channels.
 *
 * A change keeps the original: its exact bytes go to a new restrictive backup
 * (never an existing file), the new content is written beside the config with
 * the config's own mode, read back and validated, then moved into place only
 * if the config is still byte-for-byte what was planned against. A dry run
 * reads and reports, and writes nothing, not even a directory.
 *
 * An existing, different pylot entry is refused unless `update` is set; then
 * the entry is replaced through the same backup and atomic replace, keeping
 * what install does not manage (client-config.ts MANAGED).
 */

export { McpSetupError };

export interface InstallOptions {
  client: ClientId;
  dryRun: boolean;
  /** Replace an existing, different pylot entry instead of refusing it. Without `region`, a --region the entry already passes is kept. */
  update?: boolean;
  /** Only when the operator asked: otherwise the server inherits the CLI's own region selection. */
  region?: string;
  env: Record<string, string | undefined>;
  home: string;
  /** Absolute path of the running Node executable. */
  nodePath: string;
  /** Absolute path of this package's CLI entry (dist/bin.js). */
  entry: string;
  now?: () => Date;
  /** Test seam: runs after the new content is validated and before it replaces the config. */
  hooks?: { beforeReplace?: () => void | Promise<void> };
}

export interface InstallResult {
  client: ClientId;
  /** The config file (symlinks followed). */
  path: string;
  outcome: "dry-run" | "installed" | "already-registered";
  /** What a real run does (or did): create the file, append the table or entry, replace the entry, or nothing. */
  action: "create" | "append" | "update" | "noop";
  backup?: string;
  /** For an update: the managed fields that change, with old and new values. */
  changes?: FieldChange[];
  /** For an update: names of the fields in the entry that are kept as they are. */
  kept?: string[];
  /** The registration that is (or would be) added. */
  preview: string;
  launch: Launch;
}

/** The absolute Node executable and CLI entry must exist now, or the registration would be dead on arrival. */
export async function checkLaunch(nodePath: string, entry: string): Promise<void> {
  if (!isAbsolute(nodePath)) throw new McpSetupError("cannot find the absolute path of the Node executable running this command");
  if (!isAbsolute(entry)) throw new McpSetupError("cannot find the absolute path of this package's CLI entry");
  try {
    await access(nodePath, constants.X_OK);
    if (!(await stat(nodePath)).isFile()) throw new Error("not a file");
  } catch {
    throw new McpSetupError(`the Node executable ${nodePath} is missing or not executable`);
  }
  try {
    if (!(await stat(entry)).isFile()) throw new Error("not a file");
  } catch {
    throw new McpSetupError(`the CLI entry ${entry} is missing`);
  }
}

interface Source {
  bytes: Buffer;
  mode: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

async function snapshot(path: string): Promise<Source | undefined> {
  try {
    const s = await stat(path);
    if (!s.isFile()) throw new McpSetupError(`${path} is not a regular file`);
    return { bytes: await readFile(path), mode: s.mode & 0o7777, ino: s.ino, size: s.size, mtimeMs: s.mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    if (err instanceof McpSetupError) throw err;
    throw new McpSetupError(`cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
}

const same = (a: Source, b: Source | undefined) => b !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.bytes.equals(b.bytes);

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Writes `bytes` to a path that does not exist yet, owner-only; EEXIST moves to the next name. */
async function createExclusive(path: string, bytes: Buffer, mode: number): Promise<void> {
  const fh = await open(path, "wx", mode);
  try {
    await fh.chmod(mode); // the umask must not narrow or widen it
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function writeBackup(path: string, bytes: Buffer, now: Date): Promise<string> {
  const base = `${path}.pylot-backup-${stamp(now)}`;
  for (let i = 0; i < 100; i++) {
    const candidate = i === 0 ? base : `${base}-${i}`;
    try {
      await createExclusive(candidate, bytes, 0o600);
      return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw new McpSetupError(`cannot write a backup beside the config (${(err as NodeJS.ErrnoException).code ?? "error"}); nothing was changed`);
    }
  }
  throw new McpSetupError("cannot find a free backup name beside the config; nothing was changed");
}

async function resolved(path: string): Promise<string> {
  try {
    await lstat(path);
    return await realpath(path);
  } catch {
    return path;
  }
}

export async function installClient(o: InstallOptions): Promise<InstallResult> {
  let region = o.region === undefined ? undefined : checkRegion(o.region);
  await checkLaunch(o.nodePath, o.entry);
  const path = await resolved(configPath(o.client, o.env, o.home));
  const source = await snapshot(path);
  const text = source?.bytes.toString("utf8");
  if (o.update && region === undefined && text !== undefined) {
    const existing = readRegistration(o.client, text);
    if (existing) region = registeredRegion(existing);
  }
  const launch = launchFor(o.nodePath, o.entry, region);
  const p = plan(o.client, text, launch, { update: o.update === true });
  const result = (outcome: InstallResult["outcome"], extra: Partial<InstallResult> = {}): InstallResult => ({
    client: o.client,
    path,
    outcome,
    action: p.action,
    preview: preview(o.client, launch),
    launch,
    ...(p.action === "update" ? { changes: p.changes, kept: p.kept } : {}),
    ...extra,
  });

  if (p.action === "noop") return result("already-registered");
  if (o.dryRun) return result("dry-run");

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let backup: string | undefined;
  let temp: string | undefined;
  try {
    if (source) backup = await writeBackup(path, source.bytes, (o.now ?? (() => new Date()))());
    temp = join(dirname(path), `.${basename(path)}.pylot-tmp-${randomBytes(6).toString("hex")}`);
    const mode = source ? source.mode : 0o600;
    await createExclusive(temp, Buffer.from(p.text), mode);
    // Read back what will be moved into place: it must parse and already be the registration.
    if (plan(o.client, await readFile(temp, "utf8"), launch).action !== "noop") throw new McpSetupError("the new config did not read back as the registration; nothing was changed");
    await o.hooks?.beforeReplace?.();
    if (source) {
      if (!same(source, await snapshot(path))) throw new McpSetupError("the config changed while this ran; nothing was changed (run it again)");
      await rename(temp, path);
    } else {
      // No config yet: link fails if one appeared since, instead of replacing it.
      try {
        await link(temp, path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new McpSetupError("the config appeared while this ran; nothing was changed (run it again)");
        throw err;
      }
      await unlink(temp);
    }
    temp = undefined;
    await chmod(path, source ? source.mode : 0o600).catch(() => undefined);
  } catch (err) {
    if (temp) await unlink(temp).catch(() => undefined);
    if (backup) await unlink(backup).catch(() => undefined);
    if (err instanceof McpSetupError) throw err;
    throw new McpSetupError(`cannot write the config (${(err as NodeJS.ErrnoException).code ?? "error"}); nothing was changed`);
  }
  return result("installed", backup ? { backup } : {});
}
