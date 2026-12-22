import { describe, expect, it, vi } from "vitest";
import { BrokerError } from "./broker-client.js";
import { brokerSubmitter } from "./context-submit.js";
import { validateBootPayload } from "./hooks.js";
import { payload } from "./test-support/fakes.js";

const bundle = {} as never;

describe("what the runtime reports about a bundle submission", () => {
  const submit = (post: () => Promise<{ stored: boolean; key?: string }>) => brokerSubmitter(post)(bundle);

  it("stored means the broker stored it", async () => {
    expect(await submit(async () => ({ stored: true, key: "context/d/t.v1.json" }))).toEqual({ stored: true });
  });

  it("an existing object for the same version (the create-only write found it) is already stored, not a failure", async () => {
    expect(await submit(async () => ({ stored: false, key: "context/d/t.v1.json" }))).toEqual({ stored: true, reason: "already_stored" });
  });

  it("a broker with no bucket configured, an old broker, a missing grant and an outage each get their own reason, never 'stored'", async () => {
    expect(await submit(async () => ({ stored: false }))).toEqual({ stored: false, reason: "not_stored" });
    expect(await submit(async () => Promise.reject(new BrokerError("/v1/telemetry/context", 404)))).toEqual({ stored: false, reason: "broker_unsupported" });
    expect(await submit(async () => Promise.reject(new BrokerError("/v1/telemetry/context", 403)))).toEqual({ stored: false, reason: "access_denied" });
    expect(await submit(async () => Promise.reject(new BrokerError("/v1/telemetry/context", 502)))).toEqual({ stored: false, reason: "broker_502" });
    expect(await submit(async () => Promise.reject(new Error("broker unreachable")))).toEqual({ stored: false, reason: "unreachable" });
  });

  it("a transient failure is retried once; a definite refusal is not", async () => {
    const flaky = vi.fn().mockRejectedValueOnce(new BrokerError("/p", 503)).mockResolvedValueOnce({ stored: true, key: "k" });
    expect(await submit(flaky)).toEqual({ stored: true });
    expect(flaky).toHaveBeenCalledTimes(2);
    const denied = vi.fn().mockRejectedValue(new BrokerError("/p", 403));
    await submit(denied);
    expect(denied).toHaveBeenCalledTimes(1);
  });
});

describe("boot payload compatibility", () => {
  it("passes the capture settings through, and a validator that does not know them (an older runtime) keeps unknown fields too", () => {
    const p = validateBootPayload({ ...payload(), capture: { v: 1, metadata: true, context: false } });
    expect(p.capture).toEqual({ v: 1, metadata: true, context: false });
    const oldStyle = validateBootPayload({ ...payload(), someFutureField: 1 }) as unknown as Record<string, unknown>;
    expect(oldStyle.someFutureField).toBe(1);
  });
});
