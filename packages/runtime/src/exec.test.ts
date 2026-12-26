import { afterEach, describe, expect, it, vi } from "vitest";
import type { Turn } from "@pylot-devboxes/core";
import { ExecRegistry, commandLine, nodeExecSpawner, sanitizedPath, type ExecSpawner } from "./exec.js";

const env = { PATH: "/usr/bin:/bin", HOME: "/tmp" };
const registries: ExecRegistry[] = [];
afterEach(async () => {
  for (const r of registries.splice(0)) await r.stopAll(0);
});

function registry(opts: Partial<ConstructorParameters<typeof ExecRegistry>[0]> = {}) {
  const lines: Array<{ msg: string; fields?: Record<string, unknown> }> = [];
  const r = new ExecRegistry({ logger: { info: (msg, fields) => lines.push({ msg, fields }), error: () => {} }, killGraceMs: 200, ...opts });
  registries.push(r);
  return { r, lines };
}

async function settle(r: ExecRegistry, id: string): Promise<Turn> {
  await vi.waitFor(() => expect(["done", "failed", "aborted"]).toContain(r.get(id)?.status), { timeout: 10_000 });
  return r.get(id)!;
}

const output = (t: Turn, name: "stdout" | "stderr") =>
  t.events.filter((e) => e.type === "tool_result" && e.name === name).map((e) => (e as { output?: string }).output).join("");

/** Whether any process of the group led by pid is still alive. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("ExecRegistry", () => {
  it("runs argv, streams stdout and stderr as tool_result chunks and ends done with the command's exit code", async () => {
    const { r } = registry();
    const updates: string[] = [];
    const turn = r.start({ argv: ["sh", "-c", "echo out; echo err >&2; exit 4"], cwd: "/tmp", timeoutMs: 5_000, env });
    r.subscribe(turn.id, (u) => updates.push(u.kind === "event" ? u.event.type : "end"));
    expect(turn).toMatchObject({ kind: "exec", status: "running", prompt: "$ sh -c 'echo out; echo err >&2; exit 4'" });
    const t = await settle(r, turn.id);
    expect(t.status).toBe("done");
    expect(output(t, "stdout")).toBe("out\n");
    expect(output(t, "stderr")).toBe("err\n");
    expect(t.events[0]).toEqual({ type: "tool_use", id: turn.id, name: "exec", input: { argv: ["sh", "-c", "echo out; echo err >&2; exit 4"], cwd: "/tmp", timeoutSeconds: 5 } });
    expect(t.events.at(-1)).toEqual({ type: "done", exitCode: 4 });
    expect(t.exec).toMatchObject({ exitCode: 4, truncated: false });
    expect(t.sessionId).toBeUndefined();
    expect(updates.at(-1)).toBe("end");
  });

  it("passes exactly the given env, cwd and identity to the spawner", async () => {
    const calls: unknown[] = [];
    const spawner: ExecSpawner = (argv, opts) => {
      calls.push({ argv, ...opts });
      return nodeExecSpawner(["true"], { cwd: "/tmp", env });
    };
    const { r } = registry({ spawner });
    const t = r.start({ argv: ["id", "-un"], cwd: "/workspace/app", timeoutMs: 1_000, env: { PATH: "/bin", A: "1" }, user: { uid: 1001, gid: 1001 } });
    await settle(r, t.id);
    expect(calls).toEqual([{ argv: ["id", "-un"], cwd: "/workspace/app", env: { PATH: "/bin", A: "1" }, uid: 1001, gid: 1001 }]);
  });

  it("kills the whole process group at the timeout: failed, exit 124, no survivor", async () => {
    const { r } = registry();
    const t0 = r.start({ argv: ["sh", "-c", "sleep 30 & sleep 30"], cwd: "/tmp", timeoutMs: 300, env });
    const pid = r.pid(t0.id)!;
    expect(groupAlive(pid)).toBe(true);
    const t = await settle(r, t0.id);
    expect(t).toMatchObject({ status: "failed", error: expect.stringMatching(/timed out/), exec: { timedOut: true, truncated: false } });
    expect(t.exec?.exitCode).toBeUndefined();
    expect(t.events.at(-1)).toEqual({ type: "done", exitCode: 124 });
    await vi.waitFor(() => expect(groupAlive(pid)).toBe(false));
  });

  it("caps stored output and marks it truncated once", async () => {
    const { r } = registry({ outputMaxBytes: 1000 });
    const t = await settle(r, r.start({ argv: ["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' x"], cwd: "/tmp", timeoutMs: 5_000, env }).id);
    expect(t.status).toBe("done");
    expect(output(t, "stdout")).toHaveLength(1000);
    expect(t.events.filter((e) => e.type === "warning")).toEqual([{ type: "warning", message: expect.stringMatching(/truncated at 1000 bytes/) }]);
    expect(t.exec?.truncated).toBe(true);
  });

  it("aborts a running exec: group killed, status aborted, exit 130", async () => {
    const { r } = registry();
    const t0 = r.start({ argv: ["sleep", "30"], cwd: "/tmp", timeoutMs: 30_000, env });
    r.abort(t0.id, "operator_stop");
    const t = await settle(r, t0.id);
    expect(t).toMatchObject({ status: "aborted", abortReason: "operator_stop", abortPhase: "running" });
    expect(t.events.at(-1)).toEqual({ type: "done", exitCode: 130 });
  });

  it("stopAll lets execs finish within the grace, then kills the rest without waiting for them", async () => {
    const { r } = registry({ killGraceMs: 60_000 });
    const quick = r.start({ argv: ["sh", "-c", "sleep 0.1"], cwd: "/tmp", timeoutMs: 30_000, env });
    const stuck = r.start({ argv: ["sh", "-c", "trap '' TERM; sleep 30"], cwd: "/tmp", timeoutMs: 30_000, env });
    const pid = r.pid(stuck.id)!;
    const started = Date.now();
    await r.stopAll(500);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.get(quick.id)?.status).toBe("done");
    expect(r.get(stuck.id)).toMatchObject({ status: "aborted", error: expect.stringMatching(/aborted/) });
    await vi.waitFor(() => expect(groupAlive(pid)).toBe(false));
  });

  it("keeps the caller's reason when the box stops before the exec has ended", async () => {
    const { r } = registry();
    const t = r.start({ argv: ["sh", "-c", "trap '' TERM; echo up; while :; do sleep 0.2; done"], cwd: "/tmp", timeoutMs: 30_000, env });
    await vi.waitFor(() => expect(JSON.stringify(t.events)).toContain("up"));
    r.abort(t.id, "superseded");
    await r.stopAll(0, "devbox terminating");
    expect(t).toMatchObject({ status: "aborted", error: "aborted: devbox terminating", abortReason: "superseded", abortPhase: "running" });
  });

  it("keeps output that arrives after the process exits: a large write then an immediate exit is complete", async () => {
    const { r } = registry();
    // writeSync: the child itself never drops output (async stdout on macOS would), so any loss is the runtime's.
    const script = "const fs = require('fs'); fs.writeSync(1, 'x'.repeat(300000)); fs.writeSync(2, 'y'.repeat(100000)); process.exit(0)";
    for (let i = 0; i < 3; i++) {
      const t = await settle(r, r.start({ argv: [process.execPath, "-e", script], cwd: "/tmp", timeoutMs: 10_000, env }).id);
      expect(t.status).toBe("done");
      expect(output(t, "stdout")).toHaveLength(300_000);
      expect(output(t, "stderr")).toHaveLength(100_000);
      expect(t.exec?.truncated).toBe(false);
    }
  });

  it("keeps output written after the program exited while the pipes are still open (within the drain window)", async () => {
    const { r } = registry();
    const t = await settle(r, r.start({ argv: ["sh", "-c", "echo early; (sleep 0.2; echo late) & exit 0"], cwd: "/tmp", timeoutMs: 10_000, env }).id);
    expect(t).toMatchObject({ status: "done", exec: { exitCode: 0, truncated: false } });
    expect(output(t, "stdout")).toBe("early\nlate\n");
  });

  it("stops waiting for pipes a background process holds open, and marks the output truncated", async () => {
    const { r } = registry({ drainMs: 200 });
    const started = Date.now();
    const t = await settle(r, r.start({ argv: ["sh", "-c", "sleep 30 & echo hi"], cwd: "/tmp", timeoutMs: 10_000, env }).id);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(t).toMatchObject({ status: "done", exec: { exitCode: 0, truncated: true } });
    expect(output(t, "stdout")).toBe("hi\n");
    expect(t.events.some((e) => e.type === "warning" && /still open/.test(e.message))).toBe(true);
  });

  it.skipIf(process.platform !== "linux")("names the background processes it kills when their output was redirected", async () => {
    const { r } = registry({ killGraceMs: 1_000 });
    const warnings = (t: Turn) => t.events.flatMap((e) => (e.type === "warning" ? [e.message] : []));
    const run = async (command: string, timeoutMs = 5_000) => settle(r, r.start({ argv: ["sh", "-c", command], cwd: "/tmp", timeoutMs, env }).id);
    const left = await run("sleep 30 >/dev/null 2>&1 & sleep 31 >/dev/null 2>&1 & echo started");
    expect(left).toMatchObject({ status: "done", exec: { exitCode: 0, truncated: false } });
    expect(warnings(left)).toEqual([expect.stringMatching(/still ran, and they were killed: sleep\. /)]);
    // By the program's name, without arguments, and never as anything but text.
    expect(warnings(await run(`${process.execPath} -e 'setTimeout(() => {}, 30000)' secret >/dev/null 2>&1 & sleep 0.6`))).toEqual([expect.stringMatching(/killed: node\. /)]);
    const odd = String.raw`for i in 1 2 3 4 5 6 7; do bash -c 'exec -a "$(printf "\033[31mp$0")" sleep 30' $i >/dev/null 2>&1 & done; sleep 0.6`;
    expect(warnings(await run(odd))).toEqual([expect.stringMatching(/killed: (\?\[31mp\d, ){4}\?\[31mp\d and 2 more\. /)]);
    // The limit is for the program, not for the look at what it left.
    expect(await run("sleep 30 >/dev/null 2>&1 & sleep 0.2", 300)).toMatchObject({ status: "done", exec: { exitCode: 0 } });
    // One that ends in time, one that has ended and nobody reaped, one with a session of its own, and a limit that has its own message.
    expect(warnings(await run("sleep 0.1 >/dev/null 2>&1 & echo started"))).toEqual([]);
    expect(warnings(await run("(sleep 0.05 >/dev/null 2>&1 &) ; sleep 0.3"))).toEqual([]);
    expect(warnings(await run("setsid sleep 1 >/dev/null 2>&1 & sleep 0.2"))).toEqual([]);
    expect(warnings(await run("trap '' TERM; sleep 30 >/dev/null 2>&1 & trap - TERM; sleep 30 >/dev/null 2>&1", 300))).toEqual([]);
  });

  it("kills the process group when an exec finishes normally: no background child survives", async () => {
    const { r } = registry({ drainMs: 200 });
    const t0 = r.start({ argv: ["sh", "-c", "sleep 30 & echo hi"], cwd: "/tmp", timeoutMs: 10_000, env });
    const pid = r.pid(t0.id)!;
    const t = await settle(r, t0.id);
    expect(t.status).toBe("done");
    await vi.waitFor(() => expect(groupAlive(pid)).toBe(false));
  });

  it("keeps at most the last 50 exec records, evicting the oldest finished ones but never a running one", async () => {
    const evicted: string[] = [];
    const { r } = registry({ onEvict: (id) => void evicted.push(id) });
    const long = r.start({ argv: ["sleep", "30"], cwd: "/tmp", timeoutMs: 30_000, env });
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push((await settle(r, r.start({ argv: ["true"], cwd: "/tmp", timeoutMs: 5_000, env }).id)).id);
    expect(r.size).toBe(50);
    expect(r.get(long.id)?.status).toBe("running");
    expect(r.list().map((t) => t.id)).toEqual([long.id, ...ids.slice(-49)]);
    expect(evicted).toEqual(ids.slice(0, 11));
    expect(r.get(ids[0]!)).toBeUndefined();
  });

  it("reports a missing program as exit 127 like a shell", async () => {
    const { r } = registry();
    const t = await settle(r, r.start({ argv: ["/nonexistent/pylot-exec-test"], cwd: "/tmp", timeoutMs: 5_000, env }).id);
    expect(t).toMatchObject({ status: "done", exec: { exitCode: 127 } });
    expect(output(t, "stderr")).toMatch(/not found/);
  });

  it("audits one line per exec with the command's hash and length, never its arguments or output", async () => {
    const { r, lines } = registry();
    const argv = ["sh", "-c", "echo top-secret-output; true secret-arg"];
    const t = await settle(r, r.start({ argv, cwd: "/tmp", timeoutMs: 5_000, env }).id);
    const audit = lines.filter((l) => l.msg === "exec");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.fields).toEqual({
      execId: t.id,
      commandSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      commandBytes: Buffer.byteLength(commandLine(argv)),
      status: "done",
      exitCode: 0,
      durationMs: expect.any(Number),
    });
    expect(JSON.stringify(lines)).not.toMatch(/secret/);
  });
});

describe("sanitizedPath", () => {
  it("keeps absolute entries once, drops relative and empty ones, and falls back when nothing is left", () => {
    expect(sanitizedPath("/usr/local/bin:./node_modules/.bin::/usr/bin:/usr/local/bin:bin")).toBe("/usr/local/bin:/usr/bin");
    expect(sanitizedPath(undefined)).toBe("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    expect(sanitizedPath(".:")).toBe("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
  });
});
