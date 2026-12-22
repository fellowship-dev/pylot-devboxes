import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, mkdir, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createZip, readZip } from "@pylot-devboxes/core";
import { fsRecipeStore } from "./recipes.js";
import { coneArchive, conePathspecs, githubTokenSource, githubZipballFetcher, localGitFetcher, parseSourceDirs, repackZip, routingFetcher, splitBuildFlags } from "./sources.js";

const spec = { repo: "example-org/web" };
const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("repackZip", () => {
  it("strips the single top-level directory and keeps modes", () => {
    const zip = createZip([
      { path: "example-org-web-0123456/README.md", data: "hi" },
      { path: "example-org-web-0123456/bin/app", data: "#!/bin/sh", mode: 0o755 },
    ]);
    const files = readZip(repackZip(zip, { stripTopLevel: true }));
    expect(files.map((f) => [f.path, f.mode])).toEqual([
      ["README.md", 0o644],
      ["bin/app", 0o755],
    ]);
  });

  it("rejects archives without a single root", () => {
    expect(() => repackZip(createZip([{ path: "a/x", data: "" }, { path: "b/y", data: "" }]), { stripTopLevel: true })).toThrow(/single top-level/);
  });
});

describe("githubZipballFetcher", () => {
  it("requests the zipball at the SHA with a bearer token and strips the root", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: new Headers(init.headers).get("authorization") });
      return new Response(createZip([{ path: "example-org-web-0123456/app.rb", data: "puts 1" }]));
    }) as unknown as typeof fetch;
    const f = githubZipballFetcher({ token: async () => "t0k", fetch: fake });
    const files = readZip(await f.fetch(spec, SHA));
    expect(calls).toEqual([{ url: `https://api.github.com/repos/example-org/web/zipball/${SHA}`, auth: "Bearer t0k" }]);
    expect(files.map((x) => x.path)).toEqual(["app.rb"]);
  });

  it("reports HTTP errors without the token", async () => {
    const fake = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    const f = githubZipballFetcher({ token: async () => "secret-token", fetch: fake });
    const err = await f.fetch(spec, SHA).catch((e: Error) => e);
    expect(String(err)).toContain("HTTP 404");
    expect(String(err)).not.toContain("secret-token");
  });
});

describe("githubTokenSource", () => {
  it("prefers env, then gh auth token, else explains", async () => {
    expect(await githubTokenSource({ GITHUB_TOKEN: "env-t" }, async () => ({ stdout: "gh-t" }))()).toBe("env-t");
    expect(await githubTokenSource({}, async () => ({ stdout: "gh-t\n" }))()).toBe("gh-t");
    await expect(githubTokenSource({}, async () => Promise.reject(new Error("no gh")))()).rejects.toThrow(/GITHUB_TOKEN/);
  });
});

describe("localGitFetcher", () => {
  it("archives a commit from a checkout and resolves refs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pd-src-"));
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    await mkdir(join(dir, "bin"));
    await writeFile(join(dir, "bin", "setup"), "#!/bin/sh\n");
    await chmod(join(dir, "bin", "setup"), 0o755);
    await writeFile(join(dir, "README.md"), "v1\n");
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const sha = git("rev-parse", "HEAD");
    await writeFile(join(dir, "README.md"), "v2\n");
    git("commit", "-q", "-am", "two");

    const f = localGitFetcher(dir);
    expect(await f.resolve!({ repo: "example-org/web" })).toBe(git("rev-parse", "HEAD"));
    expect(await f.resolve!({ repo: "example-org/web", ref: "main" })).toBe(git("rev-parse", "HEAD"));
    const files = readZip(await f.fetch(spec, sha));
    const byPath = Object.fromEntries(files.map((x) => [x.path, x]));
    expect(new TextDecoder().decode(byPath["README.md"]!.data)).toBe("v1\n");
    expect(byPath["bin/setup"]!.mode).toBe(0o755);
    await expect(f.fetch(spec, "f".repeat(40))).rejects.toThrow(/fetch first/);
  });
});

describe("sparse bake archives", () => {
  it("conePathspecs: root files, files in ancestors, the cone dirs", () => {
    expect(conePathspecs(["apps/web/src", "lib"])).toEqual([":(glob)*", ":(glob)apps/*", ":(glob)apps/web/*", "apps/web/src/", "lib/"]);
  });

  it("coneArchive keeps exactly git's cone", () => {
    const zip = createZip(["README", "apps/x.json", "apps/web/a.ts", "apps/api/b.ts", "archive/huge.tar.gz", "lib/c.ts"].map((path) => ({ path, data: path })));
    expect(readZip(coneArchive(zip, ["apps/web", "lib"])).map((f) => f.path)).toEqual(["README", "apps/x.json", "apps/web/a.ts", "lib/c.ts"]);
  });

  it("localGitFetcher archives only the cone of a sparse spec", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pd-src-"));
    const git = (...a: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    for (const f of ["README.md", "apps/x.json", "apps/web/src/a.ts", "apps/web/b.ts", "apps/api/c.ts", "archive/old/huge.tar.gz", "lib/d.ts"]) {
      await mkdir(join(dir, f, ".."), { recursive: true });
      await writeFile(join(dir, f), f);
    }
    git("add", ".");
    git("commit", "-q", "-m", "one");
    const files = readZip(await localGitFetcher(dir).fetch({ ...spec, clone: { sparse: ["apps/web/src", "lib"] } }, git("rev-parse", "HEAD")));
    expect(files.map((f) => f.path).filter((p) => !p.endsWith("/")).sort()).toEqual(["README.md", "apps/web/b.ts", "apps/web/src/a.ts", "apps/x.json", "lib/d.ts"]);
  });
});

describe("routing and flags", () => {
  it("routes repos with a --source-dir to the local fetcher by owner/name or name", async () => {
    const used: string[] = [];
    const local = (dir: string) => ({ fetch: async () => (used.push(`local:${dir}`), new Uint8Array()) });
    const gh = { fetch: async () => (used.push("github"), new Uint8Array()) };
    const r = routingFetcher(parseSourceDirs(["example-org/web=/a", "infra=/b"]), () => gh, local);
    await r.fetch({ repo: "example-org/web" }, SHA);
    await r.fetch({ repo: "example-org/infra" }, SHA);
    await r.fetch({ repo: "example-org/other" }, SHA);
    expect(used).toEqual(["local:/a", "local:/b", "github"]);
    expect(() => parseSourceDirs(["=x"])).toThrow(/repo=path/);
  });

  it("splits build flags out of repoShas", () => {
    expect(splitBuildFlags({ "a/b": "1", "pylot:source": "bake", "pylot:bake-secrets": "true" })).toEqual({ shas: { "a/b": "1" }, baked: true, bakeSecrets: true });
    expect(splitBuildFlags(undefined)).toEqual({ shas: undefined, baked: false, bakeSecrets: false });
  });
});

describe("recipe-relative files", () => {
  it("resolves image.dockerfile relative to the recipe file, by name or path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pd-recipes-"));
    await mkdir(join(dir, "docker"));
    await writeFile(join(dir, "docker", "app.Dockerfile"), "FROM ruby:3.3-slim\n");
    const store = fsRecipeStore(dir);
    expect(await store.readRelative("app", "docker/app.Dockerfile")).toBe("FROM ruby:3.3-slim\n");
    expect(await store.readRelative(join(dir, "app.yaml"), "./docker/app.Dockerfile")).toBe("FROM ruby:3.3-slim\n");
    await expect(store.readRelative("app", "missing.Dockerfile")).rejects.toThrow(/file not found: .*missing\.Dockerfile/);
  });
});
