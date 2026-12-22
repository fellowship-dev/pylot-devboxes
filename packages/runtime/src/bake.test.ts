import { describe, expect, it } from "vitest";
import { LIFECYCLE_HOOK_PREFIX, parseRecipe, type RecipeInput } from "@pylot-devboxes/core";
import { BAKE_MARKER, Baker, envSecretNames } from "./bake.js";
import { handleHook } from "./hooks.js";
import { DevboxRuntime } from "./runtime.js";
import { defaultSupervisorConfig } from "./supervisor.js";
import { silentLogger } from "./system.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, healthyGit, payload } from "./test-support/fakes.js";

const USER = { uid: 1000, gid: 1000 };

const recipe = (over: Partial<RecipeInput> = {}) =>
  parseRecipe({
    name: "web-app",
    repos: [{ repo: "acme/web" }, { repo: "acme/api", path: "backend" }],
    source: "bake",
    services: ["postgres", "redis"],
    bake: { script: ".devbox/bake.sh" },
    env: { APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}", APP_ID: "app-${DEVBOX_ID}" },
    secrets: ["API_KEY"],
    ...over,
  });

function withScript(fs = new FakeFs()) {
  fs.files.set("/workspace/web/.devbox/bake.sh", { data: new Uint8Array() });
  return fs;
}

function runtime(exec: FakeExec, fs: FakeFs) {
  return new DevboxRuntime({
    exec: exec.exec,
    fs,
    logger: silentLogger,
    harnessFactory: () => new FakeHarness(),
    brokerFactory: () => fakeBroker(),
    proxyFactory: () => new FakeProxy(),
    storeFactory: () => new MemoryStore(),
    config: { home: "/home/devbox", user: USER },
    idlePersistMs: 0,
  });
}

const ready = (rt: DevboxRuntime) => handleHook("ready", undefined, rt, { logger: silentLogger });

describe("bake", () => {
  it("starts services as root, then runs the bake script as the agent user with expanded env", async () => {
    const exec = new FakeExec(healthyGit);
    const fs = withScript();
    const baker = new Baker(recipe(), { exec: exec.exec, fs, logger: silentLogger, config: defaultSupervisorConfig({ home: "/home/devbox", user: USER }), hostSuffix: ".lambda-microvm.us-east-1.on.aws" });
    const status = await baker.run();
    expect(status).toMatchObject({ state: "baked", recipe: "web-app" });
    expect(status.steps.map((s) => s.step)).toEqual(["services", "script"]);
    const sh = exec.calls.filter((c) => c.command === "sh");
    expect(sh).toHaveLength(2);
    expect(sh.every((c) => c.options.uid === undefined)).toBe(true);
    const script = exec.calls.find((c) => c.command === "bash")!;
    expect(script.args).toEqual(["/workspace/web/.devbox/bake.sh"]);
    expect(script.options).toMatchObject({ cwd: "/workspace/web", uid: 1000, gid: 1000 });
    expect(script.options.env).toMatchObject({ APP_DEVELOPMENT_HOSTS: ".lambda-microvm.us-east-1.on.aws", APP_ID: "app-bake", HOME: "/home/devbox" });
    expect(script.options.env).not.toHaveProperty("API_KEY"); // bake.secrets is off
    expect(fs.files.has(`/var/lib/devbox/${BAKE_MARKER}`)).toBe(true);
  });

  it("runs an inline bake.run as the agent user, after the script", async () => {
    const exec = new FakeExec(healthyGit);
    const baker = new Baker(recipe({ bake: { script: ".devbox/bake.sh", run: "bin/app db:prepare db:seed" } }), {
      exec: exec.exec, fs: withScript(), logger: silentLogger, config: defaultSupervisorConfig({ home: "/home/devbox", user: USER }),
    });
    expect(await baker.run()).toMatchObject({ state: "baked" });
    const bash = exec.calls.filter((c) => c.command === "bash");
    expect(bash.map((c) => c.args)).toEqual([["/workspace/web/.devbox/bake.sh"], ["-ec", "bin/app db:prepare db:seed"]]);
    expect(bash[1]!.options).toMatchObject({ cwd: "/workspace/web", uid: 1000 });
  });

  it("gives the bake script the recipe's env secrets only with bake.secrets; proxied secrets never", async () => {
    const exec = new FakeExec(healthyGit);
    const asked: string[][] = [];
    const r = recipe({
      bake: { script: ".devbox/bake.sh", secrets: true },
      secrets: { API_KEY: "env", STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_BASE" } } },
    });
    const baker = new Baker(r, {
      exec: exec.exec,
      fs: withScript(),
      logger: silentLogger,
      config: defaultSupervisorConfig(),
      secrets: async (rr) => {
        asked.push(envSecretNames(rr));
        // Even if a source returns more, the script only gets env-visibility names.
        return { API_KEY: "fake-secret", STRIPE_KEY: "fake-stripe-must-not-leak" };
      },
    });
    const status = await baker.run();
    expect(status.steps.map((s) => s.step)).toEqual(["secrets", "services", "script"]);
    expect(asked).toEqual([["API_KEY"]]);
    const env = exec.calls.find((c) => c.command === "bash")!.options.env;
    expect(env).toMatchObject({ API_KEY: "fake-secret" });
    expect(JSON.stringify(env)).not.toContain("fake-stripe-must-not-leak");
  });

  it("fails with the step and reason; a missing script or recipe fails too", async () => {
    const exec = new FakeExec((c) => (c.command === "bash" ? { code: 1, stderr: "rake aborted" } : undefined));
    const failed = await new Baker(recipe(), { exec: exec.exec, fs: withScript(), logger: silentLogger, config: defaultSupervisorConfig() }).run();
    expect(failed).toMatchObject({ state: "failed", error: "script: bash /workspace/web/.devbox/bake.sh exited 1: rake aborted" });
    expect(failed.steps.at(-1)).toMatchObject({ step: "script", error: "bash /workspace/web/.devbox/bake.sh exited 1: rake aborted" });

    const missing = await new Baker(recipe(), { exec: new FakeExec().exec, fs: new FakeFs(), logger: silentLogger, config: defaultSupervisorConfig() }).run();
    expect(missing.error).toMatch(/^script: bake script \.devbox\/bake\.sh not found/);

    const bad = await new Baker(async () => parseRecipe({}), { exec: new FakeExec().exec, fs: new FakeFs(), logger: silentLogger, config: defaultSupervisorConfig() }).run();
    expect(bad.state).toBe("failed");
    expect(bad.error).toMatch(/^recipe: invalid recipe/);
  });

  it("a failed bake keeps the failing step, command, exit code and a redacted output tail, and logs the output (#7)", async () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const logger = { info: (msg: string, fields?: Record<string, unknown>) => void lines.push({ msg, fields }), error: (msg: string, fields?: Record<string, unknown>) => void lines.push({ msg, fields }) };
    const exec = new FakeExec((c) => (c.command === "bash" ? { code: 1, stdout: "added 812 packages\n", stderr: "npm ERR! seed failed: API_KEY=fake-secret-value\nrake aborted" } : undefined));
    const status = await new Baker(recipe({ bake: { script: ".devbox/bake.sh", secrets: true } }), {
      exec: exec.exec,
      fs: withScript(),
      logger,
      config: defaultSupervisorConfig(),
      secrets: async () => ({ API_KEY: "fake-secret-value" }),
    }).run();
    expect(status.failure).toEqual({ step: "script", command: "bash /workspace/web/.devbox/bake.sh", exitCode: 1, logTail: "added 812 packages\n[stderr]\nnpm ERR! seed failed: API_KEY=[redacted]\nrake aborted" });
    expect(status.outputTail).toContain("rake aborted");
    const output = lines.filter((l) => l.msg === "bake output");
    expect(output.map((l) => l.fields!.stream)).toEqual(["stdout", "stderr"]);
    expect(output[1]!.fields).toMatchObject({ command: "bash /workspace/web/.devbox/bake.sh", text: "npm ERR! seed failed: API_KEY=[redacted]\nrake aborted" });
    expect(lines.find((l) => l.msg === "bake failed")!.fields).toMatchObject({ failure: { step: "script", exitCode: 1 } });
    expect(JSON.stringify(lines)).not.toContain("fake-secret-value");
  });

  it("a successful bake records the script output: a tail in status and the output in the log (#7)", async () => {
    const lines: { msg: string; fields?: Record<string, unknown> }[] = [];
    const logger = { info: (msg: string, fields?: Record<string, unknown>) => void lines.push({ msg, fields }), error: () => {} };
    const exec = new FakeExec((c) => (c.command === "bash" ? { stdout: "seeded 42 rows\n" } : undefined));
    const status = await new Baker(recipe(), { exec: exec.exec, fs: withScript(), logger, config: defaultSupervisorConfig() }).run();
    expect(status).toMatchObject({ state: "baked", outputTail: "seeded 42 rows" });
    expect(status.failure).toBeUndefined();
    expect(lines.find((l) => l.msg === "bake output")!.fields).toMatchObject({ stream: "stdout", text: "seeded 42 rows\n" });
    expect(lines.find((l) => l.msg === "bake command finished")!.fields).toMatchObject({ exitCode: 0 });
  });

  it("/ready answers 503 while baking, then 200; status stays waiting with a bake field", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    const exec = new FakeExec(async (c) => {
      if (c.command === "bash") await released;
      return undefined;
    });
    const rt = runtime(exec, withScript());
    rt.bake(recipe());
    expect(await ready(rt)).toMatchObject({ status: 503, body: { ready: false, bake: { state: "baking" } } });
    expect(rt.status()).toMatchObject({ phase: "waiting", bake: { state: "baking" } });
    release();
    await rt.whenBaked();
    expect(await ready(rt)).toMatchObject({ status: 200, body: { ready: true, bake: { state: "baked" } } });
    expect(rt.status().phase).toBe("waiting");
    expect(() => rt.bake(recipe())).toThrow(/already started/);
  });

  it("/ready answers 500 with the error after a failed bake; status is failed", async () => {
    const exec = new FakeExec((c) => (c.command === "sh" && c.args[1]!.includes("pg_") ? { code: 1, stderr: "no postgres cluster found" } : undefined));
    const rt = runtime(exec, withScript());
    rt.bake(recipe());
    await rt.whenBaked();
    const res = await ready(rt);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ ready: false, error: expect.stringMatching(/^services: sh -c exited 1: no postgres cluster found/) });
    expect(res.body).toMatchObject({ bake: { failure: { step: "services", exitCode: 1, command: expect.stringMatching(/^service postgres: sh -c /), logTail: "no postgres cluster found" } } });
    expect(rt.status()).toMatchObject({ phase: "failed", error: expect.stringMatching(/^bake services:/) });
  });

  it("/ready is 200 at once without a bake", async () => {
    const rt = runtime(new FakeExec(), new FakeFs());
    expect(await ready(rt)).toEqual({ status: 200, body: { ready: true } });
    expect(LIFECYCLE_HOOK_PREFIX).toMatch(/runtime\/v1$/);
  });

  it("a baked devbox boots from the payload and reports reset warnings and the bake in status", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "merge" ? { code: 1 } : healthyGit(c)));
    const fs = withScript();
    for (const d of ["web", "backend"]) fs.files.set(`/workspace/${d}/.git/HEAD`, { data: new Uint8Array() });
    const rt = runtime(exec, fs);
    rt.bake(recipe({ services: [] }));
    await rt.whenBaked();
    rt.start(payload({ source: "bake" }));
    await rt.whenBooted();
    const st = rt.status();
    expect(st).toMatchObject({ phase: "ready", bake: { state: "baked" } });
    expect(st.warnings).toHaveLength(2);
    expect(st.phases.find((p) => p.phase === "clone")).toMatchObject({ warnings: st.warnings });
  });
});
