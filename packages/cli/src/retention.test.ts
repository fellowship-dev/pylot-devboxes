import { describe, expect, it } from "vitest";
import type { DevboxProvider } from "@pylot-devboxes/core";
import { LogsError, sigv4LogsClient, type LogsClient } from "./cloudwatch.js";
import { applyLogRetention, buildRetentionTarget } from "./retention.js";

const SOURCE = { region: "eu-west-1", logGroupName: "/aws/lambda-microvms/ns-web" };

function client(put?: LogsClient["putRetentionPolicy"]): LogsClient {
  return { describeLogStreams: async () => ({}), filterLogEvents: async () => ({}), ...(put ? { putRetentionPolicy: put } : {}) };
}

describe("applyLogRetention", () => {
  type Group = { logGroupName: string; retentionInDays?: number };
  /** A client whose DescribeLogGroups returns groups (or throws describeError) and records puts. */
  function fake(groups: Group[], opts: { describeError?: unknown; putError?: unknown; noDescribe?: boolean } = {}) {
    const puts: unknown[] = [];
    const describes: unknown[] = [];
    const logs = async () => (region: string) => ({
      ...client(async (req) => {
        if (opts.putError) throw opts.putError;
        puts.push({ region, ...req });
      }),
      ...(opts.noDescribe
        ? {}
        : {
            async describeLogGroups(req: { logGroupNamePrefix: string }) {
              describes.push(req);
              if (opts.describeError) throw opts.describeError;
              return { logGroups: groups.filter((g) => g.logGroupName.startsWith(req.logGroupNamePrefix)) };
            },
          }),
    });
    return { logs, puts, describes };
  }
  const G = SOURCE.logGroupName;

  it("default (unset): puts 30 days only on a group with no retention, matching the exact name", async () => {
    // A longer name sharing the prefix must not count as our group.
    const none = fake([{ logGroupName: `${G}-other`, retentionInDays: 7 }, { logGroupName: G }]);
    expect(await applyLogRetention({ source: () => SOURCE, logs: none.logs, days: undefined })).toEqual({ result: "set", logGroupName: G, days: 30 });
    expect(none.describes).toEqual([{ logGroupNamePrefix: G, limit: 50 }]);
    expect(none.puts).toEqual([{ region: "eu-west-1", logGroupName: G, retentionInDays: 30 }]);

    const existing = fake([{ logGroupName: G, retentionInDays: 365 }]);
    expect(await applyLogRetention({ source: () => SOURCE, logs: existing.logs, days: undefined })).toEqual({ result: "kept", logGroupName: G, days: 365 });
    expect(existing.puts).toEqual([]);

    const absent = fake([{ logGroupName: `${G}-other` }]);
    expect(await applyLogRetention({ source: () => SOURCE, logs: absent.logs, days: undefined })).toEqual({ result: "missing", logGroupName: G });
    expect(absent.puts).toEqual([]);
  });

  it("explicit: puts the configured value always, without reading", async () => {
    const f = fake([{ logGroupName: G, retentionInDays: 365 }]);
    expect(await applyLogRetention({ source: async () => SOURCE, logs: f.logs, days: 3653 })).toEqual({ result: "set", logGroupName: G, days: 3653 });
    expect(await applyLogRetention({ source: async () => SOURCE, logs: f.logs, days: 30 })).toMatchObject({ result: "set", days: 30 });
    expect(f.describes).toEqual([]);
    expect(f.puts).toHaveLength(2);
  });

  it("a failed read: the default does nothing (one warning), an explicit value is still put", async () => {
    const denied = new LogsError(400, "AccessDeniedException", "not authorized to perform: logs:DescribeLogGroups\nmore");
    const unset = fake([], { describeError: denied });
    const r = await applyLogRetention({ source: () => SOURCE, logs: unset.logs, days: undefined });
    expect(r).toMatchObject({ result: "failed" });
    expect((r as { warning: string }).warning).toMatch(/^warning: could not read the log retention of .*default 30-day retention was not applied/);
    expect((r as { warning: string }).warning).not.toContain("\n");
    expect(unset.puts).toEqual([]);
    const explicit = fake([], { describeError: denied });
    expect(await applyLogRetention({ source: () => SOURCE, logs: explicit.logs, days: 14 })).toMatchObject({ result: "set", days: 14 });
  });

  it("skips when unmanaged (0), without a log reader, or with a client that cannot put (or, for the default, read)", async () => {
    const f = fake([{ logGroupName: G }]);
    expect(await applyLogRetention({ source: () => SOURCE, logs: f.logs, days: 0 })).toEqual({ result: "skipped" });
    expect(await applyLogRetention({ source: () => SOURCE, days: 30 })).toEqual({ result: "skipped" });
    expect(await applyLogRetention({ source: () => SOURCE, logs: async () => () => client(), days: 30 })).toEqual({ result: "skipped" });
    expect(await applyLogRetention({ source: () => SOURCE, logs: fake([], { noDescribe: true }).logs, days: undefined })).toEqual({ result: "skipped" });
    expect(f.puts).toEqual([]);
  });

  it("never throws: a missing group is quiet, anything else is one warning line", async () => {
    const missing = fake([], { putError: new LogsError(400, "ResourceNotFoundException", "no group") });
    expect(await applyLogRetention({ source: () => SOURCE, logs: missing.logs, days: 30 })).toEqual({ result: "missing", logGroupName: G });
    const denied = await applyLogRetention({ source: () => SOURCE, logs: fake([], { putError: new LogsError(400, "AccessDeniedException", "denied\nmore") }).logs, days: 30 });
    expect(denied).toMatchObject({ result: "failed" });
    expect((denied as { warning: string }).warning).not.toContain("\n");
    const thrownSource = await applyLogRetention({ source: () => { throw new Error("bad build id"); }, logs: fake([]).logs, days: 30 });
    expect(thrownSource).toMatchObject({ result: "failed", warning: expect.stringContaining("bad build id") });
    const rejectedFactory = await applyLogRetention({ source: () => SOURCE, logs: () => Promise.reject(new Error("no credentials")), days: 30 });
    expect(rejectedFactory).toMatchObject({ result: "failed", warning: expect.stringContaining("no credentials") });
  });

  it("the SigV4 client sends PutRetentionPolicy and DescribeLogGroups over JSON 1.1", async () => {
    const seen: RequestInit[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response("", { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const c = sigv4LogsClient({ region: "us-east-1", credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake" }), fetch });
    await c.putRetentionPolicy!({ logGroupName: "/g", retentionInDays: 30 });
    await c.describeLogGroups!({ logGroupNamePrefix: "/g" });
    expect((seen[0]!.headers as Record<string, string>)["x-amz-target"]).toBe("Logs_20140328.PutRetentionPolicy");
    expect(JSON.parse(String(seen[0]!.body))).toEqual({ logGroupName: "/g", retentionInDays: 30 });
    expect((seen[1]!.headers as Record<string, string>)["x-amz-target"]).toBe("Logs_20140328.DescribeLogGroups");
  });
});

describe("buildRetentionTarget", () => {
  it("needs a provider that exposes build logs", async () => {
    const plain = { name: "microsandbox" } as unknown as DevboxProvider;
    expect(buildRetentionTarget(plain, "web@1", undefined, 30)).toBeUndefined();
    const lambda = { name: "lambda-microvm", buildLogSource: async (id: string) => ({ ...SOURCE, logStreamNamePrefix: `${id.split("@")[1]}/` }) } as unknown as DevboxProvider;
    const t = buildRetentionTarget(lambda, "web@1", undefined, 7)!;
    expect(await t.source()).toMatchObject(SOURCE);
    expect(t.days).toBe(7);
  });
});
