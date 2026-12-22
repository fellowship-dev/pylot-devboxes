import { describe, expect, it } from "vitest";
import { BROKER_API_VERSION, BROKER_FEATURES } from "@pylot-devboxes/core";
// The broker package's own GET /v1/version answer (resolved to source by vitest.config.ts; tests are not built).
import { versionInfo } from "@pylot-devboxes/broker";
import type { BrokerClient, BrokerVersionProbe } from "./broker-client.js";
import { assessBrokerVersion, checkBrokerVersion, MIN_BROKER_API, REQUIRED_BROKER_FEATURES } from "./broker-version.js";

const ok = (apiVersion: number, features: string[], minClientApi = 1): BrokerVersionProbe => ({ kind: "ok", info: { apiVersion, features, minClientApi } });
const CLI = { api: 3, minBrokerApi: 2, required: ["native-direct", "pools"] };

describe("release gate: this CLI against this tree's broker (issue 9)", () => {
  // A CLI and a broker released from the same commit must work together. If one
  // of these fails, bump BROKER_API_VERSION (core and broker handler) or add the
  // feature to the broker before shipping a CLI that needs it.
  const served = versionInfo();

  it("MIN_BROKER_API is at most the API level the broker serves", () => {
    expect(MIN_BROKER_API).toBeLessThanOrEqual(served.apiVersion);
    expect(MIN_BROKER_API).toBeLessThanOrEqual(BROKER_API_VERSION);
  });

  it("every feature the CLI requires is one the broker serves", () => {
    expect(REQUIRED_BROKER_FEATURES.filter((f) => !served.features.includes(f))).toEqual([]);
  });

  it("the broker accepts this CLI's API level", () => {
    expect(served.minClientApi).toBeLessThanOrEqual(BROKER_API_VERSION);
  });

  it("the CLI's own check passes against the broker's real answer", () => {
    expect(assessBrokerVersion({ kind: "ok", info: served })).toEqual({ level: "ok", detail: `broker API ${served.apiVersion}` });
  });

  it("the gate catches a CLI that requires more than the broker serves", () => {
    const ahead = { api: BROKER_API_VERSION, minBrokerApi: served.apiVersion + 1, required: REQUIRED_BROKER_FEATURES };
    expect(assessBrokerVersion({ kind: "ok", info: served }, ahead).level).toBe("error");
    const feature = { api: BROKER_API_VERSION, minBrokerApi: MIN_BROKER_API, required: [...REQUIRED_BROKER_FEATURES, "not-served"] };
    expect(assessBrokerVersion({ kind: "ok", info: served }, feature).level).toBe("error");
  });
});

describe("assessBrokerVersion", () => {
  it("this tree's broker satisfies this tree's CLI", () => {
    expect(REQUIRED_BROKER_FEATURES.every((f) => (BROKER_FEATURES as readonly string[]).includes(f))).toBe(true);
    expect(assessBrokerVersion(ok(BROKER_API_VERSION, [...BROKER_FEATURES]))).toEqual({ level: "ok", detail: `broker API ${BROKER_API_VERSION}` });
  });

  it("compatible skew in either direction is silent", () => {
    expect(assessBrokerVersion(ok(2, ["native-direct", "pools"]), CLI).level).toBe("ok");
    expect(assessBrokerVersion(ok(9, ["native-direct", "pools", "future"], 3), CLI).level).toBe("ok");
  });

  it("an older broker lacking a needed feature or API level says to redeploy the stack", () => {
    const missing = assessBrokerVersion(ok(3, ["native-direct"]), CLI);
    expect(missing).toMatchObject({ level: "error" });
    expect((missing as { message: string }).message).toMatch(/broker is older than this CLI \(missing pools\).*cdk deploy/);
    const low = assessBrokerVersion(ok(1, ["native-direct", "pools"]), CLI);
    expect((low as { message: string }).message).toMatch(/broker API 1, this CLI needs 2.*cdk deploy/);
  });

  it("a broker that needs a newer CLI says to upgrade the CLI", () => {
    const v = assessBrokerVersion(ok(5, ["native-direct", "pools"], 4), CLI);
    expect(v).toMatchObject({ level: "error" });
    expect((v as { message: string }).message).toMatch(/this CLI is older than the broker.*upgrade pylot-cli/);
  });

  it("a broker without the workload secret boundary stops the CLI with the redeploy path", () => {
    expect(REQUIRED_BROKER_FEATURES).toContain("workload-secrets");
    expect(MIN_BROKER_API).toBe(3);
    // The broker deployed before the boundary: API 1, no workload-secrets.
    const before = assessBrokerVersion(ok(1, ["native-direct", "telemetry-context"]));
    expect(before).toMatchObject({ level: "error", message: expect.stringMatching(/broker API 1, this CLI needs 3; missing workload-secrets, workload-secret-declarations\): redeploy the stack.*cdk deploy/) });
    expect(assessBrokerVersion(ok(3, ["native-direct", "telemetry-context", "workload-secret-declarations"]))).toMatchObject({ level: "error", message: expect.stringMatching(/missing workload-secrets\)/) });
  });

  it("a broker without recipe declarations stops the CLI: it would grant sessions and bake secrets unrecorded", () => {
    expect(REQUIRED_BROKER_FEATURES).toContain("workload-secret-declarations");
    expect(assessBrokerVersion(ok(2, ["native-direct", "telemetry-context", "workload-secrets", "workload-secret-management"]))).toMatchObject({ level: "error", message: expect.stringMatching(/broker API 2, this CLI needs 3; missing workload-secret-declarations\): redeploy/) });
  });

  it("a legacy broker is refused; an unreadable or absent version is unverified, never ok", () => {
    expect(assessBrokerVersion({ kind: "legacy" })).toMatchObject({ level: "error", message: expect.stringMatching(/does not report its version, so it predates the workload secret prefix.*cdk deploy/) });
    expect(assessBrokerVersion({ kind: "error", status: 403, message: "HTTP 403" })).toMatchObject({ level: "unverified", message: expect.stringMatching(/could not verify the broker's capabilities \(HTTP 403\).*retry/) });
    expect(assessBrokerVersion(undefined)).toMatchObject({ level: "unverified", message: expect.stringMatching(/cannot report the broker's version/) });
  });
});

describe("checkBrokerVersion", () => {
  const client = (probe: BrokerVersionProbe): BrokerClient => ({ createSession: async () => ({ sessionToken: "", llmToken: "", expiresAt: "" }), version: async () => probe });
  const fail = (m: string) => new Error(m);

  it("throws on a legacy broker", async () => {
    await expect(checkBrokerVersion(client({ kind: "legacy" }), fail)).rejects.toThrow(/predates the workload secret prefix.*redeploy the stack/);
  });

  it("throws on an incompatible broker, a failed probe and a client that cannot ask: no unverified capability continues", async () => {
    await expect(checkBrokerVersion(client(ok(1, ["version"])), fail)).rejects.toThrow(/redeploy the stack/);
    await expect(checkBrokerVersion(client({ kind: "error", message: "fetch failed" }), fail)).rejects.toThrow(/could not verify the broker's capabilities \(fetch failed\).*retry/);
    await expect(checkBrokerVersion({ createSession: async () => ({ sessionToken: "", llmToken: "", expiresAt: "" }) } as unknown as BrokerClient, fail)).rejects.toThrow(/cannot report the broker's version/);
  });

  it("a compatible probe still passes and is returned", async () => {
    const probe = ok(BROKER_API_VERSION, [...BROKER_FEATURES]);
    expect(await checkBrokerVersion(client(probe), fail)).toEqual(probe);
  });
});
