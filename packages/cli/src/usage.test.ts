import { describe, expect, it, vi } from "vitest";
import type { TurnRecord } from "@pylot-devboxes/core";
import { run, type Deps } from "./app.js";
import { aggregateUsage, compactNumber, costCell, loadTurnRecords, parseSince, sigv4UsageObjects, usageDays, type UsageObjects } from "./usage.js";

const NOW = new Date("2026-10-12T12:00:00Z");

function rec(over: Partial<TurnRecord> = {}): TurnRecord {
  return {
    devboxId: "box-a",
    turnId: "t1",
    recipe: "web",
    harness: "claude",
    model: "claude-sonnet-4-5",
    status: "done",
    startedAt: "2026-10-12T10:00:00.000Z",
    finishedAt: "2026-10-12T10:01:00.000Z",
    durationMs: 60_000,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 1000,
    cacheWriteTokens: 10,
    costUsd: 0.5,
    prompt: "p",
    ...over,
  };
}

/** In-memory bucket with paged listing. */
function memObjects(objects: Record<string, string>): UsageObjects & { listed: string[]; got: string[] } {
  const listed: string[] = [];
  const got: string[] = [];
  return {
    listed,
    got,
    async list(prefix) {
      listed.push(prefix);
      return Object.keys(objects).filter((k) => k.startsWith(prefix));
    },
    async get(key) {
      got.push(key);
      return objects[key];
    },
  };
}

describe("since and days", () => {
  it("parses ages and dates", () => {
    expect(parseSince("7d", NOW).toISOString()).toBe("2026-10-05T12:00:00.000Z");
    expect(parseSince("12h", NOW).toISOString()).toBe("2026-10-12T00:00:00.000Z");
    expect(parseSince("2w", NOW).toISOString()).toBe("2026-09-28T12:00:00.000Z");
    expect(parseSince("2026-10-01", NOW).toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(() => parseSince("lots", NOW)).toThrow(/--since/);
  });

  it("lists every UTC day in range, inclusive", () => {
    expect(usageDays(new Date("2026-09-29T23:00:00Z"), NOW)).toEqual(["2026-09-29", "2026-09-30", "2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09", "2026-10-10", "2026-10-11", "2026-10-12"]);
    expect(usageDays(NOW, NOW)).toEqual(["2026-10-12"]);
  });
});

describe("loadTurnRecords", () => {
  it("reads only the days in range, filters by finishedAt and skips unreadable objects", async () => {
    const objects = memObjects({
      "usage/2026-10-10/box-a/old.json": JSON.stringify(rec({ turnId: "old", finishedAt: "2026-10-10T01:00:00Z" })),
      "usage/2026-10-11/box-a/t1.json": JSON.stringify(rec({ turnId: "t1", finishedAt: "2026-10-11T13:00:00Z" })),
      "usage/2026-10-12/box-b/t2.json": JSON.stringify(rec({ turnId: "t2", devboxId: "box-b" })),
      "usage/2026-10-12/box-b/bad.json": "{nope",
      "usage/2026-10-12/box-b/readme.txt": "x",
    });
    const warn = vi.fn();
    const got = await loadTurnRecords(objects, parseSince("1d", NOW), NOW, { warn });
    expect(got.map((r) => r.turnId).sort()).toEqual(["t1", "t2"]);
    expect(objects.listed).toEqual(["usage/2026-10-11/", "usage/2026-10-12/"]);
    expect(objects.got).not.toContain("usage/2026-10-12/box-b/readme.txt");
    expect(warn).toHaveBeenCalledWith("skipping unreadable turn record usage/2026-10-12/box-b/bad.json");
  });
});

describe("aggregateUsage", () => {
  const records = [
    rec({ turnId: "1", recipe: "web", costUsd: 0.25 }),
    rec({ turnId: "2", recipe: "web", status: "failed", costUsd: undefined, harness: "codex", model: undefined }),
    rec({ turnId: "3", recipe: "api", devboxId: "box-b", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: undefined, finishedAt: "2026-10-11T00:00:00Z" }),
  ];

  it("sums tokens always and cost only where known", () => {
    const { rows, total } = aggregateUsage(records, "recipe");
    expect(rows.map((r) => r.key)).toEqual(["web", "api"]);
    expect(rows[0]).toEqual({ key: "web", turns: 2, failed: 1, inputTokens: 200, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 20, durationMs: 120_000, costUsd: 0.25, costTurns: 1 });
    expect(rows[1]!.costUsd).toBeUndefined();
    expect(total).toMatchObject({ key: "TOTAL", turns: 3, failed: 1, inputTokens: 201, costUsd: 0.25, costTurns: 1 });
    expect(costCell(rows[0]!)).toBe("$0.25*");
    expect(costCell(rows[1]!)).toBe("-");
    expect(costCell({ ...rows[0]!, costTurns: 2 })).toBe("$0.25");
  });

  it("groups by model, devbox and day", () => {
    expect(aggregateUsage(records, "model").rows.map((r) => r.key).sort()).toEqual(["(default)", "claude-sonnet-4-5"]);
    expect(aggregateUsage(records, "devbox").rows.map((r) => r.key)).toEqual(["box-a", "box-b"]);
    expect(aggregateUsage(records, "day").rows.map((r) => r.key)).toEqual(["2026-10-11", "2026-10-12"]);
  });

  it("formats compact numbers", () => {
    expect([950, 1234, 12_345, 4_560_000, 7_000_000_000].map(compactNumber)).toEqual(["950", "1.23k", "12.3k", "4.56M", "7.00B"]);
  });
});

describe("sigv4UsageObjects", () => {
  it("pages ListObjectsV2, signs for s3 and treats 404 as missing", async () => {
    const urls: string[] = [];
    const headers: Record<string, string>[] = [];
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      urls.push(u);
      headers.push(init!.headers as Record<string, string>);
      if (u.includes("list-type=2") && !u.includes("continuation-token")) {
        return new Response("<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>usage/2026-10-12/b/t1.json</Key></Contents><NextContinuationToken>tok+/=&amp;x</NextContinuationToken></ListBucketResult>");
      }
      if (u.includes("continuation-token")) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>usage/2026-10-12/b/t2.json</Key></Contents></ListBucketResult>");
      if (u.endsWith("/missing.json")) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      if (u.endsWith("/denied.json")) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      return new Response('{"ok":1}');
    });
    const s3 = sigv4UsageObjects({
      bucket: "bkt",
      region: "us-east-1",
      credentials: async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" }),
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    expect(await s3.list("usage/2026-10-12/")).toEqual(["usage/2026-10-12/b/t1.json", "usage/2026-10-12/b/t2.json"]);
    expect(urls[0]).toBe("https://bkt.s3.us-east-1.amazonaws.com/?list-type=2&prefix=usage%2F2026-10-12%2F");
    expect(new URL(urls[1]!).searchParams.get("continuation-token")).toBe("tok+/=&x");
    expect(headers[0]!.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request/);
    expect(headers[0]!["x-amz-content-sha256"]).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await s3.get("usage/2026-10-12/b/t1.json")).toBe('{"ok":1}');
    expect(await s3.get("usage/2026-10-12/b/missing.json")).toBeUndefined();
    await expect(s3.get("usage/2026-10-12/b/denied.json")).rejects.toThrow(/HTTP 403 AccessDenied.*usage\/\*/);
  });
});

describe("pylot devbox usage", () => {
  function deps(objects: UsageObjects | undefined) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const d = {
      config: { config: { provider: "microsandbox", recipesDir: "/r" }, sources: {}, file: "/c", fileFound: false },
      provider: async () => {
        throw new Error("unused");
      },
      broker: {},
      bundler: {},
      resolveSha: async () => undefined,
      runtimeClient: () => {
        throw new Error("unused");
      },
      recipes: {},
      clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void stdout.push(s), error: (s: string) => void stderr.push(s), color: false },
      ...(objects ? { usage: async () => objects } : {}),
    } as unknown as Deps;
    return { d, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
  }

  const bucket = () =>
    memObjects({
      "usage/2026-10-12/box-a/t1.json": JSON.stringify(rec({ turnId: "t1" })),
      "usage/2026-10-12/box-b/t2.json": JSON.stringify(rec({ turnId: "t2", devboxId: "box-b", harness: "codex", model: "gpt-5-codex", costUsd: undefined, cacheWriteTokens: undefined })),
    });

  const args = ["devbox", "usage", "--turns", "--account", "sample", "--region", "us-east-1",
    "--since", "2026-10-12T07:01:00-03:00", "--until", "2026-10-12T11:00:00Z", "--json"];
  function aws(objects: UsageObjects) {
    const t = deps(objects);
    Object.assign(t.d.config.config, { provider: "lambda-microvm", region: "us-east-1", namespace: "test-stack" });
    return t;
  }

  it("exports scoped turns with nullable usage, suppressing unverified Codex counters and legacy content", async () => {
    const t = aws(bucket());
    expect(await run(t.d, args)).toBe(0);
    const result = JSON.parse(t.stdout());
    expect(result).toMatchObject({
      schema: "pylot.usage.v1", provider: "aws", account: "sample", region: "us-east-1", namespace: "test-stack",
      complete: true, since: "2026-10-12T10:01:00.000Z",
      turns: [
        { turnId: "t1", inputTokens: 100, costUsd: 0.5, costSource: "harness", currency: "USD" },
        { turnId: "t2", inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null },
      ],
      gaps: [{ devboxId: "box-b", turnId: "t2", reason: "unverified" }],
    });
    expect(t.stdout()).not.toContain("prompt");
  });

  it("scans receipt days through now, deduplicates late writes and filters by exclusive finish time", async () => {
    const verified = JSON.stringify({ ...rec({ harness: "codex", status: "aborted", abortReason: "superseded", abortPhase: "running", inputTokens: 0, costUsd: undefined }), usageBasis: "delta-v1" });
    const t = aws(memObjects({
      "usage/2026-10-12/box-a/t1.json": verified,
      "usage/2026-10-13/box-a/t1.json": verified,
      "usage/2026-10-13/box-a/t2.json": JSON.stringify(rec({ turnId: "t2", status: "failed", outputTokens: undefined })),
      "usage/2026-10-13/box-a/t3.json": JSON.stringify(rec({ turnId: "t3", finishedAt: "2026-10-12T11:00:00.000Z" })),
    }));
    t.d.clock.now = () => new Date("2026-10-13T12:00:00Z");
    expect(await run(t.d, args)).toBe(0);
    expect(JSON.parse(t.stdout())).toMatchObject({
      complete: true, gaps: [], turns: [
        { status: "aborted", abortReason: "superseded", abortPhase: "running", inputTokens: 0, outputTokens: 50, costUsd: null },
        { status: "failed", outputTokens: null },
      ],
    });
    expect(t.stdout()).not.toContain("usageBasis");
  });

  it("quarantines conflicts and signals incomplete retrieval without echoing private data", async () => {
    const t = aws(memObjects({
      "usage/2026-10-12/box-a/t1.json": JSON.stringify(rec()),
      "usage/2026-10-13/box-a/t1.json": JSON.stringify(rec({ outputTokens: 1 })),
      "usage/2026-10-13/box-a/private.json": "sensitive",
    }));
    t.d.clock.now = () => new Date("2026-10-13T12:00:00Z");
    expect(await run(t.d, args)).toBe(1);
    expect(JSON.parse(t.stdout())).toMatchObject({ complete: false, turns: [], gaps: [{ reason: "conflict" }, { reason: "missing" }] });
    expect(t.stdout()).not.toMatch(/sensitive|private/);
  });

  it.each([true, false])("quarantines a conflicting finish outside the window (outside first: %s)", async (outsideFirst) => {
    const inside = JSON.stringify(rec());
    const outside = JSON.stringify(rec({ finishedAt: "2026-10-12T11:00:00.000Z" }));
    const t = aws(memObjects({
      "usage/2026-10-12/box-a/t1.json": outsideFirst ? outside : inside,
      "usage/2026-10-13/box-a/t1.json": outsideFirst ? inside : outside,
      "usage/2026-10-13/box-b/t1.json": JSON.stringify(rec({ devboxId: "box-b" })),
    }));
    t.d.clock.now = () => new Date("2026-10-13T12:00:00Z");
    expect(await run(t.d, args)).toBe(1);
    expect(JSON.parse(t.stdout())).toMatchObject({
      complete: false, turns: [{ devboxId: "box-b", turnId: "t1" }],
      gaps: [{ devboxId: "box-a", turnId: "t1", reason: "conflict" }],
    });
  });

  it("does not leak an out-of-window copy when the in-window record is invalid", async () => {
    const t = aws(memObjects({
      "usage/2026-10-12/box-a/t1.json": JSON.stringify(rec({ outputTokens: -1 })),
      "usage/2026-10-13/box-a/t1.json": JSON.stringify(rec({ finishedAt: "2026-10-12T11:00:00.000Z" })),
    }));
    t.d.clock.now = () => new Date("2026-10-13T12:00:00Z");
    expect(await run(t.d, args)).toBe(1);
    expect(JSON.parse(t.stdout())).toMatchObject({ complete: false, turns: [], gaps: [{ reason: "partial" }] });
  });

  it("rejects aggregate grouping and impossible calendar dates before reading the bucket", async () => {
    const objects = bucket();
    expect(await run(aws(objects).d, [...args, "--by", "recipe"])).not.toBe(0);
    expect(await run(aws(objects).d, args.map(s => s.replace("2026-10-12T07", "2026-02-30T07")))).not.toBe(0);
    const early = args.map(s => s.replace("2026-10-12T07", "2026-02-28T07").replace("2026-10-12T11", "2026-02-30T11"));
    expect(await run(aws(objects).d, early)).not.toBe(0);
    expect(objects.listed).toEqual([]);
  });

  it("requires JSON and a bounded interval for turn exports", async () => {
    const objects = bucket();
    expect(await run(aws(objects).d, args.slice(0, -1))).not.toBe(0);
    expect(await run(aws(objects).d, args.map(s => s.endsWith("11:00:00Z") ? "7d" : s))).not.toBe(0);
    expect(objects.listed).toEqual([]);
  });

  it("rejects a truncated listing without a continuation token", async () => {
    const objects = sigv4UsageObjects({
      bucket: "example", region: "us-east-1", credentials: async () => ({ accessKeyId: "example", secretAccessKey: "example" }),
      fetch: async () => new Response("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"),
    });
    await expect(objects.list("usage/")).rejects.toThrow("incomplete S3 usage listing");
  });

  it("prints a table grouped by recipe with a total and a partial-cost note", async () => {
    const t = deps(bucket());
    expect(await run(t.d, ["devbox", "usage"])).toBe(0);
    const lines = t.stdout().trimEnd().split("\n");
    expect(lines[0]).toMatch(/^RECIPE\s+TURNS\s+FAILED\s+INPUT\s+CACHE READ\s+CACHE WRITE\s+OUTPUT\s+TIME\s+COST$/);
    expect(lines[1]).toMatch(/^web\s+2\s+0\s+200\s+2\.00k\s+10\s+100\s+2m\s+\$0\.50\*$/);
    expect(lines[2]).toMatch(/^TOTAL\s+2/);
    expect(t.stderr()).toContain("cost is known for 1 of 2 turns");
  });

  it("--by model --json emits the aggregate", async () => {
    const t = deps(bucket());
    expect(await run(t.d, ["devbox", "usage", "--by", "model", "--json", "--since", "2d"])).toBe(0);
    const j = JSON.parse(t.stdout());
    expect(j.by).toBe("model");
    expect(j.since).toBe("2026-10-10T12:00:00.000Z");
    expect(j.rows.map((r: { key: string }) => r.key).sort()).toEqual(["claude-sonnet-4-5", "gpt-5-codex"]);
    expect(j.total.turns).toBe(2);
  });

  it("rejects a bad --since or --by, and explains an empty range", async () => {
    let t = deps(bucket());
    expect(await run(t.d, ["devbox", "usage", "--since", "soon"])).not.toBe(0);
    expect(t.stderr()).toContain("--since");
    t = deps(bucket());
    expect(await run(t.d, ["devbox", "usage", "--by", "harness"])).not.toBe(0);
    t = deps(memObjects({}));
    expect(await run(t.d, ["devbox", "usage"])).toBe(0);
    expect(t.stderr()).toContain("no turn records since");
  });
});
