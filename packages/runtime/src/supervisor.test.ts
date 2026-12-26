import { describe, expect, it } from "vitest";
import { createClaudeHarness } from "@pylot-devboxes/harness-claude";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CredentialProxy } from "./credential-proxy.js";
import { Supervisor, defaultSupervisorConfig, SETUP_MARKER, type SupervisorDeps } from "./supervisor.js";
import { silentLogger } from "./system.js";
import { FakeExec, FakeFs, FakeHarness, FakeProxy, LLM_TOKEN, MemoryStore, PROXY_URL, TOKEN, fakeBroker, healthyGit, payload } from "./test-support/fakes.js";

const USER = { uid: 1000, gid: 1000 };

function setup(over: Partial<SupervisorDeps> = {}, exec = new FakeExec(healthyGit), configOver = {}) {
  const fs = new FakeFs();
  const config = defaultSupervisorConfig({ home: "/home/dev", credentialHelper: "node /opt/helper.js", bootBudgetMs: 5_000, ...configOver });
  const harness = new FakeHarness();
  const broker = fakeBroker();
  const proxy = new FakeProxy();
  const sup = new Supervisor({ exec: exec.exec, fs, logger: silentLogger, broker, proxy, harness, store: new MemoryStore(), config, ...over });
  return { sup, exec, fs, harness, broker, proxy };
}

const hooks = (fs: FakeFs) => {
  fs.files.set("/workspace/web/.devbox/setup.sh", { data: new Uint8Array() });
  fs.files.set("/workspace/web/.devbox/start.sh", { data: new Uint8Array() });
};

describe("Supervisor", () => {
  it("runs phases in order and records timings", async () => {
    const { sup } = setup();
    const result = await sup.boot(payload());
    expect(sup.phases.map((p) => p.phase)).toEqual(["credentials", "clone", "services", "start-hook", "ready"]);
    expect(sup.phases.every((p) => typeof p.finishedAt === "string")).toBe(true);
    expect(sup.phase).toBe("ready");
    expect(result.repos.map((r) => r.dir)).toEqual(["/workspace/web", "/workspace/backend"]);
    expect(result.processEnv).toMatchObject({ DATABASE_URL: "postgres://localhost/app", HOME: "/home/dev" });
  });

  it("configures git identity, points github.com (https and ssh) at the credential proxy, then clones, starts services and hooks", async () => {
    const { sup, exec, fs } = setup();
    hooks(fs);
    await sup.boot(payload());
    const lines = exec.lines();
    expect(lines).toContain("git config --global user.name Dev Bot");
    const key = `url.${PROXY_URL}/github.com/.insteadOf`;
    expect(lines).toContain(`git config --global --replace-all ${key} https://github.com/`);
    expect(lines).toContain(`git config --global --add ${key} git@github.com:`);
    expect(lines).toContain(`git config --global --add ${key} ssh://git@github.com/`);
    expect(lines.some((l) => l.includes("credential."))).toBe(false);
    expect(lines).toContain("git clone --filter=blob:none --branch main -- https://github.com/acme/web.git /workspace/web");
    expect(lines).toContain("git clone --filter=blob:none -- https://github.com/acme/api.git /workspace/backend");
    expect(lines.findIndex((l) => l.includes("insteadOf"))).toBeLessThan(lines.findIndex((l) => l.startsWith("git clone")));
    expect(lines.some((l) => l.startsWith("sh -c redis-cli ping"))).toBe(true);
    expect(lines.slice(-2)).toEqual(["bash /workspace/web/.devbox/setup.sh", "bash /workspace/web/.devbox/start.sh"]);
  });

  it("applies per-repo clone options: full clone, shallow, sparse cone in the repo", async () => {
    const { sup, exec, fs } = setup();
    hooks(fs);
    await sup.boot(payload({ repos: [{ repo: "acme/web", ref: "main", clone: { sparse: ["app"] } }, { repo: "acme/api", clone: { filter: "none", depth: 1 } }] }));
    const lines = exec.lines();
    const web = exec.calls.filter((c) => c.command === "git" && (c.args[0] === "clone" ? c.args.includes("/workspace/web") : c.options.cwd === "/workspace/web"));
    expect(web.slice(0, 3).map((c) => c.args.join(" "))).toEqual([
      "clone --no-checkout --filter=blob:none --branch main -- https://github.com/acme/web.git /workspace/web",
      "sparse-checkout set --cone -- app",
      "checkout --quiet",
    ]);
    expect(lines).toContain("git clone --depth 1 -- https://github.com/acme/api.git /workspace/api");
    expect(sup.phase).toBe("ready");
  });

  it("runs the setup hook once per VM (marker under the state dir), the start hook every boot", async () => {
    const first = setup();
    hooks(first.fs);
    await first.sup.boot(payload());
    expect(first.fs.files.has(`/var/lib/devbox/${SETUP_MARKER}`)).toBe(true);

    // Same disk (marker present): a second boot skips setup.
    const second = setup();
    second.fs.files = first.fs.files;
    await second.sup.boot(payload());
    const bash = second.exec.lines().filter((l) => l.startsWith("bash "));
    expect(bash).toEqual(["bash /workspace/web/.devbox/start.sh"]);
  });

  it("does not write the setup marker when the setup hook fails", async () => {
    const exec = new FakeExec((c) => (c.args[0]?.endsWith("setup.sh") ? { code: 1, stderr: "npm failed" } : healthyGit(c)));
    const { sup, fs } = setup({}, exec);
    hooks(fs);
    await expect(sup.boot(payload())).rejects.toThrow(/npm failed/);
    expect(fs.files.has(`/var/lib/devbox/${SETUP_MARKER}`)).toBe(false);
    expect(sup.error).toMatch(/^start-hook:/);
  });

  it("legacy github: helper configures the credential helper (pointed at the proxy) with useHttpPath", async () => {
    const { sup, exec } = setup();
    await sup.boot(payload({ github: "helper" }));
    const lines = exec.lines();
    expect(lines).toContain(`git config --global credential.https://github.com.helper !DEVBOX_PROXY_URL='${PROXY_URL}' node /opt/helper.js`);
    expect(lines).toContain("git config --global credential.https://github.com.useHttpPath true");
    expect(lines.some((l) => l.includes("insteadOf"))).toBe(false);
  });

  it("rejects unsigned legacy route and explicit proxy access", async()=>{
    await expect(setup().sup.boot(payload({harnessAccess:undefined}))).rejects.toThrow(/native direct/);
    await expect(setup().sup.boot(payload({harnessAccess:"proxy"}))).rejects.toThrow(/native direct/);
  });

  it("boots an explicitly scoped Claude proxy without fetching a native login", async () => {
    const broker = fakeBroker();
    const { sup } = setup({ broker, harness: createClaudeHarness() });
    const brokerUrl = "https://gateway.example/__broker/" + payload().devboxId;
    const options = payload({ harnessAccess: "proxy", brokerUrl, env: { PYLOT_INFERENCE_MODEL: "claude-example" } });
    await sup.boot(options);
    expect(await sup.harnessEnv()).toMatchObject({ ANTHROPIC_AUTH_TOKEN: LLM_TOKEN, ANTHROPIC_MODEL: "claude-example" });
    expect(JSON.stringify(sup.commandEnv())).not.toContain(LLM_TOKEN);
    expect(broker.harnessCalls).toBe(0);
    for (const changed of [{ brokerUrl: brokerUrl + "-other" }, { llmToken: TOKEN }, { harness: "codex" as const }]) {
      await expect(setup().sup.boot({ ...options, ...changed })).rejects.toThrow(/native direct/);
    }
  });

  it("proxied secrets: values go to the proxy only; hooks, services and the agent get the base URL", async () => {
    const broker = fakeBroker({ env: { DATABASE_URL: "postgres://localhost/app", STRIPE_KEY: "fake-stripe-value", ANTHROPIC_KEY: "fake-anthropic-value" } });
    const { sup, exec, fs, proxy } = setup({ broker });
    hooks(fs);
    await sup.boot(
      payload({
        services: ["redis"],
        secrets: {
          DATABASE_URL: "env",
          STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_API_BASE" } },
          ANTHROPIC_KEY: { proxy: { host: "api.anthropic.com", header: "x-api-key", baseUrlEnv: "ANTHROPIC_PROXY_URL" } },
        },
      }),
    );
    expect(proxy.starts).toEqual([
      {
        STRIPE_KEY: { host: "api.stripe.com", header: "authorization", scheme: "Bearer", value: "fake-stripe-value" },
        ANTHROPIC_KEY: { host: "api.anthropic.com", header: "x-api-key", scheme: "", value: "fake-anthropic-value" },
      },
    ]);
    const env = await sup.harnessEnv();
    expect(env).toMatchObject({ DATABASE_URL: "postgres://localhost/app", STRIPE_API_BASE: `${PROXY_URL}/s/STRIPE_KEY`, ANTHROPIC_PROXY_URL: `${PROXY_URL}/s/ANTHROPIC_KEY` });
    expect(env).not.toHaveProperty("STRIPE_KEY");
    const seen = JSON.stringify([env, exec.calls, [...fs.files.values()].map((f) => new TextDecoder().decode(f.data))]);
    for (const v of ["fake-stripe-value", "fake-anthropic-value"]) expect(seen).not.toContain(v);
    expect(exec.calls.find((c) => c.command === "bash")!.options.env).toMatchObject({ STRIPE_API_BASE: `${PROXY_URL}/s/STRIPE_KEY` });
  });

  it("direct access: fetches subscription credentials once and rewrites configuration", async () => {
    let n = 0;
    const broker = fakeBroker({ creds: () => ({ anthropicApiKey: `fake-key-${++n}`, expiresAt: "2026-10-11T13:00:00Z" }) as never });
    const { sup, harness, fs } = setup({ broker });
    await sup.boot(payload({ harnessAccess: "direct" }));
    expect((await sup.harnessEnv()).ANTHROPIC_API_KEY).toBe("fake-key-1");
    expect((await sup.harnessEnv()).ANTHROPIC_API_KEY).toBe("fake-key-1");
    expect(broker.harnessCalls).toBe(1); // boot check + two turns
    expect(harness.accesses.at(-1)).toEqual({ mode: "direct", credentials: { anthropicApiKey: "fake-key-1", expiresAt:"2026-10-11T13:00:00Z" } });
    expect(fs.text("/home/dev/.fake/access.json")).toContain("fake-key-1");
  });

  it("runs git, hooks and file ownership as the agent user; services as root", async () => {
    const { sup, exec, fs } = setup({}, new FakeExec(healthyGit), { user: USER });
    hooks(fs);
    await sup.boot(payload());
    for (const c of exec.calls) {
      const asAgent = c.command === "git" || c.command === "bash";
      expect([c.command, c.options.uid, c.options.gid]).toEqual([c.command, asAgent ? 1000 : undefined, asAgent ? 1000 : undefined]);
    }
    expect(exec.lines()).toContain("install -d -o 1000 -g 1000 /workspace");
    expect(exec.lines()).toContain("install -d -m 0700 -o 1000 -g 1000 /run/devbox");
    expect(fs.files.get("/home/dev/.fake/access.json")?.owner).toEqual(USER);
    expect(fs.files.get("/home/dev/.config/devbox/proxy-url")).toMatchObject({ owner: USER, mode: 0o644 });
  });

  it("never puts the full session token anywhere the agent can read: exec args, env, or files", async () => {
    for (const p of [payload(), payload({ github: "helper" }), payload({ harnessAccess: "direct" })]) {
      const { sup, exec, fs } = setup({}, new FakeExec(healthyGit), { user: USER });
      hooks(fs);
      await sup.boot(p);
      await sup.harnessEnv();
      for (const c of exec.calls) {
        expect(JSON.stringify(c.args)).not.toContain(TOKEN);
        expect(JSON.stringify(c.options.env ?? {})).not.toContain(TOKEN);
        expect(c.args.join(" ")).not.toMatch(/x-access-token|:[^/@\s]+@github\.com/); // no credentials in remote URLs
      }
      // No broker config file any more; whatever is written holds no full token.
      expect([...fs.files.keys()].some((k) => k.endsWith("broker.json"))).toBe(false);
      for (const [path, f] of fs.files) expect(new TextDecoder().decode(f.data), path).not.toContain(TOKEN);
    }
  });

  it("with the real credential proxy: git works through DEVBOX_PROXY_URL while no GitHub or full token is agent-readable", async () => {
    const GH = "ghs_fake_token_never_in_vm_env";
    const seen: string[] = [];
    const github = createServer((req, res) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      res.end("ok");
    });
    await new Promise<void>((r) => github.listen(0, "127.0.0.1", () => r()));
    const proxy = new CredentialProxy({
      broker: { gitCredential: async () => ({ username: "x-access-token", token: GH, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), repos: ["acme/web", "acme/api"] }), createPullRequest: async () => ({ number: 1, url: "u" }) },
      repos: ["acme/web", "acme/api"],
      github: "proxy",
      upstream: () => `http://127.0.0.1:${(github.address() as AddressInfo).port}`,
    });
    try {
      const { sup, exec, fs } = setup({ proxy, broker: fakeBroker({ env: { DATABASE_URL: "x", STRIPE_KEY: "fake-stripe-value" } }) }, new FakeExec(healthyGit), { user: USER });
      hooks(fs);
      await sup.boot(payload({ secrets: { DATABASE_URL: "env", STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_BASE" } } } }));
      const env = await sup.harnessEnv();
      const res = await fetch(`${env.DEVBOX_PROXY_URL}/github.com/acme/web.git/info/refs?service=git-upload-pack`);
      expect(await res.text()).toBe("ok");
      expect(seen).toEqual([`/acme/web.git/info/refs?service=git-upload-pack Basic ${Buffer.from(`x-access-token:${GH}`).toString("base64")}`]);
      const agentVisible = JSON.stringify([env, exec.calls.map((c) => [c.args, c.options.env]), [...fs.files.values()].map((f) => new TextDecoder().decode(f.data))]);
      for (const v of [GH, TOKEN, "fake-stripe-value"]) expect(agentVisible).not.toContain(v);
    } finally {
      await proxy.close();
      github.closeAllConnections();
      github.close();
    }
  });

  it("skips hooks whose files do not exist", async () => {
    const { sup, exec } = setup();
    await sup.boot(payload());
    expect(exec.lines().some((l) => l.startsWith("bash "))).toBe(false);
    expect(sup.phase).toBe("ready");
  });

  it("reports the failing phase and reason", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "clone" ? { code: 128, stderr: "fatal: repository not found" } : healthyGit(c)));
    const { sup } = setup({}, exec);
    await expect(sup.boot(payload())).rejects.toThrow(/repository not found/);
    expect(sup.phase).toBe("failed");
    expect(sup.error).toMatch(/^clone: git clone exited 128: fatal: repository not found/);
    expect(sup.phases.map((p) => p.phase)).toEqual(["credentials", "clone", "failed"]);
    expect(sup.phases[1]!.error).toMatch(/repository not found/);
  });

  it("fails credentials when the broker refuses", async () => {
    const { sup } = setup({ broker: fakeBroker({ failEnv: true }) });
    await expect(sup.boot(payload())).rejects.toThrow(/403/);
    expect(sup.error).toMatch(/^credentials:/);
  });

  it("fails services on an unknown service", async () => {
    const { sup } = setup();
    await expect(sup.boot(payload({ services: ["mongo"] }))).rejects.toThrow(/unknown service "mongo"/);
    expect(sup.error).toMatch(/^services:/);
  });

  it("enforces the boot budget", async () => {
    const exec = new FakeExec((c) => (c.command === "sh" ? new Promise(() => {}) : healthyGit(c)));
    const { sup } = setup({ config: defaultSupervisorConfig({ bootBudgetMs: 20 }) }, exec);
    await expect(sup.boot(payload())).rejects.toThrow(/boot budget of 0s exceeded during services/);
    expect(sup.phase).toBe("failed");
  });

  it("restores the WIP branch and harness session from restoreFrom", async () => {
    const prev = "99999999-2222-4333-8444-555555555555";
    const store = new MemoryStore();
    store.objects.set(`${prev}/session`, new Uint8Array([1, 2, 3]));
    store.objects.set(`${prev}/state`, new TextEncoder().encode(JSON.stringify({ devboxId: prev, harness: "claude", sessionId: "sess-old", sessionCostUsd: 0.0389483, commits: { web: "abc123" } })));
    const exec = new FakeExec((c) => {
      if (c.args[0] === "ls-remote") return { code: c.options.cwd === "/workspace/web" ? 0 : 2 };
      return healthyGit(c);
    });
    const { sup } = setup({ store }, exec);
    const res = await sup.boot(payload({ restoreFrom: prev }));
    const lines = exec.lines();
    expect(lines).toContain(`git fetch --quiet origin refs/heads/devbox/${prev}:refs/remotes/origin/devbox/${prev}`);
    expect(lines).toContain(`git checkout --quiet -B devbox/${prev} origin/devbox/${prev}`);
    expect(lines.filter((l) => l.startsWith("git checkout"))).toHaveLength(1); // backend had no WIP branch
    expect(lines.some((l) => l.startsWith("tar -xzf") && l.endsWith("-C /home/dev"))).toBe(true);
    expect(res.restoredSessionId).toBe("sess-old");
    expect(res.restoredSessionUsage).toEqual({ sessionId: "sess-old", totals: { costUsd: 0.0389483 } });
    expect(res.repos[0]!.restoredBranch).toBe(`devbox/${prev}`);
  });

  describe("baked source", () => {
    const baked = (fs: FakeFs, dirs = ["web", "backend"]) => {
      for (const d of dirs) fs.files.set(`/workspace/${d}/.git/HEAD`, { data: new Uint8Array() });
      hooks(fs);
    };
    const bakedExec = (over: (c: { command: string; args: string[]; options: { cwd?: string } }) => { code?: number; stdout?: string } | undefined = () => undefined) =>
      new FakeExec((c) => over(c) ?? healthyGit(c));

    it("fetches and fast-forwards instead of cloning, skips the setup hook, runs the start hook", async () => {
      const { sup, exec, fs } = setup({}, bakedExec());
      baked(fs);
      const res = await sup.boot(payload({ source: "bake" }));
      const lines = exec.lines();
      expect(lines.some((l) => l.startsWith("git clone"))).toBe(false);
      expect(lines).toContain("git remote set-url origin https://github.com/acme/web.git");
      expect(lines).toContain("git fetch --quiet --filter=blob:none origin main");
      expect(lines).toContain("git fetch --quiet --filter=blob:none origin HEAD"); // backend has no ref: the remote default branch
      expect(lines.filter((l) => l === "git merge --ff-only --quiet FETCH_HEAD")).toHaveLength(2);
      expect(lines.some((l) => l.startsWith("git reset"))).toBe(false);
      expect(lines.filter((l) => l.startsWith("bash "))).toEqual(["bash /workspace/web/.devbox/start.sh"]);
      expect(sup.warnings).toEqual([]);
      expect(res.repos.map((r) => r.baseSha)).toEqual(["abc123", "abc123"]);
      // Services still run; their commands are idempotent against the snapshot's running processes.
      expect(lines.some((l) => l.startsWith("sh -c redis-cli ping"))).toBe(true);
    });

    it("resets to the ref with a warning when it cannot fast-forward", async () => {
      const exec = bakedExec((c) => (c.args[0] === "merge" && c.options.cwd === "/workspace/web" ? { code: 128 } : undefined));
      const { sup, fs } = setup({}, exec);
      baked(fs);
      await sup.boot(payload({ source: "bake" }));
      expect(exec.lines()).toContain("git reset --quiet --hard FETCH_HEAD");
      expect(exec.calls.find((c) => c.args[0] === "reset")!.options.cwd).toBe("/workspace/web");
      expect(exec.calls.find((c) => c.args[0] === "clean")!.args).toEqual(["clean", "-fd"]);
      const warning = "web: could not fast-forward; reset to origin main (baked changes to tracked files discarded)";
      expect(sup.warnings).toEqual([warning]);
      expect(sup.phases.find((p) => p.phase === "clone")!.warnings).toEqual([warning]);
      expect(sup.phase).toBe("ready");
    });

    it("adopts a bare archive: init, origin, fetch, index at the ref; no warning when the files match", async () => {
      const { sup, exec, fs } = setup({}, bakedExec());
      baked(fs, ["backend"]);
      fs.files.set("/workspace/web/Gemfile", { data: new Uint8Array() });
      await sup.boot(payload({ source: "bake" }));
      const web = exec.calls.filter((c) => c.options.cwd === "/workspace/web" && c.command === "git").map((c) => c.args.join(" "));
      expect(web).toEqual([
        "init --quiet",
        "remote add origin https://github.com/acme/web.git",
        "fetch --quiet --filter=blob:none origin main",
        "reset --quiet FETCH_HEAD",
        "status --porcelain",
        "rev-parse HEAD",
      ]);
      expect(sup.warnings).toEqual([]);
    });

    it("a sparse bare archive: shallow/partial fetch, sparse set after the index exists, before the cleanliness check", async () => {
      const { sup, exec, fs } = setup({}, bakedExec());
      fs.files.set("/workspace/web/Gemfile", { data: new Uint8Array() });
      hooks(fs);
      await sup.boot(payload({ source: "bake", repos: [{ repo: "acme/web", ref: "main", clone: { filter: "tree:0", depth: 1, sparse: { patterns: ["/*", "!/archive/"] } } }] }));
      const web = exec.calls.filter((c) => c.options.cwd === "/workspace/web" && c.command === "git").map((c) => c.args.join(" "));
      expect(web).toEqual([
        "init --quiet",
        "remote add origin https://github.com/acme/web.git",
        "fetch --quiet --filter=tree:0 --depth 1 origin main",
        "reset --quiet FETCH_HEAD",
        "sparse-checkout set --no-cone -- /* !/archive/",
        "status --porcelain",
        "rev-parse HEAD",
      ]);
      expect(sup.warnings).toEqual([]);
    });

    it("resets a bare archive whose files differ from the ref, with a warning", async () => {
      const exec = bakedExec((c) => (c.args[0] === "status" ? { stdout: " M db/schema.rb\n" } : undefined));
      const { sup, fs } = setup({}, exec);
      baked(fs, ["backend"]);
      fs.files.set("/workspace/web/Gemfile", { data: new Uint8Array() });
      await sup.boot(payload({ source: "bake" }));
      expect(exec.lines()).toContain("git reset --quiet --hard FETCH_HEAD");
      expect(exec.lines()).toContain("git clean -fd"); // after a reset, under the ref's .gitignore
      expect(sup.warnings).toEqual(["web: the image's files differ from the ref (1 path: db/schema.rb); reset to origin main (baked changes to tracked files discarded)"]);
    });

    it("cleans files in a bare archive that the ref does not have, without resetting tracked files", async () => {
      const exec = bakedExec((c) => {
        if (c.options.cwd !== "/workspace/web") return undefined;
        if (c.args[0] === "status") return { stdout: "?? spec/later_spec.rb\n?? app/later/\n" };
        if (c.args[0] === "clean") return { stdout: "Removing app/later/\nRemoving spec/later_spec.rb\n" };
        return undefined;
      });
      const { sup, fs } = setup({}, exec);
      baked(fs, ["backend"]);
      fs.files.set("/workspace/web/Gemfile", { data: new Uint8Array() });
      await sup.boot(payload({ source: "bake" }));
      const web = exec.calls.filter((c) => c.options.cwd === "/workspace/web" && c.command === "git").map((c) => c.args.join(" "));
      expect(web).toContain("clean -fd"); // never -x: gitignored bake output stays
      expect(web.some((l) => l.startsWith("reset --quiet --hard"))).toBe(false);
      expect(sup.warnings).toEqual(["web: removed 2 untracked paths absent from origin main (app/later/, spec/later_spec.rb); gitignored files kept"]);
    });

    it("fails the clone phase when a baked repo is missing", async () => {
      const { sup } = setup({}, bakedExec());
      await expect(sup.boot(payload({ source: "bake" }))).rejects.toThrow(/baked repo acme\/web missing at \/workspace\/web/);
      expect(sup.error).toMatch(/^clone:/);
    });
  });

  it("expands recipe env into hooks, services and the harness environment (credentials stripped)", async () => {
    const harness = createClaudeHarness({ spawn: () => { throw new Error("not spawned"); } });
    const { sup, exec, fs } = setup({ harness });
    hooks(fs);
    const env = { APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}", APP_URL: "https://${DEVBOX_HOST}/", TAG: "dbx-${DEVBOX_ID}", ANTHROPIC_BASE_URL: "https://elsewhere.example.com" };
    await sup.boot(payload({ env, hostSuffix: ".lambda-microvm.us-east-1.on.aws", services: ["redis"] }));
    const expected = { APP_DEVELOPMENT_HOSTS: ".lambda-microvm.us-east-1.on.aws", APP_URL: "https:///", TAG: `dbx-${payload().devboxId}` };
    const hook = exec.calls.find((c) => c.command === "bash")!;
    expect(hook.options.env).toMatchObject(expected);
    expect(exec.calls.find((c) => c.command === "sh")!.options.env).toMatchObject(expected);
    const turnEnv = await sup.harnessEnv();
    expect(turnEnv).toMatchObject({ ...expected, DATABASE_URL: "postgres://localhost/app" });
    expect(turnEnv.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(turnEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe("fake-claude-oauth");
    // git never sees the recipe env
    expect(exec.calls.filter((c) => c.command === "git").every((c) => !("TAG" in (c.options.env ?? {})))).toBe(true);
  });

  // Issue #10: the Claude login lives only in the harness process's environment. No credential
  // file is written, and hooks, services and operator execs never receive it, so a child
  // `claude -p` started outside the turn (or from the agent's Bash tool, which Claude Code
  // itself scrubs) is "Not logged in" by design. Guidance: skills/pylot-cli "Nested model calls".
  it("keeps the Claude login out of hooks, services, operator execs and files", async () => {
    const harness = createClaudeHarness({ spawn: () => { throw new Error("not spawned"); } });
    const { sup, exec, fs } = setup({ harness });
    hooks(fs);
    await sup.boot(payload({ services: ["redis"] }));
    expect((await sup.harnessEnv()).CLAUDE_CODE_OAUTH_TOKEN).toBe("fake-claude-oauth");
    const childEnvs = [...exec.calls.filter((c) => c.command === "bash" || c.command === "sh").map((c) => c.options.env ?? {}), sup.commandEnv()];
    expect(childEnvs.length).toBeGreaterThanOrEqual(3);
    for (const env of childEnvs) {
      expect(Object.keys(env).filter((name) => /^(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)$/.test(name))).toEqual([]);
      expect(Object.values(env)).not.toContain("fake-claude-oauth");
    }
    for (const [path, file] of fs.files) {
      expect(path).not.toMatch(/\.claude\/\.credentials\.json$/);
      expect(new TextDecoder().decode(file.data)).not.toContain("fake-claude-oauth");
    }
  });

  it("uses a payload host for DEVBOX_HOST when one is provided", async () => {
    const { sup, exec, fs } = setup();
    hooks(fs);
    await sup.boot({ ...payload({ env: { H: "${DEVBOX_HOST}" } }), host: "abc.lambda-microvm.us-east-1.on.aws" } as never);
    expect(exec.calls.find((c) => c.command === "bash")!.options.env).toMatchObject({ H: "abc.lambda-microvm.us-east-1.on.aws" });
  });
});


describe("required restore state", () => {
  const prev = "99999999-2222-4333-8444-555555555555";
  const make = (over = {}) => {
    const store = new MemoryStore();
    store.objects.set(`${prev}/state`, new TextEncoder().encode(JSON.stringify({ devboxId: prev, harness: "claude", commits: { web: "abc123" }, ...over })));
    return store;
  };
  it("refuses a missing declared WIP branch", async () => {
    const exec = new FakeExec(c => c.args[0] === "ls-remote" ? { code: 2 } : healthyGit(c));
    await expect(setup({ store: make() }, exec).sup.boot(payload({ restoreFrom: prev }))).rejects.toThrow(/WIP branch missing/);
  });
  it("refuses WIP hash mismatch, wrong harness and omitted repository", async () => {
    for (const over of [{ commits: { web: "different" } }, { harness: "codex" }, { commits: { absent: "abc123" } }]) {
      await expect(setup({ store: make(over) }, new FakeExec(c => c.args[0] === "ls-remote" ? { code: 0 } : healthyGit(c))).sup.boot(payload({ restoreFrom: prev }))).rejects.toThrow(/mismatch|binding|omits/);
    }
  });
  it("refuses a source whose checkpoint could not persist a repository, even with no recorded commit", async () => {
    const exec = new FakeExec(c => c.args[0] === "ls-remote" ? { code: 2 } : healthyGit(c));
    await expect(setup({ store: make({ commits: {}, incomplete: ["web"] }) }, exec).sup.boot(payload({ restoreFrom: prev }))).rejects.toThrow(/checkpoint is incomplete for web/);
    await expect(setup({ store: make({ incomplete: "web" }) }, exec).sup.boot(payload({ restoreFrom: prev }))).rejects.toThrow(/binding/);
  });
  it("refuses a missing required conversation archive", async () => {
    await expect(setup({ store: make({ sessionId: "native-session" }) }, new FakeExec(c => c.args[0] === "ls-remote" ? { code: 0 } : healthyGit(c))).sup.boot(payload({ restoreFrom: prev }))).rejects.toThrow(/archive is missing/);
  });
  it("fetches a frozen SHA rather than using clone --branch", async () => {
    const sha = "a".repeat(40);
    const { sup, exec, fs } = setup();
    hooks(fs);
    await sup.boot(payload({ repos: [{ repo: "acme/web", ref: sha }] }));
    expect(exec.lines()).toContain("git clone --no-checkout --filter=blob:none -- https://github.com/acme/web.git /workspace/web");
    expect(exec.lines()).toContain(`git fetch --quiet origin ${sha}`);
    expect(exec.lines()).toContain("git checkout --quiet --detach FETCH_HEAD");
    expect(exec.lines().some(line => line.includes(`--branch ${sha}`))).toBe(false);
  });
});

it('keeps the runtime operator bearer out of every user-process environment after all merges', async()=>{
 const broker={...fakeBroker(),env:async()=>({RUNTIME_API_TOKEN:'synthetic-secret-override'})};
 const {sup}=setup({broker},undefined,{baseEnv:{PATH:'/bin',RUNTIME_API_TOKEN:'synthetic-runtime-bearer'}});
 const result=await sup.boot(payload({env:{RUNTIME_API_TOKEN:'synthetic-recipe-override'}}));
 expect(result.processEnv.RUNTIME_API_TOKEN).toBeUndefined();expect(result.gitEnv.RUNTIME_API_TOKEN).toBeUndefined();expect((await sup.harnessEnv()).RUNTIME_API_TOKEN).toBeUndefined();
});

describe("Supervisor failure records, inline hooks and readiness (#7, #17)", () => {
  /** A clock that sleep advances, so readiness retries run instantly. */
  function clock() {
    let t = Date.parse("2026-10-20T12:00:00Z");
    return { now: () => t, sleep: async (ms: number) => void (t += ms), advance: (ms: number) => void (t += ms) };
  }

  it("runs inline hooks after the hook scripts, in the first repo, as the agent user", async () => {
    const { sup, exec, fs } = setup({}, new FakeExec(healthyGit), { user: USER });
    hooks(fs);
    await sup.boot(payload({ setupRun: "npm ci", startRun: "bin/dev &" }));
    const bash = exec.calls.filter((c) => c.command === "bash");
    expect(bash.map((c) => c.args.join(" "))).toEqual(["/workspace/web/.devbox/setup.sh", "-ec npm ci", "/workspace/web/.devbox/start.sh", "-ec bin/dev &"]);
    expect(bash.every((c) => c.options.cwd === "/workspace/web" && c.options.uid === 1000)).toBe(true);
    expect(sup.app).toBe("unchecked");
  });

  it("an inline start hook works with no hook files at all (repos you can't commit to)", async () => {
    const { sup, exec } = setup();
    await sup.boot(payload({ startRun: "nohup rails s &" }));
    expect(exec.lines().filter((l) => l.startsWith("bash "))).toEqual(["bash -ec nohup rails s &"]);
    expect(sup.phase).toBe("ready");
  });

  it("retries the readiness check until it passes, then reports ready with app verified", async () => {
    const c = clock();
    let attempts = 0;
    const exec = new FakeExec((call) => (call.args[0] === "-ec" && call.args[1]?.startsWith("curl") ? (++attempts < 3 ? { code: 7, stderr: "connection refused" } : { code: 0 }) : healthyGit(call)));
    const { sup } = setup({ now: c.now, sleep: c.sleep }, exec);
    await sup.boot(payload({ readyRun: "curl -fsS localhost:3000/up", readyTimeoutSeconds: 30 }));
    expect(attempts).toBe(3);
    expect(sup.phase).toBe("ready");
    expect(sup.app).toBe("verified");
    expect(sup.phases.map((p) => p.phase)).toEqual(["credentials", "clone", "services", "start-hook", "ready-check", "ready"]);
  });

  it("a readiness check that never passes fails the boot as an app failure with the last attempt's output", async () => {
    const c = clock();
    const exec = new FakeExec((call) => (call.args[0] === "-ec" ? { code: 22, stdout: "HTTP/1.1 500\n", stderr: "ActiveRecord::PendingMigrationError" } : healthyGit(call)));
    const { sup } = setup({ now: c.now, sleep: c.sleep }, exec);
    await expect(sup.boot(payload({ readyRun: "curl -fsS localhost:3000/up", readyTimeoutSeconds: 10 }))).rejects.toThrow(/readiness check did not pass within 10s \(\d+ attempts\)/);
    expect(sup.phase).toBe("failed");
    expect(sup.app).toBe("failed");
    expect(sup.error).toMatch(/^ready-check: /);
    expect(sup.failure).toMatchObject({ kind: "app", stage: "ready-check", exitCode: 22, diagnosable: true, command: "bash -ec 'curl -fsS localhost:3000/up'" });
    expect(sup.failure!.logTail).toBe("HTTP/1.1 500\n[stderr]\nActiveRecord::PendingMigrationError");
  });

  it("records a failed setup command: stage, command, exit code, redacted tail and identity", async () => {
    const exec = new FakeExec((c) => (c.args[0]?.endsWith("setup.sh") ? { code: 2, stderr: "seeding with postgres://app:hunter2secret@db/app failed; key sk-live-abcdefghijklmnopqrstuvwx and API_KEY=s3cr3t-value" } : healthyGit(c)));
    const { sup, fs } = setup({ broker: fakeBroker({ env: { API_KEY: "s3cr3t-value" } }) }, exec);
    hooks(fs);
    await expect(sup.boot(payload({ build: { buildId: "web-app@4", imageRef: "arn:img" } }))).rejects.toThrow();
    const f = sup.failure!;
    expect(f).toMatchObject({ kind: "setup", stage: "setup-hook", command: "bash /workspace/web/.devbox/setup.sh", exitCode: 2, diagnosable: true });
    expect(f.identity).toEqual({ recipe: "web-app", build: "web-app@4", image: "arn:img", repos: [{ repo: "acme/web", ref: "main", sha: "abc123" }, { repo: "acme/api", sha: "abc123" }] });
    for (const leaked of ["hunter2secret", "sk-live-abcdefghijklmnopqrstuvwx", "s3cr3t-value"]) {
      expect(f.logTail).not.toContain(leaked);
      expect(f.message).not.toContain(leaked);
      expect(sup.error).not.toContain(leaked);
    }
    expect(f.logTail).toContain("[redacted]");
  });

  it("a service that fails to start is a diagnosable setup failure naming the service", async () => {
    const exec = new FakeExec((c) => (c.command === "sh" ? { code: 1, stderr: "redis: cannot bind" } : healthyGit(c)));
    const { sup } = setup({}, exec);
    await expect(sup.boot(payload())).rejects.toThrow(/cannot bind/);
    expect(sup.failure).toMatchObject({ kind: "setup", stage: "services", exitCode: 1, diagnosable: true, command: expect.stringMatching(/^service redis: sh -c /) });
  });

  it("a boot budget timeout still names the command that was running", async () => {
    const exec = new FakeExec((c) => (c.args[0]?.endsWith("start.sh") ? new Promise(() => {}) : healthyGit(c)));
    const { sup, fs } = setup({ config: defaultSupervisorConfig({ bootBudgetMs: 30 }) }, exec);
    hooks(fs);
    await expect(sup.boot(payload())).rejects.toThrow(/boot budget/);
    expect(sup.failure).toMatchObject({ stage: "start-hook", command: "bash /workspace/web/.devbox/start.sh", diagnosable: true });
    expect(sup.failure!.exitCode).toBeUndefined();
  });

  it("service start commands run as root with a fixed system PATH and root's HOME, at boot and on rerun (#22 review)", async () => {
    const { sup, exec } = setup({}, new FakeExec(healthyGit), { user: USER });
    await sup.boot(payload({ env: { PATH: "/workspace/web/bin:/usr/bin", APP_ENV: "development" } }));
    await sup.rerun("start");
    const sh = exec.calls.filter((c) => c.command === "sh");
    expect(sh).toHaveLength(2);
    for (const c of sh) {
      expect(c.options.env).toMatchObject({ PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/root", APP_ENV: "development" });
      expect(c.options.uid).toBeUndefined();
    }
  });

  it("the start hook on resume logs a redacted error", async () => {
    const logged: unknown[] = [];
    const logger = { info: () => {}, error: (_m: string, f?: Record<string, unknown>) => void logged.push(f) };
    let resumed = false;
    const exec = new FakeExec((c) => (c.args[0]?.endsWith("start.sh") && resumed ? { code: 1, stderr: "token s3cr3t-value leaked" } : healthyGit(c)));
    const { sup, fs } = setup({ logger, broker: fakeBroker({ env: { API_KEY: "s3cr3t-value" } }) }, exec);
    hooks(fs);
    await sup.boot(payload());
    resumed = true;
    const err = await sup.rerunStartHook(1000);
    expect(err).toContain("[redacted]");
    expect(JSON.stringify(logged)).not.toContain("s3cr3t-value");
  });

  it("clone and credential failures are not diagnosable", async () => {
    const clone = setup({}, new FakeExec((c) => (c.args[0] === "clone" ? { code: 128, stderr: "not found" } : healthyGit(c))));
    await expect(clone.sup.boot(payload())).rejects.toThrow();
    expect(clone.sup.failure).toMatchObject({ kind: "setup", stage: "clone", diagnosable: false, exitCode: 128 });
    const creds = setup({ broker: fakeBroker({ failEnv: true }) });
    await expect(creds.sup.boot(payload())).rejects.toThrow();
    expect(creds.sup.failure).toMatchObject({ kind: "control", stage: "credentials", diagnosable: false });
  });

  it("rerun: a failed rerun keeps the first failure and records its own; a passing one ends ready", async () => {
    const c = clock();
    let healthy = false;
    let migrated = false;
    const exec = new FakeExec((call) => {
      if (call.args[0]?.endsWith("start.sh")) return healthy ? { code: 0 } : { code: 1, stderr: "port 3000 in use" };
      if (call.args[0] === "-ec") return migrated ? { code: 0 } : { code: 1, stderr: "500 pending migration" };
      return healthyGit(call);
    });
    const { sup, fs } = setup({ now: c.now, sleep: c.sleep }, exec);
    hooks(fs);
    await expect(sup.boot(payload({ readyRun: "curl -f localhost:3000", readyTimeoutSeconds: 4 }))).rejects.toThrow(/port 3000/);
    expect(sup.failure).toMatchObject({ stage: "start-hook" });
    healthy = true;
    const failed = await sup.rerun("start");
    expect(failed).toMatchObject({ stage: "start", state: "failed", failure: { kind: "app", stage: "ready-check" } });
    expect(sup.failure).toMatchObject({ stage: "start-hook" }); // the first failure stays
    expect(sup.phase).toBe("failed");
    expect(sup.app).toBe("failed");
    migrated = true;
    const passed = await sup.rerun("ready");
    expect(passed).toMatchObject({ stage: "ready", state: "succeeded" });
    expect(sup.phase).toBe("ready");
    expect(sup.app).toBe("verified");
    expect(sup.error).toBeUndefined();
    // Setup did not rerun for start or ready; the marker logic is untouched.
    expect(exec.lines().filter((l) => l.endsWith("setup.sh"))).toHaveLength(1);
  });
});

describe("the model login stays out of failure records and logs", () => {
  const CLAUDE = `synthetic-claude-login-${"c".repeat(80)}`;
  const AUTH = "/home/dev/.codex/auth.json";
  // Access tokens are often longer than a message or log tail, and none of these has a known token shape.
  const login = (label: string) => ({ access_token: `synthetic-access-${label}-${"a".repeat(1500)}`, refresh_token: `synthetic-refresh-${label}`, id_token: `synthetic-id-${label}-${"i".repeat(900)}`, account_id: "synthetic-account" });
  const authJson = (label: string) => JSON.stringify({ auth_mode: "chatgpt", tokens: login(label), last_refresh: "2026-01-01T00:00:00Z" });
  const secretsOf = (label: string) => { const { account_id: _, ...tokens } = login(label); return Object.values(tokens); };
  const START = "start.sh";

  /** A box whose start hook fails with whatever `print` returns, and everything the supervisor logs. */
  function printing(print: () => string, broker: SupervisorDeps["broker"], over: Partial<SupervisorDeps> = {}) {
    const logged: unknown[] = [];
    const logger = { info: (_m: string, f?: Record<string, unknown>) => void logged.push(f), error: (_m: string, f?: Record<string, unknown>) => void logged.push(f) };
    const box = setup({ logger, broker, ...over }, new FakeExec((c) => (c.args[0]?.endsWith(START) && print() ? { code: 1, stdout: print(), stderr: print() } : healthyGit(c))));
    hooks(box.fs);
    /** Everything that leaves the box. */
    const records = () => JSON.stringify([box.sup.failure, box.sup.error, box.sup.phases, box.sup.rerunStatus, logged]);
    return { ...box, records };
  }
  const codexBroker = (label = "first") => fakeBroker({ creds: () => ({ codexAuthJson: authJson(label), codexAuthStreamId: "synthetic-stream" }) });
  const codexBoot = (over = {}) => payload({ harness: "codex", harnessAccess: "direct", ...over });

  it("Claude: a hook that prints the setup token, at boot, on a rerun and on resume", async () => {
    let out = `using ${CLAUDE}`;
    const { sup, records } = printing(() => out, fakeBroker({ creds: () => ({ claudeOauthToken: `${CLAUDE}\n` }) }));
    await expect(sup.boot(payload())).rejects.toThrow();
    expect(sup.failure).toMatchObject({ stage: "start-hook", logTail: "using [redacted]\n[stderr]\nusing [redacted]" });
    expect(sup.failure!.message).toMatch(/exited 1: using \[redacted\]$/);
    expect((await sup.rerun("start")).failure!.logTail).toContain("[redacted]");
    expect(await sup.rerunStartHook(1000)).toContain("[redacted]");
    expect(sup.redact(out)).toBe("using [redacted]");
    expect(records()).not.toContain(CLAUDE);
    out = "";
    expect(await sup.rerun("start")).toMatchObject({ state: "succeeded" });
  });

  it("a readiness command that names the login is redacted in the record", async () => {
    const exec = new FakeExec((c) => (c.args[0] === "-ec" ? { code: 1 } : healthyGit(c)));
    const { sup } = setup({ broker: fakeBroker({ creds: () => ({ claudeOauthToken: CLAUDE }) }) }, exec);
    await expect(sup.boot(payload({ readyRun: `check ${CLAUDE}`, readyTimeoutSeconds: 0 }))).rejects.toThrow();
    expect(sup.failure!.command).toBe("bash -ec 'check [redacted]'");
  });

  it.each(["readyRun", "startRun"] as const)("redacts %s before the command label crosses 200 characters", async (field) => {
    const sessionToken = "synthetic-session-" + "s".repeat(100);
    const recipe = "synthetic-recipe-" + "r".repeat(100);
    const broker = fakeBroker({ env: { API_KEY: recipe }, creds: () => ({ claudeOauthToken: CLAUDE }) });
    for (const secret of [sessionToken, recipe, CLAUDE]) {
      const prefix = "check " + "x".repeat(130) + " ";
      const inline = prefix + secret;
      const logged: unknown[] = [];
      const logger = { ...silentLogger, error: (...args: unknown[]) => void logged.push(args) };
      const exec = new FakeExec((c) => c.args[1] === inline ? { code: 1, stderr: "failed" } : healthyGit(c));
      const { sup } = setup({ broker, logger }, exec);
      await expect(sup.boot(payload({ sessionToken, [field]: inline, readyTimeoutSeconds: 0 }))).rejects.toThrow();
      const label = `bash -ec '${prefix}[redacted]'`;
      expect(sup.failure?.command).toBe(label);
      expect(sup.failure?.message).toContain(label);
      expect(JSON.stringify(logged)).toContain(label);
      expect(JSON.stringify([sup.failure, sup.error, sup.phases, logged])).not.toContain("synthetic-");
    }
  });

  it("Codex: each token inside auth.json, also where the record cuts a token in two", async () => {
    let out = authJson("first");
    const { sup, records } = printing(() => out, codexBroker());
    await expect(sup.boot(codexBoot())).rejects.toThrow();
    expect(sup.failure!.logTail).toContain('"refresh_token":"[redacted]","id_token":"[redacted]","account_id":"synthetic-account"');
    for (const token of secretsOf("first")) {
      out = `${token} end`;
      const { failure } = await sup.rerun("start");
      expect(failure!.message).toMatch(/exited 1: \[redacted\] end$/);
      expect(failure!.logTail).toBe("[redacted] end\n[stderr]\n[redacted] end");
    }
    expect(records()).not.toMatch(/synthetic-(access|refresh|id)|a{20}|i{20}/);
  });

  it("Codex: a login refreshed inside the box, before and after the runtime saves it", async () => {
    let out = "";
    const { sup, fs, records } = printing(() => out, codexBroker());
    await sup.boot(codexBoot());
    // Codex rewrote auth.json; the runtime has not saved it yet.
    await fs.writeFile(AUTH, authJson("second"));
    out = authJson("second");
    expect((await sup.rerun("start")).failure!.logTail).toContain("[redacted]");
    await fs.writeFile(AUTH, authJson("third"));
    await sup.persistNativeAuth();
    for (const label of ["first", "second", "third"]) for (const token of secretsOf(label)) expect(sup.redact(`x ${token} y`)).toBe("x [redacted] y");
    expect(records()).not.toMatch(/synthetic-(access|refresh|id)|a{20}|i{20}/);
  });

  it("Codex: a refresh is still seen after the runtime could not save the login", async () => {
    let out = "";
    const store = new MemoryStore();
    const { sup, fs, records } = printing(() => out, codexBroker(), { store });
    await sup.boot(codexBoot());
    store.failPut = true;
    await expect(sup.persistNativeAuth()).rejects.toThrow();
    await fs.writeFile(AUTH, authJson("second"));
    out = authJson("second");
    expect((await sup.rerun("start")).failure!.logTail).toContain("[redacted]");
    expect(records()).not.toMatch(/synthetic-(access|refresh|id)|a{20}|i{20}/);
  });

  it("Codex: a login restored from another devbox", async () => {
    const from = "99999999-2222-4333-8444-555555555555";
    const store = new MemoryStore(from);
    const first = setup({ store, broker: codexBroker("restored") });
    await first.sup.boot(codexBoot({ devboxId: from }));
    const next = new MemoryStore();
    next.objects = store.objects;
    const state = { devboxId: from, harness: "codex", savedAt: "2026-01-01T00:00:00Z", commits: {} };
    await store.put("state", new TextEncoder().encode(JSON.stringify(state)));
    const broker = fakeBroker({ creds: () => ({ codexAuthStreamId: "synthetic-stream" }) });
    const { sup, records } = printing(() => authJson("restored"), broker, { store: next });
    await expect(sup.boot(codexBoot({ restoreFrom: from }))).rejects.toThrow();
    expect(sup.failure).toMatchObject({ stage: "start-hook", logTail: expect.stringContaining("[redacted]") });
    expect(records()).not.toMatch(/synthetic-(access|refresh|id)|a{20}|i{20}/);
  });

  it.each(["", " ", "\n", "exit"])("a blank or short login value %j leaves other text alone", async (value) => {
    const text = "exit 1: port 3000 in use\n at boot";
    const { sup } = printing(() => text, fakeBroker({ creds: () => ({ claudeOauthToken: value }) }));
    await expect(sup.boot(payload())).rejects.toThrow();
    expect(sup.failure!.logTail).toBe(`${text}\n[stderr]\n${text}`);
  });
});
