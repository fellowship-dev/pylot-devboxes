import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuildNotFoundError, createZip, DevboxNotFoundError, parseRecipe, TAGS, type CreateDevboxConfig } from "@pylot-devboxes/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalSandboxClient, LocalSandboxSpec, LocalSandboxSummary } from "./client.js";
import { classifyMicrosandboxError, createMicrosandboxProvider, createProvider, renderMicrosandboxDockerfile, type Exec, type MicrosandboxProviderOptions } from "./provider.js";

class FakeSandboxes implements LocalSandboxClient {
  catalog = "original-catalog";
  async storageIdentity() { return this.catalog; }
  boxes = new Map<string, LocalSandboxSummary & { spec: LocalSandboxSpec }>();
  images: { path: string; tag: string }[] = [];
  calls: string[] = [];
  async loadImage(path: string, tag: string) {
    this.calls.push(`load ${tag}`);
    this.images.push({ path, tag });
  }
  async create(spec: LocalSandboxSpec) {
    this.calls.push(`create ${spec.name}`);
    const s = { name: spec.name, id: `id-${spec.name.slice(-4)}`, status: "running", labels: spec.labels, createdAt: null, spec };
    this.boxes.set(spec.name, s);
    return s;
  }
  async get(name: string) {
    return this.boxes.get(name);
  }
  async list(labels: Record<string, string>) {
    return [...this.boxes.values()].filter((b) => Object.entries(labels).every(([k, v]) => b.labels?.[k] === v));
  }
  private need(name: string) {
    const b = this.boxes.get(name);
    if (!b) throw Object.assign(new Error(`sandbox ${name} not found`), { name: "SandboxNotFoundError" });
    return b;
  }
  async pause(name: string) {
    this.calls.push(`pause ${name}`);
    this.need(name).status = "paused";
  }
  async resume(name: string) {
    this.calls.push(`resume ${name}`);
    this.need(name).status = "running";
  }
  async destroy(name: string) {
    this.calls.push(`destroy ${name}`);
    this.need(name);
    this.boxes.delete(name);
  }
}

const recipe = parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], resources: { vcpu: 4, memoryMiB: 8192 } });
const NOW = new Date("2026-10-11T12:00:00.000Z");
const DEVBOX = "0b8f6c1e-3d1a-4c2b-9e7f-1a2b3c4d5e6f";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pylot-local-test-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(extra: Partial<MicrosandboxProviderOptions> = {}) {
  const client = new FakeSandboxes();
  const execCalls: { cmd: string; args: string[]; dockerfile?: string; main?: string }[] = [];
  const exec: Exec = async (cmd, args) => {
    const ctx = args[0] === "build" ? args[args.length - 1]! : undefined;
    execCalls.push({
      cmd,
      args,
      ...(ctx ? { dockerfile: await readFile(join(ctx, "Dockerfile"), "utf8"), main: await readFile(join(ctx, "runtime", "main.js"), "utf8") } : {}),
    });
    return { code: 0, stdout: "", stderr: "" };
  };
  let n = 0;
  let t = NOW.getTime();
  const p = createMicrosandboxProvider({
    client,
    exec,
    stateDir: dir,
    allocatePort: async () => 41000 + n,
    randomToken: () => "fake-token",
    uuid: () => `00000000-0000-4000-8000-00000000000${++n}`,
    now: () => new Date((t += 1000)),
    onWarning: () => undefined,
    ...extra,
  });
  return { p, client, execCalls };
}

function config(over: Partial<CreateDevboxConfig> = {}): CreateDevboxConfig {
  return {
    devboxId: DEVBOX,
    recipe,
    imageRef: "pylot-devboxes/web:abc",
    harness: "claude",
    resources: recipe.resources,
    maxLifetimeSeconds: 3600,
    idleSuspendSeconds: 900,
    bootPayload: '{"devboxId":"x"}',
    ...over,
  };
}

describe("capabilities", () => {
  it("is native-arch with resident suspend/resume and no provider-wide cap", () => {
    const { p } = setup();
    expect(p.capabilities).toEqual({ suspendResume: true, explicitStop: true, arch: "native" });
  });
});

describe("builds", () => {
  const spec = () => ({
    recipe,
    runtimeBundle: createZip([
      { path: "main.js", data: 'import "./dist/main.js";' },
      { path: "dist/main.js", data: "" },
    ]),
    repoShas: { "acme/web": "abc123" },
  });

  it("builds with the OCI builder, saves, loads into microsandbox and records history", async () => {
    const { p, client, execCalls } = setup({ builder: "podman" });
    const ref = await p.buildImage(spec());
    expect(ref).toMatchObject({ recipe: "web", status: "succeeded", imageRef: "pylot-devboxes/web:000000000000", repoShas: { "acme/web": "abc123" } });
    expect(execCalls.map((c) => [c.cmd, c.args[0]])).toEqual([
      ["podman", "build"],
      ["podman", "save"],
    ]);
    const [build, save] = execCalls;
    expect(build!.args.slice(1, 3)).toEqual(["-t", ref.imageRef]);
    expect(build!.args[4]).toMatch(/context\/Dockerfile$/);
    expect(build!.dockerfile).toBe(renderMicrosandboxDockerfile({ recipe }));
    expect(build!.main).toBe('import "./dist/main.js";');
    expect(save!.args.slice(1)).toEqual(["-o", expect.stringMatching(/image\.tar$/), ref.imageRef]);
    expect(client.images).toEqual([{ path: save!.args[2], tag: ref.imageRef }]);
    expect(await p.getBuild(ref.buildId)).toEqual(ref);
  });

  it("records a failed build with the builder's stderr instead of throwing", async () => {
    const exec: Exec = async () => ({ code: 1, stdout: "", stderr: "step 2: dnf not found" });
    const { p } = setup({ exec });
    const ref = await p.buildImage(spec());
    expect(ref.status).toBe("failed");
    expect(ref.error).toContain("dnf not found");
    expect((await p.listBuilds("web"))[0]).toEqual(ref);
  });

  it("lists history newest first and filters by recipe", async () => {
    const { p } = setup();
    const a = await p.buildImage(spec());
    const b = await p.buildImage({ ...spec(), recipe: parseRecipe({ name: "api", repos: [{ repo: "acme/api" }] }) });
    const c = await p.buildImage(spec());
    expect((await p.listBuilds()).map((x) => x.buildId)).toEqual([c.buildId, b.buildId, a.buildId]);
    expect((await p.listBuilds("web")).map((x) => x.buildId)).toEqual([c.buildId, a.buildId]);
    await expect(p.getBuild("nope")).rejects.toBeInstanceOf(BuildNotFoundError);
  });
});

describe("devboxes", () => {
  it("creates a microVM with port forward, boot payload and a random API token", async () => {
    const { p, client } = setup();
    const info = await p.create(config({ harnessAccess: "direct", tags: { team: "x" }, restoreFrom: "prev-id", model: "example-model" }));
    const box = client.boxes.get(`pylot-devbox-${DEVBOX}`)!;
    expect(box.spec).toEqual({
      name: `pylot-devbox-${DEVBOX}`,
      image: "pylot-devboxes/web:abc",
      cpus: 4,
      memoryMiB: 8192,
      maxLifetimeSeconds: 3600,
      env: { DEVBOX_ID: DEVBOX, DEVBOX_BOOT_PAYLOAD: '{"devboxId":"x"}', RUNTIME_API_TOKEN: "fake-token" },
      labels: { [TAGS.harnessAccess]: "direct", team: "x", [TAGS.managed]: "true", [TAGS.devboxId]: DEVBOX, [TAGS.recipe]: "web", [TAGS.harness]: "claude", [TAGS.model]: "example-model", [TAGS.restoreFrom]: "prev-id" },
      port: { bind: "127.0.0.1", host: 41000, guest: 8080 },
    });
    expect(info).toMatchObject({ devboxId: DEVBOX, harnessAccess: "direct", state: "ready", recipe: "web", harness: "claude", model: "example-model", restoreFrom: "prev-id" });
    expect(Date.parse(info.expiresAt!) - Date.parse(info.createdAt)).toBe(3600_000);
    expect((await p.get(DEVBOX))?.expiresAt).toBe(info.expiresAt);

    const stateFile = join(dir, "devboxes.json");
    expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(stateFile, "utf8"))[DEVBOX]).toMatchObject({ hostPort: 41000, token: "fake-token" });
  });

  it("rejects invalid lifetimes before allocating and warns only on requested idle suspension", async () => {
    const warnings: string[] = [];
    const { p, client } = setup({ onWarning: message => warnings.push(message) });
    for (const maxLifetimeSeconds of [0, Infinity, 1.5, recipe.maxLifetimeSeconds + 1]) {
      await expect(p.create(config({ maxLifetimeSeconds }))).rejects.toThrow(/lifetime/);
    }
    // A JS caller bypassing parseRecipe must supply a concrete recipe limit.
    const missingLimit = config();
    missingLimit.recipe = { ...recipe };
    Reflect.deleteProperty(missingLimit.recipe, "maxLifetimeSeconds");
    await expect(p.create(missingLimit)).rejects.toThrow(/lifetime/);
    expect(client.calls).toEqual([]);
    await p.create(config({ idleSuspendSeconds: 0 }));
    expect(warnings).toEqual([]);
    await p.create(config({ devboxId: "another" }));
    expect(warnings).toEqual([expect.stringContaining("cannot auto-suspend")]);
  });

  it("create is idempotent for a live devbox id", async () => {
    const { p, client } = setup();
    await p.create(config());
    await p.create(config());
    expect(client.calls.filter((c) => c.startsWith("create"))).toHaveLength(1);
  });

  it("endpoint returns loopback URL with bearer auth, auto-resuming a paused VM", async () => {
    const { p, client } = setup();
    await p.create(config());
    await p.suspend!(DEVBOX);
    expect((await p.get(DEVBOX))!.state).toBe("suspended");
    const ep = await p.endpoint(DEVBOX);
    expect(ep).toEqual({ baseUrl: "http://127.0.0.1:41000", headers: { Authorization: "Bearer fake-token" } });
    expect(client.calls).toContain(`resume pylot-devbox-${DEVBOX}`);
    expect((await p.get(DEVBOX))!.state).toBe("ready");
  });

  it("list merges local records with label-reconstructed sandboxes and hides gone ones", async () => {
    const { p, client } = setup();
    await p.create(config());
    // A managed sandbox whose state file entry was lost.
    await client.create({
      name: "pylot-devbox-orphan",
      image: "i",
      cpus: 1,
      memoryMiB: 512,
      env: {},
      labels: { [TAGS.managed]: "true", [TAGS.devboxId]: "orphan", [TAGS.recipe]: "api", [TAGS.harness]: "codex" },
      port: { bind: "127.0.0.1", host: 1, guest: 8080 },
    });
    // Unmanaged sandbox is ignored.
    await client.create({ name: "other", image: "i", cpus: 1, memoryMiB: 512, env: {}, labels: {}, port: { bind: "127.0.0.1", host: 2, guest: 1 } });
    const list = await p.list();
    expect(list.map((d) => [d.devboxId, d.recipe, d.harness, d.state])).toEqual([
      [DEVBOX, "web", "claude", "ready"],
      ["orphan", "api", "codex", "ready"],
    ]);
    expect(await p.get("orphan")).toMatchObject({ devboxId: "orphan", recipe: "api" });
    client.boxes.delete(`pylot-devbox-${DEVBOX}`);
    expect((await p.list()).map((d) => d.devboxId)).toEqual(["orphan"]);
    expect((await p.get(DEVBOX))!.state).toBe("failed");
  });

  it("keeps stopped handles visible to down and rejects endpoint access until cleanup", async () => {
    const { p, client } = setup();
    await p.create(config());
    client.boxes.get(`pylot-devbox-${DEVBOX}`)!.status = "stopped";
    expect(await p.get(DEVBOX)).toMatchObject({ state: "terminating", stateReason: expect.stringContaining("down") });
    expect((await p.list())[0]?.state).toBe("terminating");
    await expect(p.endpoint(DEVBOX)).rejects.toBeInstanceOf(DevboxNotFoundError);
    await p.terminate(DEVBOX);
    expect(client.boxes.size).toBe(0);
    expect((await p.get(DEVBOX))?.state).toBe("terminated");
  });

  it("terminate is idempotent and keeps the record marked terminated", async () => {
    const { p, client } = setup();
    await p.create(config());
    await p.terminate(DEVBOX);
    await p.terminate(DEVBOX);
    await p.terminate("never-existed");
    expect(client.boxes.size).toBe(0);
    expect(await p.get(DEVBOX)).toMatchObject({ devboxId: DEVBOX, state: "terminated" });
    expect(await p.list()).toEqual([]);
    const rec = JSON.parse(await readFile(join(dir, "devboxes.json"), "utf8"))[DEVBOX];
    expect(rec).toMatchObject({ imageRef: "pylot-devboxes/web:abc", terminatedAt: expect.any(String) });
    expect(Object.hasOwn(rec, "token")).toBe(false);
    await expect(p.endpoint(DEVBOX)).rejects.toBeInstanceOf(DevboxNotFoundError);
    await expect(p.suspend!(DEVBOX)).rejects.toBeInstanceOf(DevboxNotFoundError);
    // The id can be reused after termination.
    await p.create(config());
    expect((await p.get(DEVBOX))!.state).toBe("ready");
  });

  it("migrates legacy terminated entries while preserving stopped guest recovery", async () => {
    const { p, client } = setup();
    await p.create(config());
    const file = join(dir, "devboxes.json");
    const records = JSON.parse(await readFile(file, "utf8"));
    records.legacy = { ...records[DEVBOX], devboxId: "legacy", sandboxName: "legacy",
      token: "synthetic-legacy-marker", terminatedAt: NOW.toISOString() };
    await writeFile(file, JSON.stringify(records));
    client.boxes.values().next().value!.status = "stopped";

    await p.list();
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(Object.hasOwn(after.legacy, "token")).toBe(false);
    expect(after.legacy.terminatedAt === NOW.toISOString()).toBe(true);
    expect(after[DEVBOX].token === "fake-token").toBe(true);
  });

  it("keeps recovery after failed destroy and scrubs on retry after guest is gone", async () => {
    const { p, client } = setup();
    await p.create(config());
    const file = join(dir, "devboxes.json");
    const destroy = client.destroy.bind(client);
    client.destroy = async () => { throw new Error("fixture destroy failed"); };
    await expect(p.terminate(DEVBOX)).rejects.toThrow("fixture destroy failed");
    expect((await p.endpoint(DEVBOX)).headers.Authorization === "Bearer fake-token").toBe(true);
    expect((await readFile(file, "utf8")).includes("fake-token")).toBe(true);

    // The substrate may have completed teardown after the failed response.
    client.boxes.clear();
    client.destroy = destroy;
    await p.terminate(DEVBOX);
    await p.terminate(DEVBOX);
    expect((await readFile(file, "utf8")).includes("fake-token")).toBe(false);
    expect((await p.get(DEVBOX))?.state).toBe("terminated");
  });

  it("removes a temporary bearer file when catalog installation fails", async () => {
    const { p, client } = setup();
    const create = client.create.bind(client);
    client.create = async (spec) => {
      const result = await create(spec);
      await mkdir(join(dir, "devboxes.json"));
      return result;
    };
    await expect(p.create(config())).rejects.toThrow();
    expect(client.boxes.size).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["devboxes.json"]);
  });

  it("preserves recovery when another catalog cannot see the live guest", async () => {
    const { p, client } = setup();
    await p.create(config());
    const live = client.boxes;
    client.boxes = new Map();
    client.catalog = "different-catalog";
    await p.get(DEVBOX);
    await p.list();
    await expect(p.terminate(DEVBOX)).rejects.toThrow("original MSB_HOME");
    const state = join(dir, "devboxes.json");
    expect((await readFile(state, "utf8")).includes("fake-token")).toBe(true);

    client.boxes = live;
    client.catalog = "original-catalog";
    expect((await p.endpoint(DEVBOX)).headers.Authorization === "Bearer fake-token").toBe(true);
    await p.terminate(DEVBOX);
    expect((await readFile(state, "utf8")).includes("fake-token")).toBe(false);
  });

  it("serializes migration with an independent catalog writer", async () => {
    const state = join(dir, "devboxes.json");
    const lock = join(dir, "devboxes.json.lock");
    await mkdir(lock);
    const legacy = { devboxId: "legacy", sandboxName: "legacy", terminatedAt: NOW.toISOString(), token: "fake-retired-marker" };
    await writeFile(state, JSON.stringify({ legacy }));
    const mod = new URL("../dist/provider.js", import.meta.url).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { createMicrosandboxProvider } from ${JSON.stringify(mod)};
      process.send("ready");
      await createMicrosandboxProvider({ stateDir: process.argv[1], client: { list: async () => [] } }).list();
      process.disconnect();
    `, dir], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exited = once(child, "exit");
    try {
      await Promise.race([once(child, "message"), exited.then(() => { throw new Error("migration process exited before startup"); })]);
      await delay(150);
      expect((await readFile(state, "utf8")).includes("fake-retired-marker")).toBe(true);
      await writeFile(state, JSON.stringify({ legacy, active: { token: "fake-active-marker" } }));
    } finally {
      await rmdir(lock);
      await exited;
    }
    const after = JSON.parse(await readFile(state, "utf8"));
    expect(Object.hasOwn(after.legacy, "token")).toBe(false);
    expect(after.active.token === "fake-active-marker").toBe(true);
  });

  it("preserves recovery when down fails to resolve an image", async () => {
    const { p, client } = setup();
    await p.create(config());
    const destroy = client.destroy.bind(client);
    client.destroy = async () => { throw Object.assign(new Error("fixture image lookup failed"), { name: "ImageNotFoundError" }); };
    await expect(p.terminate(DEVBOX)).rejects.toThrow("fixture image lookup failed");
    expect((await p.endpoint(DEVBOX)).headers.Authorization === "Bearer fake-token").toBe(true);
    client.destroy = destroy;
    await p.terminate(DEVBOX);
    const state = await readFile(join(dir, "devboxes.json"), "utf8");
    expect(state.includes("fake-token")).toBe(false);
  });

  it("has no host suffix", () => {
    expect(setup().p.hostSuffix!()).toBeUndefined();
  });

  it("suspend/resume of unknown devboxes raise DevboxNotFoundError", async () => {
    const { p } = setup();
    await expect(p.suspend!("ghost")).rejects.toBeInstanceOf(DevboxNotFoundError);
    await expect(p.resume!("ghost")).rejects.toBeInstanceOf(DevboxNotFoundError);
  });

  it("maps every microsandbox status", async () => {
    const { LOCAL_SANDBOX_STATUSES } = await import("./client.js");
    const { SANDBOX_STATUS_MAP } = await import("./provider.js");
    for (const s of LOCAL_SANDBOX_STATUSES) expect(SANDBOX_STATUS_MAP[s]).toBeDefined();
  });
});

describe("errors and zip safety", () => {
  it("classifies microsandbox errors", () => {
    expect(classifyMicrosandboxError({ name: "DatabaseError" })).toBe("transient");
    expect(classifyMicrosandboxError({ name: "RuntimeNotInstalledError" })).toBe("permanent");
    expect(classifyMicrosandboxError(Object.assign(new Error("x"), { code: "EADDRINUSE" }))).toBe("transient");
  });

  it("fails the build for bundles that escape the context or lack main.js", async () => {
    const { p, execCalls } = setup();
    const evil = await p.buildImage({ recipe, runtimeBundle: createZip([{ path: "../evil", data: "x" }]), repoShas: {} });
    expect(evil).toMatchObject({ status: "failed", error: expect.stringContaining("escapes") });
    const empty = await p.buildImage({ recipe, runtimeBundle: createZip([{ path: "dist/x.js", data: "" }]), repoShas: {} });
    expect(empty).toMatchObject({ status: "failed", error: expect.stringContaining("main.js") });
    expect(execCalls).toHaveLength(0);
  });

  it("renders the recipe base image and steps, never the setup hook", () => {
    const df = renderMicrosandboxDockerfile({ recipe: { ...recipe, image: { base: "example.com/base:1", steps: ["RUN echo hi"] } } });
    expect(df).toContain("FROM example.com/base:1\nRUN echo hi\nUSER root\n");
    expect(df).toContain("COPY --from=node:22-bookworm-slim /usr/local/bin/node /opt/devbox/bin/node");
    expect(df).toContain('CMD ["/opt/devbox/bin/node", "/opt/devbox/runtime/main.js"]');
    expect(df).not.toContain(recipe.hooks.setup);
    expect(df).not.toContain("--platform");
  });

  it("uses a recipe Dockerfile verbatim and copies bake sources into the context", async () => {
    const custom = parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], source: "bake", image: { dockerfile: "Dockerfile.devbox" } });
    expect(() => renderMicrosandboxDockerfile({ recipe: custom })).toThrow(/not provided/);
    const df = renderMicrosandboxDockerfile({ recipe: custom, dockerfile: "FROM debian:bookworm-slim\n" });
    expect(df).toContain("FROM debian:bookworm-slim\nUSER root");
    expect(df).toContain("COPY --chown=devbox:devbox sources/web/ /workspace/web/");

    const seen: string[] = [];
    const { p } = setup({
      exec: async (_cmd, args) => {
        if (args[0] === "build") {
          const ctx = args[args.length - 1]!;
          seen.push(await readFile(join(ctx, "sources", "web", "README.md"), "utf8"));
          seen.push(JSON.parse(await readFile(join(ctx, "devbox", "recipe.json"), "utf8")).source);
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const ref = await p.buildImage({
      recipe: custom,
      dockerfile: "FROM debian:bookworm-slim\n",
      runtimeBundle: createZip([{ path: "main.js", data: "" }]),
      sources: { web: createZip([{ path: "README.md", data: "hi" }]) },
      repoShas: {},
    });
    expect(ref.status).toBe("succeeded");
    expect(seen).toEqual(["hi", "bake"]);
    const missing = await p.buildImage({ recipe: custom, dockerfile: "FROM x\n", runtimeBundle: createZip([{ path: "main.js", data: "" }]), repoShas: {} });
    expect(missing).toMatchObject({ status: "failed", error: expect.stringContaining('"web"') });
  });

  it("exports createProvider", () => {
    expect(createProvider).toBe(createMicrosandboxProvider);
  });
});
