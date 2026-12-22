import { afterEach, expect, it, vi } from "vitest";
import type { Spawner } from "@pylot-devboxes/core";
import { renewCodexAuth } from "./renew.js";

const privateValue = "synthetic-private-account-and-credential";
function fixture() {
  let wake: (() => void) | undefined;
  const queue: string[] = [];
  let ended = false;
  let close!: (code: number) => void;
  const exit = new Promise<number>(resolve => { close = resolve; });
  const writes: Record<string, any>[] = [];
  const kills: string[] = [];
  let onWrite = (_: Record<string, any>): void => {};
  const push = (value: unknown) => { queue.push(typeof value === "string" ? value : `${JSON.stringify(value)}\n`); wake?.(); };
  const finish = (code = 0) => { ended = true; wake?.(); close(code); };
  const spawn: Spawner = vi.fn((_bin, _args, _options) => ({
    stdin: { write(raw) { const value = JSON.parse(raw); writes.push(value); onWrite(value); }, end() {} },
    stdout: (async function* () {
      while (!ended || queue.length) {
        if (queue.length) yield queue.shift()!;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    })(),
    stderr: (async function* () { yield privateValue; })(),
    exit, kill(signal) { kills.push(signal ?? "SIGTERM"); },
  }));
  return { spawn, writes, kills, push, finish, setWrite(fn: typeof onWrite) { onWrite = fn; } };
}
const tick = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
afterEach(() => vi.useRealTimers());

it("performs ordered native handshake and waits for close after the account acknowledgement", async () => {
  const f = fixture();
  f.setWrite(message => {
    if (message.id === 1) f.push({ id: 1, result: { serverInfo: privateValue } });
    if (message.id === 2) f.push({ id: 2, result: { account: { type: "chatgpt", email: privateValue } } });
  });
  let settled = false;
  const result = renewCodexAuth(f.spawn, "codex", { cwd: "/fixture" }, { CODEX_HOME: "/native" }).then(() => { settled = true; });
  await tick();
  expect(settled).toBe(false);
  expect(f.spawn).toHaveBeenCalledWith("codex", ["app-server"], { cwd: "/fixture", env: { CODEX_HOME: "/native" }, stdin: "pipe" });
  expect(f.writes.map(message => message.method)).toEqual(["initialize", "initialized", "account/read"]);
  expect(f.writes[2].params).toEqual({ refreshToken: true });
  f.finish();
  await result;
  expect(f.kills).toEqual([]);
});

it.each([
  ["malformed", `{${privateValue}\n`],
  ["wrong ID", { id: 7, result: { privateValue } }],
  ["RPC error", { id: 1, error: { message: privateValue } }],
  ["array", [privateValue]],
  ["oversized", `${privateValue.repeat(3000)}\n`],
])("fails closed on %s without leaking output, and awaits actual close", async (_name, message) => {
  const f = fixture();
  let settled = false;
  const result = renewCodexAuth(f.spawn, "codex", { cwd: "/fixture" }, {}).catch(error => { settled = true; return error; });
  f.push(message);
  await tick();
  expect(f.kills).toEqual(["SIGTERM"]);
  expect(settled).toBe(false);
  f.finish(143);
  const error = await result;
  expect(error.message).toBe("codex: native renewal failed");
  expect(String(error)).not.toContain(privateValue);
});

it("rejects a clean exit without both acknowledgements", async () => {
  const f = fixture();
  const result = renewCodexAuth(f.spawn, "codex", { cwd: "/fixture" }, {});
  f.finish();
  await expect(result).rejects.toThrow("native renewal failed");
});

it("times out, escalates, and still waits for actual close", async () => {
  vi.useFakeTimers();
  const f = fixture();
  let settled = false;
  const result = renewCodexAuth(f.spawn, "codex", { cwd: "/fixture" }, {}).catch(error => { settled = true; return error; });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(f.kills).toEqual(["SIGTERM"]);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.kills).toEqual(["SIGTERM", "SIGKILL"]);
  expect(settled).toBe(false);
  f.finish(137);
  expect((await result).message).toBe("codex: native renewal failed");
});

it("aborts through termination and never returns before close", async () => {
  const f = fixture();
  const abort = new AbortController();
  let settled = false;
  const result = renewCodexAuth(f.spawn, "codex", { cwd: "/fixture", signal: abort.signal }, {}).catch(error => { settled = true; return error; });
  abort.abort();
  await tick();
  expect(f.kills).toEqual(["SIGTERM"]);
  expect(settled).toBe(false);
  f.finish(143);
  expect((await result).message).toBe("codex: native renewal failed");
});

it("does not spawn an already-aborted request", async () => {
  const f = fixture();
  await expect(renewCodexAuth(f.spawn, "codex", { cwd: "/fixture", signal: AbortSignal.abort() }, {})).rejects.toThrow("native renewal failed");
  expect(f.spawn).not.toHaveBeenCalled();
});

it("suppresses synchronous spawn failures", async () => {
  const spawn: Spawner = () => { throw new Error(privateValue); };
  await expect(renewCodexAuth(spawn, "codex", { cwd: "/fixture" }, {})).rejects.toThrow(/^codex: native renewal failed$/);
});

it.each(["duplicate acknowledgement", "nonzero close", "truncated response"])("rejects %s even when stdout is consumed after close", async kind => {
  const f = fixture();
  f.setWrite(message => {
    if (message.id === 1) f.push({ id: 1, result: {} });
    if (message.id === 2) {
      f.push({ id: 2, result: { account: { type: "chatgpt" } } });
      if (kind === "duplicate acknowledgement") f.push({ id: 2, result: {} });
      if (kind === "truncated response") f.push(`{"private":"${privateValue}"`);
      f.finish(kind === "nonzero close" ? 1 : 0);
    }
  });
  await expect(renewCodexAuth(f.spawn, "codex", { cwd: "/fixture" }, {})).rejects.toThrow(/^codex: native renewal failed$/);
});

it("fails closed without piped stdin", async () => {
  const f = fixture();
  const spawn: Spawner = (...args) => { const { stdin: _stdin, ...proc } = f.spawn(...args); return proc; };
  const result = renewCodexAuth(spawn, "codex", { cwd: "/fixture" }, {});
  await tick();
  expect(f.kills).toEqual(["SIGTERM"]);
  f.finish(143);
  await expect(result).rejects.toThrow(/^codex: native renewal failed$/);
});

it("handles an abort during spawning without writing protocol input", async () => {
  const f = fixture();
  const abort = new AbortController();
  const spawn: Spawner = (...args) => { const proc = f.spawn(...args); abort.abort(); return proc; };
  const result = renewCodexAuth(spawn, "codex", { cwd: "/fixture", signal: abort.signal }, {});
  await tick();
  expect(f.writes).toEqual([]);
  expect(f.kills).toEqual(["SIGTERM"]);
  f.finish(143);
  await expect(result).rejects.toThrow(/^codex: native renewal failed$/);
});
