import { afterEach, describe, expect, it, vi } from "vitest";

/** The module on a Mac whose tools answer as `tools` says, by the tool's name and the process number if it takes one. */
async function onMac(tools: Record<string, string | undefined>) {
  const asked: { tool: string; env: unknown }[] = [];
  vi.resetModules();
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: "darwin" },
    pid: { value: 500 },
    kill: { value: (pid: number) => { if (pid > 900) throw Object.assign(new Error(), { code: "ESRCH" }); return true; } },
  }));
  vi.doMock("node:child_process", () => ({
    spawnSync: (tool: string, args: string[], { env }: { env: unknown }) => {
      asked.push({ tool, env });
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
    expect(m.identity()).toMatchObject({ boot: "C96779D5-0000-4000-8000-EE703DAF5AC7", space: "", start: "Sat Jan  2 06:30:07 2027" });
    m.mark();
    expect(m.asked.map((a) => a.tool)).toEqual(["/usr/sbin/sysctl", "/bin/ps"]);
    for (const { env } of m.asked) expect(env).toEqual({ LC_ALL: "C", TZ: "UTC" });
    const of = (over: object) => JSON.stringify({ v: 1, ...m.identity(), start, ...over });
    expect(m.fateOf(600, of({}))).toBe("running");
    expect(m.fateOf(600, of({ start: "Sat Jan  2 06:30:59 2027" }))).toBe("gone");
    expect(m.fateOf(700, of({}))).toBe("gone");
    expect(m.fateOf(901, of({}))).toBe("gone");
    expect(m.fateOf(600, "1")).toBe("unidentified");
    expect(m.fateOf(901, "1")).toBe("gone");
    // Another name from another network, in the same boot, is the same Mac.
    expect(m.fateOf(600, of({ machine: "renamed" }))).toBe("running");
    expect(m.fateOf(901, of({ machine: "renamed", boot: "another" }))).toBe("elsewhere");
    expect(m.fateOf(600, of({ boot: "another" }))).toBe("gone");
    // One in a Linux container with this home directory.
    expect(m.fateOf(901, of({ machine: "container", boot: "linux", space: "pid:[4026531836]" }))).toBe("elsewhere");
  });

  it("takes a process for running when the system's tools do not answer", async () => {
    const m = await onMac({});
    expect(m.identity()).toEqual({ machine: expect.any(String), space: "" });
    const written = m.mark();
    expect(m.fateOf(600, written)).toBe("unidentified");
    expect(m.fateOf(901, written)).toBe("gone");
  });
});
