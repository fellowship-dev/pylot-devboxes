import type { AddressInfo, Socket } from "node:net";
import { request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIFECYCLE_HOOK_PREFIX as HOOK_PREFIX, RUNTIME_CAPABILITIES, type BootPayload, type Turn } from "@pylot-devboxes/core";
import { nodeExecSpawner, type ExecSpawner } from "./exec.js";
import type { TurnTelemetry } from "./telemetry.js";
import { DevboxRuntime, type Timers } from "./runtime.js";
import { createRuntimeServer } from "./server.js";
import { silentLogger, type Logger } from "./system.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, gate, fakeBroker, healthyGit, payload, LLM_TOKEN, PROXY_URL, TOKEN } from "./test-support/fakes.js";

let server: Server | undefined;
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  server = undefined;
});

const hex4 = (addr: string) => addr.replace(/^::ffff:/, "").split(".").reverse().map((b) => Number(b).toString(16).padStart(2, "0")).join("").toUpperCase();
const hexPort = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

/**
 * A fake /proc/net/tcp built from the server's live connections: each client
 * end is owned by `caller.uid`, and undefined means /proc is unavailable.
 */
function fakeProc(server: Server, caller: { uid: number | undefined }) {
  const sockets = new Set<Socket>();
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return async (path: string) => {
    if (caller.uid === undefined) throw new Error(`ENOENT: ${path}`);
    const lines = ["  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode"];
    if (path === "/proc/net/tcp") {
      for (const s of sockets) {
        const server = `${hex4(s.localAddress!)}:${hexPort(s.localPort!)}`, client = `${hex4(s.remoteAddress!)}:${hexPort(s.remotePort!)}`;
        lines.push(`   0: ${server} ${client} 01 00000000:00000000 00:00000000 00000000     0        0 1 1 0 20 4 30 10 -1`);
        lines.push(`   1: ${client} ${server} 01 00000000:00000000 00:00000000 00000000 ${caller.uid}        0 2 1 0 20 4 30 10 -1`);
      }
    }
    return lines.join("\n");
  };
}

/** The real Lambda hook client's uid on the probe image (U9). */
const HOOK_UID = 994;

interface StartOptions {
  apiToken?: string;
  exec?: FakeExec;
  fs?: FakeFs;
  harness?: FakeHarness;
  timers?: Timers;
  idlePersistMs?: number;
  user?: { uid: number; gid: number };
  version?: string;
  logger?: Logger;
  execSpawner?: ExecSpawner;
  runtimeUid?: number;
  broker?: ReturnType<typeof fakeBroker>;
  turnTelemetry?: (p: BootPayload) => TurnTelemetry;
  suspendExecGraceMs?: number;
  stream?: { maxFrames?: number; maxBytes?: number };
  harnessInstalled?: (id: import("@pylot-devboxes/core").HarnessId) => boolean | Promise<boolean>;
}

async function start(opts: StartOptions = {}) {
  const harness = opts.harness ?? new FakeHarness();
  const harnessUsers: unknown[] = [];
  const exec = opts.exec ?? new FakeExec(healthyGit);
  const runtime = new DevboxRuntime({
    exec: exec.exec,
    fs: opts.fs ?? new FakeFs(),
    logger: opts.logger ?? silentLogger,
    harnessFactory: (_id, user) => {
      harnessUsers.push(user);
      return harness;
    },
    brokerFactory: () => opts.broker ?? fakeBroker(),
    proxyFactory: () => new FakeProxy(),
    storeFactory: () => new MemoryStore(),
    config: { home: "/home/dev", ...(opts.user ? { user: opts.user } : {}) },
    idlePersistMs: opts.idlePersistMs ?? 0,
    timers: opts.timers,
    ...(opts.version ? { version: opts.version } : {}),
    ...(opts.execSpawner ? { execSpawner: opts.execSpawner } : {}),
    ...(opts.runtimeUid !== undefined ? { runtimeUid: opts.runtimeUid } : {}),
    ...(opts.turnTelemetry ? { turnTelemetry: opts.turnTelemetry } : {}),
    ...(opts.stream ? { stream: opts.stream } : {}),
    ...(opts.harnessInstalled ? { harnessInstalled: opts.harnessInstalled } : {}),
    // Disk use is covered by status.test.ts; keep these status bodies host-independent.
    diskProbe: () => undefined,
  });
  const caller: { uid: number | undefined } = { uid: HOOK_UID };
  let procReader: ((path: string) => Promise<string>) | undefined;
  server = createRuntimeServer({ runtime, apiToken: opts.apiToken, ...(opts.logger ? { logger: opts.logger } : {}), hooks: { validate: async () => undefined, ...(opts.suspendExecGraceMs !== undefined ? { suspendExecGraceMs: opts.suspendExecGraceMs } : {}) }, procReader: (path) => procReader!(path) });
  servers.push(server);
  procReader = fakeProc(server, caller);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };
  /** node:http, so the Host header can be set. */
  const raw = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(base + path, { method: "POST", headers }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
  return { runtime, harness, harnessUsers, exec, call, base, caller, raw };
}

interface SseFrame {
  id?: number;
  event: string;
  data: any;
}

/** Read /v1/stream until its idle frame (or `until` frames), then close it; the frames in order. */
async function readStream(base: string, headers: Record<string, string> = {}, until?: (frames: SseFrame[]) => boolean): Promise<SseFrame[]> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/v1/stream`, { headers, signal: ctrl.signal });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const frames: SseFrame[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the devbox stream ended by itself");
      buf += decoder.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(":")) continue;
        const f: SseFrame = { event: "message", data: undefined };
        for (const line of block.split("\n")) {
          const [k, ...rest] = line.split(": ");
          const v = rest.join(": ");
          if (k === "id") f.id = Number(v);
          else if (k === "event") f.event = v;
          else if (k === "data") f.data = JSON.parse(v);
        }
        frames.push(f);
        if (until ? until(frames) : f.event === "idle") return frames;
      }
    }
  } finally {
    ctrl.abort();
  }
}

const runHook = (p = payload()) => ({ microvmId: "mvm-1", runHookPayload: JSON.stringify(p) });

describe("runtime server", () => {
  it("requires POST, an empty body and endpoint authorization for native renewal", async () => {
    const { call, runtime } = await start({ apiToken: "operator" });
    const renew = vi.spyOn(runtime, "renewAuth").mockReturnValue({ turnId: "maintenance-1", status: "queued" });
    const headers = { authorization: "Bearer operator" };
    expect((await call("POST", "/v1/native-auth/renew")).status).toBe(401);
    expect((await call("GET", "/v1/native-auth/renew", undefined, headers)).status).toBe(405);
    for (const body of [{}, { prompt: "refresh" }, { auth: "must-not-be-accepted" }, null, []]) {
      expect((await call("POST", "/v1/native-auth/renew", body, headers)).status).toBe(400);
    }
    expect(renew).not.toHaveBeenCalled();
    expect(await call("POST", "/v1/native-auth/renew", undefined, headers)).toEqual({ status: 202, body: { turnId: "maintenance-1", status: "queued" } });
    expect(renew).toHaveBeenCalledExactlyOnceWith();
  });

  it("rejects native renewal before ready and for a non-Codex harness", async () => {
    const { call, runtime } = await start({ apiToken: "operator" });
    const headers = { authorization: "Bearer operator" };
    expect((await call("POST", "/v1/native-auth/renew", undefined, headers)).status).toBe(409);
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    expect((await call("POST", "/v1/native-auth/renew", undefined, headers)).status).toBe(409);
  });

  it("denies agent-local renewal without the operator capability even when globally unauthenticated", async () => {
    const { call, runtime } = await start();
    const renew = vi.spyOn(runtime, "renewAuth").mockReturnValue({ turnId: "maintenance-1", status: "queued" });
    expect((await call("POST", "/v1/native-auth/renew")).status).toBe(403);
    expect((await call("POST", "/v1/native-auth/renew", undefined, { "x-pylot-runtime-control": "wrong" })).status).toBe(403);
    await call("POST", "/run", payload({ runtimeControlToken: "a".repeat(64) }));
    await runtime.whenBooted();
    for (let i = 0; i < 3; i++) expect((await call("POST", "/v1/native-auth/renew")).status).toBe(403);
    expect(renew).not.toHaveBeenCalled();
    expect((await call("POST", "/v1/native-auth/renew", undefined, { "x-pylot-runtime-control": "a".repeat(64) })).status).toBe(202);
    expect(JSON.stringify((await call("GET", "/v1/status")).body)).not.toContain("a".repeat(64));
  });

  it("reports phase waiting before the run hook and 409 for prompts before ready", async () => {
    const { call } = await start();
    expect(await call("GET", "/v1/status")).toEqual({
      status: 200,
      body: { phase: "waiting", busy: false, turns: 0, phases: [], runtime: { version: "0.0.0-dev", capabilities: [...RUNTIME_CAPABILITIES], hookAuth: "uid" } },
    });
    expect((await call("POST", "/v1/prompt", { prompt: "hi" })).status).toBe(409);
  });

  it("reports the build's runtime version and capabilities on /v1/status, waiting and ready (KTD4)", async () => {
    const { call, runtime } = await start({ version: "2.1.0" });
    const report = { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume", "stream", "telemetry.trace", "telemetry.capture", "boot.failure", "rerun"], hookAuth: "uid" };
    expect((await call("GET", "/v1/status")).body.runtime).toEqual(report);
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const st = (await call("GET", "/v1/status")).body;
    expect(st.phase).toBe("ready");
    expect(st.runtime).toEqual(report);
  });

  it("answers the image-build hooks while waiting", async () => {
    const { call } = await start();
    expect((await call("POST", `${HOOK_PREFIX}/ready`)).status).toBe(200);
    expect((await call("POST", `${HOOK_PREFIX}/validate`)).status).toBe(200);
    expect((await call("GET", "/v1/status")).body.phase).toBe("waiting");
  });

  it("builds the harness for the agent user when one is configured", async () => {
    const { call, runtime, harnessUsers } = await start({ user: { uid: 1000, gid: 1000 } });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    expect(harnessUsers).toEqual([{ uid: 1000, gid: 1000 }]);
  });

  it("accepts the Lambda run hook envelope, boots, and serves status", async () => {
    const { call, runtime } = await start();
    const res = await call("POST", `${HOOK_PREFIX}/run`, runHook());
    expect(res).toMatchObject({ status: 200, body: { accepted: true } });
    await runtime.whenBooted();
    const st = await call("GET", "/v1/status");
    expect(st.body).toMatchObject({ devboxId: payload().devboxId, phase: "ready", harness: "claude", busy: false, turns: 0 });
    expect(st.body.phases.map((p: { phase: string }) => p.phase)).toEqual(["credentials", "clone", "services", "start-hook", "ready"]);
    expect(JSON.stringify(st.body)).not.toContain(TOKEN);
    // second run with another devbox id conflicts; same id is idempotent
    expect((await call("POST", `${HOOK_PREFIX}/run`, runHook(payload({ devboxId: "other" })))).status).toBe(409);
    expect((await call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
  });

  it("rejects malformed run payloads with 400", async () => {
    const { call } = await start();
    expect((await call("POST", `${HOOK_PREFIX}/run`, { runHookPayload: "{nope" })).status).toBe(400);
    expect((await call("POST", "/run", { devboxId: "x" })).body.error).toMatch(/missing or invalid/);
  });

  it("returns 409 while booting and reports failures in status", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "clone" ? { code: 128, stderr: "fatal: auth failed" } : healthyGit(c)));
    const { call, runtime } = await start({ exec });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const st = await call("GET", "/v1/status");
    expect(st.body).toMatchObject({ phase: "failed", error: expect.stringMatching(/^clone: .*auth failed/) });
    expect((await call("POST", "/v1/prompt", { prompt: "hi" })).status).toBe(409);
  });

  describe("setup and application readiness failures (#17)", () => {
    const CONTROL = "c".repeat(64);
    const control = { "x-pylot-runtime-control": CONTROL };
    const ready = (fs: FakeFs) => fs.files.set("/workspace/web/.devbox/ready.sh", { data: new Uint8Array() });

    it("a failed readiness check (pending migration) is an app failure: never ready, prompt and exec stay available, the cause is retained", async () => {
      const fs = new FakeFs();
      ready(fs);
      let migrated = false;
      const exec = new FakeExec((c) => {
        if (c.args[0]?.endsWith("ready.sh")) return migrated ? { code: 0 } : { code: 22, stderr: "curl: (22) The requested URL returned error: 500\nActiveRecord::PendingMigrationError" };
        return healthyGit(c);
      });
      const { call, runtime } = await start({ exec, fs, user: { uid: 1000, gid: 1000 }, runtimeUid: 0 });
      await call("POST", "/run", payload({ runtimeControlToken: CONTROL, readyHook: ".devbox/ready.sh", readyTimeoutSeconds: 1, build: { buildId: "web-app@7", imageRef: "arn:image:7" } }));
      await runtime.whenBooted();
      const st = (await call("GET", "/v1/status")).body;
      expect(st.phase).toBe("failed");
      expect(st.app).toBe("failed");
      expect(st.failure).toMatchObject({
        kind: "app",
        stage: "ready-check",
        exitCode: 22,
        diagnosable: true,
        command: "bash /workspace/web/.devbox/ready.sh",
        logTail: expect.stringContaining("PendingMigrationError"),
        identity: { recipe: "web-app", build: "web-app@7", image: "arn:image:7", repos: [{ repo: "acme/web", ref: "main", sha: "abc123" }, { repo: "acme/api", sha: "abc123" }] },
      });
      expect(st.phases.map((p: { phase: string }) => p.phase)).toEqual(["credentials", "clone", "services", "start-hook", "ready-check", "failed"]);
      // The agent and exec can still diagnose and repair it.
      expect((await call("POST", "/v1/prompt", { prompt: "apply the pending dev migrations" })).status).toBe(202);
      expect((await call("POST", "/v1/exec", { argv: ["true"] }, control)).status).toBe(202);
      // The repair, then the operator reruns the readiness check: ready only once it passes.
      migrated = true;
      expect((await call("POST", "/v1/rerun", { stage: "ready" })).status).toBe(403);
      expect((await call("POST", "/v1/rerun", { stage: "bogus" }, control)).status).toBe(400);
      const rerun = await call("POST", "/v1/rerun", { stage: "ready" }, control);
      expect(rerun).toMatchObject({ status: 202, body: { stage: "ready", state: "running" } });
      await runtime.whenRerun();
      const after = (await call("GET", "/v1/status")).body;
      expect(after).toMatchObject({ phase: "ready", app: "verified", rerun: { stage: "ready", state: "succeeded" }, failure: { stage: "ready-check" } });
      expect(after.error).toBeUndefined();
    });

    it("a failed setup command keeps the box diagnosable; a rerun of setup repairs it in place without a rebuild", async () => {
      const fs = new FakeFs();
      fs.files.set("/workspace/web/.devbox/setup.sh", { data: new Uint8Array() });
      fs.files.set("/workspace/web/.devbox/start.sh", { data: new Uint8Array() });
      let fixed = false;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const exec = new FakeExec(async (c) => {
        if (!c.args[0]?.endsWith("setup.sh")) return healthyGit(c);
        if (!fixed) return { code: 1, stdout: "installing\n", stderr: "npm ERR! missing script: seed" };
        await held;
        return { code: 0 };
      });
      const { call, runtime } = await start({ exec, fs });
      await call("POST", "/run", payload({ runtimeControlToken: CONTROL }));
      await runtime.whenBooted();
      const st = (await call("GET", "/v1/status")).body;
      expect(st).toMatchObject({ phase: "failed", error: expect.stringMatching(/^start-hook: /), failure: { kind: "setup", stage: "setup-hook", exitCode: 1, diagnosable: true } });
      expect(st.failure.logTail).toContain("npm ERR! missing script: seed");
      expect(st.app).toBeUndefined();
      expect((await call("POST", "/v1/prompt", { prompt: "why did setup fail?" })).status).toBe(202);
      fixed = true;
      const before = exec.lines().filter((l) => l.endsWith("setup.sh")).length;
      expect((await call("POST", "/v1/rerun", { stage: "setup" }, control)).status).toBe(202);
      // A second rerun while one runs is refused.
      const busy = await call("POST", "/v1/rerun", { stage: "setup" }, control);
      expect(busy).toMatchObject({ status: 409, body: { error: expect.stringMatching(/already running/) } });
      expect((await call("GET", "/v1/status")).body).toMatchObject({ phase: "start-hook", rerun: { stage: "setup", state: "running" } });
      release();
      await runtime.whenRerun();
      expect(exec.lines().filter((l) => l.endsWith("setup.sh")).length).toBe(before + 1);
      expect(exec.lines().at(-1)).toBe("bash /workspace/web/.devbox/start.sh");
      expect((await call("GET", "/v1/status")).body).toMatchObject({ phase: "ready", app: "unchecked", rerun: { stage: "setup", state: "succeeded" }, failure: { stage: "setup-hook" } });
    });

    it("a running rerun blocks checkpoints and suspend, and counts as busy (#22 review)", async () => {
      const fs = new FakeFs();
      fs.files.set("/workspace/web/.devbox/start.sh", { data: new Uint8Array() });
      let fail = true;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const exec = new FakeExec(async (c) => {
        if (!c.args[0]?.endsWith("start.sh")) return healthyGit(c);
        if (fail) return { code: 1, stderr: "boom" };
        await held;
        return { code: 0 };
      });
      const { call, runtime } = await start({ exec, fs });
      await call("POST", "/run", payload({ runtimeControlToken: CONTROL }));
      await runtime.whenBooted();
      fail = false;
      expect((await call("POST", "/v1/rerun", { stage: "start" }, control)).status).toBe(202);
      expect((await call("GET", "/v1/status")).body.busy).toBe(true);
      expect(runtime.active).toBe(true);
      expect(await call("POST", "/v1/persist")).toMatchObject({ status: 409, body: { error: expect.stringMatching(/rerun is in progress/) } });
      expect(await runtime.checkpoint("idle")).toBeUndefined();
      expect(() => runtime.assertMaintenanceIdle()).toThrow(/rerun is in progress/);
      release();
      await runtime.whenRerun();
      expect(() => runtime.assertMaintenanceIdle()).not.toThrow();
      expect((await call("GET", "/v1/status")).body).toMatchObject({ phase: "ready", busy: false });
    });

    it("boot aborted is logged redacted", async () => {
      const logged: unknown[] = [];
      const logger = { info: () => {}, error: (_m: string, f?: Record<string, unknown>) => void logged.push(f) };
      const exec = new FakeExec((c) => (c.args[0] === "clone" ? { code: 128, stderr: `fatal: ${TOKEN} rejected; key ghp_abcdefghijklmnopqrstuvwxyz0123` } : healthyGit(c)));
      const { call, runtime } = await start({ exec, logger });
      await call("POST", "/run", payload());
      await runtime.whenBooted();
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged)).not.toContain(TOKEN);
      expect(JSON.stringify(logged)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    });

    it("rerun is refused when the control runtime never came up, and while the boot runs", async () => {
      const exec = new FakeExec((c) => (c.args[0] === "clone" ? { code: 128, stderr: "fatal: auth failed" } : healthyGit(c)));
      const { call, runtime } = await start({ exec, apiToken: "tok" });
      const auth = { authorization: "Bearer tok" };
      await call("POST", "/run", payload(), auth);
      await runtime.whenBooted();
      const st = (await call("GET", "/v1/status", undefined, auth)).body;
      expect(st.failure).toMatchObject({ kind: "setup", stage: "clone", diagnosable: false });
      const refused = await call("POST", "/v1/rerun", { stage: "start" }, auth);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/before the repos and control runtime were in place/);
      expect((await call("POST", "/v1/prompt", { prompt: "hi" }, auth)).status).toBe(409);
    });

    it("a control-runtime failure (broker credentials) is kind control and not diagnosable", async () => {
      const { call, runtime } = await start({ broker: fakeBroker({ failEnv: true }) });
      await call("POST", "/run", payload());
      await runtime.whenBooted();
      const st = (await call("GET", "/v1/status")).body;
      expect(st.failure).toMatchObject({ kind: "control", stage: "credentials", diagnosable: false });
      expect((await call("POST", "/v1/prompt", { prompt: "hi" })).body.error).toMatch(/control runtime failed before diagnosis was possible/);
    });
  });

  it("fails boot fast, before building the harness, when the payload's harness CLI is not installed (mixed CLI versions)", async () => {
    const checked: string[] = [];
    const { call, runtime, harnessUsers, exec } = await start({ harnessInstalled: (id) => (checked.push(id), id === "claude") });
    await call("POST", "/run", payload({ harness: "codex" }));
    await runtime.whenBooted();
    expect(checked).toEqual(["codex"]);
    expect(harnessUsers).toEqual([]);
    expect(exec.lines().filter((l) => l.startsWith("git clone"))).toEqual([]);
    const st = await call("GET", "/v1/status");
    expect(st.body).toMatchObject({ phase: "failed", error: "harness codex is not installed in this image; rebuild with harness.install including codex" });
    expect((await call("POST", "/v1/prompt", { prompt: "hi" })).status).toBe(409);
  });

  it("boots normally when the payload's harness CLI is installed", async () => {
    const { call, runtime } = await start({ harnessInstalled: async () => true });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    expect((await call("GET", "/v1/status")).body).toMatchObject({ phase: "ready" });
  });

  it("queues prompts, lists turns and returns a turn", async () => {
    const { call, runtime } = await start();
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const p = await call("POST", "/v1/prompt", { prompt: "do it", cwd: "backend" });
    expect(p).toMatchObject({ status: 202, body: { status: "queued" } });
    expect((await call("POST", "/v1/prompt", { prompt: "x", cwd: "nope" })).status).toBe(400);
    expect((await call("POST", "/v1/prompt", { prompt: "" })).status).toBe(400);
    await vi.waitFor(async () => expect((await call("GET", `/v1/turns/${p.body.turnId}`)).body.status).toBe("done"));
    const list = await call("GET", "/v1/turns");
    expect(list.body.turns[0]).toMatchObject({ id: p.body.turnId, eventCount: 3 });
    expect(list.body.turns[0].events).toBeUndefined();
    expect((await call("GET", "/v1/turns/missing")).status).toBe(404);
  });

  it("streams SSE: replays past events then live events until terminal", async () => {
    const harness = new FakeHarness();
    const g = gate();
    harness.scripts.push(g.script);
    const { call, base, runtime } = await start({ harness });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const { body } = await call("POST", "/v1/prompt", { prompt: "slow" });
    await vi.waitFor(() => expect(runtime.turn(body.turnId)?.events).toHaveLength(1));
    const res = await fetch(`${base}/v1/turns/${body.turnId}/events`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    const first = await reader.read();
    text += new TextDecoder().decode(first.value);
    expect(text).toContain(`id: 0\ndata: {"type":"text","text":"working"}`);
    g.release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain(`id: 1\ndata: {"type":"done","exitCode":0}`);
    expect(text).toMatch(/event: end\ndata: \{"turnId":"[^"]+","status":"done"/);

    // completed turn: full replay, honouring Last-Event-ID
    const again = await (await fetch(`${base}/v1/turns/${body.turnId}/events`, { headers: { "last-event-id": "0" } })).text();
    expect(again).not.toContain("id: 0\n");
    expect(again).toContain("id: 1\n");
    expect(again).toContain("event: end");
  });

  it("aborts a running turn", async () => {
    const harness = new FakeHarness();
    harness.scripts.push(gate().script);
    const { call, runtime } = await start({ harness });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const { body } = await call("POST", "/v1/prompt", { prompt: "slow" });
    await vi.waitFor(() => expect(runtime.turn(body.turnId)?.status).toBe("running"));
    expect((await call("POST", `/v1/turns/${body.turnId}/abort`)).status).toBe(200);
    await vi.waitFor(() => expect(runtime.turn(body.turnId)?.status).toBe("aborted"));
  });

  it("takes an abort reason from the fixed set, and refuses any other body while the turn keeps running", async () => {
    const harness = new FakeHarness();
    harness.scripts.push(gate().script, gate().script);
    const { call, runtime } = await start({ harness });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const prompt = async () => (await call("POST", "/v1/prompt", { prompt: "slow" })).body.turnId;
    const [first, second] = [await prompt(), await prompt()];
    await vi.waitFor(() => expect(runtime.turn(first)?.status).toBe("running"));
    for (const body of [{ reason: "because" }, { reason: "unspecified" }, { reason: "" }, { reason: null }, { reason: ["superseded"] }, null, [], "superseded"]) {
      const refused = await call("POST", `/v1/turns/${first}/abort`, body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body.error).toBe("reason must be one of caller_cancel, superseded, client_timeout, operator_stop, other");
    }
    expect(runtime.turn(first)?.status).toBe("running");
    expect(await call("POST", `/v1/turns/${first}/abort`, { reason: "superseded" })).toEqual({ status: 200, body: { turnId: first, status: "running" } });
    await vi.waitFor(() => expect(runtime.turn(second)?.status).toBe("running"));
    // An older client sends no body.
    expect((await call("POST", `/v1/turns/${second}/abort`)).status).toBe(200);
    await vi.waitFor(() => expect(runtime.turn(second)?.status).toBe("aborted"));
    expect((await call("POST", `/v1/turns/${second}/abort`, {})).status).toBe(200); // The reason is optional in a body too.
    expect((await call("GET", "/v1/turns")).body.turns).toMatchObject([
      { id: first, status: "aborted", abortReason: "superseded", abortPhase: "running" },
      { id: second, status: "aborted", abortReason: "unspecified", abortPhase: "running" },
    ]);
  });

  it("persists on suspend/terminate hooks and POST /v1/persist without failing the hook", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "push" ? { code: 1, stderr: "denied" } : c.args[0] === "status" ? { stdout: " M a\n" } : healthyGit(c)));
    const { call, runtime } = await start({ exec });
    expect((await call("POST", "/v1/persist")).status).toBe(409);
    expect((await call("POST", `${HOOK_PREFIX}/suspend`)).status).toBe(200);
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    const s = await call("POST", `${HOOK_PREFIX}/suspend`);
    expect(s).toMatchObject({ status: 200, body: { persisted: false } });
    expect((await call("POST", `${HOOK_PREFIX}/terminate`)).status).toBe(200);
    expect((await call("POST", "/v1/persist")).status).toBe(502);
    expect((await call("GET", "/v1/status")).body.lastPersist).toMatchObject({ ok: false, branches: [], error: expect.stringContaining("denied") });
  });

  it("rejects non-POST hook calls", async () => {
    const { call } = await start();
    expect((await call("GET", `${HOOK_PREFIX}/ready`)).status).toBe(405);
  });

  it("re-runs the start hook on resume and always returns 200", async () => {
    const { call, runtime, exec } = await start();
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    expect((await call("POST", `${HOOK_PREFIX}/resume`)).status).toBe(200);
    expect(exec.lines().filter((l) => l.startsWith("bash"))).toHaveLength(0); // no start.sh in the fake fs
  });

  it("enforces RUNTIME_API_TOKEN when configured", async () => {
    const { call } = await start({ apiToken: "local-secret" });
    expect((await call("GET", "/v1/status")).status).toBe(401);
    expect((await call("GET", "/v1/status", undefined, { authorization: "Bearer wrong-secret" })).status).toBe(401);
    expect((await call("GET", "/v1/status", undefined, { authorization: "Bearer local-secret" })).status).toBe(200);
  });

  it("limits body size and returns JSON errors", async () => {
    const { call } = await start();
    const big = await call("POST", "/run", { blob: "x".repeat(1024 * 1024 + 10) });
    expect(big.status).toBe(413);
    expect((await call("GET", "/v2/status")).body).toEqual({ error: "not found" });
  });

  describe("devbox stream (U6, KTD7)", () => {
    const shape = (fs: SseFrame[]) => fs.map((f) => (f.event === "message" ? `${f.id} ${f.data.type} ${f.data.turnId.slice(0, 1)}${f.data.type === "turn.event" ? ` #${f.data.index} ${f.data.event.type}` : f.data.type === "turn.end" ? ` ${f.data.status}` : ""}` : f.event));

    async function twoTurns(opts: StartOptions = {}) {
      let n = 0;
      const ids = ["a-turn", "b-turn"];
      const s = await start(opts);
      await s.call("POST", "/run", payload());
      await s.runtime.whenBooted();
      for (const _ of ids) {
        const { body } = await s.call("POST", "/v1/prompt", { prompt: `p${n++}` });
        await vi.waitFor(() => expect(s.runtime.turn(body.turnId)?.status).toBe("done"));
      }
      return { ...s, turnIds: s.runtime.turns().map((t) => t.id) };
    }

    it("advertises the stream capability", async () => {
      const { call } = await start();
      expect((await call("GET", "/v1/status")).body.runtime.capabilities).toContain("stream");
    });

    it("streams every turn of the devbox with sequence ids and server timestamps, resuming after Last-Event-ID", async () => {
      const { base, turnIds } = await twoTurns();
      const all = await readStream(base, { "last-event-id": "0" });
      const [a, b] = turnIds.map((id) => id.slice(0, 1));
      expect(shape(all)).toEqual([
        `1 turn.start ${a}`, `2 turn.event ${a} #0 session`, `3 turn.event ${a} #1 text`, `4 turn.event ${a} #2 done`, `5 turn.end ${a} done`,
        `6 turn.start ${b}`, `7 turn.event ${b} #0 session`, `8 turn.event ${b} #1 text`, `9 turn.event ${b} #2 done`, `10 turn.end ${b} done`,
        "idle",
      ]);
      for (const f of all.slice(0, -1)) {
        expect(f.data.seq).toBe(f.id);
        expect(new Date(f.data.at).toISOString()).toBe(f.data.at);
      }
      expect(all[1]!.data).toMatchObject({ turnId: turnIds[0], index: 0, event: { type: "session" } });
      expect(shape(await readStream(base, { "last-event-id": "7" })).slice(0, 2)).toEqual([`8 turn.event ${b} #1 text`, `9 turn.event ${b} #2 done`]);
      // Without Last-Event-ID only turns still in flight replay: here none, so just idle, with the seq to resume after.
      expect(await readStream(base)).toEqual([{ event: "idle", data: { seq: 10 } }]);
    });

    it("delivers a running turn from its start, then live frames, then idle when the queue drains", async () => {
      const harness = new FakeHarness();
      const g = gate();
      harness.scripts.push(g.script);
      const { call, base, runtime } = await start({ harness });
      await call("POST", "/run", payload());
      await runtime.whenBooted();
      const { body } = await call("POST", "/v1/prompt", { prompt: "slow" });
      await vi.waitFor(() => expect(runtime.turn(body.turnId)?.events).toHaveLength(1));
      // Released only once the replay arrived, so the rest is live.
      const frames = await readStream(base, {}, (fs) => {
        if (fs.length === 2) g.release();
        return fs.at(-1)!.event === "idle";
      });
      const t = body.turnId.slice(0, 1);
      expect(shape(frames)).toEqual([`1 turn.start ${t}`, `2 turn.event ${t} #0 text`, `3 turn.event ${t} #1 done`, `4 turn.end ${t} done`, "idle"]);
    });

    it("sends a gap naming the affected turns when the resume id was evicted by count, then replays what it holds", async () => {
      const { base, turnIds } = await twoTurns({ stream: { maxFrames: 4 } });
      const frames = await readStream(base, { "last-event-id": "2" });
      expect(frames[0]).toEqual({ event: "gap", data: { after: 2, oldest: 7, turnIds } });
      expect(frames.slice(1).map((f) => f.id ?? f.event)).toEqual([7, 8, 9, 10, "idle"]);
      // A resume id still inside the ring is no gap.
      expect((await readStream(base, { "last-event-id": "6" }))[0]!.id).toBe(7);
    });

    it("bounds the ring by bytes too", async () => {
      const { base, turnIds } = await twoTurns({ stream: { maxBytes: 600 } });
      const frames = await readStream(base, { "last-event-id": "0" });
      expect(frames[0]!.event).toBe("gap");
      expect(frames[0]!.data.turnIds).toEqual(turnIds);
      const kept = frames.slice(1, -1);
      expect(kept.length).toBeGreaterThan(0);
      expect(kept.length).toBeLessThan(10);
      expect(kept.reduce((n, f) => n + JSON.stringify(f.data).length, 0)).toBeLessThanOrEqual(600);
      expect(kept.at(-1)!.id).toBe(10);
    });
  });

  describe("lifecycle hook callers (KTD17)", () => {
    it("records the first /run caller and refuses other uids without changing state", async () => {
      const { call, runtime, caller } = await start();
      caller.uid = 777; // whatever uid Lambda's hook client has on this image
      expect((await call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
      await runtime.whenBooted();
      const checkpoint = vi.spyOn(runtime, "checkpoint");
      const onResume = vi.spyOn(runtime, "onResume");
      const startSpy = vi.spyOn(runtime, "start");

      caller.uid = 1001; // the agent, forging the exact hook headers
      for (const path of [`${HOOK_PREFIX}/suspend`, `${HOOK_PREFIX}/terminate`, `${HOOK_PREFIX}/resume`, "/suspend", "/terminate", "/resume"]) {
        expect((await call("POST", path)).status, path).toBe(403);
      }
      expect((await call("POST", `${HOOK_PREFIX}/run`, runHook(payload({ devboxId: "other" })))).status).toBe(403);
      expect((await call("POST", "/run", runHook())).status).toBe(403);
      caller.uid = HOOK_UID; // a different system uid than the one that sent /run
      expect((await call("POST", `${HOOK_PREFIX}/suspend`)).status).toBe(403);
      expect(checkpoint).not.toHaveBeenCalled();
      expect(onResume).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect((await call("GET", "/v1/status")).body.phase).toBe("ready");

      caller.uid = 777;
      expect((await call("POST", `${HOOK_PREFIX}/suspend`)).status).toBe(200);
      expect((await call("POST", `${HOOK_PREFIX}/terminate`)).status).toBe(200);
      expect(checkpoint).toHaveBeenCalledTimes(2);
      expect((await call("POST", `${HOOK_PREFIX}/resume`)).status).toBe(200);
      expect(onResume).toHaveBeenCalledOnce();
    });

    it("refuses hook routes reached through the public proxy, even from the hook uid", async () => {
      const { call, runtime, raw, base } = await start();
      const port = new URL(base).port;
      // Before boot: a proxied /run must not deliver a payload.
      expect((await call("POST", `${HOOK_PREFIX}/run`, runHook(), { "x-amzn-requestid": "req-1" })).status).toBe(403);
      expect(runtime.payload).toBeUndefined();
      expect(await raw(`${HOOK_PREFIX}/run`, { host: "abc.lambda-microvm.us-east-2.on.aws" })).toBe(403);
      expect((await call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
      await runtime.whenBooted();
      const checkpoint = vi.spyOn(runtime, "checkpoint");
      expect((await call("POST", `${HOOK_PREFIX}/suspend`, undefined, { "x-amzn-requestid": "req-2" })).status).toBe(403);
      expect((await call("POST", "/terminate", undefined, { "x-amzn-requestid": "req-3" })).status).toBe(403);
      expect(await raw(`${HOOK_PREFIX}/suspend`, { host: "abc.lambda-microvm.us-east-2.on.aws" })).toBe(403);
      expect(await raw(`${HOOK_PREFIX}/suspend`, { host: "localhost:1" })).toBe(403);
      expect(checkpoint).not.toHaveBeenCalled();
      expect(await raw(`${HOOK_PREFIX}/suspend`, { host: `localhost:${port}` })).toBe(200);
      expect(checkpoint).toHaveBeenCalledOnce();
    });

    it("degrades to the proxy check when the first /run caller's uid was unknown, warning once", async () => {
      const warnings: string[] = [];
      const logger = { info: (msg: string) => void (msg.startsWith("warning:") && warnings.push(msg)), error: () => {} };
      const { call, runtime, caller, raw, base } = await start({ logger });
      caller.uid = undefined;
      expect((await call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
      await runtime.whenBooted();
      expect(runtime.status().phase).toBe("ready");
      const checkpoint = vi.spyOn(runtime, "checkpoint");
      // Fail-closed here would silently skip the suspend/terminate checkpoints and lose WIP.
      expect((await call("POST", `${HOOK_PREFIX}/suspend`)).status).toBe(200);
      caller.uid = 1001; // any uid now: the /run caller was never known
      expect((await call("POST", `${HOOK_PREFIX}/terminate`)).status).toBe(200);
      expect(checkpoint).toHaveBeenCalledTimes(2);
      // The proxy check still holds.
      expect((await call("POST", `${HOOK_PREFIX}/suspend`, undefined, { "x-amzn-requestid": "req-1" })).status).toBe(403);
      expect(await raw(`${HOOK_PREFIX}/suspend`, { host: "abc.lambda-microvm.us-east-2.on.aws" })).toBe(403);
      expect(await raw(`${HOOK_PREFIX}/suspend`, { host: `localhost:${new URL(base).port}` })).toBe(200);
      expect(checkpoint).toHaveBeenCalledTimes(3);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/uid/);
    });

    it("reports hookAuth on /v1/status: uid, degraded when the /run caller was unknown, bearer locally", async () => {
      const known = await start();
      expect((await known.call("GET", "/v1/status")).body.runtime.hookAuth).toBe("uid");
      expect((await known.call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
      await known.runtime.whenBooted();
      expect((await known.call("GET", "/v1/status")).body.runtime.hookAuth).toBe("uid");

      const unknown = await start();
      unknown.caller.uid = undefined;
      expect((await unknown.call("POST", `${HOOK_PREFIX}/run`, runHook())).status).toBe(200);
      await unknown.runtime.whenBooted();
      expect((await unknown.call("GET", "/v1/status")).body.runtime.hookAuth).toBe("degraded");

      const local = await start({ apiToken: "local-secret" });
      expect((await local.call("GET", "/v1/status", undefined, { authorization: "Bearer local-secret" })).body.runtime.hookAuth).toBe("bearer");
    });

    it("keeps bearer-authenticated hooks on the local provider without /proc", async () => {
      const { call, runtime, caller } = await start({ apiToken: "local-secret" });
      const auth = { authorization: "Bearer local-secret" };
      caller.uid = undefined;
      expect((await call("POST", "/run", payload(), auth)).status).toBe(200);
      await runtime.whenBooted();
      expect((await call("POST", "/suspend")).status).toBe(401);
      expect((await call("POST", "/suspend", undefined, auth)).status).toBe(200);
      expect((await call("POST", "/terminate", undefined, auth)).status).toBe(200);
    });
  });

  it("checkpoints after the queue stays idle", async () => {
    const pending: Array<() => void> = [];
    const timers: Timers = { setTimeout: (fn) => pending.push(fn), clearTimeout: () => {} };
    const exec = new FakeExec(healthyGit);
    const { call, runtime } = await start({ exec, timers, idlePersistMs: 1000 });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    await call("POST", "/v1/prompt", { prompt: "go" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0]!();
    await vi.waitFor(() => expect(runtime.status().lastPersist).toBeDefined());
  });

  it("reports on /v1/status whether work happened since the last good checkpoint (KTD16)", async () => {
    const pending: Array<() => void> = [];
    const timers: Timers = { setTimeout: (fn) => pending.push(fn), clearTimeout: () => {} };
    const { call, runtime } = await start({ exec: new FakeExec(healthyGit), timers, idlePersistMs: 1000 });
    await call("POST", "/run", payload());
    await runtime.whenBooted();
    expect((await call("GET", "/v1/status")).body.dirtySincePersist).toBe(false);
    await call("POST", "/v1/prompt", { prompt: "go" });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect((await call("GET", "/v1/status")).body.dirtySincePersist).toBe(true);
    pending[0]!();
    await vi.waitFor(() => expect(runtime.status().lastPersist?.ok).toBe(true));
    expect((await call("GET", "/v1/status")).body.dirtySincePersist).toBe(false);
  });
  describe("exec (U7, KTD6)", () => {
    const CONTROL = "e".repeat(64);
    const control = { "x-pylot-runtime-control": CONTROL };
    const AGENT = { uid: 1001, gid: 1001 };
    /** A root runtime with a separate agent uid: exec is available. */
    const separated = { user: AGENT, runtimeUid: 0 };

    async function booted(opts: StartOptions = {}) {
      const s = await start({ ...separated, ...opts });
      await s.call("POST", "/run", payload({ runtimeControlToken: CONTROL }));
      await s.runtime.whenBooted();
      return s;
    }

    /** The real spawner, minus the uid switch (tests do not run as root); records what it was asked. */
    function realSpawner(calls: Array<Parameters<ExecSpawner>[1] & { argv: string[] }> = []): ExecSpawner {
      return (argv, o) => {
        calls.push({ argv, ...o });
        return nodeExecSpawner(argv, { ...o, cwd: "/tmp", uid: undefined, gid: undefined });
      };
    }

    const settled = async (runtime: DevboxRuntime, id: string): Promise<Turn> => {
      await vi.waitFor(() => expect(["done", "failed", "aborted"]).toContain(runtime.turn(id)?.status), { timeout: 10_000 });
      return runtime.turn(id)!;
    };

    it("advertises exec only when the runtime's uid differs from the agent's", async () => {
      const caps = async (o: StartOptions) => (await (await start(o)).call("GET", "/v1/status")).body.runtime.capabilities;
      expect(await caps(separated)).toEqual([...RUNTIME_CAPABILITIES, "exec"]);
      expect(await caps({ user: AGENT, runtimeUid: 1001 })).toEqual([...RUNTIME_CAPABILITIES]);
      expect(await caps({ runtimeUid: 1001 })).toEqual([...RUNTIME_CAPABILITIES]); // not root: the agent runs as the runtime
    });

    it("refuses exec without the control header, and on a runtime sharing the agent's uid", async () => {
      const calls: unknown[] = [];
      const { call } = await booted({ execSpawner: realSpawner(calls as never) });
      const body = { argv: ["true"] };
      expect((await call("POST", "/v1/exec", body)).status).toBe(403);
      expect((await call("POST", "/v1/exec", body, { "x-pylot-runtime-control": "f".repeat(64) })).status).toBe(403);
      expect((await call("GET", "/v1/exec", undefined, control)).status).toBe(405);
      for (const bad of [{}, { argv: [] }, { argv: "ls" }, { argv: [1] }, { argv: ["true"], timeoutSeconds: 0 }, { argv: ["true"], timeoutSeconds: 3601 }, { argv: ["true"], timeoutSeconds: 1.5 }, { argv: ["true"], cwd: 3 }]) {
        expect((await call("POST", "/v1/exec", bad, control)).status, JSON.stringify(bad)).toBe(400);
      }
      expect((await call("POST", "/v1/exec", { argv: ["true"], cwd: "nope" }, control)).status).toBe(400);
      expect(calls).toHaveLength(0);
      expect((await call("POST", "/v1/exec", body, control)).status).toBe(202);

      const shared = await start({ user: AGENT, runtimeUid: 1001, execSpawner: realSpawner(calls as never) });
      await shared.call("POST", "/run", payload({ runtimeControlToken: CONTROL }));
      await shared.runtime.whenBooted();
      const refused = await shared.call("POST", "/v1/exec", body, control);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/rebuild the image/);
      expect(calls).toHaveLength(1);
    });

    it("runs as the agent user with the hook env and a sanitized PATH, never a credential", async () => {
      const calls: Array<Parameters<ExecSpawner>[1] & { argv: string[] }> = [];
      const broker = fakeBroker({ env: { APP_ENV: "visible", STRIPE_KEY: "sk-proxied-secret-value" } });
      const s = await start({ ...separated, broker, execSpawner: realSpawner(calls) });
      await s.call("POST", "/run", payload({ runtimeControlToken: CONTROL, env: { PATH: "./node_modules/.bin:/opt/tool/bin" }, secrets: { STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_BASE" } } } }));
      await s.runtime.whenBooted();
      const { body } = await s.call("POST", "/v1/exec", { argv: ["env"], cwd: "backend" }, control);
      const t = await settled(s.runtime, body.turnId);
      expect(t.status).toBe("done");
      expect(calls).toHaveLength(1);
      const c = calls[0]!;
      expect(c).toMatchObject({ argv: ["env"], cwd: "/workspace/backend", uid: 1001, gid: 1001 });
      expect(c.env).toMatchObject({ APP_ENV: "visible", HOME: "/home/dev", DEVBOX_PROXY_URL: PROXY_URL, STRIPE_BASE: `${PROXY_URL}/s/STRIPE_KEY` });
      // The image's PATH, not the recipe's: exec's PATH is fixed per image.
      expect(c.env.PATH).toBe("/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
      const seen = JSON.stringify(c.env) + JSON.stringify(t);
      for (const secret of ["sk-proxied-secret-value", TOKEN, LLM_TOKEN, CONTROL, "fake-claude-oauth"]) expect(seen).not.toContain(secret);
    });

    it("is a turn the turn routes resolve: listed, fetched and streamed over SSE", async () => {
      const { call, base, runtime } = await booted({ execSpawner: realSpawner() });
      const { status, body } = await call("POST", "/v1/exec", { argv: ["sh", "-c", "echo hi; exit 3"] }, control);
      expect(status).toBe(202);
      expect(body).toEqual({ turnId: expect.any(String), status: "running" });
      await settled(runtime, body.turnId);
      const sse = await (await fetch(`${base}/v1/turns/${body.turnId}/events`)).text();
      expect(sse).toContain(`"type":"tool_result","id":"${body.turnId}","name":"stdout","output":"hi\\n"`);
      expect(sse).toContain(`"type":"done","exitCode":3`);
      expect(sse).toMatch(/event: end\ndata: \{"turnId":"[^"]+","status":"done"/);
      expect((await call("GET", `/v1/turns/${body.turnId}`)).body).toMatchObject({ kind: "exec", status: "done", exec: { exitCode: 3, truncated: false } });
      expect((await call("GET", "/v1/turns")).body.turns).toEqual([expect.objectContaining({ id: body.turnId, kind: "exec" })]);
      // On the devbox stream too, keyed as an exec.
      const frames = await readStream(base, { "last-event-id": "0" });
      expect(frames.map((f) => f.data?.type ?? f.event)).toEqual(["turn.start", "turn.event", "turn.event", "turn.event", "turn.end", "idle"]);
      for (const f of frames.slice(0, -1)) expect(f.data).toMatchObject({ turnId: body.turnId, kind: "exec" });
    });

    it("runs alongside an agent turn without touching busy, the session id or turn telemetry", async () => {
      const harness = new FakeHarness();
      const g = gate();
      harness.scripts.push(g.script);
      const lines: string[] = [];
      const { call, runtime } = await booted({ harness, execSpawner: realSpawner(), turnTelemetry: () => ({ write: (l) => void lines.push(l) }) });
      const turn = (await call("POST", "/v1/prompt", { prompt: "slow" })).body.turnId;
      await vi.waitFor(() => expect(runtime.turn(turn)?.status).toBe("running"));
      const before = runtime.status().sessionId;
      const ex = (await call("POST", "/v1/exec", { argv: ["sh", "-c", "echo secret-output; true secret-arg"] }, control)).body.turnId;
      expect((await settled(runtime, ex)).status).toBe("done");
      expect(runtime.turn(turn)?.status).toBe("running");
      g.release();
      expect((await settled(runtime, turn)).status).toBe("done");
      expect(runtime.status().sessionId).toBe(before);
      expect(runtime.turn(ex)?.sessionId).toBeUndefined();
      expect(lines).toHaveLength(1); // the agent turn only
      expect(lines.join("")).not.toMatch(/secret|exec/);
    });

    it("does not hold off a manual persist, and is refused while one runs", async () => {
      let releasePush!: () => void;
      const pushed = new Promise<void>((r) => (releasePush = r));
      let pushing = false;
      const exec = new FakeExec(async (c) => {
        if (c.args[0] === "push") {
          pushing = true;
          await pushed;
        }
        return c.args[0] === "status" ? { stdout: " M a\n" } : healthyGit(c);
      });
      const { call, runtime } = await booted({ exec, execSpawner: realSpawner() });
      const long = (await call("POST", "/v1/exec", { argv: ["sleep", "30"] }, control)).body.turnId;
      expect(runtime.status().busy).toBe(false);
      const persist = call("POST", "/v1/persist");
      await vi.waitFor(() => expect(pushing).toBe(true));
      const refused = await call("POST", "/v1/exec", { argv: ["true"] }, control);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/checkpoint/);
      releasePush();
      expect((await persist).status).toBe(200);
      expect(runtime.turn(long)?.status).toBe("running");
      expect((await call("POST", `/v1/turns/${long}/abort`, undefined, control)).status).toBe(200);
      expect((await settled(runtime, long)).status).toBe("aborted");
    });

    it("suspend ends running execs aborted within the grace; terminate kills them at once; both still checkpoint", async () => {
      const { call, runtime } = await booted({ execSpawner: realSpawner(), suspendExecGraceMs: 300 });
      const checkpoint = vi.spyOn(runtime, "checkpoint");
      const stubborn = ["sh", "-c", "trap '' TERM; sleep 30"];
      const a = (await call("POST", "/v1/exec", { argv: stubborn }, control)).body.turnId;
      let t0 = Date.now();
      expect((await call("POST", `${HOOK_PREFIX}/suspend`)).status).toBe(200);
      const took = Date.now() - t0;
      expect(took).toBeGreaterThanOrEqual(250);
      expect(took).toBeLessThan(2_000);
      expect(runtime.turn(a)).toMatchObject({ status: "aborted", error: expect.stringMatching(/suspend/) });
      expect(checkpoint).toHaveBeenCalledWith("suspend");

      const b = (await call("POST", "/v1/exec", { argv: stubborn }, control)).body.turnId; // allowed again after the hook
      t0 = Date.now();
      expect((await call("POST", `${HOOK_PREFIX}/terminate`)).status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(250);
      expect(runtime.turn(b)).toMatchObject({ status: "aborted", error: expect.stringMatching(/terminat/) });
      expect(checkpoint).toHaveBeenCalledWith("terminate");
    });

    it("a checkpoint taken mid-exec leaves the box dirty: the exec may still write files (KTD16)", async () => {
      const pending: Array<() => void> = [];
      const timers: Timers = { setTimeout: (fn) => pending.push(fn), clearTimeout: () => {} };
      const { call, runtime } = await booted({ execSpawner: realSpawner(), timers, idlePersistMs: 1000 });
      const ex = (await call("POST", "/v1/exec", { argv: ["sleep", "0.3"] }, control)).body.turnId;
      expect((await call("POST", "/v1/persist")).status).toBe(200);
      // Not clean while an exec runs, even right after a good checkpoint.
      expect((await call("GET", "/v1/status")).body.dirtySincePersist).toBe(true);
      const armed = pending.length;
      expect((await settled(runtime, ex)).status).toBe("done");
      expect((await call("GET", "/v1/status")).body.dirtySincePersist).toBe(true);
      // And the idle checkpoint is re-armed for what it wrote.
      expect(pending.length).toBe(armed + 1);
      pending.at(-1)!();
      await vi.waitFor(() => expect(runtime.status().dirtySincePersist).toBe(false));
    });

    it("bare /suspend from the agent's uid cannot kill an exec", async () => {
      const { call, runtime, caller } = await booted({ execSpawner: realSpawner() });
      const ex = (await call("POST", "/v1/exec", { argv: ["sleep", "30"] }, control)).body.turnId;
      caller.uid = 1001;
      expect((await call("POST", "/suspend")).status).toBe(403);
      expect((await call("POST", "/terminate")).status).toBe(403);
      expect((await call("POST", `/v1/turns/${ex}/abort`)).status).toBe(403);
      expect(runtime.turn(ex)?.status).toBe("running");
      expect((await call("POST", `/v1/turns/${ex}/abort`, undefined, control)).status).toBe(200);
      await settled(runtime, ex);
    });
  });
});
