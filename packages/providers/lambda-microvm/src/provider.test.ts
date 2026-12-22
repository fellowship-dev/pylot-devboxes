import {
  ConflictException,
  InternalServerException,
  ResourceNotFoundException,
  ServiceQuotaExceededException,
  ThrottlingException,
  ValidationException,
} from "@aws-sdk/client-lambda-microvms";
import { BuildNotFoundError, createZip, DevboxNotFoundError, DevboxProviderError, parseRecipe, readZip, TAGS, type CreateDevboxConfig } from "@pylot-devboxes/core";
import { describe, expect, it, vi } from "vitest";
import { classifyError } from "./errors.js";
import { baselineMiBFor, decodeBuildMeta, encodeBuildMeta, mapMicrovmState, MICROVM_STATE_MAP, snapMemoryMiB } from "./mapping.js";
import { BAKE_READY_TIMEOUT_SECONDS, LIST_ATTEMPTS, createLambdaMicrovmProvider, createProvider, imageNameFromArn, parseImageRef, UNMANAGED_TAG, type CommandSender } from "./provider.js";

const ROLE = "arn:aws:iam::000000000000:role/DevboxExec";
const BUILD_ROLE = "arn:aws:iam::000000000000:role/DevboxBuild";
const ARTIFACT = "0f8fad5b-d9cb-469f-a165-70867728950e";
const IMAGE_ARN = "arn:aws:lambda:us-east-1:000000000000:microvm-image:pylot-devboxes-web";
const NOW = new Date("2026-10-11T12:00:00.000Z");
const meta = { $metadata: {} };

type Handler = (input: any, options?: { abortSignal?: AbortSignal }) => unknown;
interface Call {
  name: string;
  input: any;
}

function fakeClient(handlers: Record<string, Handler>): CommandSender & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async send(cmd: { constructor: { name: string }; input: unknown }, options?: { abortSignal?: AbortSignal }) {
      const name = cmd.constructor.name.replace(/Command$/, "");
      calls.push({ name, input: cmd.input });
      const h = handlers[name];
      if (!h) throw new Error(`unexpected command ${name}`);
      return h(cmd.input, options);
    },
  };
}

const recipe = parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], resources: { memoryMiB: 3000 } });

function provider(client: CommandSender, s3: CommandSender = fakeClient({}), extra: Record<string, unknown> = {}) {
  const warnings: string[] = [];
  let n = 0;
  const p = createLambdaMicrovmProvider({
    client,
    s3,
    bucket: "devbox-artifacts",
    executionRoleArn: ROLE,
    buildRoleArn: BUILD_ROLE,
    region: "us-east-1",
    now: () => NOW,
    uuid: () => `uuid-${++n}`,
    onWarning: (m) => warnings.push(m),
    ...extra,
  });
  return { p, warnings };
}

function config(over: Partial<CreateDevboxConfig> = {}): CreateDevboxConfig {
  return {
    devboxId: "0b8f6c1e-3d1a-4c2b-9e7f-1a2b3c4d5e6f",
    recipe,
    imageRef: `${IMAGE_ARN}@3`,
    harness: "codex",
    resources: recipe.resources,
    maxLifetimeSeconds: 8 * 3600,
    idleSuspendSeconds: 900,
    bootPayload: JSON.stringify({ devboxId: "x" }),
    tags: { team: "platform" },
    ...over,
  };
}


describe("capabilities", () => {
  it("declares arm64, 8h cap, suspend/resume", () => {
    const { p } = provider(fakeClient({}));
    expect(p.capabilities).toEqual({ suspendResume: true, explicitStop: true, maxLifetimeSeconds: 28800, arch: "arm64" });
    expect(p.suspend).toBeTypeOf("function");
    expect(p.resume).toBeTypeOf("function");
  });
});

describe("buildImage", () => {
  const spec = () => ({
    recipe,
    runtimeBundle: createZip([
      { path: "main.js", data: 'import "./dist/main.js";' },
      { path: "node_modules/@pylot-devboxes/core/package.json", data: "{}" },
    ]),
    repoShas: { "acme/web": "a".repeat(40) },
  });

  it("uploads the rendered Dockerfile plus the runtime bundle and creates a new image", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web-old", imageArn: "other" }] }),
      CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", state: "CREATING", createdAt: NOW }),
    });
    const { p } = provider(client, s3);
    const ref = await p.buildImage(spec());

    expect(s3.calls).toHaveLength(1);
    const put = s3.calls[0]!.input;
    expect(put).toMatchObject({ Bucket: "devbox-artifacts", Key: "builds/web/uuid-1.zip", ContentType: "application/zip" });
    const files = readZip(put.Body);
    expect(files.map((f) => f.path)).toEqual(["Dockerfile", "runtime/main.js", "runtime/node_modules/@pylot-devboxes/core/package.json", "devbox/recipe.json"]);
    const dockerfile = new TextDecoder().decode(files[0]!.data);
    expect(dockerfile).toContain("FROM --platform=linux/arm64 public.ecr.aws/lambda/microvms:al2023-minimal");
    expect(dockerfile).toContain('CMD ["/opt/devbox/bin/tini", "-s", "--", "/opt/devbox/bin/node", "/opt/devbox/runtime/main.js"]');

    expect(client.calls.map((c) => c.name)).toEqual(["ListMicrovmImages", "CreateMicrovmImage"]);
    expect(client.calls[0]!.input).toEqual({ nameFilter: "pylot-devboxes-web" });
    expect(client.calls[1]!.input).toEqual({
      name: "pylot-devboxes-web",
      baseImageArn: "arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1",
      buildRoleArn: BUILD_ROLE,
      // A clone build holds no recipe secret: recorded explicitly as none.
      description: encodeBuildMeta({ recipe: "web", repoShas: { "acme/web": "a".repeat(40) }, harnesses: ["claude"], secrets: { kind: "none" } }),
      codeArtifact: { uri: "s3://devbox-artifacts/builds/web/uuid-1.zip" },
      cpuConfigurations: [{ architecture: "ARM_64" }],
      resources: [{ minimumMemoryInMiB: 4096 }],
      hooks: {
        port: 8080,
        microvmHooks: { run: "ENABLED", runTimeoutInSeconds: 60, resume: "ENABLED", resumeTimeoutInSeconds: 60, suspend: "ENABLED", suspendTimeoutInSeconds: 60, terminate: "ENABLED", terminateTimeoutInSeconds: 60 },
        microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: 900, validate: "ENABLED", validateTimeoutInSeconds: 300 },
      },
      clientToken: "uuid-1",
      tags: { [TAGS.managed]: "true", [TAGS.recipe]: "web" },
    });
    expect(ref).toEqual({
      buildId: "web@1",
      recipe: "web",
      imageRef: `${IMAGE_ARN}@1`,
      status: "pending",
      createdAt: NOW.toISOString(),
      repoShas: { "acme/web": "a".repeat(40) },
      harnesses: ["claude"],
      secrets: { kind: "none" },
    });
  });

  it("raises the baseline tier so diskGiB is honoured, and warns", async () => {
    const built = async (resources: Record<string, number>) => {
      const client = fakeClient({ ListMicrovmImages: () => ({ items: [] }), CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", createdAt: NOW }) });
      const { p, warnings } = provider(client, fakeClient({ PutObject: () => ({}) }));
      await p.buildImage({ ...spec(), recipe: parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], resources }) });
      return { memory: (client.calls[1]!.input as { resources: { minimumMemoryInMiB: number }[] }).resources[0]!.minimumMemoryInMiB, warnings };
    };
    // The default disk (8 GB) fits the 2 GiB tier: no bump, no warning.
    expect(await built({ memoryMiB: 2048 })).toEqual({ memory: 2048, warnings: [] });
    expect(await built({ memoryMiB: 2048, diskGiB: 16 })).toEqual({ memory: 4096, warnings: [expect.stringContaining("diskGiB 16 raises the baseline to 4096 MiB")] });
    expect((await built({ memoryMiB: 2048, diskGiB: 8 })).memory).toBe(2048);
    expect((await built({ memoryMiB: 2048, diskGiB: 32 })).memory).toBe(8192);
    expect(await built({ memoryMiB: 8192, diskGiB: 16 })).toEqual({ memory: 8192, warnings: [] });
  });

  it("creates a new version of an existing image via UpdateMicrovmImage", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN, state: "CREATED" }] }),
      UpdateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "4", createdAt: new Date(0), updatedAt: NOW }),
    });
    const { p } = provider(client, s3);
    const ref = await p.buildImage(spec());
    const upd = client.calls[1]!;
    expect(upd.name).toBe("UpdateMicrovmImage");
    expect(upd.input.imageIdentifier).toBe(IMAGE_ARN);
    expect(upd.input).not.toHaveProperty("tags");
    expect(upd.input.baseImageArn).toBeDefined();
    expect(upd.input.buildRoleArn).toBe(BUILD_ROLE);
    expect(upd.input.hooks.microvmHooks).toMatchObject({ runTimeoutInSeconds: 60, resumeTimeoutInSeconds: 60, suspendTimeoutInSeconds: 60, terminateTimeoutInSeconds: 60 });
    expect(ref.buildId).toBe("web@4");
    expect(ref.createdAt).toBe(NOW.toISOString());
  });

  it("rejects a bundle without a root main.js, and a non-zip, before calling AWS", async () => {
    const s3 = fakeClient({});
    const { p } = provider(fakeClient({}), s3);
    await expect(p.buildImage({ ...spec(), runtimeBundle: createZip([{ path: "dist/main.js", data: "" }]) })).rejects.toMatchObject({
      kind: "permanent",
      message: expect.stringContaining("no main.js"),
    });
    await expect(p.buildImage({ ...spec(), runtimeBundle: new Uint8Array([1, 2]) })).rejects.toMatchObject({ kind: "permanent" });
    expect(s3.calls).toHaveLength(0);
  });

  it("prefixes image names with the configured namespace", async () => {
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [] }),
      CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", createdAt: NOW }),
    });
    const { p } = provider(client, fakeClient({ PutObject: () => ({}) }), { namespace: "team-a" });
    await p.buildImage(spec());
    expect(client.calls[1]!.input.name).toBe("team-a-web");
  });

  it("classifies a throttled CreateMicrovmImage as transient", async () => {
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [] }),
      CreateMicrovmImage: () => {
        throw new ThrottlingException({ message: "slow down", ...meta });
      },
    });
    const { p } = provider(client, fakeClient({ PutObject: () => ({}) }));
    await expect(p.buildImage(spec())).rejects.toMatchObject({ kind: "transient" });
  });
});

describe("getBuild / listBuilds", () => {
  it("maps an image version to a BuildRef, decoding repo SHAs", async () => {
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      GetMicrovmImageVersion: () => ({
        imageArn: IMAGE_ARN,
        imageVersion: "2",
        state: "FAILED",
        stateReason: "Dockerfile step 3 failed",
        createdAt: NOW,
        description: encodeBuildMeta({ recipe: "web", repoShas: { "acme/web": "abc" } }),
      }),
    });
    const { p } = provider(client);
    const ref = await p.getBuild("web@2");
    expect(client.calls[1]!.input).toEqual({ imageIdentifier: IMAGE_ARN, imageVersion: "2" });
    expect(ref).toEqual({
      buildId: "web@2",
      recipe: "web",
      imageRef: `${IMAGE_ARN}@2`,
      status: "failed",
      createdAt: NOW.toISOString(),
      repoShas: { "acme/web": "abc" },
      error: "Dockerfile step 3 failed",
      providerState: "FAILED",
    });
  });

  it("raises BuildNotFoundError for malformed ids, unknown images and missing versions", async () => {
    const { p } = provider(fakeClient({ ListMicrovmImages: () => ({ items: [] }) }));
    await expect(p.getBuild("nope")).rejects.toBeInstanceOf(BuildNotFoundError);
    await expect(p.getBuild("web@1")).rejects.toBeInstanceOf(BuildNotFoundError);
    const gone = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      GetMicrovmImageVersion: () => {
        throw new ResourceNotFoundException({ message: "no", ...meta });
      },
    });
    await expect(provider(gone).p.getBuild("web@9")).rejects.toMatchObject({ name: "BuildNotFoundError", kind: "permanent" });
  });

  it("paginates images and versions and sorts newest first", async () => {
    const t = (h: number) => new Date(Date.UTC(2026, 9, 10, h));
    const client = fakeClient({
      ListMicrovmImages: (input) =>
        input.nextToken === "p2"
          ? { items: [{ name: "pylot-devboxes-api", imageArn: "arn:api" }] }
          : { items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }, { name: "someone-else", imageArn: "arn:x" }], nextToken: "p2" },
      ListMicrovmImageVersions: (input) => {
        if (input.imageIdentifier === "arn:api") return { items: [{ imageArn: "arn:api", imageVersion: "1", state: "SUCCESSFUL", createdAt: t(5) }] };
        return input.nextToken === "v2"
          ? { items: [{ imageArn: IMAGE_ARN, imageVersion: "2", state: "IN_PROGRESS", createdAt: t(9) }] }
          : { items: [{ imageArn: IMAGE_ARN, imageVersion: "1", state: "SUCCESSFUL", createdAt: t(1) }], nextToken: "v2" };
      },
    });
    const { p } = provider(client);
    const builds = await p.listBuilds();
    expect(builds.map((b) => [b.buildId, b.status])).toEqual([
      ["web@2", "building"],
      ["api@1", "succeeded"],
      ["web@1", "succeeded"],
    ]);
    expect(client.calls.filter((c) => c.name === "ListMicrovmImages").map((c) => c.input)).toEqual([
      { nameFilter: "pylot-devboxes-" },
      { nameFilter: "pylot-devboxes-", nextToken: "p2" },
    ]);
    expect(client.calls.filter((c) => c.name === "ListMicrovmImageVersions")).toHaveLength(3);
  });

  it("filters by recipe and returns [] for an unbuilt recipe", async () => {
    const { p } = provider(fakeClient({ ListMicrovmImages: () => ({ items: [] }) }));
    expect(await p.listBuilds("ghost")).toEqual([]);
  });
});

describe("builds prune support (KTD13)", () => {
  it("listBuilds marks deleting and deleted versions as removed, but not DELETE_FAILED", async () => {
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      ListMicrovmImageVersions: () => ({
        items: ["SUCCESSFUL", "DELETING", "DELETED", "DELETE_FAILED"].map((state, i) => ({ imageArn: IMAGE_ARN, imageVersion: `${i + 1}.0`, state, createdAt: NOW })),
      }),
    });
    const builds = await provider(client).p.listBuilds("web");
    expect(Object.fromEntries(builds.map((b) => [b.buildId, b.removed ?? false]))).toEqual({ "web@1.0": false, "web@2.0": true, "web@3.0": true, "web@4.0": false });
    // The raw state rides along, so prune can refuse anything but an explicit FAILED or SUCCESSFUL.
    expect(Object.fromEntries(builds.map((b) => [b.buildId, b.providerState]))).toEqual({ "web@1.0": "SUCCESSFUL", "web@2.0": "DELETING", "web@3.0": "DELETED", "web@4.0": "DELETE_FAILED" });
  });

  it("buildsInUse names the build of every VM of ours that is not terminated", async () => {
    const client = fakeClient({
      ListMicrovms: (input) =>
        input.nextToken
          ? { items: [{ microvmId: "vm-s", state: "SUSPENDED", imageArn: IMAGE_ARN, imageVersion: "2.0" }] }
          : {
              items: [
                { microvmId: "vm-r", state: "RUNNING", imageArn: IMAGE_ARN, imageVersion: "3.0" },
                { microvmId: "vm-p", state: "PENDING", imageArn: IMAGE_ARN },
                { microvmId: "vm-t", state: "TERMINATED", imageArn: IMAGE_ARN, imageVersion: "1.0" },
                { microvmId: "vm-x", state: "RUNNING", imageArn: "arn:aws:lambda:us-east-1:0:microvm-image:someone-else", imageVersion: "1.0" },
              ],
              nextToken: "n2",
            },
    });
    expect(await provider(client).p.buildsInUse()).toEqual([
      { recipe: "web", buildId: "web@3.0", providerId: "vm-r", state: "RUNNING" },
      { recipe: "web", providerId: "vm-p", state: "PENDING" },
      { recipe: "web", buildId: "web@2.0", providerId: "vm-s", state: "SUSPENDED" },
    ]);
  });

  it("deleteBuild deletes the image version by ARN", async () => {
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      DeleteMicrovmImageVersion: (i) => ({ imageIdentifier: i.imageIdentifier, imageVersion: i.imageVersion, state: "DELETING" }),
    });
    expect(await provider(client).p.deleteBuild("web@2.0")).toEqual({ deleted: true });
    expect(client.calls.find((c) => c.name === "DeleteMicrovmImageVersion")!.input).toEqual({ imageIdentifier: IMAGE_ARN, imageVersion: "2.0" });
  });

  it("deleteBuild skips a conflict or a version already gone, and throws anything else", async () => {
    const make = (err: Error) =>
      provider(
        fakeClient({
          ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
          DeleteMicrovmImageVersion: () => {
            throw err;
          },
        }),
      ).p;
    expect(await make(new ConflictException({ message: "version is in use", ...meta })).deleteBuild("web@2.0")).toEqual({ deleted: false, reason: "ConflictException: version is in use" });
    expect(await make(new ResourceNotFoundException({ message: "no such version", ...meta })).deleteBuild("web@2.0")).toEqual({ deleted: false, reason: "already gone (ResourceNotFoundException: no such version)" });
    const denied = Object.assign(new Error("not authorized to perform lambda:DeleteMicrovmImageVersion"), { name: "AccessDeniedException", $fault: "client" });
    await expect(make(denied).deleteBuild("web@2.0")).rejects.toMatchObject({ name: "DevboxProviderError", kind: "permanent", message: expect.stringContaining("AccessDeniedException") });
    const none = provider(fakeClient({ ListMicrovmImages: () => ({ items: [] }) })).p;
    expect(await none.deleteBuild("web@2.0")).toEqual({ deleted: false, reason: "already gone (no image for recipe web)" });
  });
});

describe("bake builds", () => {
  const bakeRecipe = parseRecipe({
    name: "web",
    repos: [{ repo: "acme/web" }, { repo: "acme/api", path: "backend" }],
    source: "bake",
    bake: { script: "bin/seed", secrets: true },
    secrets: ["DATABASE_URL"],
  });
  const bundle = createZip([{ path: "main.js", data: "" }]);

  it("adds sources under sources/<path>/, recipe.json, the secret id and a longer /ready timeout", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [] }),
      CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", createdAt: NOW }),
    });
    const { p } = provider(client, s3);
    await p.buildImage({
      recipe: bakeRecipe,
      runtimeBundle: bundle,
      sources: {
        web: createZip([{ path: "Gemfile", data: "gem 'app'" }, { path: "bin/seed", data: "#!/bin/sh", mode: 0o755 }]),
        backend: createZip([{ path: "go.mod", data: "module x" }]),
      },
      repoShas: {},
      bakeSecrets: { artifactId: ARTIFACT, versionId: "v-pinned" },
    });
    const files = readZip(s3.calls[0]!.input.Body);
    expect(files.map((f) => f.path)).toEqual(["Dockerfile", "runtime/main.js", "devbox/recipe.json", "sources/web/Gemfile", "sources/web/bin/seed", "sources/backend/go.mod"]);
    expect(files.find((f) => f.path === "sources/web/bin/seed")!.mode! & 0o777).toBe(0o755);
    const recipeJson = JSON.parse(new TextDecoder().decode(files[2]!.data));
    expect(recipeJson).toMatchObject({ name: "web", source: "bake", bake: { script: "bin/seed" }, secrets: { DATABASE_URL: "env" } });
    const df = new TextDecoder().decode(files[0]!.data);
    expect(df).toContain("COPY --chown=devbox:devbox sources/backend/ /workspace/backend/");
    expect(df).toContain("ENV DEVBOX_BAKE=1 DEVBOX_BAKE_SECRET_ID=pylot-devboxes/workloads/recipes/web");
    expect(client.calls[1]!.input.hooks.microvmImageHooks.readyTimeoutInSeconds).toBe(BAKE_READY_TIMEOUT_SECONDS);
  });

  async function bakeDockerfile(extra: Record<string, unknown>) {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({ ListMicrovmImages: () => ({ items: [] }), CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", createdAt: NOW }) });
    await provider(client, s3, extra).p.buildImage({
      recipe: bakeRecipe,
      runtimeBundle: bundle,
      sources: { web: createZip([{ path: "bin/seed", data: "" }]), backend: createZip([{ path: "go.mod", data: "" }]) },
      repoShas: {},
      bakeSecrets: { artifactId: ARTIFACT, versionId: "v-pinned" },
    });
    return new TextDecoder().decode(readZip(s3.calls[0]!.input.Body)[0]!.data);
  }

  it("refuses a secret-bearing bake without a recorded artifact, before any upload or image call", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({ ListMicrovmImages: () => ({ items: [] }), CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1", createdAt: NOW }) });
    const err = await provider(client, s3)
      .p.buildImage({ recipe: bakeRecipe, runtimeBundle: bundle, sources: { web: createZip([{ path: "bin/seed", data: "" }]), backend: createZip([{ path: "go.mod", data: "" }]) }, repoShas: {} })
      .catch((e: Error) => e);
    expect(err).toMatchObject({ name: "DevboxProviderError", kind: "permanent", message: expect.stringContaining("recorded") });
    expect([s3.calls, client.calls.filter((c) => c.name !== "ListMicrovmImages")]).toEqual([[], []]);
    // An artifact without a pinned version is refused too: the bake would read whatever is current.
    const unpinned = await provider(client, s3)
      .p.buildImage({ recipe: bakeRecipe, runtimeBundle: bundle, sources: { web: createZip([{ path: "bin/seed", data: "" }]), backend: createZip([{ path: "go.mod", data: "" }]) }, repoShas: {}, bakeSecrets: { artifactId: ARTIFACT, versionId: "" } })
      .catch((e: Error) => e);
    expect(unpinned).toMatchObject({ name: "DevboxProviderError", kind: "permanent" });
    expect(s3.calls).toEqual([]);
  });

  it("pins the bake's secret read to the recorded version and marks the build as holding that artifact", async () => {
    const df = await bakeDockerfile({});
    expect(df).toContain("ENV DEVBOX_BAKE=1 DEVBOX_BAKE_SECRET_ID=pylot-devboxes/workloads/recipes/web DEVBOX_BAKE_SECRET_VERSION=v-pinned");
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      UpdateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "7", updatedAt: NOW }),
      GetMicrovmImageVersion: (i) => ({ imageArn: IMAGE_ARN, imageVersion: i.imageVersion, state: "SUCCESSFUL", createdAt: NOW, description: client.calls.filter((c) => c.name === "UpdateMicrovmImage").at(-1)!.input.description }),
    });
    const { p } = provider(client, s3);
    const ref = await p.buildImage({ recipe: bakeRecipe, runtimeBundle: bundle, sources: { web: createZip([{ path: "bin/seed", data: "" }]), backend: createZip([{ path: "go.mod", data: "" }]) }, repoShas: {}, bakeSecrets: { artifactId: ARTIFACT, versionId: "v-pinned" } });
    expect(ref.secrets).toEqual({ kind: "baked", artifactId: ARTIFACT });
    expect((await p.getBuild("web@7")).secrets).toEqual({ kind: "baked", artifactId: ARTIFACT });
    // A clone build holds no recipe secret, and says so explicitly.
    const plain = await p.buildImage({ recipe, runtimeBundle: bundle, repoShas: {} });
    expect(plain.secrets).toEqual({ kind: "none" });
    expect((await p.getBuild("web@7")).secrets).toEqual({ kind: "none" });
  });

  it("takes the bake secret id from the stack's workload prefix, defaulting to the namespace's", async () => {
    expect(await bakeDockerfile({ workloadSecretPrefix: "pylot-devboxes/workloads/team-a/" })).toMatch(/ DEVBOX_BAKE_SECRET_ID=pylot-devboxes\/workloads\/team-a\/web\s/);
    expect(await bakeDockerfile({ namespace: "team-a" })).toMatch(/ DEVBOX_BAKE_SECRET_ID=team-a\/workloads\/recipes\/web\s/);
    expect(await bakeDockerfile({ workloadSecretPrefix: "pylot/xyz/" })).toMatch(/ DEVBOX_BAKE_SECRET_ID=pylot\/xyz\/web\s/);
  });

  it("refuses a workload prefix overlapping any installation's platform secrets, a one-segment root, or malformed, before any AWS call", () => {
    for (const [bad, extra] of [
      ["pylot-devboxes/recipes/", {}],
      ["pylot-devboxes/harness/", {}],
      ["pylot-devboxes/broker/", {}],
      ["pylot-devboxes/github-token/", {}],
      ["pylot-devboxes/", {}],
      ["pylot-devboxes/harness/claude/", {}],
      ["team-a/recipes/", { namespace: "team-a" }],
      // Another installation's protected trees, and roots that would encompass them.
      ["team-b/harness/", { namespace: "team-a" }],
      ["team-b/broker/", { namespace: "team-a" }],
      ["team-b/recipes/", { namespace: "team-a" }],
      ["team-b/", { namespace: "team-a" }],
      ["pylot/", {}],
      ["pylot-devboxes/workloads/../recipes/", {}],
      ["arn:aws:secretsmanager:us-east-1:999999999999:secret:pylot-devboxes/workloads/recipes/", {}],
      ["", {}],
    ] as const) {
      const client = fakeClient({});
      const s3 = fakeClient({});
      expect(() => provider(client, s3, { workloadSecretPrefix: bad, ...extra }), bad).toThrow(expect.objectContaining({ name: "DevboxProviderError", kind: "permanent", message: expect.stringContaining("workload secret prefix") }));
      expect([client.calls, s3.calls]).toEqual([[], []]);
    }
    // Independent custom roots stay valid.
    for (const [good, extra] of [["team-b/workloads/recipes/", { namespace: "team-a" }], ["pylot/xyz/", {}], ["team/apps/", { namespace: "team-a" }]] as const) {
      expect(() => provider(fakeClient({}), fakeClient({}), { workloadSecretPrefix: good, ...extra }), good).not.toThrow();
    }
  });

  it("fails before uploading when a repo's source archive is missing", async () => {
    const s3 = fakeClient({});
    const { p } = provider(fakeClient({}), s3);
    await expect(p.buildImage({ recipe: bakeRecipe, runtimeBundle: bundle, sources: { web: createZip([{ path: "a", data: "" }]) }, repoShas: {}, bakeSecrets: { artifactId: ARTIFACT, versionId: "v-pinned" } })).rejects.toMatchObject({
      kind: "permanent",
      message: expect.stringContaining('"backend"'),
    });
    expect(s3.calls).toHaveLength(0);
  });

  it("passes a recipe Dockerfile through to the build", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({ ListMicrovmImages: () => ({ items: [] }), CreateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "1" }) });
    const custom = parseRecipe({ name: "web", repos: [{ repo: "acme/web" }], image: { dockerfile: "Dockerfile.devbox" } });
    await provider(client, s3).p.buildImage({ recipe: custom, dockerfile: "FROM debian:bookworm-slim\nRUN true\n", runtimeBundle: bundle, repoShas: {} });
    const df = new TextDecoder().decode(readZip(s3.calls[0]!.input.Body)[0]!.data);
    expect(df).toContain("FROM debian:bookworm-slim\nRUN true\n# --- end recipe Dockerfile ---");
    expect(client.calls[1]!.input.hooks.microvmImageHooks.readyTimeoutInSeconds).toBe(900);
  });
});

/** In-memory S3 holding devbox metadata; models ETags and conditional (If-Match) writes. */
function fakeS3(initial: Record<string, unknown> = {}) {
  const objects = new Map<string, string>(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const etags = new Map<string, string>([...objects.keys()].map((k) => [k, '"v0"']));
  let version = 0;
  /** An unconditional write, as another process (e.g. `down`) would make it. */
  const put = (key: string, body: string) => {
    objects.set(key, body);
    etags.set(key, `"v${++version}"`);
  };
  const handlers: Record<string, Handler> = {
    PutObject: (i) => {
      if (i.IfMatch !== undefined && etags.get(i.Key) !== i.IfMatch) {
        throw Object.assign(new Error("At least one of the pre-conditions you specified did not hold"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } });
      }
      put(i.Key, typeof i.Body === "string" ? i.Body : new TextDecoder().decode(i.Body));
      return { ETag: etags.get(i.Key) };
    },
    GetObject: (i) => {
      const body = objects.get(i.Key);
      if (body === undefined) throw Object.assign(new Error("no such key"), { name: "NoSuchKey" });
      return { ETag: etags.get(i.Key), Body: { transformToString: async () => body } };
    },
    ListObjectsV2: (i) => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(i.Prefix)).sort();
      // Two keys per page to exercise pagination.
      const start = i.ContinuationToken ? Number(i.ContinuationToken) : 0;
      const page = keys.slice(start, start + 2);
      const more = start + 2 < keys.length;
      return { Contents: page.map((Key) => ({ Key })), IsTruncated: more, ...(more ? { NextContinuationToken: String(start + 2) } : {}) };
    },
  };
  const s3 = fakeClient(handlers);
  return { s3, objects, handlers, put, meta: (id: string) => JSON.parse(objects.get(`devboxes/${id}.json`)!) };
}

const DEVBOX = "0b8f6c1e-3d1a-4c2b-9e7f-1a2b3c4d5e6f";
const HOST = "6d1f0c2a-0000-4000-8000-000000000001.lambda-microvm.us-east-1.on.aws";

function metaFor(devboxId: string, providerId: string, over: Record<string, unknown> = {}) {
  return {
    devboxId,
    providerId,
    recipe: "web",
    harness: "claude",
    createdAt: NOW.toISOString(),
    expiresAt: "2026-10-11T13:00:00.000Z",
    imageArn: IMAGE_ARN,
    imageVersion: "3",
    ...over,
  };
}

describe("create", () => {
  it("retains the runtime control capability privately without exposing it in info or tags", async () => {
    const capability = "b".repeat(64);
    const { s3, meta } = fakeS3();
    const client = fakeClient({ RunMicrovm: () => ({ microvmId: "microvm-1", state: "PENDING", imageArn: IMAGE_ARN }) });
    const c = config({ bootPayload: JSON.stringify({ devboxId: DEVBOX, runtimeControlToken: capability }) });
    const info = await provider(client, s3).p.create(c);
    expect(meta(c.devboxId)?.runtimeControlToken).toBe(capability);
    expect(JSON.stringify(info)).not.toContain(capability);
    expect(JSON.stringify(info.tags)).not.toContain("runtimeControl");
  });

  it("rejects a malformed runtime capability before creating a VM", async () => {
    const client = fakeClient({});
    const { s3 } = fakeS3();
    await expect(provider(client, s3).p.create(config({ bootPayload: JSON.stringify({ runtimeControlToken: "wrong" }) }))).rejects.toMatchObject({ kind: "permanent" });
    expect(client.calls.some((c) => c.name === "RunMicrovm")).toBe(false);
  });

  it("runs the MicroVM with exact inputs, then writes devboxes/<id>.json (no tagging)", async () => {
    const { s3, meta } = fakeS3();
    const client = fakeClient({
      RunMicrovm: () => ({ microvmId: "microvm-1", state: "PENDING", endpoint: `https://${HOST}`, imageArn: IMAGE_ARN, imageVersion: "3", startedAt: NOW, maximumDurationInSeconds: 28800 }),
    });
    const { p } = provider(client, s3);
    const c = config({ harnessAccess: "direct", restoreFrom: "11111111-2222-4333-8444-555555555555", model: "example-model" });
    const info = await p.create(c);

    expect(client.calls).toEqual([
      {
        name: "RunMicrovm",
        input: {
          imageIdentifier: IMAGE_ARN,
          imageVersion: "3",
          executionRoleArn: ROLE,
          maximumDurationInSeconds: 28800,
          runHookPayload: c.bootPayload,
          clientToken: c.devboxId,
          idlePolicy: { maxIdleDurationSeconds: 900, suspendedDurationSeconds: 28800, autoResumeEnabled: true },
        },
      },
    ]);
    const put = s3.calls.find((x) => x.name === "PutObject")!.input;
    expect(put).toMatchObject({ Bucket: "devbox-artifacts", Key: `devboxes/${c.devboxId}.json`, ContentType: "application/json" });
    expect(meta(c.devboxId)).toEqual({
      devboxId: c.devboxId,
      providerId: "microvm-1",
      recipe: "web",
      harness: "codex",
      harnessAccess: "direct",
      createdAt: NOW.toISOString(),
      expiresAt: "2026-10-11T20:00:00.000Z",
      imageArn: IMAGE_ARN,
      imageVersion: "3",
      // KTD11: the region, so a devbox id resolves to its region from its metadata.
      region: "us-east-1",
      endpointHost: HOST,
      model: "example-model",
      restoreFrom: c.restoreFrom,
      tags: { team: "platform" },
    });
    expect(info).toEqual({
      devboxId: c.devboxId,
      providerId: "microvm-1",
      endpointHost: HOST,
      recipe: "web",
      harness: "codex",
      harnessAccess: "direct",
      state: "booting",
      createdAt: NOW.toISOString(),
      expiresAt: "2026-10-11T20:00:00.000Z",
      model: "example-model",
      restoreFrom: c.restoreFrom,
      region: "us-east-1",
      tags: {
        team: "platform",
        [TAGS.managed]: "true",
        [TAGS.devboxId]: c.devboxId,
        [TAGS.recipe]: "web",
        [TAGS.harness]: "codex",
        [TAGS.harnessAccess]: "direct",
        [TAGS.model]: "example-model",
        [TAGS.restoreFrom]: c.restoreFrom,
      },
    });
  });

  it("writes metadata to stateBucket when set", async () => {
    const { s3 } = fakeS3();
    const client = fakeClient({ RunMicrovm: () => ({ microvmId: "microvm-1", state: "PENDING", startedAt: NOW }) });
    await provider(client, s3, { stateBucket: "devbox-state" }).p.create(config());
    expect(s3.calls.find((x) => x.name === "PutObject")!.input.Bucket).toBe("devbox-state");
  });

  it("resolves a bare image name to its ARN (the image APIs reject names)", async () => {
    const { s3 } = fakeS3();
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      RunMicrovm: () => ({ microvmId: "microvm-1", state: "PENDING", startedAt: NOW }),
    });
    await provider(client, s3).p.create(config({ imageRef: "pylot-devboxes-web@3" }));
    expect(client.calls.find((x) => x.name === "RunMicrovm")!.input).toMatchObject({ imageIdentifier: IMAGE_ARN, imageVersion: "3" });
  });

  it("omits the idle policy when idleSuspendSeconds is 0 and clamps the lifetime", async () => {
    const client = fakeClient({ RunMicrovm: () => ({ microvmId: "microvm-2", state: "PENDING", startedAt: NOW }) });
    const { p } = provider(client, fakeS3().s3);
    const info = await p.create(config({ idleSuspendSeconds: 0, maxLifetimeSeconds: 99_999, imageRef: IMAGE_ARN }));
    const run = client.calls[0]!.input;
    expect(run).not.toHaveProperty("idlePolicy");
    expect(run).not.toHaveProperty("imageVersion");
    expect(run.maximumDurationInSeconds).toBe(28800);
    expect(info.expiresAt).toBe("2026-10-11T20:00:00.000Z");
  });

  it("is idempotent per devbox id and refuses a terminated id", async () => {
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-1", state: "RUNNING", endpoint: HOST }) });
    const info = await provider(client, s3).p.create(config());
    expect(info).toMatchObject({ devboxId: DEVBOX, providerId: "microvm-1", state: "ready" });
    expect(client.calls.map((c) => c.name)).toEqual(["GetMicrovm"]);

    const gone = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1", { terminatedAt: NOW.toISOString() }) });
    await expect(provider(fakeClient({}), gone.s3).p.create(config())).rejects.toMatchObject({ kind: "permanent" });
  });

  it("rejects a boot payload over 16 KiB and ids that look like MicroVM ids, without calling AWS", async () => {
    const client = fakeClient({});
    const { p } = provider(client);
    await expect(p.create(config({ bootPayload: "x".repeat(16_385) }))).rejects.toMatchObject({ kind: "permanent" });
    await expect(p.create(config({ devboxId: "microvm-abc" }))).rejects.toMatchObject({ kind: "permanent" });
    expect(client.calls).toEqual([]);
  });

  it("terminates the VM when the metadata write fails, so nothing leaks untracked", async () => {
    const { s3, handlers } = fakeS3();
    handlers.PutObject = () => {
      throw Object.assign(new Error("denied"), { name: "AccessDenied", $fault: "client" });
    };
    const client = fakeClient({ RunMicrovm: () => ({ microvmId: "microvm-3", state: "PENDING", startedAt: NOW }), TerminateMicrovm: () => ({}) });
    await expect(provider(client, s3).p.create(config())).rejects.toMatchObject({ kind: "permanent" });
    expect(client.calls.map((c) => c.name)).toEqual(["RunMicrovm", "TerminateMicrovm"]);
    expect(client.calls[1]!.input).toEqual({ microvmIdentifier: "microvm-3" });
  });

  it("maps quota exhaustion to a transient QuotaExceededError (KTD10) and capacity to transient", async () => {
    const quota = fakeClient({
      RunMicrovm: () => {
        throw new ServiceQuotaExceededException({ message: "memory quota", ...meta });
      },
    });
    await expect(provider(quota, fakeS3().s3).p.create(config())).rejects.toMatchObject({ name: "QuotaExceededError", kind: "transient" });
    const busy = fakeClient({
      RunMicrovm: () => {
        throw new InternalServerException({ message: "oops", ...meta });
      },
    });
    await expect(provider(busy, fakeS3().s3).p.create(config())).rejects.toMatchObject({ kind: "transient" });
  });
});

describe("list / get (metadata joined with live state)", () => {
  const OTHER_IMAGE = "arn:aws:lambda:us-east-1:000000000000:microvm-image:someone-else";
  function world() {
    const { s3, objects } = fakeS3({
      "devboxes/dev-a.json": metaFor("dev-a", "microvm-a", { endpointHost: HOST, model: "m1" }),
      "devboxes/dev-c.json": metaFor("dev-c", "microvm-c", { recipe: "api" }),
      "devboxes/dev-old.json": metaFor("dev-old", "microvm-old", { terminatedAt: NOW.toISOString() }),
      "devboxes/dev-vanished.json": metaFor("dev-vanished", "microvm-vanished"),
      "devboxes/dev-dead.json": metaFor("dev-dead", "microvm-dead"),
      "builds/web/x.zip": {},
    });
    const client = fakeClient({
      ListMicrovms: (input) =>
        input.nextToken === "n2"
          ? {
              items: [
                { microvmId: "microvm-c", state: "SUSPENDED", imageArn: IMAGE_ARN, startedAt: NOW },
                { microvmId: "microvm-dead", state: "TERMINATED", imageArn: IMAGE_ARN, startedAt: NOW },
              ],
            }
          : {
              items: [
                { microvmId: "microvm-a", state: "RUNNING", imageArn: IMAGE_ARN, startedAt: NOW },
                { microvmId: "microvm-orphan", state: "RUNNING", imageArn: IMAGE_ARN, startedAt: new Date(0) },
                { microvmId: "microvm-foreign", state: "RUNNING", imageArn: OTHER_IMAGE, startedAt: NOW },
              ],
              nextToken: "n2",
            },
      GetMicrovm: (input) => {
        switch (input.microvmIdentifier) {
          case "microvm-c":
            return { microvmId: "microvm-c", state: "SUSPENDED", endpoint: `https://c-host.lambda-microvm.us-east-1.on.aws`, imageArn: IMAGE_ARN };
          case "microvm-orphan":
            return { microvmId: "microvm-orphan", state: "RUNNING", imageArn: IMAGE_ARN, startedAt: NOW, maximumDurationInSeconds: 600, endpoint: "o.example" };
          case "microvm-foreign":
            return { microvmId: "microvm-foreign", state: "RUNNING", imageArn: OTHER_IMAGE };
          default:
            throw new ResourceNotFoundException({ message: "gone", ...meta });
        }
      },
    });
    return { client, s3, objects };
  }

  it("retries a throttled ListMicrovms page with jitter, and gives up after the attempt cap", async () => {
    const { client, s3 } = world();
    const real = (client as unknown as { send: CommandSender["send"] }).send.bind(client);
    let throttles = 2;
    const sleeps: number[] = [];
    const throttled: CommandSender = {
      send: async (cmd: any, options?: any) => {
        if (cmd.constructor.name === "ListMicrovmsCommand" && cmd.input.nextToken === "n2" && throttles-- > 0) {
          throw new ThrottlingException({ message: "UnknownError", ...meta });
        }
        return real(cmd, options);
      },
    };
    const { p } = provider(throttled, s3, { sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 0.5 });
    expect((await p.list()).map((d) => d.devboxId)).toContain("dev-c");
    expect(sleeps).toEqual([250, 500]);

    throttles = Infinity;
    sleeps.length = 0;
    await expect(p.list()).rejects.toMatchObject({ kind: "transient" });
    expect(sleeps).toHaveLength(LIST_ATTEMPTS - 1);
  });

  it("does not retry a permanent ListMicrovms error", async () => {
    const sleeps: number[] = [];
    const client = fakeClient({ ListMicrovms: () => { throw new ValidationException({ message: "bad", ...meta }); } });
    const { s3 } = fakeS3({});
    await expect(provider(client, s3, { sleep: async (ms: number) => { sleeps.push(ms); } }).p.list()).rejects.toThrow();
    expect(client.calls.filter((c) => c.name === "ListMicrovms")).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("paginates both sides, keeps terminated/vanished devboxes as history and reports unmanaged VMs from our images", async () => {
    const { client, s3 } = world();
    const list = await provider(client, s3).p.list();
    expect(list.map((d) => [d.devboxId, d.providerId, d.state, d.recipe, d.endpointHost, d.tags[UNMANAGED_TAG]])).toEqual([
      ["microvm-orphan", "microvm-orphan", "ready", "web", undefined, "true"],
      ["dev-a", "microvm-a", "ready", "web", HOST, undefined],
      ["dev-c", "microvm-c", "suspended", "api", undefined, undefined],
      ["dev-dead", "microvm-dead", "terminated", "web", undefined, undefined],
      ["dev-old", "microvm-old", "terminated", "web", undefined, undefined],
      ["dev-vanished", "microvm-vanished", "terminated", "web", undefined, undefined],
    ]);
    expect(list[1]).toMatchObject({ model: "m1", harness: "claude", tags: { [TAGS.managed]: "true", [TAGS.devboxId]: "dev-a" } });
    expect(client.calls.filter((c) => c.name === "ListMicrovms").map((c) => c.input)).toEqual([{}, { nextToken: "n2" }]);
    expect(s3.calls.filter((c) => c.name === "ListObjectsV2").map((c) => c.input)).toEqual([
      { Bucket: "devbox-artifacts", Prefix: "devboxes/", Delimiter: "/" },
      { Bucket: "devbox-artifacts", Prefix: "devboxes/", Delimiter: "/", ContinuationToken: "2" },
      { Bucket: "devbox-artifacts", Prefix: "devboxes/", Delimiter: "/", ContinuationToken: "4" },
    ]);
  });

  it("get by devbox id reads one object and the live VM, with endpointHost", async () => {
    const { client, s3 } = world();
    const info = await provider(client, s3).p.get("dev-c");
    expect(info).toMatchObject({ devboxId: "dev-c", providerId: "microvm-c", state: "suspended", endpointHost: "c-host.lambda-microvm.us-east-1.on.aws" });
    expect(s3.calls.map((c) => c.name)).toEqual(["GetObject"]);
  });

  it("get by MicroVM id resolves to the managed devbox", async () => {
    const { client, s3 } = world();
    expect(await provider(client, s3).p.get("microvm-c")).toMatchObject({ devboxId: "dev-c" });
  });

  it("get reports unmanaged VMs from our images, but not foreign ones or unknown ids", async () => {
    const { client, s3 } = world();
    const { p } = provider(client, s3);
    expect(await p.get("microvm-orphan")).toMatchObject({
      devboxId: "microvm-orphan",
      recipe: "web",
      state: "ready",
      expiresAt: "2026-10-11T12:10:00.000Z",
      endpointHost: "o.example",
      tags: { [UNMANAGED_TAG]: "true" },
    });
    expect(await p.get("microvm-foreign")).toBeUndefined();
    expect(await p.get("nobody")).toBeUndefined();
    expect(await p.get("../escape")).toBeUndefined();
  });

  it("get keeps history: a vanished or terminated devbox reads as terminated", async () => {
    const { client, s3 } = world();
    const { p } = provider(client, s3);
    expect(await p.get("dev-vanished")).toMatchObject({ state: "terminated" });
    expect((await p.get("dev-old"))!.endpointHost).toBeUndefined();
  });
});

describe("log sources", () => {
  it("devbox logs: the image's group, streams containing the MicroVM id, from creation", async () => {
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
    const { p } = provider(fakeClient({}), s3);
    expect(await p.logSource(DEVBOX)).toEqual({
      region: "us-east-1",
      logGroupName: "/aws/lambda-microvms/pylot-devboxes-web",
      streamContains: "microvm-1",
      startTime: NOW.getTime() - 60_000,
    });
    await expect(p.logSource("nobody")).rejects.toBeInstanceOf(DevboxNotFoundError);
  });

  it("unmanaged VMs resolve their image from the live VM", async () => {
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-x", imageArn: IMAGE_ARN, state: "RUNNING" }) });
    const { p } = provider(client, fakeS3().s3);
    expect(await p.logSource("microvm-x")).toEqual({ region: "us-east-1", logGroupName: "/aws/lambda-microvms/pylot-devboxes-web", streamContains: "microvm-x" });
  });

  it("build logs: streams prefixed with the image version; a configured log group wins", async () => {
    expect(await provider(fakeClient({})).p.buildLogSource("web@7")).toEqual({
      region: "us-east-1",
      logGroupName: "/aws/lambda-microvms/pylot-devboxes-web",
      logStreamNamePrefix: "7/",
    });
    const custom = provider(fakeClient({}), fakeClient({}), { namespace: "acme", logging: { cloudWatch: { logGroup: "/custom" } } }).p;
    expect((await custom.buildLogSource("api@2")).logGroupName).toBe("/custom");
    await expect(custom.buildLogSource("nope")).rejects.toBeInstanceOf(BuildNotFoundError);
  });
});

describe("endpoint / endpointForPort / hostSuffix", () => {
  function setup(state = "RUNNING") {
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
    const client = fakeClient({
      GetMicrovm: () => ({ microvmId: "microvm-1", state, endpoint: HOST, imageArn: IMAGE_ARN, startedAt: NOW }),
      CreateMicrovmAuthToken: () => ({ authToken: { "X-aws-proxy-auth": "jwe-token" } }),
    });
    return { client, s3 };
  }

  it("sends the capability only to the runtime port, including provider-id lookup", async () => {
    const capability = "a".repeat(64);
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1", { runtimeControlToken: capability }) });
    const client = fakeClient({
      GetMicrovm: () => ({ microvmId: "microvm-1", state: "RUNNING", endpoint: HOST, imageArn: IMAGE_ARN, startedAt: NOW }),
      CreateMicrovmAuthToken: () => ({ authToken: { "X-aws-proxy-auth": "jwe-token" } }),
      ListMicrovms: () => ({ items: [{ microvmId: "microvm-1", state: "RUNNING", imageArn: IMAGE_ARN }] }),
    });
    const { p } = provider(client, s3);
    expect((await p.endpoint(DEVBOX)).headers["X-pylot-runtime-control"]).toBe(capability);
    expect((await p.endpoint("microvm-1")).headers["X-pylot-runtime-control"]).toBe(capability);
    expect((await p.endpointForPort(DEVBOX, 3000)).headers).not.toHaveProperty("X-pylot-runtime-control");
    expect((await p.endpointForPort("microvm-1", 3000)).headers).not.toHaveProperty("X-pylot-runtime-control");
    expect(JSON.stringify(await p.get(DEVBOX))).not.toContain(capability);
    expect(JSON.stringify(await p.list())).not.toContain(capability);
  });

  it.each([
    "https://attacker.example", "http://h.lambda-microvm.us-east-1.on.aws",
    "https://h.lambda-microvm.us-east-1.on.aws:8443", "https://user@h.lambda-microvm.us-east-1.on.aws",
    "https://h.lambda-microvm.eu-west-1.on.aws", "https://h.lambda-microvm.us-east-1.on.aws/path",
  ])("refuses capability issuance to untrusted endpoint %s", async (endpoint) => {
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1", { runtimeControlToken: "a".repeat(64) }) });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-1", state: "RUNNING", endpoint }) });
    await expect(provider(client, s3).p.endpoint(DEVBOX)).rejects.toMatchObject({ kind: "permanent" });
    expect(client.calls.some((c) => c.name === "CreateMicrovmAuthToken")).toBe(false);
  });

  it("refuses control capability when the live VM identity differs from metadata", async () => {
    const { s3 } = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1", { runtimeControlToken: "a".repeat(64) }) });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-other", state: "RUNNING", endpoint: HOST }) });
    await expect(provider(client, s3).p.endpoint(DEVBOX)).rejects.toMatchObject({ kind: "permanent" });
    expect(client.calls.some((c) => c.name === "CreateMicrovmAuthToken")).toBe(false);
  });

  it("returns the HTTPS endpoint with proxy auth and port headers", async () => {
    const { client, s3 } = setup();
    const { p } = provider(client, s3, { authTokenMinutes: 30 });
    const ep = await p.endpoint(DEVBOX);
    expect(client.calls.find((x) => x.name === "CreateMicrovmAuthToken")!.input).toEqual({
      microvmIdentifier: "microvm-1",
      expirationInMinutes: 30,
      allowedPorts: [{ port: 8080 }],
    });
    expect(ep).toEqual({
      baseUrl: `https://${HOST}`,
      headers: { "X-aws-proxy-auth": "jwe-token", "X-aws-proxy-port": "8080" },
      expiresAt: "2026-10-11T12:29:00.000Z",
    });
  });

  it("endpointForPort scopes the token and header to that port", async () => {
    const { client, s3 } = setup();
    const ep = await provider(client, s3).p.endpointForPort(DEVBOX, 3000);
    expect(client.calls.find((x) => x.name === "CreateMicrovmAuthToken")!.input.allowedPorts).toEqual([{ port: 3000 }]);
    expect(ep.headers["X-aws-proxy-port"]).toBe("3000");
    await expect(provider(client, s3).p.endpointForPort(DEVBOX, 70000)).rejects.toMatchObject({ kind: "permanent" });
  });

  it("hostSuffix is the regional MicroVM endpoint suffix", () => {
    expect(provider(fakeClient({})).p.hostSuffix()).toBe(".lambda-microvm.us-east-1.on.aws");
    expect(HOST.endsWith(provider(fakeClient({})).p.hostSuffix())).toBe(true);
  });

  it("works for a suspended VM (auto-resume on traffic) but not a terminated or unknown one", async () => {
    const s = setup("SUSPENDED");
    await expect(provider(s.client, s.s3).p.endpoint(DEVBOX)).resolves.toMatchObject({ baseUrl: expect.stringMatching(/^https:\/\//) });
    const t = setup("TERMINATED");
    await expect(provider(t.client, t.s3).p.endpoint(DEVBOX)).rejects.toBeInstanceOf(DevboxNotFoundError);
    await expect(provider(t.client, t.s3).p.endpoint("missing")).rejects.toBeInstanceOf(DevboxNotFoundError);
  });
});

describe("suspend / resume / terminate", () => {
  function setup() {
    const store = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
    const handlers: Record<string, Handler> = {
      SuspendMicrovm: () => ({}),
      GetMicrovm: () => ({ microvmId: "microvm-1", state: "SUSPENDED" }),
      ResumeMicrovm: () => ({}),
      TerminateMicrovm: () => ({}),
    };
    return { ...store, c: fakeClient(handlers), handlers };
  }

  it("confirms native suspension before returning and marks metadata terminated", async () => {
    const { c, s3, meta: read, handlers } = setup();
    const { p } = provider(c, s3);
    await p.suspend!(DEVBOX);
    await p.resume!(DEVBOX);
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: "TERMINATED" });
    await p.terminate(DEVBOX);
    expect(c.calls).toEqual([
      { name: "SuspendMicrovm", input: { microvmIdentifier: "microvm-1" } },
      { name: "GetMicrovm", input: { microvmIdentifier: "microvm-1" } },
      { name: "ResumeMicrovm", input: { microvmIdentifier: "microvm-1" } },
      { name: "TerminateMicrovm", input: { microvmIdentifier: "microvm-1" } },
      { name: "GetMicrovm", input: { microvmIdentifier: "microvm-1" } },
    ]);
    expect(read(DEVBOX)).toMatchObject({ devboxId: DEVBOX, providerId: "microvm-1", terminatedAt: NOW.toISOString() });
  });

  it("waits through SUSPENDING to SUSPENDED after exactly one suspend request", async () => {
    const { c, s3, handlers } = setup();
    let reads = 0, elapsed = 0;
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: ++reads < 3 ? "SUSPENDING" : "SUSPENDED" });
    const { p } = provider(c, s3, { now: () => new Date(NOW.getTime() + elapsed), sleep: async (ms: number) => { elapsed += ms; } });
    await p.suspend!(DEVBOX);
    expect(reads).toBe(3);
    expect(elapsed).toBe(2000);
    expect(c.calls.map((x) => x.name)).toEqual(["SuspendMicrovm", "GetMicrovm", "GetMicrovm", "GetMicrovm"]);
    expect(s3.calls.some((x) => x.name === "PutObject")).toBe(false);
  });

  it("preserves native terminal state reason after an acknowledged suspend without fallback", async () => {
    const { c, s3, handlers } = setup();
    let reads = 0;
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: ++reads === 1 ? "SUSPENDING" : "TERMINATED", stateReason: "Suspend lifecycle hook timed out" });
    const { p } = provider(c, s3, { sleep: async () => {} });
    await expect(p.suspend!(DEVBOX)).rejects.toMatchObject({ kind: "permanent", message: expect.stringContaining("TERMINATED: Suspend lifecycle hook timed out") });
    expect(c.calls.map((x) => x.name)).toEqual(["SuspendMicrovm", "GetMicrovm", "GetMicrovm"]);
    expect(s3.calls.some((x) => x.name === "PutObject")).toBe(false);
  });

  it("aborts a pending native read at the suspension deadline without replay or fallback", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const { c, s3, handlers } = setup();
      let aborted = false;
      handlers.GetMicrovm = (_input, options) => new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("SDK read aborted"));
        }, { once: true });
      });
      const { p } = provider(c, s3, { now: () => new Date() });
      const result = p.suspend!(DEVBOX).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(aborted).toBe(true);
      expect(await result).toMatchObject({ kind: "transient", message: expect.stringContaining("timed out waiting for SUSPENDED") });
      expect(c.calls.map((x) => x.name)).toEqual(["SuspendMicrovm", "GetMicrovm"]);
      expect(s3.calls.some((x) => x.name === "PutObject")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the native read deadline timer when suspension succeeds", async () => {
    vi.useFakeTimers();
    try {
      const { c, s3 } = setup();
      await provider(c, s3).p.suspend!(DEVBOX);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds custody when native suspension exceeds its deadline without retrying mutation", async () => {
    const { c, s3, handlers } = setup();
    let elapsed = 0;
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: "SUSPENDING" });
    const { p } = provider(c, s3, { now: () => new Date(NOW.getTime() + elapsed), sleep: async (ms: number) => { elapsed += ms; } });
    await expect(p.suspend!(DEVBOX)).rejects.toMatchObject({ kind: "transient", message: expect.stringContaining("timed out waiting for SUSPENDED") });
    expect(elapsed).toBe(90_000);
    expect(c.calls.filter((x) => x.name !== "GetMicrovm").map((x) => x.name)).toEqual(["SuspendMicrovm"]);
    expect(s3.calls.some((x) => x.name === "PutObject")).toBe(false);
  });

  it("a confirmed termination stays in list() as terminated; an unconfirmed one stays visible as terminating", async () => {
    const { c, s3, handlers } = setup();
    handlers.ListMicrovms = () => ({ items: [{ microvmId: "microvm-1", state: "TERMINATING", imageArn: IMAGE_ARN, startedAt: NOW }] });
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: "TERMINATING" });
    const { p } = provider(c, s3);
    expect(await p.terminate(DEVBOX)).toMatchObject({ verified: false });
    expect((await p.list()).map((d) => [d.devboxId, d.state])).toEqual([[DEVBOX, "terminating"]]);
    handlers.GetMicrovm = () => ({ microvmId: "microvm-1", state: "TERMINATED" });
    expect(await p.terminate(DEVBOX)).toMatchObject({ verified: true });
    handlers.ListMicrovms = () => ({ items: [{ microvmId: "microvm-1", state: "TERMINATED", imageArn: IMAGE_ARN, startedAt: NOW }] });
    expect((await p.list()).map((d) => [d.devboxId, d.state])).toEqual([[DEVBOX, "terminated"]]);
  });

  it("terminates an unmanaged VM by its MicroVM id", async () => {
    const { c, s3, handlers } = setup();
    handlers.GetMicrovm = () => {
      throw new ResourceNotFoundException({ message: "gone", ...meta });
    };
    expect(await provider(c, s3).p.terminate("microvm-orphan")).toEqual({ verified: true, state: "terminated" });
    expect(c.calls).toEqual([
      { name: "TerminateMicrovm", input: { microvmIdentifier: "microvm-orphan" } },
      { name: "GetMicrovm", input: { microvmIdentifier: "microvm-orphan" } },
    ]);
    expect(s3.calls.some((x) => x.name === "PutObject")).toBe(false);
  });

  it("terminate is idempotent: unknown devbox and substrate not-found both succeed", async () => {
    const { c, handlers, s3, meta: read } = setup();
    const { p } = provider(c, s3);
    await expect(p.terminate("never-existed")).resolves.toEqual({ verified: true, state: "terminated" });
    handlers.TerminateMicrovm = () => {
      throw new ResourceNotFoundException({ message: "gone", ...meta });
    };
    await expect(p.terminate(DEVBOX)).resolves.toEqual({ verified: true, state: "terminated" });
    expect(read(DEVBOX).terminatedAt).toBe(NOW.toISOString());
  });

  it("suspend on a vanished VM raises DevboxNotFoundError; conflicts are transient", async () => {
    const { c, handlers, s3 } = setup();
    const { p } = provider(c, s3);
    handlers.SuspendMicrovm = () => {
      throw new ConflictException({ message: "already suspending", ...meta });
    };
    await expect(p.suspend!(DEVBOX)).rejects.toMatchObject({ kind: "transient" });
    handlers.SuspendMicrovm = () => {
      throw new ResourceNotFoundException({ message: "gone", ...meta });
    };
    await expect(p.suspend!(DEVBOX)).rejects.toBeInstanceOf(DevboxNotFoundError);
    await expect(p.resume!("unknown")).rejects.toBeInstanceOf(DevboxNotFoundError);
  });
});

describe("mappings", () => {
  it("covers every SDK MicroVM state", async () => {
    const { MicrovmState } = await import("@aws-sdk/client-lambda-microvms");
    for (const s of Object.values(MicrovmState)) expect(MICROVM_STATE_MAP[s]).toBeDefined();
  });

  it("maps unknown states to failed with a warning", () => {
    const warnings: string[] = [];
    expect(mapMicrovmState("HIBERNATING", (m) => warnings.push(m))).toBe("failed");
    expect(warnings).toHaveLength(1);
  });

  it("snaps memory to Lambda baselines", () => {
    expect([100, 512, 513, 2048, 3000, 8192, 32768].map(snapMemoryMiB)).toEqual([512, 512, 1024, 2048, 4096, 8192, 8192]);
  });

  it("picks the smallest baseline covering memory and disk", () => {
    const cases: [number, number, number][] = [[2048, 8, 2048], [2048, 9, 4096], [512, 16, 4096], [4096, 17, 8192], [8192, 1, 8192]];
    for (const [memoryMiB, diskGiB, want] of cases) expect(baselineMiBFor({ memoryMiB, diskGiB })).toBe(want);
    expect(() => baselineMiBFor({ memoryMiB: 2048, diskGiB: 33 })).toThrow(/maximum of 32 GiB/);
  });

  it("keeps build metadata under 256 chars", () => {
    const many = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`acme/repo-${i}`, "f".repeat(40)]));
    const enc = encodeBuildMeta({ recipe: "web", repoShas: many });
    expect(enc.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(enc)).toMatchObject({ recipe: "web", truncated: true });
    expect(decodeBuildMeta("hand-written description")).toBeUndefined();
  });

  it("parses image refs and image names from ARNs", () => {
    expect(imageNameFromArn(IMAGE_ARN)).toBe("pylot-devboxes-web");
    expect(imageNameFromArn(undefined)).toBeUndefined();
    expect(parseImageRef(`${IMAGE_ARN}@7`)).toEqual({ imageArn: IMAGE_ARN, imageVersion: "7" });
    expect(parseImageRef(IMAGE_ARN)).toEqual({ imageArn: IMAGE_ARN });
  });
});

describe("classifyError", () => {
  it("separates transient from permanent", () => {
    expect(classifyError(new ThrottlingException({ message: "t", ...meta }))).toBe("transient");
    expect(classifyError(new InternalServerException({ message: "t", ...meta }))).toBe("transient");
    expect(classifyError(new ValidationException({ message: "t", ...meta }))).toBe("permanent");
    expect(classifyError(new ResourceNotFoundException({ message: "t", ...meta }))).toBe("permanent");
    expect(classifyError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe("transient");
    expect(classifyError({ name: "Weird", $metadata: { httpStatusCode: 503 } })).toBe("transient");
    expect(classifyError({ name: "AccessDeniedException", $fault: "client" })).toBe("permanent");
    expect(classifyError(new DevboxProviderError("x", "transient"))).toBe("transient");
  });
});

describe("createProvider", () => {
  it("is the ProviderFactory entry point", () => {
    expect(createProvider).toBe(createLambdaMicrovmProvider);
    const p = createProvider({ region: "us-east-1", bucket: "b", executionRoleArn: ROLE, client: fakeClient({}), s3: fakeClient({}) });
    expect(p.name).toBe("lambda-microvm");
  });
});

describe("verified terminate and stateReason (U12, KTD5)", () => {
  const RUN_HOOK = "Run lifecycle hook timed out. Please check your hook endpoint and application logs for more details.";
  function world(states: (() => unknown)[], extra: Record<string, unknown> = {}) {
    const f = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
    let reads = 0;
    let elapsed = 0;
    const sleeps: number[] = [];
    const handlers: Record<string, Handler> = {
      TerminateMicrovm: () => ({}),
      GetMicrovm: () => (states[Math.min(reads++, states.length - 1)]!)(),
    };
    const c = fakeClient(handlers);
    const { p, warnings } = provider(c, f.s3, {
      now: () => new Date(NOW.getTime() + elapsed),
      sleep: async (ms: number) => {
        sleeps.push(ms);
        elapsed += ms;
      },
      random: () => 0.5,
      ...extra,
    });
    return { p, c, f, handlers, sleeps, warnings, elapsed: () => elapsed, reads: () => reads };
  }
  const vm = (state: string, stateReason?: string) => () => ({ microvmId: "microvm-1", state, imageArn: IMAGE_ARN, ...(stateReason ? { stateReason } : {}) });
  const notFound = () => () => {
    throw new ResourceNotFoundException({ message: "MicroVM not found: microvm-1", ...meta });
  };
  const throttled = () => () => {
    throw new ThrottlingException({ message: "Rate exceeded", ...meta });
  };

  it("normal terminate: polls to TERMINATED within the deadline, then records terminatedAt and the reason with a conditional write", async () => {
    const w = world([vm("RUNNING"), vm("TERMINATING", "Success."), vm("TERMINATED", "Success.")]);
    expect(await w.p.terminate(DEVBOX, { waitMs: 40_000 })).toEqual({ verified: true, state: "terminated", stateReason: "Success." });
    expect(w.c.calls.map((x) => x.name)).toEqual(["TerminateMicrovm", "GetMicrovm", "GetMicrovm", "GetMicrovm"]);
    // A full devbox id resolves by its own metadata object: no listing of either side.
    expect(w.f.s3.calls.some((x) => x.name === "ListObjectsV2")).toBe(false);
    expect(w.elapsed()).toBeLessThan(40_000);
    const puts = w.f.s3.calls.filter((x) => x.name === "PutObject");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.input.IfMatch).toBeDefined();
    expect(w.f.meta(DEVBOX)).toMatchObject({ terminatedAt: new Date(NOW.getTime() + w.elapsed()).toISOString(), stateReason: "Success." });
  });

  it("backs off with jitter between status reads, growing to a cap", async () => {
    const w = world([...Array.from({ length: 8 }, () => vm("TERMINATING", "Success.")), vm("TERMINATED", "Success.")]);
    expect(await w.p.terminate(DEVBOX, { waitMs: 120_000 })).toMatchObject({ verified: true });
    // Equal jitter at random 0.5: three quarters of 500 ms, x1.5 each step, capped at 5 s.
    expect(w.sleeps).toEqual([375, 562, 843, 1265, 1898, 2847, 3750, 3750]);
  });

  it("a vanished VM (not found) counts as verified", async () => {
    const w = world([notFound()]);
    expect(await w.p.terminate(DEVBOX, { waitMs: 40_000 })).toEqual({ verified: true, state: "terminated" });
    expect(w.f.meta(DEVBOX).terminatedAt).toBeDefined();
  });

  it("throttled terminate: the request is retried with backoff and still verified", async () => {
    const w = world([vm("TERMINATED", "Success.")]);
    let attempts = 0;
    w.handlers.TerminateMicrovm = () => {
      if (++attempts < 3) throttled()();
      return {};
    };
    expect(await w.p.terminate(DEVBOX, { waitMs: 40_000 })).toMatchObject({ verified: true, state: "terminated" });
    expect(attempts).toBe(3);
    // Full jitter at random 0.5: half of 500 ms, then half of 1000 ms.
    expect(w.sleeps).toEqual([250, 500]);
  });

  it("throttled status reads are retried until the deadline, never treated as gone", async () => {
    const w = world([throttled(), throttled(), vm("TERMINATED", "Success.")]);
    expect(await w.p.terminate(DEVBOX, { waitMs: 40_000 })).toMatchObject({ verified: true });
    expect(w.reads()).toBe(3);
  });

  it("a permanent terminate error is raised, not swallowed", async () => {
    const w = world([vm("RUNNING")]);
    w.handlers.TerminateMicrovm = () => {
      throw new ValidationException({ message: "bad id", ...meta });
    };
    await expect(w.p.terminate(DEVBOX, { waitMs: 40_000 })).rejects.toMatchObject({ kind: "permanent" });
    expect(w.f.s3.calls.some((x) => x.name === "PutObject")).toBe(false);
  });

  it("deadline passes while TERMINATING: unverified, last state reported, nothing marked terminated", async () => {
    const w = world([vm("TERMINATING", "Success.")]);
    expect(await w.p.terminate(DEVBOX, { waitMs: 40_000 })).toEqual({ verified: false, state: "terminating", stateReason: "Success." });
    expect(w.elapsed()).toBe(40_000);
    expect(w.f.s3.calls.some((x) => x.name === "PutObject")).toBe(false);
    // Still visible as live history: an unverified box is not hidden as terminated.
    expect(w.f.meta(DEVBOX).terminatedAt).toBeUndefined();
  });

  it("a status read hanging past the deadline is aborted shortly after it: unverified, no timer left", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const f = fakeS3({ [`devboxes/${DEVBOX}.json`]: metaFor(DEVBOX, "microvm-1") });
      const c = fakeClient({
        TerminateMicrovm: () => ({}),
        GetMicrovm: (_input, options) => new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener("abort", () => reject(new Error("SDK read aborted")), { once: true });
        }),
      });
      const { p } = provider(c, f.s3, { now: () => new Date() });
      const result = p.terminate(DEVBOX, { waitMs: 40_000 });
      await vi.advanceTimersByTimeAsync(42_000);
      expect(await result).toEqual({ verified: false });
      expect(vi.getTimerCount()).toBe(0);
      expect(f.s3.calls.some((x) => x.name === "PutObject")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without waitMs it requests and checks once", async () => {
    const w = world([vm("TERMINATING")]);
    expect(await w.p.terminate(DEVBOX)).toMatchObject({ verified: false, state: "terminating" });
    expect(w.c.calls.map((x) => x.name)).toEqual(["TerminateMicrovm", "GetMicrovm"]);
    expect(w.sleeps).toEqual([]);
  });

  it("run-hook-timeout box: get shows the reason, status persists it, and it survives AWS dropping the VM", async () => {
    const w = world([vm("TERMINATED", RUN_HOOK)]);
    const info = await w.p.get(DEVBOX);
    expect(info).toMatchObject({ state: "terminated", stateReason: RUN_HOOK });
    await w.p.recordStateReason!(DEVBOX, RUN_HOOK);
    expect(w.f.meta(DEVBOX).stateReason).toBe(RUN_HOOK);
    const puts = w.f.s3.calls.filter((x) => x.name === "PutObject");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.input.IfMatch).toBeDefined();
    // Recording the same reason again writes nothing.
    await w.p.recordStateReason!(DEVBOX, RUN_HOOK);
    expect(w.f.s3.calls.filter((x) => x.name === "PutObject")).toHaveLength(1);
    // About a day later AWS no longer knows the VM.
    w.handlers.GetMicrovm = notFound();
    expect(await w.p.get(DEVBOX)).toMatchObject({ state: "terminated", stateReason: RUN_HOOK });
    // list() only displays the persisted reason; it never writes.
    w.handlers.ListMicrovms = () => ({ items: [] });
    const before = w.f.s3.calls.filter((x) => x.name === "PutObject").length;
    expect((await w.p.list()).find((d) => d.devboxId === DEVBOX)).toMatchObject({ stateReason: RUN_HOOK });
    expect(w.f.s3.calls.filter((x) => x.name === "PutObject")).toHaveLength(before);
  });

  it("recordStateReason never clobbers a concurrent writer and ignores unknown ids", async () => {
    const w = world([vm("TERMINATED", RUN_HOOK)]);
    const get = w.f.handlers.GetObject!;
    let n = 0;
    w.f.handlers.GetObject = async (i) => {
      const res = await get(i);
      if (n++ === 0) w.f.put(i.Key, JSON.stringify({ ...w.f.meta(DEVBOX), tags: { team: "late" } }));
      return res;
    };
    await w.p.recordStateReason!(DEVBOX, RUN_HOOK);
    expect(w.f.meta(DEVBOX)).toMatchObject({ stateReason: RUN_HOOK, tags: { team: "late" } });
    await expect(w.p.recordStateReason!("never-existed", RUN_HOOK)).resolves.toBeUndefined();
  });

  it("recordTerminated: a rerun of down after an unverified result marks terminatedAt and the reason once the VM reads TERMINATED", async () => {
    const w = world([vm("TERMINATED", "Success.")]);
    expect(w.f.meta(DEVBOX).terminatedAt).toBeUndefined();
    await w.p.recordTerminated!(DEVBOX);
    expect(w.c.calls.map((x) => x.name)).toEqual(["GetMicrovm"]);
    const puts = w.f.s3.calls.filter((x) => x.name === "PutObject");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.input.IfMatch).toBeDefined();
    expect(w.f.meta(DEVBOX)).toMatchObject({ terminatedAt: NOW.toISOString(), stateReason: "Success." });
    // Already marked: no second write.
    await w.p.recordTerminated!(DEVBOX);
    expect(w.f.s3.calls.filter((x) => x.name === "PutObject")).toHaveLength(1);
  });

  it("recordTerminated marks a vanished VM, never a live one, and ignores unknown ids", async () => {
    const gone = world([notFound()]);
    await gone.p.recordTerminated!(DEVBOX);
    expect(gone.f.meta(DEVBOX).terminatedAt).toBe(NOW.toISOString());
    const live = world([vm("TERMINATING", "Success.")]);
    await live.p.recordTerminated!(DEVBOX);
    expect(live.f.meta(DEVBOX).terminatedAt).toBeUndefined();
    expect(live.f.s3.calls.some((x) => x.name === "PutObject")).toBe(false);
    await expect(live.p.recordTerminated!("never-existed")).resolves.toBeUndefined();
  });
});

describe("runtime version and capabilities (KTD4)", () => {
  const CAPS = { version: "2.1.0", capabilities: ["status.runtime", "turn.sse.resume"] };
  const shas = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`acme/repo-${i}`, "f".repeat(40)]));

  it("records the runtime version in build metadata", () => {
    const enc = encodeBuildMeta({ recipe: "web", repoShas: { "acme/web": "a".repeat(40) }, runtimeVersion: "2.1.0" });
    expect(decodeBuildMeta(enc)).toEqual({ recipe: "web", repoShas: { "acme/web": "a".repeat(40) }, runtimeVersion: "2.1.0" });
    expect(decodeBuildMeta(encodeBuildMeta({ recipe: "web", repoShas: {} }))).toEqual({ recipe: "web", repoShas: {} });
  });

  it("shortens repo SHAs first, then drops them, and keeps the runtime version within 256 chars", () => {
    const four = encodeBuildMeta({ recipe: "web", repoShas: shas(4), runtimeVersion: "2.1.0" });
    expect(four.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(four)).toEqual({ recipe: "web", repoShas: Object.fromEntries(Object.keys(shas(4)).map((k) => [k, "f".repeat(12)])), runtimeVersion: "2.1.0", truncated: true });
    const ten = encodeBuildMeta({ recipe: "web", repoShas: shas(10), runtimeVersion: "2.1.0" });
    expect(ten.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(ten)).toEqual({ recipe: "web", repoShas: {}, runtimeVersion: "2.1.0", truncated: true });
  });

  it("records the harness set (KTD12) and keeps it when repo SHAs and the runtime version are dropped", () => {
    expect(decodeBuildMeta(encodeBuildMeta({ recipe: "web", repoShas: {}, harnesses: ["claude"] }))).toEqual({ recipe: "web", repoShas: {}, harnesses: ["claude"] });
    const ten = encodeBuildMeta({ recipe: "web", repoShas: shas(10), runtimeVersion: "2.1.0", harnesses: ["claude", "codex"] });
    expect(ten.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(ten)).toEqual({ recipe: "web", repoShas: {}, runtimeVersion: "2.1.0", harnesses: ["claude", "codex"], truncated: true });
    const longName = encodeBuildMeta({ recipe: "r".repeat(200), repoShas: shas(2), runtimeVersion: "2.1.0-" + "x".repeat(40), harnesses: ["codex"] });
    expect(longName.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(longName)?.harnesses).toEqual(["codex"]);
    // A legacy description has no marker; an unknown harness name is dropped, never trusted.
    expect(decodeBuildMeta(encodeBuildMeta({ recipe: "web", repoShas: {} }))?.harnesses).toBeUndefined();
    expect(decodeBuildMeta('pylot-devboxes {"r":"web","s":{},"h":["claude","opencode"]}')?.harnesses).toEqual(["claude"]);
  });

  it("keeps the image secret marker when everything else is dropped; a description without it is unrecorded, never none", () => {
    const longest = "r".repeat(63);
    const baked = encodeBuildMeta({ recipe: longest, repoShas: shas(10), runtimeVersion: "2.1.0-" + "x".repeat(40), harnesses: ["claude", "codex"], secrets: { kind: "baked", artifactId: ARTIFACT } });
    expect(baked.length).toBeLessThanOrEqual(256);
    expect(decodeBuildMeta(baked)?.secrets).toEqual({ kind: "baked", artifactId: ARTIFACT });
    expect(decodeBuildMeta(encodeBuildMeta({ recipe: "web", repoShas: {}, secrets: { kind: "none" } }))?.secrets).toEqual({ kind: "none" });
    expect(decodeBuildMeta(encodeBuildMeta({ recipe: "web", repoShas: {} }))?.secrets).toBeUndefined();
    expect(decodeBuildMeta('pylot-devboxes {"r":"web","s":{},"k":"../not-an-id"}')?.secrets).toBeUndefined();
  });

  it("buildImage records the recipe's computed harness set; getBuild reads it back", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      UpdateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "5", updatedAt: NOW }),
      GetMicrovmImageVersion: (i) => ({ imageArn: IMAGE_ARN, imageVersion: i.imageVersion, state: "SUCCESSFUL", createdAt: NOW, description: client.calls.find((c) => c.name === "UpdateMicrovmImage")!.input.description }),
    });
    const { p } = provider(client, s3);
    const ref = await p.buildImage({ recipe, runtimeBundle: createZip([{ path: "main.js", data: "x" }]), repoShas: {} });
    expect(ref.harnesses).toEqual(["claude"]);
    expect((await p.getBuild("web@5")).harnesses).toEqual(["claude"]);
  });

  it("buildImage writes the bundle's runtime version into the version description; getBuild reads it back", async () => {
    const s3 = fakeClient({ PutObject: () => ({}) });
    const client = fakeClient({
      ListMicrovmImages: () => ({ items: [{ name: "pylot-devboxes-web", imageArn: IMAGE_ARN }] }),
      UpdateMicrovmImage: () => ({ imageArn: IMAGE_ARN, imageVersion: "4", updatedAt: NOW }),
      GetMicrovmImageVersion: (i) => ({ imageArn: IMAGE_ARN, imageVersion: i.imageVersion, state: "SUCCESSFUL", createdAt: NOW, description: client.calls.find((c) => c.name === "UpdateMicrovmImage")!.input.description }),
    });
    const { p } = provider(client, s3);
    const bundle = createZip([{ path: "main.js", data: "x" }]);
    const ref = await p.buildImage({ recipe, runtimeBundle: bundle, repoShas: { "acme/web": "a".repeat(40) }, runtimeVersion: "2.1.0" });
    expect(ref.runtimeVersion).toBe("2.1.0");
    expect(client.calls.find((c) => c.name === "UpdateMicrovmImage")!.input.description).toBe(encodeBuildMeta({ recipe: "web", repoShas: { "acme/web": "a".repeat(40) }, runtimeVersion: "2.1.0", harnesses: recipe.harness.install, secrets: { kind: "none" } }));
    expect(await p.getBuild("web@4")).toMatchObject({ runtimeVersion: "2.1.0", repoShas: { "acme/web": "a".repeat(40) } });
  });

  it("recordRuntime writes the capability report into metadata and get exposes it", async () => {
    const { s3, meta } = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a", { runtimeControlToken: "c".repeat(64) }) });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-a", state: "RUNNING", imageArn: IMAGE_ARN }) });
    const { p } = provider(client, s3);
    expect((await p.get("dev-a"))!.runtime).toBeUndefined();
    await p.recordRuntime!("dev-a", CAPS);
    expect(meta("dev-a")).toMatchObject({ runtime: CAPS, runtimeControlToken: "c".repeat(64) });
    const info = await p.get("dev-a");
    expect(info!.runtime).toEqual(CAPS);
    expect(JSON.stringify(info)).not.toContain("c".repeat(64));
  });

  it("records a legacy runtime as null, so a suspended box needs no probe", async () => {
    const { s3, meta } = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a") });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-a", state: "SUSPENDED", imageArn: IMAGE_ARN }) });
    const { p } = provider(client, s3);
    await p.recordRuntime!("dev-a", null);
    expect(meta("dev-a").runtime).toBeNull();
    expect(await p.get("dev-a")).toMatchObject({ state: "suspended", runtime: null });
  });

  it("recordRuntime ignores unknown devboxes and unmanaged VMs, and makes no MicroVM call", async () => {
    const { s3, objects } = fakeS3({});
    const client = fakeClient({});
    const { p } = provider(client, s3);
    await p.recordRuntime!("nobody", CAPS);
    await p.recordRuntime!("microvm-orphan", CAPS);
    expect(objects.size).toBe(0);
    expect(client.calls).toEqual([]);
  });

  /** After each metadata read of `id`, let a concurrent writer change the object before the caller writes. */
  function interleave(f: ReturnType<typeof fakeS3>, id: string, change: (m: Record<string, unknown>) => Record<string, unknown>, times = Infinity) {
    const get = f.handlers.GetObject!;
    let n = 0;
    f.handlers.GetObject = async (i) => {
      const res = await get(i);
      if (i.Key === `devboxes/${id}.json` && n++ < times) f.put(i.Key, JSON.stringify(change(f.meta(id))));
      return res;
    };
  }
  const puts = (f: ReturnType<typeof fakeS3>) => f.s3.calls.filter((c) => c.name === "PutObject");

  it("recordRuntime never drops a terminatedAt written concurrently by terminate (conditional write)", async () => {
    const f = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a") });
    interleave(f, "dev-a", (m) => ({ ...m, terminatedAt: NOW.toISOString() }), 1);
    const { p } = provider(fakeClient({}), f.s3);
    await p.recordRuntime!("dev-a", CAPS);
    expect(f.meta("dev-a").terminatedAt).toBe(NOW.toISOString());
    // The re-read sees the terminated marker: a terminated box needs no capability record.
    expect(f.meta("dev-a").runtime).toBeUndefined();
    expect(puts(f)).toHaveLength(1);
    expect(puts(f)[0]!.input.IfMatch).toBeDefined();
  });

  it("recordRuntime re-reads and retries once after a 412, merging only the runtime field", async () => {
    const f = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a") });
    interleave(f, "dev-a", (m) => ({ ...m, tags: { team: "late-writer" } }), 1);
    const { p } = provider(fakeClient({}), f.s3);
    await p.recordRuntime!("dev-a", CAPS);
    expect(f.meta("dev-a")).toMatchObject({ runtime: CAPS, tags: { team: "late-writer" } });
    expect(puts(f)).toHaveLength(2);
  });

  it("recordRuntime treats a 409 ConditionalRequestConflict like a 412", async () => {
    const f = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a") });
    const put = f.handlers.PutObject!;
    let n = 0;
    f.handlers.PutObject = (i) => {
      if (n++ === 0) throw Object.assign(new Error("conflict"), { name: "ConditionalRequestConflict", $metadata: { httpStatusCode: 409 } });
      return put(i);
    };
    const { p } = provider(fakeClient({}), f.s3);
    await p.recordRuntime!("dev-a", CAPS);
    expect(f.meta("dev-a").runtime).toEqual(CAPS);
    expect(puts(f)).toHaveLength(2);
  });

  it("recordRuntime gives up silently on a persistent conflict, writing nothing", async () => {
    const f = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a") });
    interleave(f, "dev-a", (m) => ({ ...m, tags: { seq: String(Math.random()) } }));
    const { p } = provider(fakeClient({}), f.s3);
    await expect(p.recordRuntime!("dev-a", CAPS)).resolves.toBeUndefined();
    expect(f.meta("dev-a").runtime).toBeUndefined();
    expect(puts(f)).toHaveLength(2);
  });

  it("recordRuntime writes nothing when the runtime is already recorded or the devbox is terminated", async () => {
    const f = fakeS3({
      "devboxes/dev-a.json": metaFor("dev-a", "microvm-a", { runtime: CAPS }),
      "devboxes/dev-b.json": metaFor("dev-b", "microvm-b", { terminatedAt: NOW.toISOString() }),
      "devboxes/dev-c.json": metaFor("dev-c", "microvm-c", { runtime: null }),
    });
    const { p } = provider(fakeClient({}), f.s3);
    await p.recordRuntime!("dev-a", { ...CAPS, capabilities: [...CAPS.capabilities] });
    await p.recordRuntime!("dev-b", CAPS);
    await p.recordRuntime!("dev-c", null);
    expect(puts(f)).toHaveLength(0);
    expect(f.meta("dev-b").runtime).toBeUndefined();
  });

  it("ignores a malformed capability report in metadata", async () => {
    const { s3 } = fakeS3({ "devboxes/dev-a.json": metaFor("dev-a", "microvm-a", { runtime: { version: 3, capabilities: "all" } }) });
    const client = fakeClient({ GetMicrovm: () => ({ microvmId: "microvm-a", state: "RUNNING", imageArn: IMAGE_ARN }) });
    expect((await provider(client, s3).p.get("dev-a"))!.runtime).toBeUndefined();
  });
});
