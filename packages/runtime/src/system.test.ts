import { describe, expect, it } from "vitest";
import { imageEnvironment, nodeExec, takeRuntimeApiToken } from "./system.js";

describe("imageEnvironment", () => {
  it("keeps image ENV and drops credentials, runtime settings and per-user values", () => {
    const env = imageEnvironment({
      PATH: "/usr/local/bundle/bin:/usr/bin", GEM_HOME: "/usr/local/bundle", BUNDLE_PATH: "/usr/local/bundle", LANG: "C.UTF-8",
      AWS_ACCESS_KEY_ID: "fake", AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://x", DEVBOX_BAKE: "1", DEVBOX_BAKE_SECRET_ID: "s",
      RUNTIME_API_TOKEN: "private-local-capability", PYLOT_RUNTIME_CONTROL_TOKEN: "private-control",
      ANTHROPIC_API_KEY: "fake", OPENAI_API_KEY: "fake", GITHUB_TOKEN: "fake", HOME: "/root", USER: "root",
    });
    expect(env).toEqual({ PATH: "/usr/local/bundle/bin:/usr/bin", GEM_HOME: "/usr/local/bundle", BUNDLE_PATH: "/usr/local/bundle", LANG: "C.UTF-8" });
  });
});

describe("nodeExec", () => {
  it("survives a child that exits without reading a large stdin (EPIPE)", async () => {
    const res = await nodeExec("true", [], { input: "x".repeat(4 * 1024 * 1024) });
    expect(res.code).toBe(0);
  });
});

describe("takeRuntimeApiToken", () => {
  it("hands the local provider's bearer to the server and removes it from what children inherit", async () => {
    const env = process.env;
    env.RUNTIME_API_TOKEN = "synthetic-local-bearer";
    try {
      expect((await nodeExec("env", [])).stdout).toContain("synthetic-local-bearer"); // the inheritance this closes
      expect(takeRuntimeApiToken(env)).toBe("synthetic-local-bearer");
      expect(env.RUNTIME_API_TOKEN).toBeUndefined();
      expect((await nodeExec("env", [])).stdout).not.toContain("synthetic-local-bearer");
      expect(takeRuntimeApiToken(env)).toBeUndefined();
    } finally {
      delete env.RUNTIME_API_TOKEN;
    }
  });

  it("treats an empty token as unset", () => {
    const env: NodeJS.ProcessEnv = { RUNTIME_API_TOKEN: "" };
    expect(takeRuntimeApiToken(env)).toBeUndefined();
    expect("RUNTIME_API_TOKEN" in env).toBe(false);
  });
});
