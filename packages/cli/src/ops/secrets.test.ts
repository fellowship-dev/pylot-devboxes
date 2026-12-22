import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROKER_ROUTES } from "@pylot-devboxes/core";
import { signSessionToken } from "@pylot-devboxes/broker";
import { KEY, PREFIX, event, operatorFetch, world } from "@pylot-devboxes/broker/test-support/aws-fakes";
import type { BuildRef, DevboxInfo, DevboxProvider, DevboxState, WorkloadSecretListRequest } from "@pylot-devboxes/core";
import { sigv4BrokerClient, type BrokerClient } from "../broker-client.js";
import { fsRecipeStore } from "../recipes.js";
import { prepareBuild, secretInventory, syncRecipes, type SecretUsageRow } from "./secrets.js";

/**
 * The one usage calculation, driven end to end: the real CLI broker client
 * against the real operator broker (Secrets Manager and S3 faked at the SDK
 * boundary), recipes from real YAML files, and provider inventories whose
 * coverage the test controls. No verdict is supplied by a fake.
 */

const URL = "https://operator.lambda-url.us-east-1.on.aws";
const T0 = new Date("2026-06-01T00:00:00Z");

async function recipesDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pd-sync-"));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return dir;
}

const yaml = (name: string, secrets: string, extra = "") => `name: ${name}\nrepos:\n  - repo: acme/${name}\n${secrets ? `secrets:\n${secrets}\n` : ""}${extra}`;
const WEB = yaml("web", "  A: env\n  B: env");
const WEB_A_ONLY = yaml("web", "  A: env");
const BAKER = yaml("baker", "  TOKEN: env\n  PROXIED:\n    proxy:\n      host: api.example.com\n      baseUrlEnv: PROXY_URL", "source: bake\nbake:\n  secrets: true\n");

function region(name = "us-east-1") {
  const devboxes: DevboxInfo[] = [];
  const builds: BuildRef[] = [];
  const fail: { list?: Error; builds?: Error } = {};
  const provider = {
    name: "fake",
    async list() {
      if (fail.list) throw fail.list;
      return devboxes;
    },
    async listBuilds() {
      if (fail.builds) throw fail.builds;
      return builds;
    },
  } as unknown as DevboxProvider;
  // The profile name and the provider's actual region coincide here.
  return { name, region: name, devboxes, builds, fail, provider: async () => provider };
}

function harness(regions = [region()]) {
  const w = world();
  const broker: BrokerClient = sigv4BrokerClient({ url: URL, credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch: operatorFetch(w.operator), clientVersion: "9.9.9" });
  const inventory = (req: WorkloadSecretListRequest = {}) => secretInventory({ broker, regions, now: () => new Date() }, req);
  const sync = async (dir: string) => syncRecipes(broker, fsRecipeStore(dir), { clientVersion: "9.9.9" });
  const up = async (devboxId: string, recipe: string, dir: string, ttlSeconds = 600) => {
    const r = await fsRecipeStore(dir).load(recipe);
    const { workloadDeclaration, secretNames } = await import("@pylot-devboxes/core");
    return broker.createSession({ devboxId, recipe, repos: r.repos.map((x) => x.repo), harness: "claude", harnessAccess: "direct", secrets: secretNames(r), ttlSeconds, declaration: workloadDeclaration(r) });
  };
  return { w, broker, regions, r: regions[0]!, inventory, sync, up };
}

const box = (devboxId: string, recipe: string, state: DevboxState): DevboxInfo => ({ devboxId, providerId: `mv-${devboxId}`, recipe, harness: "claude", state, createdAt: T0.toISOString(), tags: {} });
const build = (recipe: string, over: Partial<BuildRef> = {}): BuildRef => ({ buildId: `${recipe}@${randomUUID().slice(0, 4)}`, recipe, imageRef: `img-${recipe}`, status: "succeeded", createdAt: T0.toISOString(), ...over });
function rowOf(rows: SecretUsageRow[], recipe: string, key: string): SecretUsageRow {
  const r = rows.find((x) => x.recipe === recipe && x.key === key);
  expect(r, `${recipe}/${key}`).toBeDefined();
  return r!;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("recipe sync (R1)", () => {
  it("publishes the whole directory, dormant recipes included, and a later full sync removes stale references without deleting secrets", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "web", { A: "a", B: "b" });
    const dir = await recipesDir({ "web.yaml": WEB, "dormant.yaml": yaml("dormant", "  D: env") });
    const first = await h.sync(dir);
    expect(first).toMatchObject({ revision: 1, previousRevision: 0, recipesAdded: ["dormant", "web"], added: [{ recipe: "dormant", key: "D" }, { recipe: "web", key: "A" }, { recipe: "web", key: "B" }] });
    await writeFile(join(dir, "web.yaml"), WEB_A_ONLY);
    const second = await h.sync(dir);
    expect(second).toMatchObject({ revision: 2, removed: [{ recipe: "web", key: "B" }], added: [] });
    expect(JSON.parse(h.w.asm.current(PREFIX + "web")!)).toEqual({ A: "a", B: "b" });
  });

  it("an invalid file, an absent directory, a duplicate name or a stale revision never replaces the snapshot", async () => {
    const h = harness();
    const good = await recipesDir({ "web.yaml": WEB });
    expect((await h.sync(good)).revision).toBe(1);
    const invalid = await recipesDir({ "web.yaml": WEB_A_ONLY, "broken.yaml": "name: broken\nrepos: [\n" });
    await expect(h.sync(invalid)).rejects.toThrow(/broken\.yaml/);
    await expect(h.sync(join(good, "does-not-exist"))).rejects.toThrow(/does not exist/);
    const dup = await recipesDir({ "web.yaml": WEB_A_ONLY, "web.yml": WEB_A_ONLY });
    await expect(h.sync(dup)).rejects.toThrow(/more than once|duplicate/);
    expect((await h.broker.declarations()).revision).toBe(1);
    // Another operator publishes between this sync's read and its write: this one conflicts instead of replacing it.
    const theirs = await recipesDir({ "web.yaml": WEB, "api.yaml": yaml("api", "  K: env") });
    const racing = sigv4BrokerClient({
      url: URL,
      credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }),
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith("/declarations/sync")) await syncRecipes(h.broker, fsRecipeStore(theirs), {});
        return operatorFetch(h.w.operator)(input, init);
      }) as typeof fetch,
    });
    await expect(syncRecipes(racing, fsRecipeStore(await recipesDir({ "web.yaml": WEB_A_ONLY })), {})).rejects.toThrow(/revision/);
    const now = await h.broker.declarations();
    expect([now.revision, Object.keys(now.recipes)]).toEqual([2, ["api", "web"]]);
    expect(now.recipes.web).toEqual({ secrets: { A: "env", B: "env" }, bakeSecrets: false });
  });
});

describe("usage (R3, R5, AE2)", () => {
  it("AE2: a dormant registered recipe is a consumer with zero boxes; exact complete zero references are orphan in overview and detail", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "web", { A: "a", STRAY: "s" });
    await h.sync(await recipesDir({ "web.yaml": WEB_A_ONLY }));
    const all = await h.inventory();
    expect(rowOf(all.rows, "web", "A")).toMatchObject({ declared: "declared", usage: "in_use", assignments: [], artifacts: [] });
    expect(rowOf(all.rows, "web", "STRAY")).toMatchObject({ declared: "undeclared", usage: "orphan", gaps: [] });
    expect(all.coverage.runtime).toEqual([{ region: "us-east-1", devboxes: "complete", builds: "complete" }]);
    for (const req of [{ key: "STRAY" }, { recipe: "web", key: "STRAY" }, { recipe: "web" }]) {
      expect(rowOf((await h.inventory(req)).rows, "web", "STRAY").usage, JSON.stringify(req)).toBe("orphan");
    }
  });

  it("incomplete runtime, artifact or declaration coverage is unknown, never zero", async () => {
    const r = region();
    const h = harness([r, region("us-west-2")]);
    h.w.asm.seed(PREFIX + "web", { A: "a", STRAY: "s" });
    // No declaration snapshot at all (the bundle is out of band, so only a qualified list reads it).
    expect(rowOf((await h.inventory({ recipe: "web" })).rows, "web", "STRAY")).toMatchObject({ declared: "unknown", usage: "unknown", gaps: [expect.stringContaining("no recipe declarations")] });
    expect((await h.inventory()).rows).toEqual([]);
    await h.sync(await recipesDir({ "web.yaml": WEB_A_ONLY }));
    expect(rowOf((await h.inventory()).rows, "web", "STRAY").usage).toBe("orphan");
    h.regions[1]!.fail.list = new Error("AccessDenied: synthetic");
    let inv = await h.inventory();
    expect(rowOf(inv.rows, "web", "STRAY")).toMatchObject({ usage: "unknown", gaps: [expect.stringContaining("us-west-2")] });
    expect(inv.coverage.runtime[1]).toMatchObject({ region: "us-west-2", devboxes: "unavailable" });
    // The declared key stays in use whatever the gaps.
    expect(rowOf(inv.rows, "web", "A").usage).toBe("in_use");
    delete h.regions[1]!.fail.list;
    r.fail.builds = new Error("throttled");
    inv = await h.inventory();
    expect(rowOf(inv.rows, "web", "STRAY").usage).toBe("unknown");
    delete r.fail.builds;
    h.w.s3.objects.set("workload-secrets/assignments/garbled.json", { body: "{", etag: '"g"' });
    expect(rowOf((await h.inventory()).rows, "web", "STRAY").usage).toBe("unknown");
  });

  it("a changed running recipe keeps its original assignment and versions, separately from the latest declaration", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "web", { A: "a1", B: "b1" });
    const dir = await recipesDir({ "web.yaml": WEB });
    await h.sync(dir);
    const v1 = h.w.asm.holder(PREFIX + "web");
    const s = await h.up("box1", "web", dir, 600);
    h.r.devboxes.push(box("box1", "web", "ready"));
    await writeFile(join(dir, "web.yaml"), WEB_A_ONLY);
    await h.sync(dir);
    // Past the session's expiry, the running box still owns its original names.
    vi.setSystemTime(Date.parse(s.expiresAt) + 60_000);
    const inv = await h.inventory();
    const b = rowOf(inv.rows, "web", "B");
    expect(b).toMatchObject({ declared: "undeclared", usage: "in_use", assignments: [expect.objectContaining({ devboxId: "box1", names: ["A", "B"], checkedVersionId: v1, declarationRevision: 1, owner: "live" })] });
    expect(inv.declarations.revision).toBe(2);
  });

  it("suspended owners count; an ended session leaves restore state unknown; a box with no recorded assignment is unknown", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "web", { A: "a" });
    h.w.asm.seed(PREFIX + "old", { LEGACY_KEY: "l" });
    const dir = await recipesDir({ "web.yaml": WEB_A_ONLY, "old.yaml": yaml("old", "") });
    await h.sync(dir);
    const s = await h.up("box1", "web", dir, 600);
    // Authorized and unexpired, with no live VM seen: still a valid assignment.
    let a = rowOf((await h.inventory({ recipe: "web" })).rows, "web", "A");
    expect(a.assignments[0]).toMatchObject({ owner: "authorized" });
    // A session of a recipe without secrets names no key, so no row carries it; the inventory still does.
    await h.up("box-plain", "old", dir, 600);
    expect((await h.inventory({ recipe: "old" })).assignments).toEqual([expect.objectContaining({ devboxId: "box-plain", names: [], owner: "authorized", deliveries: [] })]);
    await writeFile(join(dir, "web.yaml"), yaml("web", ""));
    await h.sync(dir);
    vi.setSystemTime(Date.parse(s.expiresAt) + 60_000);
    h.r.devboxes.push(box("box1", "web", "suspended"));
    a = rowOf((await h.inventory({ recipe: "web" })).rows, "web", "A");
    expect(a).toMatchObject({ usage: "in_use", assignments: [expect.objectContaining({ owner: "suspended" })] });
    h.r.devboxes[0] = box("box1", "web", "terminated");
    a = rowOf((await h.inventory({ recipe: "web" })).rows, "web", "A");
    expect(a).toMatchObject({ usage: "unknown", assignments: [expect.objectContaining({ owner: "ended" })] });
    // A box from before assignments were recorded: any key of its recipe may have been delivered.
    h.r.devboxes.push(box("box-legacy", "old", "terminated"));
    expect(rowOf((await h.inventory({ recipe: "old" })).rows, "old", "LEGACY_KEY")).toMatchObject({ usage: "unknown", gaps: [expect.stringContaining("box-legacy")] });
  });

  it("retained secret-bearing bake artifacts count; removed ones do not; legacy or unrecorded ones are unknown", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "baker", { TOKEN: "t1", PROXIED: "p" });
    const dir = await recipesDir({ "baker.yaml": BAKER });
    await h.sync(dir);
    const prepared = await prepareBuild(h.broker, await fsRecipeStore(dir).load("baker"), { region: "us-east-1" });
    expect(prepared).toMatchObject({ artifactId: expect.any(String), versionId: h.w.asm.holder(PREFIX + "baker") });
    // The recipe stops declaring TOKEN; the image built from it still holds TOKEN.
    await writeFile(join(dir, "baker.yaml"), yaml("baker", "  PROXIED:\n    proxy:\n      host: api.example.com\n      baseUrlEnv: PROXY_URL"));
    await h.sync(dir);
    const baked = build("baker", { secrets: { kind: "baked", artifactId: prepared!.artifactId } });
    h.r.builds.push(baked);
    let t = rowOf((await h.inventory()).rows, "baker", "TOKEN");
    expect(t).toMatchObject({ declared: "undeclared", usage: "in_use", artifacts: [expect.objectContaining({ artifactId: prepared!.artifactId, names: ["TOKEN"], retention: "retained", buildIds: [baked.buildId] })] });
    h.r.builds[0] = { ...baked, removed: true };
    t = rowOf((await h.inventory()).rows, "baker", "TOKEN");
    expect(t).toMatchObject({ usage: "orphan", artifacts: [expect.objectContaining({ retention: "removed" })] });
    // A build from before the marker: whether it holds secrets is not recorded.
    h.r.builds.push(build("baker"));
    expect(rowOf((await h.inventory()).rows, "baker", "TOKEN")).toMatchObject({ usage: "unknown", gaps: [expect.stringContaining("does not record")] });
    h.r.builds.pop();
    h.r.builds.push(build("baker", { secrets: { kind: "baked", artifactId: randomUUID() } }));
    expect(rowOf((await h.inventory()).rows, "baker", "TOKEN").usage).toBe("unknown");
    h.r.builds.pop();
    h.r.builds.push(build("baker", { secrets: { kind: "none" } }));
    expect(rowOf((await h.inventory()).rows, "baker", "TOKEN").usage).toBe("orphan");
  });

  it("an old valid token with no assignment record and no VM cannot deliver, so a complete empty inventory's orphan is truthful", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "web", { A: "a" });
    await h.sync(await recipesDir({ "web.yaml": yaml("web", "") }));
    const now = Math.floor(Date.now() / 1000);
    // Minted by the API 2 broker before this deployment: a session created, a boot that never happened.
    const legacy = signSessionToken({ sub: "box-never-booted", recipe: "web", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: ["A"], restore: ["box-never-booted"], scope: "full", iat: now - 60, exp: now + 3600 }, KEY);
    const r = await h.w.devbox().handle(event(BROKER_ROUTES.env, undefined, { token: legacy }));
    expect([r.statusCode, JSON.parse(r.body!).error.code]).toEqual([403, "grant_unrecorded"]);
    expect(h.w.asm.bundleCalls().filter((c) => c.op === "GetSecretValue")).toEqual([]);
    const inv = await h.inventory({ recipe: "web" });
    expect(rowOf(inv.rows, "web", "A")).toMatchObject({ usage: "orphan", assignments: [], gaps: [] });
  });

  it("U3-1: an artifact counts as removed only from a complete listing of its own build region; elsewhere it is unknown", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "baker", { TOKEN: "t1" });
    const dir = await recipesDir({ "baker.yaml": BAKER });
    await h.sync(dir);
    const recipe = await fsRecipeStore(dir).load("baker");
    // Built in a region this CLI does not configure, though the same broker serves it.
    const elsewhere = await prepareBuild(h.broker, recipe, { region: "eu-west-1" });
    await writeFile(join(dir, "baker.yaml"), yaml("baker", ""));
    await h.sync(dir);
    let t = rowOf((await h.inventory()).rows, "baker", "TOKEN");
    expect(t).toMatchObject({ usage: "unknown", artifacts: [expect.objectContaining({ artifactId: elsewhere!.artifactId, targetRegion: "eu-west-1", retention: "unknown" })] });
    expect(t.gaps).toContainEqual(expect.stringContaining("eu-west-1"));
    // Its own region configured, but its build listing unavailable: still unknown.
    const r = region("eu-west-1");
    r.fail.builds = new Error("throttled");
    const inv = await secretInventory({ broker: h.broker, regions: [region(), r], now: () => new Date() }, {});
    expect(rowOf(inv.rows, "baker", "TOKEN")).toMatchObject({ usage: "unknown", artifacts: [expect.objectContaining({ retention: "unknown" })] });
    // A complete listing of its own region without any build of it: absence is not proof of removal (still building, or gone).
    delete r.fail.builds;
    let done = await secretInventory({ broker: h.broker, regions: [region(), r], now: () => new Date() }, {});
    expect(rowOf(done.rows, "baker", "TOKEN")).toMatchObject({ usage: "unknown", artifacts: [expect.objectContaining({ retention: "unknown" })] });
    // A positive removed marker there, with complete coverage and nothing else referring: removed, so orphan.
    r.builds.push(build("baker", { secrets: { kind: "baked", artifactId: elsewhere!.artifactId }, removed: true }));
    done = await secretInventory({ broker: h.broker, regions: [region(), r], now: () => new Date() }, {});
    expect(rowOf(done.rows, "baker", "TOKEN")).toMatchObject({ usage: "orphan", artifacts: [expect.objectContaining({ retention: "removed" })], gaps: [] });
    r.builds.length = 0;
    // A record from before targets were recorded: where its image is is unknown, never removed.
    const legacy = { schema: "pylot.workload-secrets.artifact.v1", artifactId: randomUUID(), recipe: "baker", names: ["TOKEN"], versionId: "v-legacy", declarationRevision: 1, recordedAt: new Date().toISOString() };
    h.w.s3.objects.set(`workload-secrets/artifacts/${legacy.artifactId}.json`, { body: JSON.stringify(legacy), etag: '"l"' });
    t = rowOf((await secretInventory({ broker: h.broker, regions: [region(), r], now: () => new Date() }, {})).rows, "baker", "TOKEN");
    expect(t).toMatchObject({ usage: "unknown" });
    expect(t.gaps).toContainEqual(`artifact ${legacy.artifactId} does not record the region its image was built in`);
  });

  it("a prepared artifact whose build is not listed yet keeps its key from orphan when a sync drops the name before the image is visible", async () => {
    const h = harness();
    h.w.asm.seed(PREFIX + "baker", { TOKEN: "t1", STRAY: "s" });
    const dir = await recipesDir({ "baker.yaml": BAKER });
    await h.sync(dir);
    // The build pins and records artifact A, then a full sync drops TOKEN before the provider lists any image of A.
    const prepared = await prepareBuild(h.broker, await fsRecipeStore(dir).load("baker"), { region: "us-east-1" });
    await writeFile(join(dir, "baker.yaml"), yaml("baker", ""));
    expect((await h.sync(dir)).removed).toContainEqual({ recipe: "baker", key: "TOKEN" });
    const t = rowOf((await h.inventory()).rows, "baker", "TOKEN");
    expect(h.r.builds).toEqual([]);
    expect(t).toMatchObject({ declared: "undeclared", usage: "unknown", artifacts: [expect.objectContaining({ artifactId: prepared!.artifactId, retention: "unknown" })] });
    expect(t.gaps).toContainEqual(expect.stringContaining(prepared!.artifactId));
    // A fresh key nothing ever referenced is still orphan.
    expect(rowOf((await h.inventory()).rows, "baker", "STRAY")).toMatchObject({ usage: "orphan", gaps: [] });
  });

  it("U3-2: a secret-bearing build is refused while the bundle has no current version; nothing is recorded or built unpinned", async () => {
    const h = harness();
    const dir = await recipesDir({ "baker.yaml": BAKER });
    await h.sync(dir);
    await expect(prepareBuild(h.broker, await fsRecipeStore(dir).load("baker"), { region: "us-east-1" })).rejects.toThrow(/no current version/);
    expect((await h.broker.listWorkloadSecrets({ recipe: "baker" })).artifacts).toEqual([]);
  });

  it("a non-baking build prepares no artifact, and a stale build declaration is refused with the sync instruction", async () => {
    const h = harness();
    const dir = await recipesDir({ "web.yaml": WEB });
    await h.sync(dir);
    expect(await prepareBuild(h.broker, await fsRecipeStore(dir).load("web"), { region: "us-east-1" })).toBeUndefined();
    await writeFile(join(dir, "web.yaml"), WEB_A_ONLY);
    await expect(prepareBuild(h.broker, await fsRecipeStore(dir).load("web"), { region: "us-east-1" })).rejects.toThrow(/pylot devbox recipe sync/);
  });
});
