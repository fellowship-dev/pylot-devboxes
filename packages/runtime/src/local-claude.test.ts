import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { HarnessEvent } from "@pylot-devboxes/core";
import { DevboxRuntime } from "./runtime.js";
import { createRuntimeServer } from "./server.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, healthyGit } from "./test-support/fakes.js";

const TOKEN = "sk-ant-oat01-synthetic-0123456789abcdef";

async function start(over: { claude?: true; apiToken?: string; turn?: () => AsyncIterable<HarnessEvent>; installed?: () => Promise<boolean> } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "local-claude-")));
  const harness = new FakeHarness();
  const cwds: string[] = [];
  const envs: Record<string, string | undefined>[] = [];
  harness.runTurn = (request: { cwd: string }, env: Record<string, string | undefined>) => {
    cwds.push(request.cwd);
    envs.push(env);
    return (over.turn ?? (async function* () { yield { type: "done", result: "ok" } as HarnessEvent; }))();
  };
  const runtime = new DevboxRuntime({
    exec: new FakeExec(healthyGit).exec, fs: new FakeFs(), harnessFactory: () => harness, brokerFactory: () => fakeBroker(),
    proxyFactory: () => new FakeProxy(), storeFactory: () => new MemoryStore(), diskProbe: () => undefined, runtimeUid: 0,
    ...(over.installed ? { harnessInstalled: over.installed } : {}),
    config: { home: "/home/dev", workspace, user: { uid: 1234, gid: 1234 } },
  });
  runtime.startLocalWorkspace({ mode: "local-workspace", devboxId: "d", ...(over.claude ? { claude: true } : {}) });
  const server = createRuntimeServer({ runtime, ...("apiToken" in over ? { apiToken: over.apiToken } : { apiToken: "bearer" }) });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(workspace, { recursive: true, force: true });
  });
  const send = async (body: string, authorization = "Bearer bearer") => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/local-claude-token`, { method: "POST", headers: { authorization }, body });
    return { status: response.status, text: await response.text() };
  };
  const finish = async (id: string) => {
    await expect.poll(() => runtime.turn(id)?.status).toMatch(/done|failed/);
    return runtime.turn(id)!;
  };
  return { runtime, workspace, send, finish, cwds, envs };
}

it("takes the token once, from the bearer holder, in an opted-in workspace", async () => {
  const t = await start({ claude: true });
  expect((await t.send(JSON.stringify(TOKEN), "")).status).toBe(401);
  expect(() => t.runtime.prompt({ prompt: "x" })).toThrow("Wait for up to finish");
  expect((await t.send(JSON.stringify(TOKEN))).status).toBe(200);
  expect((await t.send(JSON.stringify(TOKEN))).status).toBe(409);
});

it("refuses the token where Claude was not enabled", async () => {
  const plain = await start();
  expect((await plain.send(JSON.stringify(TOKEN))).status).toBe(404);
  expect(() => plain.runtime.prompt({ prompt: "x" })).toThrow("--claude");
});

it("refuses the token on a server without a bearer", async () => {
  const open = await start({ claude: true, apiToken: undefined });
  expect((await open.send(JSON.stringify(TOKEN))).status).toBe(404);
});

it("lets one of two simultaneous handoffs through", async () => {
  const t = await start({ claude: true, installed: async () => { await new Promise((done) => setTimeout(done, 50)); return true; } });
  const both = await Promise.all([t.send(JSON.stringify(TOKEN)), t.send(JSON.stringify(TOKEN))]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
});

it("does not repeat a malformed token", async () => {
  const t = await start({ claude: true });
  for (const body of [JSON.stringify(TOKEN + " x"), JSON.stringify({ token: TOKEN }), TOKEN]) {
    const answer = await t.send(body);
    expect(answer.status).toBe(400);
    expect(answer.text).not.toContain(TOKEN);
  }
});

it("redacts the token from events and thrown errors", async () => {
  const said = await start({ claude: true, turn: async function* () { yield { type: "text", text: `it is ${TOKEN}` } as HarnessEvent; yield { type: "done", result: TOKEN } as HarnessEvent; } });
  await said.send(JSON.stringify(TOKEN));
  const done = await said.finish(said.runtime.prompt({ prompt: "x" }).turnId);
  expect(JSON.stringify(done)).toContain("[redacted]");
  expect(JSON.stringify(done)).not.toContain(TOKEN);
  const threw = await start({ claude: true, turn: async function* () { throw new Error(`crashed with ${TOKEN}`); } });
  await threw.send(JSON.stringify(TOKEN));
  const failed = await threw.finish(threw.runtime.prompt({ prompt: "x" }).turnId);
  expect(failed.error).toContain("crashed with");
  expect(JSON.stringify(failed)).not.toContain(TOKEN);
});

it("names the fix for a login failure", async () => {
  const t = await start({ claude: true, turn: async function* () { throw new Error("API Error: 401"); } });
  await t.send(JSON.stringify(TOKEN));
  expect((await t.finish(t.runtime.prompt({ prompt: "x" }).turnId)).error).toContain("Run claude setup-token");
});

it("keeps the working directory inside the workspace", async () => {
  const t = await start({ claude: true });
  await t.send(JSON.stringify(TOKEN));
  mkdirSync(join(t.workspace, "project"));
  symlinkSync("/", join(t.workspace, "out"));
  for (const cwd of ["..", "/", "out", "missing"]) expect(() => t.runtime.prompt({ prompt: "x", cwd })).toThrow("cwd must be an existing path");
  await t.finish(t.runtime.prompt({ prompt: "x", cwd: "project" }).turnId);
  expect(t.cwds).toEqual([join(t.workspace, "project")]);
});
