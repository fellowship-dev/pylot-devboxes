import { describe, expect, it, vi } from "vitest";
import { run, type Deps } from "./app.js";
import { captureSettingsFor, describeCapture, DEBUG_MAX_HOURS, parseDebugRequest } from "./capture.js";
import { loadConfig, setConfigText, ConfigError, type ConfigEnvironment } from "./config.js";
import { AnalyticsStore, sendAnalytics } from "./analytics.js";
import { ANALYTICS_DISCLOSURE, ANALYTICS_SCHEMA_VERSION, buildAnalyticsPayload, consentFor, evaluateAnalyticsConsent } from "@pylot-devboxes/core";
import type { TurnRecord } from "@pylot-devboxes/core";
import type { UsageObjects } from "./usage.js";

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
    expect(rows.find((r) => r.setting === "analytics")!.destination).toMatch(/no recipient/i);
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

  it("with no configuration at all: no metadata, nothing context-shaped, no outbound analytics request", async () => {
    const fetchMock = vi.fn();
    const settings = captureSettingsFor(loadConfig(env()).config, { now: NOW });
    expect(settings).toEqual({ v: 1, metadata: false, context: false, namespace: "pylot-devboxes" });
    const store = { read: () => undefined, write: vi.fn() };
    const t = (await import("./app.js")).run;
    const out: string[] = [];
    const d = {
      config: loadConfig(env()), provider: async () => { throw new Error("unused"); }, broker: {}, bundler: {}, resolveSha: async () => undefined,
      runtimeClient: () => { throw new Error("unused"); }, recipes: {}, clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void out.push(s), error: () => undefined, color: false },
      analytics: { store, fetch: fetchMock },
    } as unknown as Deps;
    for (const argv of [["devbox", "capture"], ["devbox", "analytics", "status"], ["devbox", "analytics", "send"]]) await t(d, argv).catch(() => undefined);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
    expect(out.join("")).toMatch(/metadata: off \(default/);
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
    for (const word of ["metadata", "context", "debug", "analytics", "CloudWatch", "no recipient"]) expect(t.stdout()).toContain(word);
    const j = deps({ telemetry: true, captureContext: true });
    expect(await run(j.d, ["devbox", "capture", "--json"])).toBe(0);
    const doc = JSON.parse(j.stdout());
    expect(doc.settings.find((s: { setting: string }) => s.setting === "context")).toMatchObject({ value: true, destination: expect.stringContaining("bucket") });
  });
});

describe("maintainer analytics (R6)", () => {
  const rec = (): TurnRecord => ({ devboxId: "dbx-secret", turnId: "t-secret", recipe: "acme-private", harness: "claude", status: "done", startedAt: "2026-10-12T10:00:00.000Z", finishedAt: "2026-10-12T10:00:05.000Z", durationMs: 5000 });
  const objects = (): UsageObjects => ({ list: async (prefix) => (prefix.includes("2026-10-12") ? ["usage/2026-10-12/dbx-secret/t-secret.json"] : []), get: async () => JSON.stringify(rec()) });

  function deps(over: { usage?: UsageObjects; store?: AnalyticsStore; disclosure?: Partial<typeof ANALYTICS_DISCLOSURE>; fetch?: typeof fetch } = {}) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const state: { value?: { schemaVersion: number; consentedAt: string } } = {};
    const store = over.store ?? { read: () => state.value, write: (c) => void (state.value = c) };
    const d = {
      config: { config: { provider: "microsandbox", recipesDir: "/r" }, sources: {}, file: "/c", fileFound: false },
      provider: async () => { throw new Error("unused"); },
      broker: {}, bundler: {}, resolveSha: async () => undefined,
      runtimeClient: () => { throw new Error("unused"); },
      recipes: {},
      clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void stdout.push(s), error: (s: string) => void stderr.push(s), color: false },
      usage: async () => over.usage ?? objects(),
      analytics: { store, disclosure: { ...ANALYTICS_DISCLOSURE, ...over.disclosure }, fetch: over.fetch },
      version: "9.9.9",
    } as unknown as Deps;
    return { d, state, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
  }

  it("status: off by default, independent of content capture, and says delivery is not active", async () => {
    const t = deps();
    expect(await run(t.d, ["devbox", "analytics", "status"])).toBe(0);
    expect(t.stdout()).toMatch(/consent: off/);
    expect(t.stdout()).toMatch(/delivery: not active.*no recipient/is);
  });

  it("preview prints the exact allowlisted payload built from the operator's own records, with no identifiers", async () => {
    const t = deps();
    expect(await run(t.d, ["devbox", "analytics", "preview", "--json"])).toBe(0);
    const payload = JSON.parse(t.stdout());
    expect(payload).toMatchObject({ schemaVersion: ANALYTICS_SCHEMA_VERSION, pylotVersion: "9.9.9", turns: 1 });
    for (const leak of ["dbx-secret", "t-secret", "acme-private"]) expect(t.stdout()).not.toContain(leak);
    expect(t.stderr()).toMatch(/not sent/i);
  });

  it("enable is refused while no recipient exists; consent is not recorded", async () => {
    const t = deps();
    expect(await run(t.d, ["devbox", "analytics", "enable", "--accept"])).toBe(2);
    expect(t.state.value).toBeUndefined();
    expect(t.stderr()).toMatch(/no recipient/i);
  });

  it("with a designated recipient: disclosure first, explicit acceptance records consent, disable removes it", async () => {
    const disclosure = { recipient: "Example Maintainers", endpoint: "https://analytics.example.test/v1/pylot", retention: "90 days" };
    const t = deps({ disclosure });
    expect(await run(t.d, ["devbox", "analytics", "enable"])).toBe(2);
    expect(t.stdout()).toContain("Example Maintainers");
    expect(t.state.value).toBeUndefined();
    expect(await run(t.d, ["devbox", "analytics", "enable", "--accept"])).toBe(0);
    expect(t.state.value).toMatchObject({ schemaVersion: ANALYTICS_SCHEMA_VERSION });
    expect(await run(t.d, ["devbox", "analytics", "disable"])).toBe(0);
    expect(t.state.value).toBeUndefined();
    expect(t.stdout()).toMatch(/data already received is not deleted/i);
  });

  it("send posts only with current consent; opt-out and stale consent stop it; an endpoint failure never throws", async () => {
    const disclosure = { recipient: "Example Maintainers", endpoint: "https://analytics.example.test/v1/pylot" };
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    const payload = buildAnalyticsPayload([], { pylotVersion: "9.9.9", window: { from: "2026-10-01", to: "2026-10-08" } });
    const full = { ...ANALYTICS_DISCLOSURE, ...disclosure };
    const consent = consentFor(full, NOW);
    expect(await sendAnalytics(payload, { consent: undefined, disclosure: full, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "consent_off" });
    expect(await sendAnalytics(payload, { consent: { ...consent, schemaVersion: ANALYTICS_SCHEMA_VERSION - 1 }, disclosure: full, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "renewal_required" });
    expect(await sendAnalytics(payload, { consent: { schemaVersion: ANALYTICS_SCHEMA_VERSION, consentedAt: NOW.toISOString() }, disclosure: ANALYTICS_DISCLOSURE, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "no_recipient" });
    expect(fetchMock).not.toHaveBeenCalled();
    const ok = await sendAnalytics(payload, { consent, disclosure: full, fetch: fetchMock as never });
    expect(ok).toMatchObject({ delivered: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => { throw new Error("endpoint down"); });
    expect(await sendAnalytics(payload, { consent, disclosure: full, fetch: failing as never })).toMatchObject({ delivered: false, reason: "endpoint_failed" });
  });

  it("consent is bound to the recipient, endpoint and disclosure it was given for", async () => {
    const full = { ...ANALYTICS_DISCLOSURE, recipient: "Example Maintainers", endpoint: "https://analytics.example.test/v1/pylot", retention: "90 days" };
    const consent = consentFor(full, NOW);
    expect(evaluateAnalyticsConsent(consent, full)).toMatchObject({ state: "active" });
    expect(evaluateAnalyticsConsent(consent, { ...full, recipient: "Someone Else" })).toMatchObject({ state: "renewal_required", reason: "recipient" });
    expect(evaluateAnalyticsConsent(consent, { ...full, endpoint: "https://other.example.test/x" })).toMatchObject({ state: "renewal_required", reason: "endpoint" });
    expect(evaluateAnalyticsConsent(consent, { ...full, retention: "forever" })).toMatchObject({ state: "renewal_required", reason: "disclosure" });
    expect(evaluateAnalyticsConsent(consent, { ...full, fields: [...full.fields, "something new"] })).toMatchObject({ state: "renewal_required", reason: "disclosure" });
    // A consent recorded with no binding (older, or hand-written) does not carry over to a recipient.
    expect(evaluateAnalyticsConsent({ schemaVersion: ANALYTICS_SCHEMA_VERSION, consentedAt: NOW.toISOString() }, full)).toMatchObject({ state: "renewal_required", reason: "recipient" });
    const fetchMock = vi.fn(async () => new Response("ok"));
    const payload = buildAnalyticsPayload([], { pylotVersion: "9.9.9", window: { from: "2026-10-01", to: "2026-10-08" } });
    expect(await sendAnalytics(payload, { consent, disclosure: { ...full, endpoint: "https://other.example.test/x" }, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "renewal_required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates what it sends, refuses a redirect and an unsafe endpoint, and sends only the allowlisted copy", async () => {
    const full = { ...ANALYTICS_DISCLOSURE, recipient: "Example Maintainers", endpoint: "https://analytics.example.test/v1/pylot" };
    const consent = consentFor(full, NOW);
    const payload = buildAnalyticsPayload([], { pylotVersion: "9.9.9", window: { from: "2026-10-01", to: "2026-10-08" } });
    // Free text smuggled into a stored record or the payload is refused; nothing is sent.
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("ok"));
    const tainted = { ...payload, window: { from: "my private project", to: "2026-10-08" } } as never;
    expect(await sendAnalytics(tainted, { consent, disclosure: full, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "invalid_payload" });
    const extra = { ...payload, devbox: "dbx-1" } as never;
    expect(await sendAnalytics(extra, { consent, disclosure: full, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "invalid_payload" });
    expect(fetchMock).not.toHaveBeenCalled();
    // A redirect is never followed (the request says so, and a 3xx is a failure).
    const redirecting = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.test/" } }));
    expect(await sendAnalytics(payload, { consent, disclosure: full, fetch: redirecting as never })).toMatchObject({ delivered: false, reason: "endpoint_failed", detail: "redirect refused" });
    expect(redirecting.mock.calls[0]![1]).toMatchObject({ redirect: "error", method: "POST" });
    // Endpoints must be https (plain http only to this machine) and carry no credentials.
    for (const endpoint of ["http://analytics.example.test/x", "https://user:pw@analytics.example.test/x", "ftp://analytics.example.test/x", "not a url"]) {
      const d = { ...full, endpoint };
      expect(await sendAnalytics(payload, { consent: consentFor(d, NOW), disclosure: d, fetch: fetchMock as never })).toMatchObject({ delivered: false, reason: "endpoint_invalid" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    const local = { ...full, endpoint: "http://127.0.0.1:9/ingest" };
    const sent = vi.fn(async (_url: string, _init?: RequestInit) => new Response("ok"));
    expect(await sendAnalytics(payload, { consent: consentFor(local, NOW), disclosure: local, fetch: sent as never })).toMatchObject({ delivered: true });
    expect(Object.keys(JSON.parse(sent.mock.calls[0]![1]!.body as string)).sort()).toEqual(["durationBuckets", "errorClasses", "features", "harnesses", "outcomes", "pylotVersion", "schemaVersion", "turns", "window"]);
  });

  it("the capture row names the designated recipient and its retention, and says when consent must be renewed", () => {
    const full = { ...ANALYTICS_DISCLOSURE, recipient: "Example Maintainers", endpoint: "https://analytics.example.test/v1/pylot", retention: "90 days" };
    const loaded = loadConfig(env());
    const row = (consent?: ReturnType<typeof consentFor>, d = full) => describeCapture(loaded, { now: NOW, ...(consent ? { analyticsConsent: consent } : {}), analyticsDisclosure: d }).find((r) => r.setting === "analytics")!;
    expect(row()).toMatchObject({ value: false });
    expect(row().destination).toMatch(/Example Maintainers.*analytics\.example\.test.*never automatically/);
    expect(row().retention).toBe("90 days");
    expect(row(consentFor(full, NOW))).toMatchObject({ value: true });
    expect(row(consentFor(full, NOW), { ...full, endpoint: "https://moved.example.test/x" })).toMatchObject({ value: false, note: expect.stringMatching(/renewed/) });
  });

  it("every combination of content capture and analytics consent is independent", async () => {
    for (const captureContext of [false, true]) {
      for (const consented of [false, true]) {
        const t = deps();
        if (consented) t.state.value = { schemaVersion: ANALYTICS_SCHEMA_VERSION, consentedAt: NOW.toISOString() };
        const c = deps({ store: { read: () => t.state.value, write: () => undefined } });
        Object.assign(c.d.config.config, { telemetry: true, captureContext });
        expect(await run(c.d, ["devbox", "capture", "--json"])).toBe(0);
        const rows = JSON.parse(c.stdout()).settings;
        expect(rows.find((r: { setting: string }) => r.setting === "context").value).toBe(captureContext);
        expect(rows.find((r: { setting: string }) => r.setting === "analytics").value).toBe(consented);
      }
    }
  });
});
