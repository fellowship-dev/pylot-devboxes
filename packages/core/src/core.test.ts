import { describe, expect, it } from "vitest";
import {
  RecipeError,
  classifyTurnError,
  redactSkillName,
  redactToolName,
  TRACE_SCHEMA_VERSION,
  validateTraceEvent,
  cloneFilter,
  inSparseCone,
  sparseCheckout,
  TransitionError,
  isDevboxId,
  newDevboxId,
  parseRecipe,
  proxyHeader,
  repoPath,
  secretNames,
  resolveIdPrefix,
  resolveModel,
  buildHasHarness,
  resumeStrategy,
  expandEnv,
  transitionDevbox,
  transitionTurn,
} from "./index.js";

const minimal = { name: "web-app", repos: [{ repo: "acme/web" }] };

describe("parseRecipe", () => {
  it("applies defaults", () => {
    const r = parseRecipe(minimal);
    expect(r.harness.default).toBe("claude");
    expect(r.maxLifetimeSeconds).toBe(8 * 3600);
    expect(r.resources).toEqual({ vcpu: 2, memoryMiB: 4096, diskGiB: 8 });
    expect(r.hooks).toEqual({ setup: ".devbox/setup.sh", start: ".devbox/start.sh", ready: ".devbox/ready.sh", readyTimeoutSeconds: 120 });
  });

  it("accepts inline hooks and an application readiness check", () => {
    const r = parseRecipe({ ...minimal, hooks: { startRun: "bin/dev &", setupRun: "npm ci", readyRun: "curl -fsS localhost:3000/up", readyTimeoutSeconds: 300 } });
    expect(r.hooks).toEqual({
      setup: ".devbox/setup.sh",
      setupRun: "npm ci",
      start: ".devbox/start.sh",
      startRun: "bin/dev &",
      ready: ".devbox/ready.sh",
      readyRun: "curl -fsS localhost:3000/up",
      readyTimeoutSeconds: 300,
    });
    expect(() => parseRecipe({ ...minimal, hooks: { startRun: "" } })).toThrow(RecipeError);
    expect(() => parseRecipe({ ...minimal, hooks: { readyTimeoutSeconds: 0 } })).toThrow(RecipeError);
  });

  it("rejects bad names, repos and secret names with readable issues", () => {
    try {
      parseRecipe({ name: "Bad Name", repos: [{ repo: "nope" }], secrets: ["lower"] });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(RecipeError);
      const issues = (e as RecipeError).issues.join("\n");
      expect(issues).toMatch(/^name:/m);
      expect(issues).toMatch(/repos\.0\.repo: expected owner\/name/);
      expect(issues).toMatch(/secrets\.0/);
    }
  });

  it("secrets: a list means every name is env; parsed recipes hold the map form", () => {
    expect(parseRecipe(minimal).secrets).toEqual({});
    const r = parseRecipe({ ...minimal, secrets: ["DATABASE_URL", "STRIPE_KEY"] });
    expect(r.secrets).toEqual({ DATABASE_URL: "env", STRIPE_KEY: "env" });
    expect(secretNames(r)).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
    // Parsing a parsed recipe (recipe.json in the image) is stable.
    expect(parseRecipe(r).secrets).toEqual(r.secrets);
  });

  it("secrets: the map form takes env or a proxy, with header defaults", () => {
    const r = parseRecipe({
      ...minimal,
      secrets: {
        DATABASE_URL: "env",
        STRIPE_KEY: { proxy: { host: "api.stripe.com", baseUrlEnv: "STRIPE_API_BASE" } },
        ANTHROPIC_KEY: { proxy: { host: "api.anthropic.com", header: "x-api-key", baseUrlEnv: "ANTHROPIC_BASE_URL" } },
        CUSTOM: { proxy: { host: "api.example.com:8443", header: "Authorization", scheme: "Token", baseUrlEnv: "CUSTOM_URL" } },
      },
    });
    expect(r.secrets.DATABASE_URL).toBe("env");
    const proxy = (n: string) => (r.secrets[n] as { proxy: Parameters<typeof proxyHeader>[0] }).proxy;
    expect(proxyHeader(proxy("STRIPE_KEY"))).toEqual({ header: "authorization", scheme: "Bearer" });
    expect(proxyHeader(proxy("ANTHROPIC_KEY"))).toEqual({ header: "x-api-key", scheme: "" });
    expect(proxyHeader(proxy("CUSTOM"))).toEqual({ header: "authorization", scheme: "Token" });
    expect(parseRecipe(r).secrets).toEqual(r.secrets);
  });

  it("secrets: rejects bad proxy settings", () => {
    const bad = (proxy: unknown) => () => parseRecipe({ ...minimal, secrets: { KEY: { proxy } } });
    expect(bad({ host: "https://api.stripe.com", baseUrlEnv: "X" })).toThrow(/secrets\.KEY\.proxy\.host/);
    expect(bad({ host: "api.stripe.com/v1", baseUrlEnv: "X" })).toThrow(/host/);
    expect(bad({ host: "api.stripe.com" })).toThrow(/baseUrlEnv/);
    expect(bad({ host: "api.stripe.com", baseUrlEnv: "lower" })).toThrow(/baseUrlEnv/);
    expect(bad({ host: "api.stripe.com", baseUrlEnv: "X", header: "bad header" })).toThrow(/header/);
    expect(() => parseRecipe({ ...minimal, secrets: { KEY: "file" } })).toThrow(RecipeError);
    expect(() => parseRecipe({ ...minimal, secrets: { lower: "env" } })).toThrow(RecipeError);
  });

  it("github defaults to the credential proxy; helper is the legacy opt-in", () => {
    expect(parseRecipe(minimal).github).toBe("proxy");
    expect(parseRecipe({ ...minimal, github: "helper" }).github).toBe("helper");
    expect(() => parseRecipe({ ...minimal, github: "token" })).toThrow(RecipeError);
  });

  it("rejects duplicate clone paths", () => {
    expect(() => parseRecipe({ name: "x", repos: [{ repo: "a/web" }, { repo: "b/web" }] })).toThrow(/duplicate repo path "web"/);
  });

  describe("repos[].clone", () => {
    const withClone = (clone: unknown) => parseRecipe({ ...minimal, repos: [{ repo: "acme/web", clone }] });
    const issues = (clone: unknown) => {
      try {
        withClone(clone);
      } catch (e) {
        return (e as RecipeError).issues.join("\n");
      }
      return "";
    };

    it("is optional, and absent means a blobless partial clone", () => {
      const r = parseRecipe(minimal);
      expect(r.repos[0]!.clone).toBeUndefined();
      expect(cloneFilter(r.repos[0]!)).toBe("blob:none");
      expect(sparseCheckout(r.repos[0]!)).toBeUndefined();
    });

    it("accepts filter, depth, cone directories and non-cone patterns", () => {
      expect(withClone({ filter: "tree:0", depth: 1, sparse: ["apps/web", "lib"] }).repos[0]!.clone).toEqual({ filter: "tree:0", depth: 1, sparse: ["apps/web", "lib"] });
      expect(cloneFilter(withClone({ filter: "none" }).repos[0]!)).toBeUndefined();
      const patterns = ["/*", "!/.procedure-output/", "/.procedure-output/invocations/", "*.md"];
      const spec = withClone({ sparse: { patterns } }).repos[0]!;
      expect(sparseCheckout(spec)).toEqual({ cone: false, paths: patterns });
      expect(sparseCheckout(withClone({ sparse: ["app"] }).repos[0]!)).toEqual({ cone: true, paths: ["app"] });
      // Re-parsing a parsed recipe (recipe.json in the image) is stable.
      expect(parseRecipe(parseRecipe({ ...minimal, repos: [spec] })).repos[0]).toEqual(spec);
    });

    it("rejects unknown keys, bad filters and depths", () => {
      expect(issues({ filters: "blob:none" })).toMatch(/repos\.0\.clone: Unrecognized key/);
      expect(issues({ filter: "blob:limit=1m" })).toMatch(/repos\.0\.clone\.filter/);
      expect(issues({ depth: 0 })).toMatch(/repos\.0\.clone\.depth/);
      expect(issues({ depth: 1.5 })).toMatch(/repos\.0\.clone\.depth/);
      expect(issues({ sparse: [] })).toMatch(/repos\.0\.clone\.sparse/);
      expect(issues({ sparse: { patterns: ["/*"], cone: true } })).toMatch(/Unrecognized key/);
    });

    it("cone directories must be plain relative paths", () => {
      for (const bad of ["/abs", "apps/", "../up", "a/../b", "a//b", ".", "apps/*", "!neg", "#c", "a\\b", "a\nb", ""]) {
        expect(issues({ sparse: [bad] }), bad).toMatch(/repos\.0\.clone\.sparse\.0/);
      }
    });

    it("patterns may anchor and negate but not escape the repo or span lines", () => {
      for (const bad of ["../x", "/a/../b", "!../x", "#comment", "a\nb", ""]) {
        expect(issues({ sparse: { patterns: [bad] } }), bad).toMatch(/repos\.0\.clone\.sparse/);
      }
    });

    it("inSparseCone matches git's cone: root files, files in cone parents, everything under a cone dir", () => {
      const dirs = ["apps/web", "lib"];
      expect(["README", "apps/x.json", "apps/web/a.ts", "apps/web/deep/b.ts", "lib/c.ts"].every((f) => inSparseCone(f, dirs))).toBe(true);
      expect(["apps/api/a.ts", "archive/x.tar.gz", "libx/a.ts", "apps/webx/a.ts"].some((f) => inSparseCone(f, dirs))).toBe(false);
    });
  });

  it("caps lifetime at 8 hours", () => {
    expect(() => parseRecipe({ ...minimal, maxLifetimeSeconds: 9 * 3600 })).toThrow(RecipeError);
  });
});

describe("recipe helpers", () => {
  it("repoPath uses explicit path or repo name", () => {
    expect(repoPath({ repo: "acme/web" })).toBe("web");
    expect(repoPath({ repo: "acme/web", path: "frontend" })).toBe("frontend");
  });

  it("resolveModel prefers override, then recipe", () => {
    const r = parseRecipe({ ...minimal, harness: { models: { codex: "gpt-5-codex" } } });
    expect(resolveModel(r, "codex")).toBe("gpt-5-codex");
    expect(resolveModel(r, "codex", "o4")).toBe("o4");
    expect(resolveModel(r, "claude")).toBeUndefined();
  });
});

describe("lifecycle", () => {
  it("allows the happy path and rejects resurrection", () => {
    let s = transitionDevbox("booting", "ready");
    s = transitionDevbox(s, "suspending");
    s = transitionDevbox(s, "suspended");
    s = transitionDevbox(s, "resuming");
    s = transitionDevbox(s, "ready");
    s = transitionDevbox(s, "terminating");
    s = transitionDevbox(s, "terminated");
    expect(() => transitionDevbox(s, "ready")).toThrow(TransitionError);
  });

  it("turns are one-way", () => {
    expect(transitionTurn("queued", "running")).toBe("running");
    expect(() => transitionTurn("done", "running")).toThrow(TransitionError);
  });

  it("resumeStrategy goes native before the cap and restore after", () => {
    const createdAt = "2026-01-01T00:00:00Z";
    const base = { state: "suspended" as const, createdAt, maxLifetimeSeconds: 8 * 3600, supportsSuspendResume: true };
    expect(resumeStrategy({ ...base, now: new Date("2026-01-01T02:00:00Z") })).toBe("native");
    expect(resumeStrategy({ ...base, now: new Date("2026-01-01T07:55:00Z") })).toBe("restore");
    expect(resumeStrategy({ ...base, state: "terminated", now: new Date("2026-01-01T01:00:00Z") })).toBe("restore");
    expect(resumeStrategy({ ...base, supportsSuspendResume: false, now: new Date("2026-01-01T01:00:00Z") })).toBe("restore");
    expect(resumeStrategy({ ...base, state: "ready", now: new Date("2026-01-01T01:00:00Z") })).toBe("noop");
  });
});

describe("ids", () => {
  it("generates uuids and resolves unique prefixes", () => {
    const a = newDevboxId();
    expect(isDevboxId(a)).toBe(true);
    const ids = ["1234abcd-0000-4000-8000-000000000000", "1299abcd-0000-4000-8000-000000000000"];
    expect(resolveIdPrefix("1234", ids)).toBe(ids[0]);
    expect(() => resolveIdPrefix("12", ids)).toThrow(/ambiguous/);
    expect(() => resolveIdPrefix("ff", ids)).toThrow(/no devbox/);
  });
});

describe("recipe image, bake and env", () => {
  it("defaults to clone and an empty image spec", () => {
    const r = parseRecipe(minimal);
    expect(r.source).toBe("clone");
    expect(r.image).toEqual({ steps: [] });
    expect(r.env).toEqual({});
  });

  it("rejects a bake script without source: bake", () => {
    expect(() => parseRecipe({ ...minimal, bake: { script: "bake.sh" } })).toThrow(/bake.script requires source: bake/);
  });

  it("expands devbox variables in env", () => {
    const env = expandEnv({ APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}", ID: "box-${DEVBOX_ID}", X: "${NOPE}" }, { DEVBOX_ID: "abc", DEVBOX_HOST_SUFFIX: ".example.aws" });
    expect(env).toEqual({ APP_DEVELOPMENT_HOSTS: ".example.aws", ID: "box-abc", X: "" });
  });
});

describe("harness.install (KTD12)", () => {
  it("defaults to the default harness plus any harness named in models or versions", () => {
    expect(parseRecipe(minimal).harness.install).toEqual(["claude"]);
    expect(parseRecipe({ ...minimal, harness: { default: "codex" } }).harness.install).toEqual(["codex"]);
    expect(parseRecipe({ ...minimal, harness: { models: { codex: "gpt-5-codex" } } }).harness.install).toEqual(["claude", "codex"]);
    expect(parseRecipe({ ...minimal, harness: { default: "codex", versions: { claude: "2.0.1" } } }).harness.install).toEqual(["claude", "codex"]);
  });

  it("keeps an explicit set, deduplicated in canonical order, and refuses one that drops a harness the recipe uses", () => {
    expect(parseRecipe({ ...minimal, harness: { install: ["codex", "claude", "codex"] } }).harness.install).toEqual(["claude", "codex"]);
    expect(() => parseRecipe({ ...minimal, harness: { default: "codex", install: ["claude"] } })).toThrow(/harness.install must include codex/);
    expect(() => parseRecipe({ ...minimal, harness: { install: ["claude"], models: { codex: "gpt-5-codex" } } })).toThrow(/harness.install must include codex/);
    expect(() => parseRecipe({ ...minimal, harness: { install: [] } })).toThrow(RecipeError);
    expect(() => parseRecipe({ ...minimal, harness: { install: ["opencode"] } })).toThrow(RecipeError);
  });

  it("re-parses its own output unchanged (recipe.json round trip)", () => {
    const r = parseRecipe({ ...minimal, harness: { models: { codex: "gpt-5-codex" } } });
    expect(parseRecipe(JSON.parse(JSON.stringify(r)))).toEqual(r);
    for (const h of [{}, { default: "claude", codexBackend: "chatgpt" }]) {
      const x = parseRecipe({ ...minimal, harness: h });
      expect(parseRecipe(JSON.parse(JSON.stringify(x)))).toEqual(x);
    }
  });

  it("an explicitly written codexBackend names codex (devboxes-self.yaml shape); a defaulted one does not", () => {
    // Operator recipe shape: default claude + explicit codexBackend.
    const self = parseRecipe({ ...minimal, harness: { default: "claude", codexBackend: "chatgpt" } });
    expect(self.harness.install).toEqual(["claude", "codex"]);
    expect(self.harness.codexBackend).toBe("chatgpt");
    expect(parseRecipe(minimal).harness.install).toEqual(["claude"]);
    expect(parseRecipe(minimal).harness.codexBackend).toBe("chatgpt");
    // An explicit install set still wins: codexBackend configures codex, it does not require it.
    expect(parseRecipe({ ...minimal, harness: { codexBackend: "chatgpt", install: ["claude"] } }).harness.install).toEqual(["claude"]);
  });

  it("a build without the marker counts as having both harnesses", () => {
    expect(buildHasHarness({}, "codex")).toBe(true);
    expect(buildHasHarness({}, "claude")).toBe(true);
    expect(buildHasHarness({ harnesses: ["claude"] }, "codex")).toBe(false);
    expect(buildHasHarness({ harnesses: ["claude"] }, "claude")).toBe(true);
  });
});

describe("first release recipe routes", () => {
  it("defaults to ChatGPT subscription and rejects deferred routes", () => {
    expect(parseRecipe(minimal).harness.codexBackend).toBe("chatgpt");
    expect(() => parseRecipe({ ...minimal, harness: { default: "opencode" } })).toThrow(RecipeError);
    expect(() => parseRecipe({ ...minimal, harness: { codexBackend: "openai" } })).toThrow(RecipeError);
    expect(() => parseRecipe({ ...minimal, harness: { versions: { opencode: "1" } } })).toThrow(RecipeError);
  });
});

describe("parseRuntimeInfo hookAuth (KTD17)", () => {
  it("keeps each known hookAuth value, drops an unknown one, and stays optional for a legacy runtime", async () => {
    const { parseRuntimeInfo } = await import("./index.js");
    for (const hookAuth of ["uid", "degraded", "bearer"] as const) {
      expect(parseRuntimeInfo({ version: "1", capabilities: [], hookAuth })).toEqual({ version: "1", capabilities: [], hookAuth });
    }
    expect(parseRuntimeInfo({ version: "1", capabilities: [], hookAuth: "telepathy" })).toEqual({ version: "1", capabilities: [] });
    expect(parseRuntimeInfo({ version: "1", capabilities: [] })).toEqual({ version: "1", capabilities: [] });
  });
});

describe("telemetry privacy helpers", () => {
  it("classifies turn errors into coarse classes only", () => {
    expect(classifyTurnError("done", "anything")).toBeUndefined();
    expect(classifyTurnError("aborted", "aborted")).toBe("aborted");
    expect(classifyTurnError("failed", "HTTP 401 Unauthorized")).toBe("auth");
    expect(classifyTurnError("failed", "Not logged in. Please run /login")).toBe("auth");
    expect(classifyTurnError("failed", "authentication failed for the model provider")).toBe("auth");
    expect(classifyTurnError("failed", "token has expired")).toBe("auth");
    // Paths and words that merely contain "auth" are not auth failures.
    expect(classifyTurnError("failed", "cannot open /home/devbox/auth/config.ts")).toBe("unknown");
    expect(classifyTurnError("failed", "lint failed in src/auth-service/credentials.ts")).toBe("unknown");
    expect(classifyTurnError("failed", "author field missing")).toBe("unknown");
    expect(classifyTurnError("failed", "429 rate limit exceeded")).toBe("rate_limit");
    expect(classifyTurnError("failed", "request timed out after 30s")).toBe("timeout");
    expect(classifyTurnError("failed", "fetch failed: ECONNRESET")).toBe("network");
    expect(classifyTurnError("failed", "harness ended without a done event")).toBe("harness_protocol");
    expect(classifyTurnError("failed", "harness exited 2")).toBe("harness_exit");
    // Live Claude Code 2.1.302 text for a bad --model (#4); the class carries none of it.
    expect(classifyTurnError("failed", "claude reported an error: There's an issue with the selected model (claude-nonexistent-model-x). It may not exist or you may not have access to it.")).toBe("model");
    expect(classifyTurnError("failed", "claude exited with code 1: model_not_found")).toBe("model");
    expect(classifyTurnError("failed", "The 'gpt-x' model is not supported when using Codex with a ChatGPT account.")).toBe("model");
    expect(classifyTurnError("failed", "unknown model: foo")).toBe("model");
    // Words near "model" that are not a model failure stay where they were.
    expect(classifyTurnError("failed", "The model `gpt-9` does not exist or you do not have access to it.")).toBe("model");
    expect(classifyTurnError("failed", "src/model.ts: test failed")).toBe("unknown");
    expect(classifyTurnError("failed", "model file not found: weights.bin")).toBe("unknown");
    expect(classifyTurnError("failed", "app/models/user.rb: model spec not found")).toBe("unknown");
    expect(classifyTurnError("failed", "model overloaded, 529")).toBe("rate_limit");
    expect(classifyTurnError("failed", "cannot read /Users/x/secret")).toBe("unknown");
    expect(classifyTurnError("failed", undefined)).toBe("unknown");
  });

  it("redacts tool and skill names that are not plain identifiers", () => {
    expect(redactToolName("Bash")).toBe("Bash");
    expect(redactToolName("file_change")).toBe("file_change");
    expect(redactToolName("bash")).toBe("bash");
    expect(redactToolName("mcp__acme_crm__lookup")).toBe("mcp");
    expect(redactToolName("acme-crm.lookup")).toBe("mcp");
    expect(redactToolName("acmecrm_lookup")).toBe("mcp"); // OpenCode MCP: <server>_<tool>
    expect(redactToolName("AcmeInternalTool")).toBe("other");
    expect(redactToolName("ghp1234abcdTOKENlike")).toBe("other");
    expect(redactToolName("/Users/alice/acme/run.sh")).toBe("other");
    expect(redactToolName("https://acme.example/tool")).toBe("other");
    expect(redactToolName("alice@acme.example")).toBe("other");
    expect(redactToolName(undefined)).toBe("other");
    expect(redactSkillName("pylot-cli")).toBe("pylot-cli");
    expect(redactSkillName("pdf")).toBe("pdf");
    for (const s of ["acme.example.com", "192.168.1.1", "project-acme-internal", "../../secret", "a b", undefined]) expect(redactSkillName(s)).toBe("skill");
    for (const s of ["github.com:acme", "plugin:acme-secret-repo"]) expect(redactSkillName(s)).toBe("plugin");
  });

  it("validates trace events strictly: unknown fields and content are refused", () => {
    const ok = { telemetry: "trace", v: TRACE_SCHEMA_VERSION, event: "tool.call", ts: "2026-10-20T10:00:00.000Z", traceId: "a".repeat(32), spanId: "b".repeat(16), harness: "claude", tool: "Read" };
    expect(validateTraceEvent(ok)).toEqual(ok);
    expect(validateTraceEvent({ ...ok, prompt: "hello" })).toBeUndefined();
    expect(validateTraceEvent({ ...ok, tool: "/etc/passwd" })).toBeUndefined();
    expect(validateTraceEvent({ ...ok, tool: "AcmeInternalTool" })).toBeUndefined();
    expect(validateTraceEvent({ ...ok, traceId: "devbox-1" })).toBeUndefined();
    expect(validateTraceEvent({ ...ok, event: "content.dump" })).toBeUndefined();
    expect(validateTraceEvent(null)).toBeUndefined();
  });
});
