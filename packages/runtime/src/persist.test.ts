import { describe, expect, it, vi } from "vitest";
import { CHECKPOINT_MESSAGE, Persister, readRestoreState, restoreSession, type PersistContext } from "./persist.js";
import { PresignedStore } from "./store.js";
import { silentLogger } from "./system.js";
import { DEVBOX_ID as ID, FakeExec, FakeFs, MemoryStore } from "./test-support/fakes.js";

function ctx(over: Partial<PersistContext> = {}): PersistContext {
  return {
    devboxId: ID,
    harness: "claude",
    repos: [
      { repo: "acme/web", dir: "/workspace/web", path: "web", baseSha: "base1" },
      { repo: "acme/api", dir: "/workspace/api", path: "api", baseSha: "base2" },
    ],
    home: "/home/dev",
    sessionDirs: ["/home/dev/.claude/projects", "/home/dev/.missing"],
    sessionId: "sess-9",
    gitEnv: { HOME: "/home/dev" },
    ...over,
  };
}

/** web is dirty; api is clean and still at its base commit. */
const gitWorld = new FakeExec(({ command, args, options }) => {
  if (command !== "git") return undefined;
  const web = options.cwd === "/workspace/web";
  if (args[0] === "status") return { stdout: web ? " M src/app.ts\n?? new.txt\n" : "" };
  if (args[0] === "rev-parse") return { stdout: web ? "head1\n" : "base2\n" };
  if (args[0] === "write-tree") return { stdout: "tree1\n" };
  if (args[0] === "commit-tree") return { stdout: "wip1\n" };
  return undefined;
});

describe("Persister", () => {
  it("commits WIP via a temporary index, pushes devbox/<id>, uploads the session and state", async () => {
    const exec = new FakeExec(gitWorld.handler);
    const fs = new FakeFs();
    await fs.writeFile("/home/dev/.claude/projects/-workspace-web/s.jsonl", "{}");
    exec.handler = async (c) => {
      if (c.command === "tar") await fs.writeFile(c.args[1]!, new Uint8Array([9, 9]));
      return gitWorld.handler(c);
    };
    const store = new MemoryStore();
    const user = { uid: 1000, gid: 1000 };
    const result = await new Persister({ exec: exec.exec, fs, logger: silentLogger, store, runDir: "/run/devbox", user }).checkpoint(ctx(), "suspend");

    expect(result).toMatchObject({ ok: true, branches: [`acme/web:devbox/${ID}`], sessionArchived: true });
    expect(result.error).toBeUndefined();
    const web = exec.calls.filter((c) => c.options.cwd === "/workspace/web").map((c) => c.args.join(" "));
    expect(web).toContain("add -A");
    expect(web).toContain(`commit-tree tree1 -p head1 -m ${CHECKPOINT_MESSAGE}`);
    expect(web).toContain(`push --force --quiet origin wip1:refs/heads/devbox/${ID}`);
    const add = exec.calls.find((c) => c.args[0] === "add")!;
    expect(add.options.env?.GIT_INDEX_FILE).toMatch(/^\/run\/devbox\/checkpoint-index-/);
    // never touches the agent's branch or index
    expect(web.some((l) => /^(checkout|commit |switch|reset)/.test(l))).toBe(false);
    // git and tar run as the agent user
    expect(exec.calls.every((c) => c.options.uid === 1000 && c.options.gid === 1000)).toBe(true);

    const tar = exec.calls.find((c) => c.command === "tar")!;
    expect(tar.args.slice(2)).toEqual(["-C", "/home/dev", "--", ".claude/projects"]);
    expect(store.objects.get(`${ID}/session`)).toEqual(new Uint8Array([9, 9]));
    const state = JSON.parse(new TextDecoder().decode(store.objects.get(`${ID}/state`)));
    expect(state).toMatchObject({ devboxId: ID, sessionId: "sess-9", commits: { web: "wip1" } });
    expect([...fs.files.keys()].some((k) => k.startsWith("/run/devbox/"))).toBe(false);
  });

  it("pushes HEAD when clean but ahead of the clone base, and writes state without an archive", async () => {
    const exec = new FakeExec(({ args }) => (args[0] === "rev-parse" ? { stdout: "newer\n" } : undefined));
    const store = new MemoryStore();
    const result = await new Persister({ exec: exec.exec, fs: new FakeFs(), logger: silentLogger, store }).checkpoint(
      ctx({ repos: [{ repo: "acme/w", dir: "/w", path: "w", baseSha: "base" }] }),
      "idle",
    );
    expect(result).toMatchObject({ ok: true, branches: [`acme/w:devbox/${ID}`], sessionArchived: false });
    expect(store.objects.has(`${ID}/state`)).toBe(true);
  });

  it("carries inherited clean WIP into a successor checkpoint", async () => {
    const exec = new FakeExec(({ args }) => args[0] === "rev-parse" ? { stdout: "inherited\n" } : undefined);
    const result = await new Persister({ exec: exec.exec, fs: new FakeFs(), logger: silentLogger, store: new MemoryStore() }).checkpoint(
      ctx({ restoreFrom: "predecessor", repos: [{ repo: "acme/w", dir: "/w", path: "w", baseSha: "inherited" }] }), "idle");
    expect(result).toMatchObject({ ok: true, branches: [`acme/w:devbox/${ID}`] });
  });

  it("swallows push and upload failures and reports them", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "push" ? { code: 1, stderr: "remote: denied" } : gitWorld.handler(c)));
    const store = new MemoryStore();
    store.failPut = true;
    const result = await new Persister({ exec: exec.exec, fs: new FakeFs(), logger: silentLogger, store }).checkpoint(ctx(), "terminate");
    expect(result.ok).toBe(false);
    expect(result.branches).toEqual([]);
    expect(result.error).toMatch(/^web: .*remote: denied.*; session: store unavailable$/);
  });

  it("shares one in-flight checkpoint between concurrent callers", async () => {
    const exec = new FakeExec(gitWorld.handler);
    const p = new Persister({ exec: exec.exec, fs: new FakeFs(), logger: silentLogger, store: new MemoryStore() });
    const [a, b] = await Promise.all([p.checkpoint(ctx(), "suspend"), p.checkpoint(ctx(), "manual")]);
    expect(a).toBe(b);
  });

  it("refuses missing restore state rather than fresh conversation fallback", async () => {
    const store = new MemoryStore();
    await expect(restoreSession({ exec: new FakeExec().exec, fs: new FakeFs(), store }, { restoreFrom: "old", home: "/home/dev" })).rejects.toThrow(/state.*missing/);
  });

  it("restores another devbox's archive and session id", async () => {
    const prev = "99999999-2222-4333-8444-555555555555";
    const store = new MemoryStore();
    store.objects.set(`${prev}/session`, new Uint8Array([1]));
    store.objects.set(`${prev}/state`, new TextEncoder().encode(JSON.stringify({ devboxId: prev, harness: "claude", sessionId: "sess-old", commits: { web: "abc123" } })));
    const exec = new FakeExec();
    const user = { uid: 1000, gid: 1000 };
    const out = await restoreSession({ exec: exec.exec, fs: new FakeFs(), store, user }, { restoreFrom: prev, home: "/home/dev" });
    expect(out).toEqual({ sessionId: "sess-old", archive: true });
    expect(exec.calls[0]).toMatchObject({ command: "tar", options: user });
  });

  it("keeps the session's running totals beside its id across a checkpoint and restore (#4, #33)", async () => {
    for (const totals of [{ costUsd: 0.0389483 }, { inputTokens: 4497, outputTokens: 91, cacheReadTokens: 14000 }]) {
      const store = new MemoryStore();
      await new Persister({ exec: new FakeExec(gitWorld.handler).exec, fs: new FakeFs(), logger: silentLogger, store, runDir: "/run/devbox" }).checkpoint(ctx({ sessionUsage: totals }), "suspend");
      const state = JSON.parse(new TextDecoder().decode(store.objects.get(`${ID}/state`)));
      expect(state).toMatchObject({ sessionId: "sess-9", sessionUsage: totals });
      expect(state).not.toHaveProperty("sessionCostUsd");
      store.objects.set(`${ID}/session`, new Uint8Array([1]));
      expect(await restoreSession({ exec: new FakeExec().exec, fs: new FakeFs(), store }, { restoreFrom: ID, home: "/home/dev" })).toEqual({ sessionId: "sess-9", sessionUsage: totals, archive: true });
    }
  });

  it("restores a legacy sessionCostUsd (written by 2.7.0 and earlier) as the cost total", async () => {
    const store = new MemoryStore();
    const prev = "99999999-2222-4333-8444-555555555555";
    store.objects.set(`${prev}/state`, new TextEncoder().encode(JSON.stringify({ devboxId: prev, harness: "claude", sessionId: "s", sessionCostUsd: 0.0389483, commits: {} })));
    store.objects.set(`${prev}/session`, new Uint8Array([1]));
    expect(await restoreSession({ exec: new FakeExec().exec, fs: new FakeFs(), store }, { restoreFrom: prev, home: "/home/dev" })).toEqual({ sessionId: "s", sessionUsage: { costUsd: 0.0389483 }, archive: true });
  });

  it("writes no totals without a session, and refuses invalid ones on restore", async () => {
    const store = new MemoryStore();
    await new Persister({ exec: new FakeExec(gitWorld.handler).exec, fs: new FakeFs(), logger: silentLogger, store, runDir: "/run/devbox" }).checkpoint(ctx({ sessionId: undefined, sessionUsage: { costUsd: 0.5 } }), "idle");
    expect(JSON.parse(new TextDecoder().decode(store.objects.get(`${ID}/state`)))).not.toHaveProperty("sessionUsage");
    const prev = "99999999-2222-4333-8444-555555555555";
    const bad: Array<Record<string, unknown>> = [
      ...[-1, "0.1", null].map((v) => ({ sessionCostUsd: v })),
      ...[{ inputTokens: -1 }, { outputTokens: "91" }, [1], null, 3].map((v) => ({ sessionUsage: v })),
      { sessionId: undefined, sessionUsage: { inputTokens: 1 } },
    ];
    for (const extra of bad) {
      store.objects.set(`${prev}/state`, new TextEncoder().encode(JSON.stringify({ devboxId: prev, harness: "codex", sessionId: "s", commits: {}, ...extra })));
      await expect(readRestoreState(store, prev)).rejects.toThrow(/binding is invalid/);
    }
  });
});

describe("PresignedStore", () => {
  const ok = (body = new Uint8Array()) => ({ ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => body.buffer as ArrayBuffer });

  it("asks the broker for a put URL and uploads with PUT", async () => {
    const broker = { persistUrl: vi.fn(async () => ({ url: "https://bucket.example.com/put?sig=x", expiresAt: "" })) };
    const fetch = vi.fn(async () => ok());
    await new PresignedStore(broker, fetch).put("session", new Uint8Array([7]));
    expect(broker.persistUrl).toHaveBeenCalledWith({ op: "put", object: "session" });
    expect(fetch).toHaveBeenCalledWith("https://bucket.example.com/put?sig=x", expect.objectContaining({ method: "PUT", body: new Uint8Array([7]) }));
  });

  it("downloads another devbox's object and treats a missing one as undefined", async () => {
    const prev = "99999999-2222-4333-8444-555555555555";
    const broker = { persistUrl: vi.fn(async () => ({ url: "https://bucket.example.com/get", expiresAt: "" })) };
    const store = new PresignedStore(broker, async () => ok(new Uint8Array([4, 2])));
    expect(await store.get("state", prev)).toEqual(new Uint8Array([4, 2]));
    expect(broker.persistUrl).toHaveBeenCalledWith({ op: "get", object: "state", devboxId: prev });
    const missing = new PresignedStore(broker, async () => ({ ...ok(), ok: false, status: 404 }));
    expect(await missing.get("session", prev)).toBeUndefined();
  });

  it("reports upload failures without the URL", async () => {
    const broker = { persistUrl: async () => ({ url: "https://bucket.example.com/put?sig=secret", expiresAt: "" }) };
    const err = await new PresignedStore(broker, async () => ({ ...ok(), ok: false, status: 500 })).put("state", new Uint8Array()).catch((e: Error) => e);
    expect((err as Error).message).toBe("upload of state returned HTTP 500");
  });
});

describe("real Git repeated restore", () => {
  it("retains tracked and untracked WIP A → unchanged B → C across two repos", async () => {
    const { mkdtemp, mkdir, writeFile, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { nodeExec, nodeFs, run } = await import("./system.js");
    const root = await mkdtemp(join(tmpdir(), "devbox-restore-git-"));
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" } as Record<string, string>;
    const git = async (cwd: string, ...args: string[]) => (await run(nodeExec, "git", args, { cwd, env })).stdout.trim();
    try {
      const repos = [];
      await mkdir(join(root, "run"));
      for (const name of ["web", "api"]) {
        const remote = join(root, `${name}.git`);
        const a = join(root, `A-${name}`);
        await git(root, "init", "--bare", remote);
        await git(root, "clone", remote, a);
        await writeFile(join(a, "tracked"), "base\n");
        await git(a, "add", "tracked");
        await git(a, "commit", "-m", "base");
        await git(a, "push", "origin", "HEAD:refs/heads/main");
        const baseSha = await git(a, "rev-parse", "HEAD");
        await writeFile(join(a, "tracked"), `modified ${name}\n`);
        await writeFile(join(a, "untracked"), `new ${name}\n`);
        repos.push({ repo: `acme/${name}`, path: name, dir: a, baseSha });
      }
      const store = new MemoryStore();
      const persister = new Persister({ exec: nodeExec, fs: nodeFs, logger: silentLogger, store, runDir: join(root, "run") });
      expect((await persister.checkpoint(ctx({ repos, sessionDirs: [], gitEnv: env }), "A")).ok).toBe(true);
      const successors = [];
      for (const repo of repos) {
        const b = join(root, `B-${repo.path}`);
        await git(root, "clone", "--branch", `devbox/${ID}`, join(root, `${repo.path}.git`), b);
        expect(await git(b, "status", "--porcelain")).toBe("");
        successors.push({ ...repo, dir: b, baseSha: await git(b, "rev-parse", "HEAD") });
      }
      const bId = "99999999-2222-4333-8444-555555555555";
      const checkpoint = await persister.checkpoint(ctx({ devboxId: bId, restoreFrom: ID, repos: successors, sessionDirs: [], gitEnv: env }), "B unchanged");
      expect(checkpoint).toMatchObject({ ok: true, branches: [`acme/web:devbox/${bId}`, `acme/api:devbox/${bId}`] });
      const state = JSON.parse(new TextDecoder().decode(store.objects.get(`${ID}/state`)));
      expect(Object.keys(state.commits).sort()).toEqual(["api", "web"]);
      for (const repo of successors) {
        const c = join(root, `C-${repo.path}`);
        await git(root, "clone", "--branch", `devbox/${bId}`, join(root, `${repo.path}.git`), c);
        expect(await readFile(join(c, "tracked"), "utf8")).toBe(`modified ${repo.path}\n`);
        expect(await readFile(join(c, "untracked"), "utf8")).toBe(`new ${repo.path}\n`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  /** A checkpoints dirty web+api; B restores A unchanged with api's push URL unreachable; B checkpoints. */
  async function pushFailureWorld(root: string) {
    const { mkdir, writeFile, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { nodeExec, nodeFs, run } = await import("./system.js");
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" } as Record<string, string>;
    const git = async (cwd: string, ...args: string[]) => (await run(nodeExec, "git", args, { cwd, env })).stdout.trim();
    const repos = [];
    await mkdir(join(root, "run"));
    for (const name of ["web", "api"]) {
      const remote = join(root, `${name}.git`);
      const a = join(root, `A-${name}`);
      await git(root, "init", "--bare", remote);
      await git(root, "clone", remote, a);
      await writeFile(join(a, "tracked"), "base\n");
      await git(a, "add", "tracked");
      await git(a, "commit", "-m", "base");
      await git(a, "push", "origin", "HEAD:refs/heads/main");
      const baseSha = await git(a, "rev-parse", "HEAD");
      await writeFile(join(a, "tracked"), `modified ${name}\n`);
      await writeFile(join(a, "untracked"), `new ${name}\n`);
      repos.push({ repo: `acme/${name}`, path: name, dir: a, baseSha });
    }
    const store = new MemoryStore();
    const persister = new Persister({ exec: nodeExec, fs: nodeFs, logger: silentLogger, store, runDir: join(root, "run") });
    expect((await persister.checkpoint(ctx({ repos, sessionDirs: [], gitEnv: env }), "A")).ok).toBe(true);

    const bId = "99999999-2222-4333-8444-555555555555";
    const successors = [];
    for (const repo of repos) {
      const b = join(root, `B-${repo.path}`);
      await git(root, "clone", "--branch", `devbox/${ID}`, join(root, `${repo.path}.git`), b);
      expect(await readFile(join(b, "untracked"), "utf8")).toBe(`new ${repo.path}\n`);
      successors.push({ ...repo, dir: b, baseSha: await git(b, "rev-parse", "HEAD") });
    }
    const apiDir = successors[1]!.dir;
    await git(apiDir, "remote", "set-url", "--push", "origin", join(root, "unreachable.git"));
    const storeB = new MemoryStore(bId);
    storeB.objects = store.objects;
    const persisterB = new Persister({ exec: nodeExec, fs: nodeFs, logger: silentLogger, store: storeB, runDir: join(root, "run") });
    const checkpointB = () => persisterB.checkpoint(ctx({ devboxId: bId, restoreFrom: ID, repos: successors, sessionDirs: [], gitEnv: env }), "B");
    const failed = await checkpointB();
    const stateB = () => JSON.parse(new TextDecoder().decode(store.objects.get(`${bId}/state`)));
    return { env, git, bId, apiDir, storeB, checkpointB, failed, stateB, nodeExec, readFile, join };
  }

  it("fails C loudly when B's checkpoint push fails for an inherited repo (A → B push failure → C)", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "devbox-restore-pushfail-"));
    try {
      const w = await pushFailureWorld(root);
      expect(w.failed).toMatchObject({ ok: false, branches: [`acme/web:devbox/${w.bId}`] });
      expect(w.failed.error).toMatch(/^api: /);
      // C's view: api has neither a devbox/<B> branch nor a recorded commit, the exact
      // condition under which the supervisor used to keep a fresh checkout silently.
      const probe = await w.nodeExec("git", ["ls-remote", "--exit-code", "--heads", join(root, "api.git"), `devbox/${w.bId}`], { env: w.env });
      expect(probe.code).toBe(2);
      expect(w.stateB().commits.api).toBeUndefined();
      expect(w.stateB().incomplete).toEqual(["api"]);
      await expect(readRestoreState(w.storeB, w.bId, "claude")).rejects.toThrow(/checkpoint is incomplete for api; explicit recovery required/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("a later clean checkpoint of B clears incomplete and C restores the inherited work", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = await mkdtemp(join(tmpdir(), "devbox-restore-pushretry-"));
    try {
      const w = await pushFailureWorld(root);
      expect(w.failed.ok).toBe(false);
      await w.git(w.apiDir, "remote", "set-url", "--push", "origin", join(root, "api.git"));
      expect(await w.checkpointB()).toMatchObject({ ok: true, branches: [`acme/web:devbox/${w.bId}`, `acme/api:devbox/${w.bId}`] });
      expect(w.stateB().incomplete).toBeUndefined();
      const state = await readRestoreState(w.storeB, w.bId, "claude");
      expect(Object.keys(state.commits).sort()).toEqual(["api", "web"]);
      for (const name of ["web", "api"]) {
        const c = join(root, `C-${name}`);
        await w.git(root, "clone", "--branch", `devbox/${w.bId}`, join(root, `${name}.git`), c);
        expect(await w.git(c, "rev-parse", "HEAD")).toBe(state.commits[name]);
        expect(await w.readFile(join(c, "tracked"), "utf8")).toBe(`modified ${name}\n`);
        expect(await w.readFile(join(c, "untracked"), "utf8")).toBe(`new ${name}\n`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
