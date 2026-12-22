import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { HookAuth, LifecycleHook } from "@pylot-devboxes/core";
import { silentLogger, type Logger } from "./system.js";

/**
 * Who may fire a lifecycle hook (KTD17).
 *
 * Every caller reaches the runtime over loopback (U9: Lambda's hook client,
 * the public ingress proxy and the in-VM agent all arrive from
 * ::ffff:127.0.0.1), and headers are forgeable, so neither source address nor
 * headers authenticate a hook. The connecting socket's owner uid does: the
 * client end of a loopback connection is a row in /proc/net/tcp{,6} whose uid
 * column is the uid that opened it, and the agent cannot open a socket as
 * another uid without root.
 *
 * The first accepted `/run` arrives before the agent exists, so its caller's
 * uid is recorded and later lifecycle hooks must come from that uid. Calls that
 * came through the public proxy (it adds `x-amzn-requestid` and the public
 * Host) are refused outright.
 *
 * When the first `/run` caller's uid could not be read, later hooks keep only
 * the proxy check: refusing them would silently skip the suspend and terminate
 * checkpoints and lose work. That degraded state is visible: `mode` reports it
 * on /v1/status (`runtime.hookAuth`), and each accepted hook logs a warning,
 * at most once per DEGRADED_WARN_INTERVAL_MS (with the count suppressed since).
 */

/** Minimum gap between degraded-mode warning lines. */
export const DEGRADED_WARN_INTERVAL_MS = 60_000;

/** Hooks that change box state. `ready`/`validate` (image build) only report and stay open. */
export const GUARDED_HOOKS: ReadonlySet<LifecycleHook> = new Set(["run", "resume", "suspend", "terminate"]);

export type ProcReader = (path: string) => Promise<string>;

export const PROC_NET_TABLES = ["/proc/net/tcp", "/proc/net/tcp6"] as const;

export interface SocketEnds {
  localAddress?: string;
  localPort?: number;
  remoteAddress?: string;
  remotePort?: number;
}

const readProc: ProcReader = (path) => readFile(path, "utf8");

/** A comparable key for an address, from Node's notation; IPv4-mapped IPv6 folds to IPv4. */
function addressKey(address: string): string | undefined {
  const a = address.replace(/%.*$/, "").toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return a;
  const parts = a.split("::");
  if (parts.length > 2) return undefined;
  const head = parts[0] ? parts[0].split(":") : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (parts.length === 1 && fill !== 0)) return undefined;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => g.padStart(4, "0")).join("");
}

/** Decodes a /proc/net/tcp{,6} address (host byte order per 32-bit word, little-endian) into an addressKey. */
function procAddressKey(hex: string): string | undefined {
  if (!/^[0-9A-Fa-f]+$/.test(hex) || (hex.length !== 8 && hex.length !== 32)) return undefined;
  const bytes: number[] = [];
  for (let w = 0; w < hex.length; w += 8) for (let b = 6; b >= 0; b -= 2) bytes.push(parseInt(hex.slice(w + b, w + b + 2), 16));
  if (bytes.length === 4) return bytes.join(".");
  if (bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return bytes.slice(12).join(".");
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ESTABLISHED = "01";

/**
 * The uid owning the peer (client) end of `socket`, from one /proc/net/tcp or
 * tcp6 table: the established row whose local end is our remote end and whose
 * remote end is our local end. Undefined when no row matches.
 */
export function findPeerUid(table: string, socket: SocketEnds): number | undefined {
  const { localAddress, localPort, remoteAddress, remotePort } = socket;
  if (!localAddress || !remoteAddress || localPort === undefined || remotePort === undefined) return undefined;
  const ours = addressKey(localAddress);
  const theirs = addressKey(remoteAddress);
  if (!ours || !theirs) return undefined;
  for (const line of table.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 8 || cols[3] !== ESTABLISHED) continue;
    const [lAddr, lPort] = (cols[1] ?? "").split(":");
    const [rAddr, rPort] = (cols[2] ?? "").split(":");
    if (parseInt(lPort ?? "", 16) !== remotePort || parseInt(rPort ?? "", 16) !== localPort) continue;
    if (procAddressKey(lAddr ?? "") !== theirs || procAddressKey(rAddr ?? "") !== ours) continue;
    const uid = Number(cols[7]);
    if (Number.isInteger(uid) && uid >= 0) return uid;
  }
  return undefined;
}

/** Looks the peer uid up in /proc/net/tcp and tcp6. Undefined when /proc is unavailable (non-Linux) or no row matches. */
export async function lookupPeerUid(socket: SocketEnds, read: ProcReader = readProc): Promise<number | undefined> {
  for (const path of PROC_NET_TABLES) {
    let table: string;
    try {
      table = await read(path);
    } catch {
      continue;
    }
    const uid = findPeerUid(table, socket);
    if (uid !== undefined) return uid;
  }
  return undefined;
}

/** A refusal reason when the request reached a hook route through the public ingress proxy, else undefined. */
export function proxiedHookReason(req: IncomingMessage): string | undefined {
  if (req.headers["x-amzn-requestid"] !== undefined) return "lifecycle hooks are not reachable through the public endpoint";
  const port = req.socket.localPort;
  const host = (req.headers.host ?? "").toLowerCase();
  if (port === undefined || (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`)) return "lifecycle hooks are not reachable through the public endpoint";
  return undefined;
}

export interface HookCallerGuardOptions {
  /** Require the recorded hook uid (Lambda). Off for the local provider, where the bearer token authenticates every request. */
  enforceUid: boolean;
  procReader?: ProcReader;
  logger?: Logger;
  /** Clock for the warning rate limit (ms). Default Date.now. */
  now?: () => number;
}

/**
 * Per-runtime hook caller state. `admit` before handling a guarded hook,
 * `accepted` after a `/run` returned 200.
 */
export class HookCallerGuard {
  /** undefined: no /run accepted yet; null: /run accepted but its caller's uid was unknowable. */
  private hookUid: number | null | undefined;
  private lastWarnAt?: number;
  private suppressed = 0;

  constructor(private readonly opts: HookCallerGuardOptions) {}

  /** How hook callers are authenticated now, for /v1/status. */
  get mode(): HookAuth {
    if (!this.opts.enforceUid) return "bearer";
    return this.hookUid === null ? "degraded" : "uid";
  }

  /**
   * The caller's uid (when known), or why it is refused.
   * `booted`: the runtime already holds a boot payload.
   */
  async admit(hook: LifecycleHook, req: IncomingMessage, booted: boolean): Promise<{ uid?: number } | { refused: string }> {
    if (!GUARDED_HOOKS.has(hook)) return {};
    const proxied = proxiedHookReason(req);
    if (proxied) return { refused: proxied };
    if (!this.opts.enforceUid) return {};
    const uid = await lookupPeerUid(req.socket, this.opts.procReader);
    // Before the first /run there is no agent and nothing to change; the first /run is never refused here.
    if (this.hookUid === undefined && !booted) return uid === undefined ? {} : { uid };
    if (this.hookUid === null) return uid === undefined ? {} : { uid };
    if (this.hookUid === undefined || uid === undefined || uid !== this.hookUid) {
      return { refused: "lifecycle hook caller not recognised" };
    }
    return { uid };
  }

  /**
   * Records the first accepted /run's caller. Unknown stays unknown: later hooks then get the proxy check only,
   * and every accepted guarded hook logs a (rate-limited) warning.
   */
  accepted(hook: LifecycleHook, uid: number | undefined): void {
    if (hook === "run" && this.opts.enforceUid && this.hookUid === undefined) this.hookUid = uid ?? null;
    if (this.mode === "degraded" && GUARDED_HOOKS.has(hook)) this.warnDegraded(hook);
  }

  private warnDegraded(hook: LifecycleHook): void {
    const now = (this.opts.now ?? Date.now)();
    if (this.lastWarnAt !== undefined && now - this.lastWarnAt < DEGRADED_WARN_INTERVAL_MS) {
      this.suppressed++;
      return;
    }
    const suppressed = this.suppressed;
    this.lastWarnAt = now;
    this.suppressed = 0;
    (this.opts.logger ?? silentLogger).info("warning: lifecycle hook accepted in degraded mode: the first /run caller's uid was unknown, so hooks are checked against the public proxy only", { hook, ...(suppressed ? { suppressed } : {}) });
  }
}
