import { describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import { HookCallerGuard, findPeerUid, lookupPeerUid } from "./hook-caller.js";

const HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (local: string, rem: string, st: string, uid: number) => `   0: ${local} ${rem} ${st} 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 4242 1 0000000000000000 20 4 30 10 -1`;

// The runtime listens on 8080 (0x1F90); a client connected from port 53924 (0xD2A4).
const sock = { localAddress: "::ffff:127.0.0.1", localPort: 8080, remoteAddress: "::ffff:127.0.0.1", remotePort: 53924 };

describe("findPeerUid", () => {
  it("returns the uid of the client end, not the runtime's own end, from an IPv4 table", () => {
    const table = [
      HEADER,
      row("00000000:1F90", "00000000:0000", "0A", 0), // listener
      row("0100007F:1F90", "0100007F:D2A4", "01", 0), // runtime's accepted end
      row("0100007F:D2A4", "0100007F:1F90", "01", 994), // hook client
    ].join("\n");
    expect(findPeerUid(table, sock)).toBe(994);
  });

  it("reads IPv4-mapped rows from tcp6", () => {
    const table = [HEADER, row("0000000000000000FFFF00000100007F:D2A4", "0000000000000000FFFF00000100007F:1F90", "01", 1001)].join("\n");
    expect(findPeerUid(table, sock)).toBe(1001);
  });

  it("matches ::1", () => {
    const table = [HEADER, row("00000000000000000000000001000000:D2A4", "00000000000000000000000001000000:1F90", "01", 991)].join("\n");
    expect(findPeerUid(table, { localAddress: "::1", localPort: 8080, remoteAddress: "::1", remotePort: 53924 })).toBe(991);
  });

  it("ignores rows with another port, another address or a non-established state", () => {
    const table = [
      HEADER,
      row("0100007F:D2A5", "0100007F:1F90", "01", 1),
      row("0100007F:D2A4", "0100007F:1F91", "01", 2),
      row("0200007F:D2A4", "0100007F:1F90", "01", 3),
      row("0100007F:D2A4", "0100007F:1F90", "06", 4), // TIME_WAIT
    ].join("\n");
    expect(findPeerUid(table, sock)).toBeUndefined();
    expect(findPeerUid("", sock)).toBeUndefined();
    expect(findPeerUid(table, {})).toBeUndefined();
  });
});

describe("lookupPeerUid", () => {
  it("searches tcp then tcp6 and survives a missing table", async () => {
    const tables: Record<string, string> = { "/proc/net/tcp6": [HEADER, row("0100007F:D2A4", "0100007F:1F90", "01", 994)].join("\n") };
    const read = async (p: string) => {
      if (!(p in tables)) throw new Error(`ENOENT ${p}`);
      return tables[p]!;
    };
    expect(await lookupPeerUid(sock, read)).toBe(994);
  });

  it("is undefined without /proc", async () => {
    expect(await lookupPeerUid(sock, async () => { throw new Error("ENOENT"); })).toBeUndefined();
  });
});

describe("HookCallerGuard.mode and the degraded warning (KTD17)", () => {
  /** A loopback hook request as Lambda's hook client sends it. */
  const req = { headers: { host: "localhost:8080" }, socket: sock } as unknown as IncomingMessage;
  const noProc = async () => {
    throw new Error("ENOENT");
  };
  const tcp = async (p: string) => {
    if (p !== "/proc/net/tcp6") throw new Error("ENOENT");
    return [HEADER, row("0100007F:D2A4", "0100007F:1F90", "01", 994)].join("\n");
  };

  it("is bearer on the local provider", () => {
    expect(new HookCallerGuard({ enforceUid: false }).mode).toBe("bearer");
  });

  it("is uid before the first /run and once its caller's uid is recorded", async () => {
    const guard = new HookCallerGuard({ enforceUid: true, procReader: tcp });
    expect(guard.mode).toBe("uid");
    const caller = await guard.admit("run", req, false);
    guard.accepted("run", "uid" in caller ? caller.uid : undefined);
    expect(guard.mode).toBe("uid");
  });

  it("is degraded when the first /run caller's uid was unknown, and warns on accepted hooks at most once a minute", async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    let now = 0;
    const logger = { info: (msg: string, fields?: Record<string, unknown>) => void (msg.startsWith("warning:") && warnings.push(fields)), error: () => {} };
    const guard = new HookCallerGuard({ enforceUid: true, procReader: noProc, logger, now: () => now });
    guard.accepted("run", undefined);
    expect(guard.mode).toBe("degraded");
    expect(warnings).toHaveLength(1); // the /run that left it degraded
    const fire = async (hook: "suspend" | "resume") => {
      const c = await guard.admit(hook, req, true);
      expect(c).not.toHaveProperty("refused");
      guard.accepted(hook, undefined);
    };
    await fire("suspend");
    await fire("resume");
    await fire("suspend");
    expect(warnings).toHaveLength(1);
    now += 60_001;
    await fire("suspend");
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toMatchObject({ hook: "suspend", suppressed: 3 });
  });
});
