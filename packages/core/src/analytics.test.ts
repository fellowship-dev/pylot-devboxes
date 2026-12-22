import { describe, expect, it } from "vitest";
import { ANALYTICS_DISCLOSURE, ANALYTICS_SCHEMA_VERSION, AnalyticsPayloadSchema, buildAnalyticsPayload, evaluateAnalyticsConsent } from "./analytics.js";
import type { TurnRecord } from "./telemetry.js";

const rec = (over: Partial<TurnRecord> = {}): TurnRecord => ({
  devboxId: "dbx-secret-1", turnId: "turn-secret-1", recipe: "acme-private-recipe", harness: "claude", model: "claude-sonnet-x", status: "done",
  startedAt: "2026-10-01T10:00:00.000Z", finishedAt: "2026-10-01T10:00:10.000Z", durationMs: 10_000, inputTokens: 100, outputTokens: 20, ...over,
});

describe("maintainer analytics payload", () => {
  it("is an aggregate over the allowlist and contains no operator identifier", () => {
    const payload = buildAnalyticsPayload([rec(), rec({ status: "failed", errorClass: "rate_limit", durationMs: 90_000 }), rec({ harness: "codex" })], { pylotVersion: "9.9.9", window: { from: "2026-10-01", to: "2026-10-02" } });
    expect(AnalyticsPayloadSchema.safeParse(payload).success).toBe(true);
    const json = JSON.stringify(payload);
    for (const leak of ["dbx-secret-1", "turn-secret-1", "acme-private-recipe", "claude-sonnet-x", "dbx"]) expect(json).not.toContain(leak);
    expect(payload).toMatchObject({ schemaVersion: ANALYTICS_SCHEMA_VERSION, pylotVersion: "9.9.9", turns: 3, outcomes: { done: 2, failed: 1, aborted: 0 } });
    expect(payload.harnesses).toEqual({ claude: 2, codex: 1 });
    expect(payload.errorClasses).toEqual({ rate_limit: 1 });
    expect(payload).not.toHaveProperty("installId");
  });

  it("rejects an undeclared field so the allowlist cannot grow silently", () => {
    const payload = buildAnalyticsPayload([rec()], { pylotVersion: "1.0.0", window: { from: "2026-10-01", to: "2026-10-02" } });
    expect(AnalyticsPayloadSchema.safeParse({ ...payload, recipe: "x" }).success).toBe(false);
  });

  it("never turns a malformed stored record into a payload key or bucket", () => {
    const bad = [rec({ status: "free text status" as never }), rec({ errorClass: "my private error" as never }), rec({ durationMs: Number.NaN }), rec({ harness: "acme-private-harness" })];
    const payload = buildAnalyticsPayload(bad, { pylotVersion: "9.9.9", window: { from: "2026-10-01T10:00:00Z", to: "2026-10-02" } });
    expect(AnalyticsPayloadSchema.safeParse(payload).success).toBe(true);
    expect(payload).toMatchObject({ turns: 4, outcomes: { done: 3, failed: 0, aborted: 0 }, harnesses: { claude: 3, other: 1 }, errorClasses: {}, window: { from: "2026-10-01", to: "2026-10-02" } });
    expect(Object.values(payload.durationBuckets).reduce((a, b) => a + b, 0)).toBe(3);
    expect(JSON.stringify(payload)).not.toMatch(/free text|private/);
  });

  it("reports capture features only as given, otherwise unknown, and never a guess", () => {
    const window = { from: "2026-10-01", to: "2026-10-02" };
    expect(buildAnalyticsPayload([], { pylotVersion: "1.0.0", window }).features).toEqual({ metadataCapture: "unknown", contextCapture: "unknown", debugCapture: "unknown" });
    expect(buildAnalyticsPayload([], { pylotVersion: "1.0.0", window, features: { metadataCapture: "on", contextCapture: "off" } }).features).toEqual({ metadataCapture: "on", contextCapture: "off", debugCapture: "unknown" });
  });

  it("discloses that no recipient is designated yet", () => {
    expect(ANALYTICS_DISCLOSURE.recipient).toBeUndefined();
    expect(ANALYTICS_DISCLOSURE.fields.length).toBeGreaterThan(3);
  });
});

describe("analytics consent", () => {
  const now = new Date("2026-10-02T00:00:00Z");
  it("is off without a record, active with a current record, and stale after the schema grows", () => {
    expect(evaluateAnalyticsConsent(undefined)).toMatchObject({ state: "off", send: false });
    expect(evaluateAnalyticsConsent({ schemaVersion: ANALYTICS_SCHEMA_VERSION, consentedAt: now.toISOString() })).toMatchObject({ state: "active", send: true });
    expect(evaluateAnalyticsConsent({ schemaVersion: ANALYTICS_SCHEMA_VERSION - 1, consentedAt: now.toISOString() })).toMatchObject({ state: "renewal_required", send: false });
  });
});
