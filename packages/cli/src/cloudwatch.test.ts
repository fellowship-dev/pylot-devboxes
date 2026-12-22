import { describe, expect, it } from "vitest";
import { findStreams, LogsError, readEvents, sigv4LogsClient, type LogsClient } from "./cloudwatch.js";

const creds = async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "fake-secret" });

describe("sigv4LogsClient", () => {
  it("POSTs the JSON 1.1 protocol to the regional endpoint, signed for service logs", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ events: [{ timestamp: 1, message: "m", eventId: "e1" }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const c = sigv4LogsClient({ region: "eu-west-1", credentials: creds, fetch });
    expect(await c.filterLogEvents({ logGroupName: "/g", startTime: 5 })).toEqual({ events: [{ timestamp: 1, message: "m", eventId: "e1" }] });
    const { url, init } = seen[0]!;
    const h = init.headers as Record<string, string>;
    expect(url).toBe("https://logs.eu-west-1.amazonaws.com/");
    expect(h["x-amz-target"]).toBe("Logs_20140328.FilterLogEvents");
    expect(h["content-type"]).toBe("application/x-amz-json-1.1");
    expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-west-1\/logs\/aws4_request/);
    expect(h.host).toBeUndefined();
    expect(JSON.parse(String(init.body))).toEqual({ logGroupName: "/g", startTime: 5 });
  });

  it("maps AWS errors to LogsError with the exception type", async () => {
    const fetch = (async () => new Response(JSON.stringify({ __type: "com.amazonaws#ResourceNotFoundException", message: "The specified log group does not exist." }), { status: 400 })) as unknown as typeof globalThis.fetch;
    const err = await sigv4LogsClient({ region: "us-east-1", credentials: creds, fetch }).describeLogStreams({ logGroupName: "/g" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LogsError);
    expect(err).toMatchObject({ status: 400, type: "ResourceNotFoundException" });
  });
});

describe("findStreams / readEvents", () => {
  it("scans newest streams for the id and stops once streams predate the start", async () => {
    const calls: unknown[] = [];
    const client: LogsClient = {
      async describeLogStreams(req) {
        calls.push(req);
        return req.nextToken
          ? { logStreams: [{ logStreamName: "d/[1]vm-1-old", lastEventTimestamp: 10 }], nextToken: "more" }
          : { logStreams: [{ logStreamName: "d/[2]vm-1", lastEventTimestamp: 900 }, { logStreamName: "d/[2]vm-2", lastEventTimestamp: 800 }], nextToken: "p2" };
      },
      filterLogEvents: async () => ({}),
    };
    expect(await findStreams(client, { region: "r", logGroupName: "/g", streamContains: "vm-1", startTime: 500 })).toEqual(["d/[1]vm-1-old", "d/[2]vm-1"]);
    expect(calls).toHaveLength(2);
    expect(await findStreams(client, { region: "r", logGroupName: "/g" })).toBeUndefined();
  });

  it("pages events, dedupes by event id and sorts by time; no streams means no call", async () => {
    let n = 0;
    const client: LogsClient = {
      describeLogStreams: async () => ({}),
      async filterLogEvents(req) {
        n++;
        return req.nextToken ? { events: [{ timestamp: 1, message: "a", eventId: "1" }] } : { events: [{ timestamp: 2, message: "b", eventId: "2" }, { timestamp: 1, message: "a", eventId: "1" }], nextToken: "t" };
      },
    };
    const seen = new Set<string>();
    expect((await readEvents(client, { region: "r", logGroupName: "/g", logStreamNamePrefix: "3/" }, undefined, 0, seen)).map((e) => e.message)).toEqual(["a", "b"]);
    expect(await readEvents(client, { region: "r", logGroupName: "/g" }, [], 0, seen)).toEqual([]);
    expect(n).toBe(2);
  });
});
