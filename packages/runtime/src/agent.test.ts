import type { Spawner } from "@pylot-devboxes/core";
import { describe, expect, it, vi } from "vitest";
import { createHarness, harnessCliInstalled, resolveAgentUser } from "./agent.js";
import { FakeExec } from "./test-support/fakes.js";

describe("agent user", () => {
  it("resolves the devbox user's uid and gid only when the runtime is root", async () => {
    const exec = new FakeExec(({ args }) => ({ stdout: args[0] === "-u" ? "1000\n" : "1001\n" }));
    expect(await resolveAgentUser(exec.exec, true)).toEqual({ uid: 1000, gid: 1001 });
    expect(exec.lines()).toEqual(["id -u devbox", "id -g devbox"]);
    expect(await resolveAgentUser(exec.exec, false)).toBeUndefined();
  });

  it("fails clearly when the image lacks the user", async () => {
    const exec = new FakeExec(() => ({ code: 1, stderr: "no such user" }));
    await expect(resolveAgentUser(exec.exec, true)).rejects.toThrow(/user "devbox" not found/);
  });

  it("spawns the harness CLI with the agent user's uid and gid", () => {
    const spawnerFactory = vi.fn((): Spawner => () => {
      throw new Error("not spawned in this test");
    });
    expect(createHarness("claude", { uid: 1000, gid: 1001 }, { spawnerFactory }).id).toBe("claude");
    expect(spawnerFactory).toHaveBeenLastCalledWith({ uid: 1000, gid: 1001 });
    expect(createHarness("codex", undefined, { spawnerFactory }).id).toBe("codex");
    expect(spawnerFactory).toHaveBeenLastCalledWith({});
  });
});

describe("harnessCliInstalled (KTD12)", () => {
  it("finds the harness CLI on PATH, and reports a Claude-only image as lacking codex", () => {
    const files = new Set(["/opt/devbox/bin/claude", "/usr/bin/git"]);
    const seen: string[] = [];
    const isExec = (f: string) => (seen.push(f), files.has(f));
    expect(harnessCliInstalled("claude", "/opt/devbox/bin:/usr/bin", isExec)).toBe(true);
    expect(harnessCliInstalled("codex", "/opt/devbox/bin/:/usr/bin::", isExec)).toBe(false);
    expect(seen.slice(-2)).toEqual(["/opt/devbox/bin/codex", "/usr/bin/codex"]);
    expect(harnessCliInstalled("codex", undefined, isExec)).toBe(false);
  });
});

it("release registry rejects deferred OpenCode", () => {
  expect(() => createHarness("opencode", undefined, { spawnerFactory: () => () => { throw new Error("must not spawn"); } })).toThrow(/unsupported|unknown/i);
});
