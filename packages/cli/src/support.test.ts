import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readZip, RecipeError } from "@pylot-devboxes/core";
import { runtimeBundler, type BundleFs } from "./bundle.js";
import { duration, renderEvent, shortShas, style, table } from "./format.js";
import { loadProvider } from "./providers.js";
import { fsRecipeStore } from "./recipes.js";

const recipeYaml = `name: web
repos:
  - repo: acme/web
services: [postgres]
`;

describe("recipes", () => {
  it("loads by name, validates, and lists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pd-recipes-"));
    await writeFile(join(dir, "web.yaml"), recipeYaml);
    await writeFile(join(dir, "bad.yaml"), "name: bad\nrepos: []\n");
    await writeFile(join(dir, "other.yaml"), recipeYaml);
    const store = fsRecipeStore(dir);
    const r = await store.load("web");
    expect(r.services).toEqual(["postgres"]);
    await expect(store.load("bad")).rejects.toBeInstanceOf(RecipeError);
    await expect(store.load("other")).rejects.toThrow(/does not match file name/);
    await expect(store.load("missing")).rejects.toThrow(/not found/);
    const all = await store.list();
    expect(all.map((x) => [x.file.split("/").pop(), !!x.recipe])).toEqual([
      ["bad.yaml", false],
      ["other.yaml", false],
      ["web.yaml", true],
    ]);
  });
});

/** In-memory BundleFs over a map of path -> contents; directories are implied. */
function memFs(files: Record<string, string>): BundleFs {
  const enc = new TextEncoder();
  return {
    async readFile(p) {
      return p in files ? enc.encode(files[p]) : undefined;
    },
    async readDir(dir) {
      const prefix = dir.replace(/\/$/, "") + "/";
      const names = new Map<string, boolean>();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(prefix)) continue;
        const [name, ...rest] = f.slice(prefix.length).split("/");
        names.set(name!, rest.length > 0 || names.get(name!) === true);
      }
      return names.size ? [...names].map(([name, dir]) => ({ name, dir })) : undefined;
    },
  };
}

describe("runtime bundler", () => {
  const pkg = (name: string, deps: Record<string, string> = {}, version = "1.0.0") => JSON.stringify({ name, version, dependencies: deps });
  const repo = {
    "/repo/packages/runtime/package.json": pkg("@pylot-devboxes/runtime", { "@pylot-devboxes/core": "*", "@pylot-devboxes/harness-kit": "*" }),
    "/repo/packages/runtime/dist/main.js": "start()",
    "/repo/packages/runtime/dist/bin/helper.js": "helper()",
    "/repo/packages/runtime/src/main.ts": "ts",
    "/repo/packages/runtime/tsconfig.json": "{}",
    "/repo/packages/runtime/tsconfig.tsbuildinfo": "x",
    "/repo/node_modules/@pylot-devboxes/core/package.json": pkg("@pylot-devboxes/core", { zod: "^3" }),
    "/repo/node_modules/@pylot-devboxes/core/dist/index.js": "core",
    "/repo/node_modules/@pylot-devboxes/core/src/index.ts": "ts",
    "/repo/node_modules/@pylot-devboxes/harness-kit/package.json": pkg("@pylot-devboxes/harness-kit", { "@pylot-devboxes/core": "*" }),
    "/repo/node_modules/@pylot-devboxes/harness-kit/dist/index.js": "harness-kit",
    "/repo/node_modules/zod/package.json": pkg("zod", {}, "3.25.0"),
    "/repo/node_modules/zod/index.js": "zod",
    "/repo/node_modules/zod/src/index.ts": "published src, kept: zod has no dist",
    "/repo/node_modules/unrelated/package.json": pkg("unrelated"),
  };

  it("lays out the runtime, an entry shim and its production dependency closure", async () => {
    const zip = await runtimeBundler({ runtimeDir: "/repo/packages/runtime", fs: memFs(repo) }).bundle();
    const files = Object.fromEntries(readZip(zip).map((f) => [f.path, new TextDecoder().decode(f.data)]));
    expect(Object.keys(files)).toEqual([
      "dist/bin/helper.js",
      "dist/main.js",
      "main.js",
      "node_modules/@pylot-devboxes/core/dist/index.js",
      "node_modules/@pylot-devboxes/core/package.json",
      "node_modules/@pylot-devboxes/harness-kit/dist/index.js",
      "node_modules/@pylot-devboxes/harness-kit/package.json",
      "node_modules/zod/index.js",
      "node_modules/zod/package.json",
      "node_modules/zod/src/index.ts",
      "package.json",
    ]);
    expect(files["main.js"]).toBe('import "./dist/main.js";\n');
  });

  it("stamps the runtime version into dist/build-info.json when it has one (KTD4)", async () => {
    const b = runtimeBundler({ runtimeDir: "/repo/packages/runtime", fs: memFs(repo), version: "2.1.0" });
    expect(b.version).toBe("2.1.0");
    const files = Object.fromEntries(readZip(await b.bundle()).map((f) => [f.path, new TextDecoder().decode(f.data)]));
    expect(JSON.parse(files["dist/build-info.json"]!)).toEqual({ version: "2.1.0" });
    expect(Object.keys(files).filter((p) => p.startsWith("dist/"))).toEqual(["dist/bin/helper.js", "dist/build-info.json", "dist/main.js"]);
  });

  it("is deterministic", async () => {
    const b = runtimeBundler({ runtimeDir: "/repo/packages/runtime", fs: memFs(repo) });
    expect(await b.bundle()).toEqual(await b.bundle());
  });

  it("explains an unbuilt runtime and unresolvable dependencies", async () => {
    const unbuilt = { ...repo } as Record<string, string>;
    delete unbuilt["/repo/packages/runtime/dist/main.js"];
    await expect(runtimeBundler({ runtimeDir: "/repo/packages/runtime", fs: memFs(unbuilt) }).bundle()).rejects.toThrow(/build the runtime first/);
    const missing = { ...repo } as Record<string, string>;
    delete missing["/repo/node_modules/zod/package.json"];
    await expect(runtimeBundler({ runtimeDir: "/repo/packages/runtime", fs: memFs(missing) }).bundle()).rejects.toThrow(/cannot resolve runtime dependency "zod"/);
    await expect(runtimeBundler({ runtimeDir: "/nowhere", fs: memFs(repo) }).bundle()).rejects.toThrow(/not a package/);
  });
});

describe("format", () => {
  it("formats durations", () => {
    expect([5, 90, 3600 + 5 * 60, 2 * 86400 + 4 * 3600, -3].map(duration)).toEqual(["5s", "1m", "1h05m", "2d4h", "0s"]);
  });
  it("aligns tables", () => {
    expect(table(["A", "BB"], [["xxx", "y"]])).toBe("A    BB\nxxx  y\n");
  });
  it("shortens SHAs", () => {
    expect(shortShas({ "a/b": "0123456789" })).toBe("a/b@0123456");
    expect(shortShas(undefined)).toBe("-");
  });
  it("renders events and colors errors only with color", () => {
    expect(renderEvent({ type: "tool_use", name: "Bash" }, style(false))).toBe("› tool Bash\n");
    expect(renderEvent({ type: "error", message: "x" }, style(true))).toBe("\u001b[31merror: x\u001b[0m\n");
    expect(renderEvent({ type: "session", sessionId: "s" }, style(false))).toBe("");
  });
});

describe("loadProvider", () => {
  const fakeProvider = { name: "fake" };
  const lambdaConfig = { provider: "lambda-microvm" as const, recipesDir: "/r", region: "us-east-1", bucket: "b", executionRoleArn: "arn:role", namespace: "team-a" };

  it("calls the package's createProvider with options from config", async () => {
    let got: Record<string, unknown> = {};
    let pkg = "";
    const p = await loadProvider(lambdaConfig, {
      importer: async (spec) => ((pkg = spec), { createProvider: (o: Record<string, unknown>) => ((got = o), fakeProvider) }),
    });
    expect(p).toBe(fakeProvider);
    expect(pkg).toBe("@pylot-devboxes/provider-lambda-microvm");
    expect(got).toMatchObject({ region: "us-east-1", bucket: "b", executionRoleArn: "arn:role", namespace: "team-a" });
    expect(got.onWarning).toBeTypeOf("function");
  });

  it("passes the stack's workload secret prefix to the real provider, which refuses one outside the workload boundary", async () => {
    let got: Record<string, unknown> = {};
    await loadProvider({ ...lambdaConfig, workloadSecretPrefix: "team-a/workloads/recipes/" }, { importer: async () => ({ createProvider: (o: Record<string, unknown>) => ((got = o), fakeProvider) }) });
    expect(got).toMatchObject({ namespace: "team-a", workloadSecretPrefix: "team-a/workloads/recipes/" });
    // The real package: a local config cannot point bake.secrets at the legacy tree, this installation's platform trees,
    // another installation's platform trees, or a one-segment root that would encompass them.
    // A different root works end to end through the real package.
    await expect(loadProvider({ ...lambdaConfig, workloadSecretPrefix: "pylot/xyz/" })).resolves.toBeDefined();
    await expect(loadProvider({ ...lambdaConfig, workloadSecretPrefix: "team-b/workloads/recipes/" })).resolves.toBeDefined();
    for (const bad of ["team-a/recipes/", "team-a/harness/", "team-a/", "team-a/broker/signing-keys/", "team-b/harness/", "team-b/broker/", "team-b/recipes/", "team-b/", "pylot/"]) {
      await expect(loadProvider({ ...lambdaConfig, workloadSecretPrefix: bad }), bad).rejects.toMatchObject({ name: "DevboxProviderError", message: expect.stringContaining("workload secret prefix") });
    }
  });

  it("passes the quota cache dir and the profile's memoryQuotaMiB to lambda-microvm only (KTD10)", async () => {
    let got: Record<string, unknown> = {};
    const importer = async () => ({ createProvider: (o: Record<string, unknown>) => ((got = o), fakeProvider) });
    await loadProvider(lambdaConfig, { importer, quotaCacheDir: "/state", memoryQuotaMiB: 16384 });
    expect(got).toMatchObject({ quotaCacheDir: "/state", memoryQuotaMiB: 16384 });
    await loadProvider({ provider: "microsandbox", recipesDir: "/r" }, { importer, quotaCacheDir: "/state", memoryQuotaMiB: 16384 });
    expect(got).not.toHaveProperty("quotaCacheDir");
    expect(got).not.toHaveProperty("memoryQuotaMiB");
  });

  it("reports missing lambda config before importing anything", async () => {
    let imported = false;
    await expect(
      loadProvider({ provider: "lambda-microvm", recipesDir: "/r" }, { importer: async () => ((imported = true), {}) }),
    ).rejects.toThrow(/needs region, bucket, executionRoleArn/);
    expect(imported).toBe(false);
  });

  it("requires a createProvider export", async () => {
    await expect(loadProvider({ provider: "microsandbox", recipesDir: "/r" }, { importer: async () => ({ LocalProvider: class {} }) })).rejects.toThrow(
      /does not export createProvider/,
    );
  });

  it("explains a missing package", async () => {
    await expect(
      loadProvider(
        { provider: "microsandbox", recipesDir: "/r" },
        {
          importer: async () => {
            throw new Error("Cannot find module");
          },
        },
      ),
    ).rejects.toThrow(/provider "microsandbox" is not available/);
  });
});
