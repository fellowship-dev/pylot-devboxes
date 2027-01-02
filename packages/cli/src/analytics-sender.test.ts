import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The module on a Mac whose tools answer as `tools` says, by the tool's name and the process number if it takes one. */
async function onMac(tools: Record<string, string | undefined>, slow = false) {
  const asked: { tool: string; env: unknown; timeout: number }[] = [];
  vi.resetModules();
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: "darwin" },
    pid: { value: 500 },
    kill: { value: (pid: number) => { if (pid > 900) throw Object.assign(new Error(), { code: "ESRCH" }); return true; } },
  }));
  vi.doMock("node:child_process", () => ({
    spawnSync: (tool: string, args: string[], { env, timeout }: { env: unknown; timeout: number }) => {
      asked.push({ tool, env, timeout });
      if (slow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timeout);
      const out = tools[tool === "/bin/ps" ? `ps ${args.at(-1)}` : tool];
      return out === undefined ? { status: null, stdout: "" } : { status: 0, stdout: out };
    },
  }));
  return { ...(await import("./analytics-sender.js")), asked };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock("node:child_process");
  vi.resetModules();
});

const ample = () => 1_000;

describe("which process it was, on macOS", () => {
  // As `ps -o stat= -o lstart=` prints them: running, suspended, and ended but not cleared away yet.
  const tools = {
    "/usr/sbin/sysctl": "C96779D5-0000-4000-8000-EE703DAF5AC7\n",
    "ps 500": "SN   Sat Jan  2 06:30:07 2027    \n",
    "ps 600": "TN   Sat Jan  2 06:31:00 2027    \n",
    "ps 700": "ZN   Sat Jan  2 06:31:00 2027    \n",
  };
  const start = "Sat Jan  2 06:31:00 2027";

  it("goes by its number and its start, in one language and time zone, and asks about itself once", async () => {
    const m = await onMac(tools);
    expect(m.identity(ample)).toMatchObject({ boot: "C96779D5-0000-4000-8000-EE703DAF5AC7", space: "", start: "Sat Jan  2 06:30:07 2027" });
    m.mark(ample);
    expect(m.asked.map((a) => a.tool)).toEqual(["/usr/sbin/sysctl", "/bin/ps"]);
    for (const { env } of m.asked) expect(env).toEqual({ LC_ALL: "C", TZ: "UTC" });
    const of = (over: object) => JSON.stringify({ v: 1, ...m.identity(ample), start, ...over });
    expect(m.fateOf(600, of({}), ample)).toBe("running");
    expect(m.fateOf(600, of({ start: "Sat Jan  2 06:30:59 2027" }), ample)).toBe("gone");
    expect(m.fateOf(700, of({}), ample)).toBe("gone");
    expect(m.fateOf(901, of({}), ample)).toBe("gone");
    expect(m.fateOf(600, "1", ample)).toBe("unidentified");
    expect(m.fateOf(901, "1", ample)).toBe("gone");
    // Another name from another network, in the same boot, is the same Mac.
    expect(m.fateOf(600, of({ machine: "renamed" }), ample)).toBe("running");
    expect(m.fateOf(901, of({ machine: "renamed", boot: "another" }), ample)).toBe("elsewhere");
    expect(m.fateOf(600, of({ boot: "another" }), ample)).toBe("gone");
    // One in a Linux container with this home directory.
    expect(m.fateOf(901, of({ machine: "container", boot: "linux", space: "pid:[4026531836]" }), ample)).toBe("elsewhere");
  });

  it("takes a process for running when the system's tools do not answer", async () => {
    const m = await onMac({});
    expect(m.identity(ample)).toEqual({ machine: expect.any(String), space: "" });
    const written = m.mark(ample);
    expect(m.fateOf(600, written, ample)).toBe("unidentified");
    expect(m.fateOf(901, written, ample)).toBe("gone");
  });

  it("asks nothing without time left, and never for longer than that", async () => {
    const m = await onMac(tools);
    const written = JSON.stringify({ v: 1, ...m.identity(ample), start });
    const full = m.asked.splice(0);
    expect(full.map((a) => a.timeout)).toEqual([200, 200]);
    for (const none of [0, -5, 0.4, NaN]) expect(m.fateOf(600, written, () => none)).toBe("unidentified");
    expect(m.asked).toEqual([]);
    expect(m.fateOf(600, written, () => 50.9)).toBe("running");
    expect(m.asked.map((a) => a.timeout)).toEqual([50]);
  });

  it("finds out about itself later what it had no time for", async () => {
    const m = await onMac(tools);
    expect(m.identity(() => 0)).not.toHaveProperty("start");
    expect(m.identity(ample)).toHaveProperty("start");
  });

  it("with tools that hang and many processes, a command that turns counts off still ends within its two seconds", async () => {
    const m = await onMac({}, true);
    const { Counts, analyticsDir } = await import("./analytics.js");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "pylot-mac-")));
    try {
      for (const what of ["disable", "reset"] as const) {
        const c = new Counts({ env: { PYLOT_ANALYTICS_ENDPOINT: "http://127.0.0.1:9/v1/day" }, home });
        let screen = "";
        await c.enroll({ stdinIsTTY: true, stdoutIsTTY: true, write: (s) => void (screen += s), readLine: async () => /type ([A-Z0-9]{6}) /.exec(screen)![1] }, () => "");
        for (let i = 0; i < 12; i++) writeFileSync(join(analyticsDir(home), `sending-600-${String(i).padStart(16, "0")}`), m.mark(() => 0), { mode: 0o600 });
        const begun = performance.now();
        c[what]();
        expect(performance.now() - begun, what).toBeLessThanOrEqual(2_000);
        expect(c.lingering.map((l) => l.why), what).toEqual(Array(12).fill("unidentified"));
        rmSync(join(home, ".local"), { recursive: true });
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);
});
