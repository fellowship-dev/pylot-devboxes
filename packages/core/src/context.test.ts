import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CaptureSettingsSchema } from "./capture.js";
import { contextObjectKey, contextObjectPrefix, debugObjectKey, DebugBundleSchema, ContextBundleSchema, parseObjectVersion } from "./context.js";
import { SessionClaimsCaptureSchema } from "./broker-api.js";

const item = { role: "user", origin: "user_prompt", availability: "present", text: "x", bytes: 1, truncated: false, redacted: false } as const;
const bundle = { schema: "pylot.context.v1", version: 1, devboxId: "d", turnId: "t", recipe: "r", harness: "claude", capturedAt: "2026-10-20T12:00:00.000Z", request: item, parent: { ...item, origin: "parent_context", availability: "missing" }, responses: [], childOutputs: [{ ...item, role: "assistant", origin: "child_agent" }], skills: [], health: { complete: true, missing: [] } };

describe("versioned context and debug objects", () => {
  it("keys carry the correction version, and the highest version wins when listed", () => {
    expect(contextObjectKey("2026-10-20", "d", "t", 2)).toBe("context/2026-10-20/d/t.v2.json");
    expect(debugObjectKey("2026-10-20", "d", "t", 1)).toBe("debug/2026-10-20/d/t.v1.json");
    expect(contextObjectPrefix("2026-10-20", "d", "t")).toBe("context/2026-10-20/d/t.v");
    expect(parseObjectVersion("context/2026-10-20/d/t.v12.json")).toBe(12);
    expect(parseObjectVersion("context/2026-10-20/d/t.json")).toBeUndefined();
    expect(parseObjectVersion("context/2026-10-20/d/t.v0.json")).toBeUndefined();
  });

  it("the context bundle has a version, child output with its own origin and no tool payloads", () => {
    expect(ContextBundleSchema.safeParse(bundle).success).toBe(true);
    expect(ContextBundleSchema.safeParse({ ...bundle, version: 0 }).success).toBe(false);
    expect(ContextBundleSchema.safeParse({ ...bundle, debug: [] }).success).toBe(false);
  });

  it("the debug bundle is its own schema", () => {
    const debug = { schema: "pylot.debug.v1", version: 1, devboxId: "d", turnId: "t", recipe: "r", harness: "claude", capturedAt: "2026-10-20T12:00:00.000Z", debug: [{ tool: "Bash", input: item }] };
    expect(DebugBundleSchema.safeParse(debug).success).toBe(true);
    expect(DebugBundleSchema.safeParse({ ...debug, request: item }).success).toBe(false);
  });
});

describe("capture settings carry the skill roots and the signed claim carries the gate", () => {
  it("skillRoots are plain directories", () => {
    expect(CaptureSettingsSchema.safeParse({ v: 1, metadata: true, context: false, skillRoots: ["skills", "/opt/catalog"] }).success).toBe(true);
    expect(CaptureSettingsSchema.safeParse({ v: 1, metadata: true, context: false, skillRoots: ["../x"] }).success).toBe(false);
    expect(CaptureSettingsSchema.safeParse({ v: 1, metadata: true, context: false, skillRoots: Array.from({ length: 17 }, (_, i) => `s${i}`) }).success).toBe(false);
  });

  it("session claims record whether context and debug capture were authorised at creation", () => {
    expect(SessionClaimsCaptureSchema.safeParse({ context: true, debug: false }).success).toBe(true);
    expect(SessionClaimsCaptureSchema.safeParse({ context: true, debug: true, debugUntil: 1_800_000_000, debugTools: ["Bash"] }).success).toBe(true);
    expect(SessionClaimsCaptureSchema.safeParse({ context: true, debug: true, debugUntil: 1_800_000_000, debugTools: [] }).success).toBe(false);
    expect(SessionClaimsCaptureSchema.safeParse({ context: "yes" }).success).toBe(false);
  });
});

describe("maintainer analytics stays structurally apart from operator telemetry", () => {
  it("the builder imports neither trace nor context nor export code", () => {
    const src = readFileSync(new URL("./analytics.ts", import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./telemetry.js", "node:crypto", "zod"]);
  });
});
