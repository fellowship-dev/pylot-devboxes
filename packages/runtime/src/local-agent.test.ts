import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { HarnessEvent, LocalWorkspaceAgent } from "@pylot-devboxes/core";
import { DevboxRuntime } from "./runtime.js";
import { createRuntimeServer } from "./server.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, healthyGit } from "./test-support/fakes.js";

const ACCESS = "pylot-synthetic-invalid-0123456789abcdef";
const TOKENS = { access_token: "fake-access", refresh_token: "fake-refresh", id_token: "fake-id", account_id: "fake-account" };
const AUTH = JSON.stringify({ auth_mode: "chatgpt", tokens: TOKENS }, null, 2);
const TOKEN = "sk-ant-oat01-synthetic-0123456789abcdef";

async function start(over: { agent?: LocalWorkspaceAgent; loginCode?: number; execSpawner?: import("./exec.js").ExecSpawner; apiToken?: string; turn?: () => AsyncIterable<HarnessEvent>; installed?: () => Promise<boolean> } = {}) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "local-claude-")));
  const harness = new FakeHarness();
  const cwds: string[] = [];
  const envs: Record<string, string | undefined>[] = [];
  harness.runTurn = (request: { cwd: string }, env: Record<string, string | undefined>) => {
    cwds.push(request.cwd);
    envs.push(env);
    return (over.turn ?? (async function* () { yield { type: "done", result: "ok" } as HarnessEvent; }))();
  };
  const fs = new FakeFs();
  const commands = new FakeExec(healthyGit);
  const login = vi.fn(async (..._args: unknown[]) => ({ code: over.loginCode ?? 0, stdout: "", stderr: "Error logging in with access token: " + ACCESS }));
  const runtime = new DevboxRuntime({
    exec: (bin, args, opts) => bin === "codex" ? login(bin, args, opts) : commands.exec(bin, args, opts),
    fs, execSpawner: over.execSpawner, harnessFactory: () => harness, brokerFactory: () => fakeBroker(),
    proxyFactory: () => new FakeProxy(), storeFactory: () => new MemoryStore(), diskProbe: () => undefined, runtimeUid: 0,
    ...(over.installed ? { harnessInstalled: over.installed } : {}),
    config: { home: "/home/dev", workspace, user: { uid: 1234, gid: 1234 } },
  });
  runtime.startLocalWorkspace({ mode: "local-workspace", devboxId: "d", ...(over.agent ? { agent: over.agent } : {}) });
  const server = createRuntimeServer({ runtime, ...("apiToken" in over ? { apiToken: over.apiToken } : { apiToken: "bearer" }) });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(workspace, { recursive: true, force: true });
  });
  const send = async (body: string, authorization = "Bearer bearer") => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/local-agent-credential`, { method: "POST", headers: { authorization }, body });
    return { status: response.status, text: await response.text() };
  };
  const finish = async (id: string) => {
    await expect.poll(() => runtime.turn(id)?.status).toMatch(/done|failed/);
    return runtime.turn(id)!;
  };
  return { runtime, workspace, send, finish, cwds, envs, fs, login };
}

it("takes the token once, from the bearer holder, in an opted-in workspace", async () => {
  const t = await start({ agent: "claude" });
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
  const open = await start({ agent: "claude", apiToken: undefined });
  expect((await open.send(JSON.stringify(TOKEN))).status).toBe(404);
});

it("lets one of two simultaneous handoffs through", async () => {
  const t = await start({ agent: "claude", installed: async () => { await new Promise((done) => setTimeout(done, 50)); return true; } });
  const both = await Promise.all([t.send(JSON.stringify(TOKEN)), t.send(JSON.stringify(TOKEN))]);
  expect(both.map(({ status }) => status).sort()).toEqual([200, 409]);
});

it("does not repeat a malformed token", async () => {
  const t = await start({ agent: "claude" });
  for (const body of [JSON.stringify(TOKEN + " x"), JSON.stringify({ token: TOKEN }), TOKEN]) {
    const answer = await t.send(body);
    expect(answer.status).toBe(400);
    expect(answer.text).not.toContain(TOKEN);
  }
});

it.each([
  ["claude", TOKEN, [TOKEN]],
  ["codex", ACCESS, [ACCESS]],
  ["codex", AUTH, [AUTH, ...Object.values(TOKENS)]],
] as const)("redacts %s credentials from events and thrown errors", async (agent, input, secrets) => {
  const TOKEN = secrets.join(" ");
  const said = await start({ agent, turn: async function* () { yield { type: "text", text: `it is ${TOKEN}` } as HarnessEvent; yield { type: "done", result: TOKEN } as HarnessEvent; } });
  expect((await said.send(JSON.stringify(input))).status).toBe(200);
  const done = await said.finish(said.runtime.prompt({ prompt: "x" }).turnId);
  expect(JSON.stringify(done)).toContain("[redacted]");
  for (const secret of secrets) expect(JSON.stringify(done)).not.toContain(JSON.stringify(secret).slice(1, -1));
  const threw = await start({ agent, turn: async function* () { throw new Error(`crashed with ${TOKEN}`); } });
  expect((await threw.send(JSON.stringify(input))).status).toBe(200);
  const failed = await threw.finish(threw.runtime.prompt({ prompt: "x" }).turnId);
  expect(failed.error).toContain("crashed with");
  for (const secret of secrets) expect(JSON.stringify(failed)).not.toContain(JSON.stringify(secret).slice(1, -1));
});

it("names the fix for a login failure", async () => {
  const t = await start({ agent: "claude", turn: async function* () { throw new Error("API Error: 401"); } });
  await t.send(JSON.stringify(TOKEN));
  expect((await t.finish(t.runtime.prompt({ prompt: "x" }).turnId)).error).toContain("Run claude setup-token");
});

it("keeps the working directory inside the workspace", async () => {
  const t = await start({ agent: "claude" });
  await t.send(JSON.stringify(TOKEN));
  mkdirSync(join(t.workspace, "project"));
  symlinkSync("/", join(t.workspace, "out"));
  for (const cwd of ["..", "/", "out", "missing"]) expect(() => t.runtime.prompt({ prompt: "x", cwd })).toThrow("cwd must be an existing path");
  await t.finish(t.runtime.prompt({ prompt: "x", cwd: "project" }).turnId);
  expect(t.cwds).toEqual([join(t.workspace, "project")]);
});

it("passes a Codex access token only to the guest login stdin", async () => {
  const t = await start({ agent: "codex" });
  expect((await t.send(JSON.stringify(ACCESS))).status).toBe(200);
  expect(t.login).toHaveBeenCalledExactlyOnceWith("codex", ["login", "--with-access-token"], expect.objectContaining({
    input: ACCESS + "\n", uid: 1234, gid: 1234, env: expect.objectContaining({ HOME: "/home/dev" }),
  }));
  expect(JSON.stringify(t.login.mock.calls[0]![2])).not.toMatch(/CODEX_ACCESS_TOKEN|CODEX_HOME/);
  expect(t.runtime.status().harness).toBe("codex");
});

it("writes a ChatGPT sign-in file only inside the guest, with private permissions", async () => {
  const t = await start({ agent: "codex" });
  const write = vi.spyOn(t.fs, "writeFile");
  expect((await t.send(JSON.stringify(AUTH))).status).toBe(200);
  expect(write).toHaveBeenCalledExactlyOnceWith("/home/dev/.codex/auth.json", AUTH, 0o600, { uid: 1234, gid: 1234 });
  expect(t.login).not.toHaveBeenCalled();
});

it("returns static recovery instructions if Codex login refuses the token", async () => {
  const t = await start({ agent: "codex", loginCode: 1 });
  const reply = await t.send(JSON.stringify(ACCESS));
  expect(reply.status).toBe(422);
  expect(reply.text).toContain("Codex login failed");
  expect(reply.text).not.toContain(ACCESS);
  expect(() => t.runtime.prompt({ prompt: "x" })).toThrow("no agent login");
});

it.each([ACCESS, TOKENS.refresh_token, TOKENS.id_token])("redacts a credential split across command chunks", async (secret) => {
  const t = await start({
    agent: "codex",
    execSpawner: () => {
      const outputs = new Map<string, (text: string) => void>();
      return {
        onOutput: (name, listener) => void outputs.set(name, listener),
        exited: Promise.resolve().then(() => {
          outputs.get("stdout")!("before " + secret.slice(0, 8));
          outputs.get("stdout")!(secret.slice(8) + " after");
          return { code: 1, signal: null, error: "command failed with " + secret };
        }),
        killGroup: () => {},
      };
    },
  });
  const input = secret === ACCESS ? ACCESS : AUTH;
  expect((await t.send(JSON.stringify(input))).status).toBe(200);
  const turn = await t.finish(t.runtime.exec({ argv: ["fixture", secret] }).turnId);
  const record = JSON.stringify(turn);
  expect(record).not.toContain(secret);
  expect(turn.events.flatMap((event) => event.type === "tool_result" && event.name === "stdout" ? [event.output] : []).join("")).toBe("before [redacted] after");
  expect(record).toContain("command failed with [redacted]");
});

it("reloads guest sign-in values and redacts a refreshed id token across events", async () => {
  const next = {
    access_token: "refreshed-synthetic-access",
    refresh_token: "refreshed-synthetic-refresh",
    id_token: "refreshed-synthetic-id",
    account_id: "synthetic-account",
  };
  const t = await start({ agent: "codex", turn: async function* () {
    await t.fs.writeFile("/home/dev/.codex/auth.json", JSON.stringify({ auth_mode: "chatgpt", tokens: next }));
    yield { type: "text", text: next.id_token.slice(0, 9) };
    yield { type: "usage", sessionTotal: {} };
    yield { type: "text", text: next.id_token.slice(9) };
    yield { type: "done", result: next.access_token + " " + next.refresh_token };
  } });
  expect((await t.send(JSON.stringify(AUTH))).status).toBe(200);
  const turn = await t.finish(t.runtime.prompt({ prompt: "x" }).turnId);
  expect(JSON.stringify(turn)).toContain("[redacted]");
  expect(turn.events.filter((event) => event.type === "text").map((event) => event.text).join("")).toBe("[redacted]");
  expect(turn.result).toBe("[redacted] [redacted]");
});

it("treats base64 output as literal text", async () => {
  const encoded = Buffer.from(ACCESS).toString("base64");
  const t = await start({ agent: "codex", turn: async function* () {
    yield { type: "done", result: encoded };
  } });
  await t.send(JSON.stringify(ACCESS));
  expect((await t.finish(t.runtime.prompt({ prompt: "x" }).turnId)).result).toBe(encoded);
});
