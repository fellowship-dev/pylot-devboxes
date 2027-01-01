import { describe, expect, it } from "vitest";
import { run, type Deps } from "./app.js";
import { captureSettingsFor, describeCapture, DEBUG_MAX_HOURS, parseDebugRequest } from "./capture.js";
import { loadConfig, setConfigText, ConfigError, type ConfigEnvironment } from "./config.js";
import { ANALYTICS_DISCLOSURE, consentFor } from "@pylot-devboxes/core";
import type { CountsStatus } from "./analytics.js";

const FILE = "/home/u/.config/pylot-devboxes/config.yaml";
const env = (over: Partial<ConfigEnvironment> & { files?: Record<string, string> } = {}): ConfigEnvironment => ({ env: {}, home: "/home/u", cwd: "/work", readFile: (p) => over.files?.[p], ...over });
const NOW = new Date("2026-10-12T12:00:00Z");

describe("capture settings (R1, R3, R6 independence)", () => {
  it("ordinary metadata is off by default; content and analytics are off", () => {
    const loaded = loadConfig(env());
    expect(captureSettingsFor(loaded.config, { now: NOW })).toEqual({ v: 1, metadata: false, context: false, namespace: "pylot-devboxes" });
    const rows = describeCapture(loaded, { now: NOW });
    expect(rows.map((r) => [r.setting, r.value, r.source])).toEqual([["metadata", false, "default"], ["context", false, "default"], ["debug", false, "default"], ["analytics", false, "default"]]);
    for (const r of rows) for (const f of ["destination", "scope", "retention"] as const) expect(r[f].length).toBeGreaterThan(10);
    expect(rows.find((r) => r.setting === "analytics")!.destination).toMatch(/Fellowship \(the Pylot maintainers\), on Cloudflare .*only after a person turned it on/);
  });

  it("telemetry:false turns metadata off, captureContext:true turns content on, and neither implies analytics", () => {
    const off = loadConfig(env({ files: { [FILE]: "telemetry: false\n" } }));
    expect(captureSettingsFor(off.config, { now: NOW })).toMatchObject({ metadata: false, context: false });
    const unset = loadConfig(env({ files: { [FILE]: "captureContext: true\n" } }));
    expect(describeCapture(unset, { now: NOW })[1]).toMatchObject({ value: false, note: expect.stringContaining("requires metadata") });
    const ctx = loadConfig(env({ files: { [FILE]: "telemetry: true\ncaptureContext: true\n" } }));
    expect(captureSettingsFor(ctx.config, { now: NOW })).toMatchObject({ metadata: true, context: true });
    const rows = describeCapture(ctx, { now: NOW });
    expect(rows.find((r) => r.setting === "context")).toMatchObject({ value: true, source: "file" });
    expect(rows.find((r) => r.setting === "analytics")).toMatchObject({ value: false });
    // Context capture while metadata is off is refused by the effective settings, not silently honoured.
    const both = loadConfig(env({ files: { [FILE]: "telemetry: false\ncaptureContext: true\n" } }));
    expect(captureSettingsFor(both.config, { now: NOW })).toMatchObject({ metadata: false, context: false });
    expect(describeCapture(both, { now: NOW }).find((r) => r.setting === "context")!.note).toMatch(/requires metadata/);
  });

  it("reads the environment and `config set` for captureContext, rejecting bad values", () => {
    expect(loadConfig(env({ env: { PYLOT_DEVBOXES_CAPTURE_CONTEXT: "1" } })).config.captureContext).toBe(true);
    expect(setConfigText(undefined, "captureContext", "on")).toBe("captureContext: true\n");
    expect(() => setConfigText(undefined, "captureContext", "maybe")).toThrow(ConfigError);
  });

  it("skill roots come from config (comma separated), so a repository that vendors its skills can say so", () => {
    expect(loadConfig(env({ files: { [FILE]: "skillRoots: skills, /opt/catalog\n" } })).config.skillRoots).toBe("skills, /opt/catalog");
    expect(captureSettingsFor({ skillRoots: "skills, /opt/catalog" }, { now: NOW })).toMatchObject({ skillRoots: ["skills", "/opt/catalog"] });
    expect(captureSettingsFor({}, { now: NOW })).not.toHaveProperty("skillRoots");
    expect(() => captureSettingsFor({ skillRoots: "../up" }, { now: NOW })).toThrow(/skillRoots/);
    expect(loadConfig(env({ env: { PYLOT_DEVBOXES_SKILL_ROOTS: "skills" } })).config.skillRoots).toBe("skills");
    expect(setConfigText(undefined, "skillRoots", "skills")).toBe("skillRoots: skills\n");
  });

  it("with no configuration at all: no metadata and nothing context-shaped", () => {
    expect(captureSettingsFor(loadConfig(env()).config, { now: NOW })).toEqual({ v: 1, metadata: false, context: false, namespace: "pylot-devboxes" });
  });

  it("the usage counts row follows the consent alone, whatever is captured", () => {
    const status = (over: Partial<CountsStatus>): CountsStatus => ({ consent: { state: "off", send: false }, disclosure: ANALYTICS_DISCLOSURE, dir: "/s/analytics", undeleted: 0, ...over });
    const on = status({ consent: { state: "active", send: true }, enrolled: { since: consentFor(ANALYTICS_DISCLOSURE, NOW).consentedAt, id: "0".repeat(32), created: "2026-10-12", lastDay: "2026-10-27", earlier: 0 } });
    for (const captureContext of [false, true]) {
      const loaded = loadConfig(env({ files: { [FILE]: `telemetry: true\ncaptureContext: ${captureContext}\n` } }));
      for (const [analytics, value] of [[on, true], [status({}), false], [undefined, false]] as const) {
        const rows = describeCapture(loaded, { now: NOW, ...(analytics ? { analytics } : {}) });
        expect(rows.find((r) => r.setting === "context")!.value).toBe(captureContext);
        expect(rows.find((r) => r.setting === "analytics")).toMatchObject({ value, source: value ? "file" : "default", retention: ANALYTICS_DISCLOSURE.retention });
      }
    }
    const stale = describeCapture(loadConfig(env()), { now: NOW, analytics: status({ consent: { state: "renewal_required", send: false, reason: "endpoint" } }) }).find((r) => r.setting === "analytics");
    expect(stale).toMatchObject({ value: false, note: expect.stringMatching(/endpoint.*nothing is recorded or sent/) });
  });

  it("debug capture is per-boot, needs tools and a bounded expiry", () => {
    const d = parseDebugRequest({ tools: "Bash, Read", forHours: "2" }, NOW);
    expect(d).toEqual({ tools: ["Bash", "Read"], until: "2026-10-12T14:00:00.000Z" });
    expect(captureSettingsFor({}, { now: NOW, debug: d })).not.toHaveProperty("debug");
    expect(captureSettingsFor({ telemetry: true }, { now: NOW, debug: d })).toMatchObject({ debug: d });
    expect(() => parseDebugRequest({ tools: "", forHours: "2" }, NOW)).toThrow(/tool/);
    expect(() => parseDebugRequest({ tools: "Bash", forHours: String(DEBUG_MAX_HOURS + 1) }, NOW)).toThrow(/hours/);
    expect(() => parseDebugRequest({ tools: "Bash", forHours: "0" }, NOW)).toThrow(/hours/);
    expect(() => parseDebugRequest({ tools: "Bash" }, NOW)).toThrow(/--capture-debug-hours/);
    expect(describeCapture(loadConfig(env({ env: { PYLOT_DEVBOXES_TELEMETRY: "true" } })), { now: NOW, debug: d }).find((r) => r.setting === "debug")).toMatchObject({ value: true, source: "flag" });
  });
});

describe("pylot devbox capture", () => {
  function deps(config: Record<string, unknown> = {}) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const d = {
      config: { config: { provider: "microsandbox", recipesDir: "/r", ...config }, sources: {}, file: "/c", fileFound: false },
      provider: async () => { throw new Error("unused"); },
      broker: {}, bundler: {}, resolveSha: async () => undefined,
      runtimeClient: () => { throw new Error("unused"); },
      recipes: {},
      clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void stdout.push(s), error: (s: string) => void stderr.push(s), color: false },
    } as unknown as Deps;
    return { d, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
  }

  it("shows each category's effective value, source, destination, scope and retention", async () => {
    const t = deps();
    expect(await run(t.d, ["devbox", "capture"])).toBe(0);
    for (const word of ["metadata", "context", "debug", "analytics", "CloudWatch", "Fellowship (the Pylot maintainers)"]) expect(t.stdout()).toContain(word);
    const j = deps({ telemetry: true, captureContext: true });
    expect(await run(j.d, ["devbox", "capture", "--json"])).toBe(0);
    const doc = JSON.parse(j.stdout());
    expect(doc.settings.find((s: { setting: string }) => s.setting === "context")).toMatchObject({ value: true, destination: expect.stringContaining("bucket") });
  });
});
