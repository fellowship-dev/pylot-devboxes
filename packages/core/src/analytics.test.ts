import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ANALYTICS_DISCLOSURE,
  ANALYTICS_FIELDS,
  ANALYTICS_MAX_BYTES,
  ANALYTICS_SCHEMA_VERSION,
  AnalyticsDaySchema,
  analyticsBody,
  analyticsId,
  consentFor,
  disclosureBinding,
  evaluateAnalyticsConsent,
  type AnalyticsDay,
  type AnalyticsDisclosure,
} from "./analytics.js";

const DAY: AnalyticsDay = {
  v: 3, id: "0123456789abcdef0123456789abcdef", day: "2027-01-05", start: "enrollment", install: "new_profile", route: "cloudflare", surface: "cli",
  create_attempted: true, ready: true, useful_command: true, useful_turn: false, artifact: false, cleanup: true, fail_stage: "none", mcp_ops: "0", ttfu: "le5m",
};
const ok = (over: Record<string, unknown>) => AnalyticsDaySchema.safeParse({ ...DAY, ...over }).success;

describe("the body of POST /v1/day", () => {
  it("is exactly the sixteen keys in their order, and small", () => {
    const shuffled = Object.fromEntries(Object.entries(DAY).reverse()) as AnalyticsDay;
    expect(analyticsBody(shuffled)).toBe(JSON.stringify(DAY));
    expect(Object.keys(JSON.parse(analyticsBody(DAY)))).toEqual(ANALYTICS_FIELDS.map((f) => f.key));
    expect(ANALYTICS_FIELDS).toHaveLength(16);
    expect(analyticsBody({ ...DAY, start: "enrollment", install: "existing_profile", fail_stage: "ready_timeout", mcp_ops: "21_plus" }).length).toBeLessThan(ANALYTICS_MAX_BYTES);
  });

  it("refuses an extra key, a missing key and every value outside its list", () => {
    expect(ok({})).toBe(true);
    expect(ok({ recipe: "x" })).toBe(false);
    for (const key of Object.keys(DAY)) {
      const { [key as keyof AnalyticsDay]: _gone, ...rest } = DAY;
      expect(AnalyticsDaySchema.safeParse(rest).success, key).toBe(false);
      expect(ok({ [key]: "my private project" }), key).toBe(false);
      expect(ok({ [key]: null }), key).toBe(false);
    }
    for (const over of [{ v: 2 }, { v: "3" }, { id: "ABCDEF0123456789abcdef0123456789" }, { id: "0123" }, { day: "2027-02-31" }, { day: "2027-1-5" }, { day: "2027-01-05T10:00:00Z" }, { cli: "2.27" }, { install: "new_install" }, { ready: 1 }, { ready: "true" }]) {
      expect(ok(over), JSON.stringify(over)).toBe(false);
    }
    expect(() => analyticsBody({ ...DAY, route: "https://example.test" as never })).toThrow();
  });

  it("derives the identifier from a secret the identifier does not reveal", () => {
    const secret = "a".repeat(64);
    expect(analyticsId(secret)).toBe(createHash("sha256").update(`pylot-counts-id:${secret}`).digest("hex").slice(0, 32));
    expect(ok({ id: analyticsId(secret) })).toBe(true);
  });
});

describe("the disclosure", () => {
  it("names the recipient, the infrastructure, the address, the purposes, the retention and every field", () => {
    const d = ANALYTICS_DISCLOSURE;
    expect(d).toMatchObject({ recipient: "Fellowship (the Pylot maintainers)", infrastructure: "Cloudflare", endpoint: "https://pylot-counts.fellowshipdev.workers.dev/v1/day", schemaVersion: ANALYTICS_SCHEMA_VERSION });
    expect(d.purposes.length).toBeGreaterThan(0);
    for (const period of ["35 days", "30 more days", "65 days in all", "40 days"]) expect(d.retention).toContain(period);
    for (const kept of ["exact figures exist only in the receiver, where they expire with the rows", 'every count in them is a range of five (for example "10 to 14") or, from 10,000 up, "10,000 or more"', "when fewer than 20 installations are enrolled they hold nothing but the enrolled range", "never hold a breakdown that adds up to the total"]) expect(d.retention).toContain(kept);
    for (const stored of ["Operator labels on internal and test identifiers are held in the database and a separate store for 100 days", "Daily cap counters and cleanup markers carry no identifiers and are kept 35 days", "A pending restore marker", "maintenance-open status and change count indefinitely", "type, start time and progress until the receiver reopens", "copy of the in-force deletion markers, with their identifiers", "no longer than its own 40-day lifetime", "receiver-copy data for up to 30 more days"]) expect(d.retention).toContain(stored);
    expect(d.retention).not.toMatch(/fewer than 5|under 5/);
    expect(d.fields).toHaveLength(ANALYTICS_FIELDS.length);
    ANALYTICS_FIELDS.forEach((f, i) => expect(d.fields[i]).toContain(`${f.key}: ${f.values}`));
  });

  it("is the text that was reviewed: another digest turns counts off for everyone who accepted this one", () => {
    // Change this only together with a reviewed change of the recipient, address, format, purposes, retention or fields.
    expect(disclosureBinding(ANALYTICS_DISCLOSURE)).toBe("b1dc1fbd08e1659e12117ab8e5c6f8fd8e6e8b231a792b291b55b2d6e1be067f");
  });
});

describe("consent", () => {
  const now = new Date("2027-01-05T00:00:00Z");
  const consent = consentFor(ANALYTICS_DISCLOSURE, now);

  it("is off without a record and active for what was accepted", () => {
    expect(evaluateAnalyticsConsent(undefined, ANALYTICS_DISCLOSURE)).toEqual({ state: "off", send: false });
    expect(evaluateAnalyticsConsent(consent, ANALYTICS_DISCLOSURE)).toEqual({ state: "active", send: true });
  });

  it("covers nothing else: any difference in what is in force reads as off", () => {
    const d = ANALYTICS_DISCLOSURE;
    const changes: [Partial<AnalyticsDisclosure>, string][] = [
      [{ recipient: "Someone Else" }, "recipient"],
      [{ endpoint: "https://other.example.test/v1/day" }, "endpoint"],
      [{ schemaVersion: 4 }, "schema"],
      [{ schemaVersion: 2 }, "schema"],
      [{ infrastructure: "Another Cloud" }, "disclosure"],
      [{ purposes: [...d.purposes, "sell it"] }, "disclosure"],
      [{ purposes: d.purposes.slice(1) }, "disclosure"],
      [{ retention: "forever" }, "disclosure"],
      [{ fields: [...d.fields, "one more"] }, "disclosure"],
      [{ fields: d.fields.slice(1) }, "disclosure"],
    ];
    for (const [over, reason] of changes) expect(evaluateAnalyticsConsent(consent, { ...d, ...over }), JSON.stringify(over).slice(0, 60)).toEqual({ state: "renewal_required", send: false, reason });
    // Records of the earlier format, with or without a recipient.
    expect(evaluateAnalyticsConsent({ schemaVersion: 2, consentedAt: now.toISOString() } as never, d)).toMatchObject({ send: false });
    expect(evaluateAnalyticsConsent({ schemaVersion: 3, consentedAt: now.toISOString() } as never, d)).toMatchObject({ send: false });
  });
});
