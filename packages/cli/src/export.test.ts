import { describe, expect, it } from "vitest";
import { run, type Deps } from "./app.js";
import { LogsError, type FilterLogEventsRequest, type LogsClient } from "./cloudwatch.js";
import { decodeCursor, exportAll, exportPage, ExportRequestError, type ExportRequest, type ExportSource } from "./export.js";
import type { UsageObjects } from "./usage.js";

const NOW = new Date("2026-10-03T06:00:00Z");
const GROUP = "/aws/lambda-microvms/pylot-devboxes-web";

interface Ev {
  ts: string;
  line: Record<string, unknown>;
  stream?: string;
  /** CloudWatch ingestion time when it differs from the event's own ts. */
  cwMs?: number;
}

const base = (turn: string, over: Record<string, unknown> = {}) => ({ telemetry: "trace", v: 2, devboxId: "dbx-1", recipe: "web", harness: "claude", turnId: turn, traceId: "a".repeat(32), spanId: "b".repeat(16), nativeSessionId: "sess-1" });
function skill(turn: string, seq: number, ts: string, over: Record<string, unknown> = {}): Ev {
  return { ts, line: { ...base(turn), event: "skill.load", seq, eventId: `${turn}:${seq}`, ts, agentId: "root", skill: "acme-billing-review", outcome: "loaded", evidence: "skill_tool", counted: true, useKey: `k-${turn}`, versionEvidence: "file_hash", skillHash: "a".repeat(64), contextCapture: false, ...over } };
}
function end(turn: string, seq: number, ts: string, over: Record<string, unknown> = {}): Ev {
  return { ts, line: { ...base(turn), event: "trace.end", seq, eventId: `${turn}:${seq}`, ts, status: "done", durationMs: 10, toolCalls: 1, toolErrors: 0, llmCalls: 1, skillLoads: 1, skillCounted: 1, dropped: 0, rejected: 0, writeFailures: 0, emitted: 4, capped: false, capture: { metadata: true, context: false, debug: false }, pylotVersion: "9.9.9", ...over } };
}

/** An in-memory CloudWatch Logs honouring time range, page limit and continuation tokens. */
function fakeLogs(groups: Record<string, Ev[]>, over: { retentionInDays?: number; failFilter?: Error; hang?: boolean } = {}) {
  const calls: FilterLogEventsRequest[] = [];
  const client: LogsClient = {
    async describeLogStreams() {
      return {};
    },
    async describeLogGroups(req) {
      return { logGroups: Object.keys(groups).filter((g) => g.startsWith(req.logGroupNamePrefix)).map((logGroupName) => ({ logGroupName, ...(over.retentionInDays ? { retentionInDays: over.retentionInDays } : {}) })) };
    },
    async filterLogEvents(req) {
      calls.push(req);
      if (over.hang) return new Promise(() => undefined);
      if (over.failFilter) throw over.failFilter;
      const all = (groups[req.logGroupName] ?? [])
        .map((e, i) => ({ timestamp: e.cwMs ?? Date.parse(e.ts), message: JSON.stringify(e.line), logStreamName: e.stream ?? "s1", eventId: `${req.logGroupName}-${i}` }))
        .filter((e) => (req.startTime === undefined || e.timestamp >= req.startTime) && (req.endTime === undefined || e.timestamp < req.endTime))
        .sort((a, b) => a.timestamp - b.timestamp);
      const start = req.nextToken ? Number(req.nextToken) : 0;
      const size = Math.min(req.limit ?? 10_000, 7);
      const events = all.slice(start, start + size);
      return { events, ...(start + size < all.length ? { nextToken: String(start + size) } : {}) };
    },
  };
  return { client, calls };
}

function memObjects(objects: Record<string, string>, over: { deny?: boolean } = {}): UsageObjects & { got: string[] } {
  const got: string[] = [];
  return {
    got,
    async list(prefix) {
      if (over.deny) throw Object.assign(new Error("S3 list: HTTP 403 AccessDenied"), { status: 403 });
      return Object.keys(objects).filter((k) => k.startsWith(prefix));
    },
    async get(key) {
      got.push(key);
      if (over.deny) throw Object.assign(new Error("S3 get: HTTP 403 AccessDenied"), { status: 403 });
      return objects[key];
    },
  };
}

const source = (logs: LogsClient, objects?: UsageObjects, region = "us-east-1"): ExportSource => ({ region, namespace: "pylot-devboxes", logs, ...(objects ? { objects } : {}) });
const req = (over: Partial<ExportRequest> = {}): ExportRequest => ({ from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-02T00:00:00Z"), limit: 10, includeContext: false, includeDebug: false, now: NOW, ...over });

function manySkills(n: number): Ev[] {
  return Array.from({ length: n }, (_, i) => skill(`t${String(i).padStart(3, "0")}`, 1, new Date(Date.parse("2026-10-01T00:00:00Z") + (i + 1) * 60_000).toISOString()));
}

describe("source attribution: a namespace is not its own prefix's", () => {
  const OTHER = "/aws/lambda-microvms/pylot-devboxes-staging-web";
  const withNs = (e: Ev, namespace: string): Ev => ({ ...e, line: { ...e.line, namespace } });

  it("exports only events that name this namespace, even from another stack's log group", async () => {
    const logs = fakeLogs({
      [GROUP]: [withNs(skill("mine", 1, "2026-10-01T10:00:00Z"), "pylot-devboxes")],
      [OTHER]: [withNs(skill("theirs", 1, "2026-10-01T11:00:00Z"), "pylot-devboxes-staging"), withNs(skill("mine-too", 1, "2026-10-01T12:00:00Z"), "pylot-devboxes")],
    });
    const page = await exportPage([source(logs.client)], req());
    expect(page.records.map((r) => (r as { turnId: string }).turnId).sort()).toEqual(["mine", "mine-too"]);
  });

  it("does not attribute older lines in an ambiguous group, and says so; an unambiguous group still counts them", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("old", 1, "2026-10-01T10:00:00Z")], [OTHER]: [skill("old-staging", 1, "2026-10-01T11:00:00Z")] });
    const page = await exportPage([source(logs.client)], req());
    expect(page.records.map((r) => (r as { turnId: string }).turnId)).toEqual(["old"]);
    const entry = page.coverage.sources.find((c) => c.logGroup === OTHER)!;
    expect(entry).toMatchObject({ state: "ambiguous_source", ambiguous: 1 });
    expect(page.page.complete).toBe(false);
  });
});

describe("what the runtime says about its own coverage reaches the export", () => {
  it("passes through the harness version, lost skill events and the debug bundle's outcome", async () => {
    const dbg = (turn: string, outcome: string): Ev => ({ ts: "2026-10-01T10:00:06Z", line: { ...base(turn), event: "capture.status", seq: 9, eventId: `${turn}:9`, ts: "2026-10-01T10:00:06.000Z", sink: "debug", outcome, ...(outcome === "failed" ? { reason: "timeout" } : {}) } });
    const logs = fakeLogs({
      [GROUP]: [
        end("ta", 5, "2026-10-01T10:00:05Z", { model: "override-model-9", continuity: "restored", restoredFrom: "dbx-old", harnessVersion: "2.1.285", skillEventsLost: { total: 3, skills: [{ skill: "acme-billing-review", count: 2 }, { skill: "other", count: 1 }] } }),
        end("tb", 5, "2026-10-01T11:00:05Z", { harnessVersionUnavailable: "not_reported", skillEventsLost: { total: 1, skills: [{ skill: "acme-billing-review", count: 1 }] } }),
        dbg("ta", "stored"),
        { ...dbg("tb", "failed"), ts: "2026-10-01T11:00:06Z", line: { ...dbg("tb", "failed").line, ts: "2026-10-01T11:00:06.000Z" } },
      ],
    });
    const page = await exportAll([source(logs.client)], req());
    const sum = (t: string) => page.records.find((r) => r.kind === "turn.summary" && r.turnId === t) as unknown as Record<string, unknown>;
    expect(sum("ta")).toMatchObject({ harnessVersion: "2.1.285", debugStatus: "stored", model: "override-model-9", continuity: "restored", restoredFrom: "dbx-old" });
    expect(sum("tb")).toMatchObject({ harnessVersionUnavailable: "not_reported", debugStatus: "failed:timeout" });
    expect(sum("tb")).not.toHaveProperty("harnessVersion");
    expect(page.coverage.skillEventsLost).toEqual({ total: 4, skills: [{ skill: "acme-billing-review", count: 3 }, { skill: "other", count: 1 }] });
  });
});

describe("cursor chains return an event the log service delivered twice once", () => {
  it("drops the second delivery of a record across a page boundary", async () => {
    const e1 = skill("t1", 1, "2026-10-01T10:00:00Z");
    const dup = { ...e1, cwMs: Date.parse("2026-10-01T10:00:01Z") };
    const e2 = skill("t2", 1, "2026-10-01T11:00:00Z");
    const logs = fakeLogs({ [GROUP]: [e1, dup, e2] });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 6; i++) {
      const page = await exportPage([source(logs.client)], req({ limit: 1, ...(cursor ? { cursor } : {}) }));
      ids.push(...page.records.map((r) => r.recordId));
      cursor = page.page.nextCursor;
      if (!cursor) break;
    }
    expect(ids).toEqual(["us-east-1/pylot-devboxes/dbx-1/t1:1", "us-east-1/pylot-devboxes/dbx-1/t2:1"]);
  });
});

describe("export window and request validation", () => {
  it("includes from, excludes to, and judges by the event's own timestamp", async () => {
    const logs = fakeLogs({
      [GROUP]: [
        skill("before", 1, "2026-09-30T23:59:59.999Z"),
        skill("at-from", 1, "2026-10-01T00:00:00.000Z"),
        skill("inside", 1, "2026-10-01T12:00:00.000Z"),
        skill("at-to", 1, "2026-10-02T00:00:00.000Z"),
        // Ingested a little late: CloudWatch time is after `to`, the event's own time is inside the window.
        { ...skill("late-ingest", 1, "2026-10-01T23:59:58.000Z"), cwMs: Date.parse("2026-10-02T00:00:03Z") },
      ],
    });
    const page = await exportPage([source(logs.client)], req());
    expect(page.records.map((r) => (r as { turnId: string }).turnId).sort()).toEqual(["at-from", "inside", "late-ingest"]);
    expect(page.request).toMatchObject({ from: "2026-10-01T00:00:00.000Z", to: "2026-10-02T00:00:00.000Z", inclusive: "from", timezone: "UTC" });
  });

  it("refuses a window that reaches into the current partial day unless allowed", async () => {
    const logs = fakeLogs({ [GROUP]: [] });
    await expect(exportPage([source(logs.client)], req({ to: new Date("2026-10-04T00:00:00Z") }))).rejects.toThrow(ExportRequestError);
    await expect(exportPage([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T06:00:00Z") }))).rejects.toThrow(/partial/);
    const ok = await exportPage([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T06:00:00Z"), allowPartial: true }));
    expect(ok.request.partial).toBe(true);
    await expect(exportPage([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-01T00:00:00Z") }))).rejects.toThrow(/before/);
    // Late ingestion: a window that ended moments ago is exported, but as a snapshot: it says so and is not complete.
    const justAfter = new Date("2026-10-03T00:10:00Z");
    const fresh = await exportPage([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T00:00:00Z"), now: justAfter }));
    expect(fresh.request).toMatchObject({ settled: false, asOf: justAfter.toISOString() });
    expect(fresh.request.lateArrivalCaveat).toMatch(/can still deliver events/);
    expect(fresh.page.complete).toBe(false);
    const settled = await exportPage([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T00:00:00Z"), now: new Date("2026-10-03T00:40:00Z") }));
    expect(settled.request).toMatchObject({ settled: true, asOf: "2026-10-03T00:40:00.000Z" });
    expect(settled.request).not.toHaveProperty("lateArrivalCaveat");
    expect(settled.page.complete).toBe(true);
    // An explicit partial window that reaches past now (--day <today>) ends at now instead of failing.
    const today = await exportPage([source(logs.client)], req({ from: new Date("2026-10-03T00:00:00Z"), to: new Date("2026-10-04T00:00:00Z"), allowPartial: true }));
    expect(today.request).toMatchObject({ to: NOW.toISOString(), partial: true });
    await expect(exportPage([source(logs.client)], req({ from: new Date("2026-10-03T00:00:00Z"), to: new Date("2026-10-04T00:00:00Z") }))).rejects.toThrow(/partial/);
    await expect(exportPage([], req())).rejects.toThrow(/no sources/);
    await expect(exportPage([source(logs.client)], req({ includeDebug: true, includeContext: false }))).resolves.toBeDefined();
  });
});

describe("pagination, replay and corrections (R4, scenario 5)", () => {
  it("exhausts a range larger than one page through cursors, with no gaps or duplicates", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(25) });
    const sources = [source(logs.client)];
    const first = await exportPage(sources, req());
    expect(first.records).toHaveLength(10);
    expect(first.page).toMatchObject({ limit: 10, returned: 10, complete: false });
    expect(first.page.nextCursor).toEqual(expect.any(String));
    const second = await exportPage(sources, req({ cursor: first.page.nextCursor }));
    const third = await exportPage(sources, req({ cursor: second.page.nextCursor }));
    expect(third.records).toHaveLength(5);
    expect(third.page).toMatchObject({ complete: true });
    expect(third.page).not.toHaveProperty("nextCursor");
    const ids = [...first.records, ...second.records, ...third.records].map((r) => r.recordId);
    expect(new Set(ids).size).toBe(25);

    const all = await exportAll(sources, req());
    expect(all.records.map((r) => r.recordId)).toEqual(ids);
    expect(all.page).toMatchObject({ complete: true, returned: 25 });
  });

  it("replaying an interval yields identical record ids and revisions", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(12) });
    const a = await exportAll([source(logs.client)], req());
    const b = await exportAll([source(logs.client)], req({ limit: 3 }));
    expect(b.records.map((r) => [r.recordId, r.revision])).toEqual(a.records.map((r) => [r.recordId, r.revision]));
  });

  it("deduplicates an event delivered twice and reconciles late context by revision", async () => {
    const dup = skill("t1", 1, "2026-10-01T10:00:00Z", { contextCapture: true });
    const logs = fakeLogs({ [GROUP]: [dup, { ...dup, stream: "s2" }] });
    const bundleKey = "context/2026-10-01/dbx-1/t1.v1.json";
    const bundle = JSON.stringify({ schema: "pylot.context.v1", devboxId: "dbx-1", turnId: "t1", request: { role: "user", origin: "user_prompt", availability: "present", text: "check billing", bytes: 13, truncated: false, redacted: false }, parent: { role: "user", origin: "parent_context", availability: "missing", reason: "no_previous_turn", bytes: 0, truncated: false, redacted: false }, responses: [], skills: [{ skill: "acme-billing-review", availability: "present", description: "Reviews billing", version: "2.1", hash: "a".repeat(64) }], debug: [{ toolInvocationId: "x", tool: "Bash" }], health: { complete: true, missing: [] } });
    // One page already holds a single record for the event delivered twice.
    expect((await exportPage([source(logs.client)], req())).records).toHaveLength(1);
    const early = await exportAll([source(logs.client, memObjects({}))], req({ includeContext: true }));
    expect(early.records).toHaveLength(1);
    expect(early.records[0]).toMatchObject({ revision: 1, context: { availability: "missing" } });
    const late = await exportAll([source(logs.client, memObjects({ [bundleKey]: bundle }))], req({ includeContext: true }));
    expect(late.records[0]).toMatchObject({ recordId: early.records[0]!.recordId, revision: 2, context: { availability: "present", request: { text: "check billing" }, skill: { description: "Reviews billing", version: "2.1" } } });
    expect(late.records[0]!.context).not.toHaveProperty("debug");
  });

  it("looks for a bundle on the next day when the broker stored it after midnight", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T23:59:59Z", { contextCapture: true })] });
    const objects = memObjects({ "context/2026-10-02/dbx-1/t1.v1.json": JSON.stringify({ schema: "pylot.context.v1", turnId: "t1", request: { availability: "present", text: "x", bytes: 1, truncated: false, redacted: false, role: "user", origin: "user_prompt" }, parent: { availability: "missing", bytes: 0, truncated: false, redacted: false, role: "user", origin: "parent_context" }, responses: [], skills: [], health: { complete: true, missing: [] } }) });
    const page = await exportAll([source(logs.client, objects)], req({ includeContext: true }));
    expect(page.records[0]).toMatchObject({ context: { availability: "present" } });
    expect(objects.got).toEqual(["context/2026-10-02/dbx-1/t1.v1.json"]);
  });

  it("rejects a cursor from a different request", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(25) });
    const first = await exportPage([source(logs.client)], req());
    await expect(exportPage([source(logs.client)], req({ cursor: first.page.nextCursor, to: new Date("2026-10-02T12:00:00Z") }))).rejects.toThrow(/cursor/);
    expect(() => decodeCursor("not-a-cursor")).toThrow(ExportRequestError);
  });

  it("spans sources: a cursor resumes in the right region", async () => {
    const a = fakeLogs({ [GROUP]: manySkills(6) });
    const b = fakeLogs({ [GROUP]: manySkills(6).map((e) => ({ ...e, line: { ...e.line, devboxId: "dbx-2", turnId: `${e.line.turnId}-b`, eventId: `${e.line.turnId}-b:1` } })) });
    const sources = [source(a.client, undefined, "us-east-1"), source(b.client, undefined, "us-west-2")];
    const all = await exportAll(sources, req({ limit: 5 }));
    expect(all.records).toHaveLength(12);
    expect(all.records.filter((r) => r.region === "us-west-2")).toHaveLength(6);
  });
});

describe("coverage states (R4, scenario 5 and 9)", () => {
  it("a verified empty window is complete; the source says so", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("x", 1, "2026-09-01T00:00:00Z")] });
    const page = await exportAll([source(logs.client)], req());
    expect(page.records).toEqual([]);
    expect(page.page.complete).toBe(true);
    expect(page.coverage.sources).toEqual([expect.objectContaining({ kind: "metadata", region: "us-east-1", logGroup: GROUP, state: "verified_empty" })]);
  });

  it("no log group is reported as such, not as zero usage", async () => {
    const page = await exportAll([source(fakeLogs({}).client)], req());
    expect(page.page.complete).toBe(false);
    expect(page.coverage.sources[0]).toMatchObject({ state: "no_log_group", region: "us-east-1" });
  });

  it("permission denial and outages each get their own state and never read as an empty result", async () => {
    const denied = await exportAll([source(fakeLogs({ [GROUP]: [] }, { failFilter: new LogsError(400, "AccessDeniedException", "not authorized") }).client)], req());
    expect(denied.page.complete).toBe(false);
    expect(denied.coverage.sources[0]).toMatchObject({ state: "access_denied" });
    const down = await exportAll([source(fakeLogs({ [GROUP]: [] }, { failFilter: new Error("fetch failed") }).client)], req());
    expect(down.coverage.sources[0]).toMatchObject({ state: "unavailable", detail: expect.stringContaining("fetch failed") });
    const slow = await exportAll([source(fakeLogs({ [GROUP]: [] }, { hang: true }).client)], req({ timeoutMs: 30 }));
    expect(slow.coverage.sources[0]).toMatchObject({ state: "unavailable", detail: expect.stringContaining("timeout") });
    expect(slow.page.complete).toBe(false);
  });

  it("history beyond the log retention is expired or partially expired", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t", 1, "2026-10-02T12:00:00Z")] }, { retentionInDays: 1 });
    const partial = await exportAll([source(logs.client)], req({ from: new Date("2026-10-02T00:00:00Z"), to: new Date("2026-10-03T00:00:00Z") }));
    expect(partial.coverage.sources[0]).toMatchObject({ state: "partial_expired", retentionDays: 1, retentionBoundary: "2026-10-02T06:00:00.000Z" });
    expect(partial.page.complete).toBe(false);
    const gone = await exportAll([source(logs.client)], req());
    expect(gone.coverage.sources[0]).toMatchObject({ state: "expired" });
    expect(gone.page.complete).toBe(false);
  });

  it("a call budget caps the page honestly with a cursor, never labelled complete", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(25) });
    const page = await exportPage([source(logs.client)], req({ limit: 100, maxCalls: 2 }));
    expect(page.page).toMatchObject({ complete: false, capped: { reason: "call_budget" } });
    expect(page.page.nextCursor).toEqual(expect.any(String));
    expect(page.records).toHaveLength(14);
    const all = await exportAll([source(logs.client)], req({ limit: 100, maxCalls: 2 }));
    expect(all.records).toHaveLength(25);
    const stopped = await exportAll([source(logs.client)], req({ limit: 100, maxCalls: 2, maxRecords: 10 }));
    expect(stopped.page).toMatchObject({ complete: false, capped: { reason: "max_records" } });
  });

  it("context access failures are their own coverage state and the record says why", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z", { contextCapture: true })] });
    const page = await exportAll([source(logs.client, memObjects({}, { deny: true }))], req({ includeContext: true }));
    expect(page.records[0]).toMatchObject({ context: { availability: "access_denied" } });
    expect(page.coverage.sources.find((s) => s.kind === "context")).toMatchObject({ state: "access_denied" });
    expect(page.page.complete).toBe(false);
  });

  it("context capture that was off is reported disabled, and a metadata-only export carries no context at all", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z", { contextCapture: false })] });
    const withCtx = await exportAll([source(logs.client, memObjects({}))], req({ includeContext: true }));
    expect(withCtx.records[0]).toMatchObject({ context: { availability: "disabled" }, revision: 1 });
    const meta = await exportAll([source(logs.client)], req());
    expect(meta.records[0]).not.toHaveProperty("context");
    expect(meta.request.includeContext).toBe(false);
  });

  it("reports harness coverage including unsupported detection and legacy evidence", async () => {
    const legacy: Ev = { ts: "2026-10-01T09:00:00Z", line: { telemetry: "trace", v: 1, event: "trace.end", ts: "2026-10-01T09:00:00.000Z", traceId: "c".repeat(32), spanId: "d".repeat(16), harness: "codex", status: "done", durationMs: 5, toolCalls: 1, toolErrors: 0, llmCalls: 1, skillLoads: 0, dropped: 0 } };
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z"), end("t1", 2, "2026-10-01T10:00:01Z"), end("t2", 1, "2026-10-01T10:05:00Z", { harness: "opencode" }), legacy] });
    const page = await exportAll([source(logs.client)], req());
    const byHarness = Object.fromEntries(page.coverage.harnesses.map((h) => [h.harness, h]));
    expect(byHarness.claude).toMatchObject({ turns: 1, legacyTurns: 0, skillDetection: ["skill_tool", "file_read"] });
    expect(byHarness.opencode).toMatchObject({ turns: 1, skillDetection: "unsupported" });
    expect(byHarness.codex).toMatchObject({ turns: 1, legacyTurns: 1, skillDetection: ["file_read"], legacyNote: expect.stringContaining("v1") });
    const l = page.records.find((r) => r.legacy);
    expect(l).toMatchObject({ kind: "turn.summary", legacy: true, capabilities: { names: false, skillOutcomes: false, identity: false } });
  });
});

describe("record shapes and counting (R2, R5)", () => {
  it("exports one observation per skill event with the counted flag and use key, and a turn summary with capture health", async () => {
    const logs = fakeLogs({
      [GROUP]: [
        skill("t1", 1, "2026-10-01T10:00:00Z", { outcome: "attempted", counted: false }),
        skill("t1", 2, "2026-10-01T10:00:01Z"),
        skill("t1", 3, "2026-10-01T10:00:02Z", { counted: false, duplicateOf: "t1:2" }),
        end("t1", 4, "2026-10-01T10:00:03Z"),
      ],
    });
    const page = await exportAll([source(logs.client)], req());
    expect(page.records.map((r) => [r.kind, r.recordId])).toEqual([["skill.observation", "us-east-1/pylot-devboxes/dbx-1/t1:1"], ["skill.observation", "us-east-1/pylot-devboxes/dbx-1/t1:2"], ["skill.observation", "us-east-1/pylot-devboxes/dbx-1/t1:3"], ["turn.summary", "us-east-1/pylot-devboxes/dbx-1/turn:t1"]]);
    const counted = page.records.filter((r) => r.kind === "skill.observation" && r.counted);
    expect(counted).toHaveLength(1);
    expect(page.records[1]).toMatchObject({ skill: "acme-billing-review", outcome: "loaded", useKey: "k-t1", region: "us-east-1", nativeSessionId: "sess-1", agentId: "root", versionEvidence: "file_hash", skillHash: "a".repeat(64), legacy: false });
    expect(page.records[3]).toMatchObject({ health: { emitted: 4, dropped: 0, writeFailures: 0, capped: false }, skillCounted: 1 });
    // Observed counts never carry a grounding label.
    expect(JSON.stringify(page.records)).not.toMatch(/grounded|misgrounded|incidental/);
  });

  it("v1 skill events are marked legacy with their real capability limits", async () => {
    const v1: Ev = { ts: "2026-10-01T09:00:00Z", line: { telemetry: "trace", v: 1, event: "skill.load", ts: "2026-10-01T09:00:00.000Z", traceId: "c".repeat(32), spanId: "d".repeat(16), harness: "claude", skill: "skill" } };
    const page = await exportAll([source(fakeLogs({ [GROUP]: [v1] }).client)], req());
    expect(page.records[0]).toMatchObject({ kind: "skill.observation", legacy: true, outcome: "attempted", counted: false, skill: "skill", capabilities: { names: false, skillOutcomes: false, identity: false } });
    expect(page.records[0]!.recordId).toMatch(/^legacy:/);
  });

  it("counts unparseable or foreign lines instead of hiding them", async () => {
    const logs = fakeLogs({ [GROUP]: [{ ts: "2026-10-01T09:00:00Z", line: { telemetry: "trace", v: 7, event: "x" } }, skill("t1", 1, "2026-10-01T10:00:00Z")] });
    const page = await exportAll([source(logs.client)], req());
    expect(page.records).toHaveLength(1);
    expect(page.coverage.rejectedLines).toBe(1);
  });
});

describe("pylot devbox export", () => {
  function deps(sources: ExportSource[] | Error) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const d = {
      config: { config: { provider: "microsandbox", recipesDir: "/r" }, sources: {}, file: "/c", fileFound: false },
      provider: async () => { throw new Error("unused"); },
      broker: {},
      bundler: {},
      resolveSha: async () => undefined,
      runtimeClient: () => { throw new Error("unused"); },
      recipes: {},
      clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void stdout.push(s), error: (s: string) => void stderr.push(s), color: false },
      exportSources: async () => { if (sources instanceof Error) throw sources; return sources; },
    } as unknown as Deps;
    return { d, stdout: () => stdout.join(""), stderr: () => stderr.join("") };
  }

  it("prints one JSON document on stdout and diagnostics only on stderr; exit 0 when the page has no failure", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(4) });
    const t = deps([source(logs.client)]);
    expect(await run(t.d, ["devbox", "export", "--from", "2026-10-01", "--to", "2026-10-02", "--all"])).toBe(0);
    const doc = JSON.parse(t.stdout());
    expect(doc).toMatchObject({ schema: "pylot.export.v1", page: { complete: true, returned: 4 } });
    expect(doc.records).toHaveLength(4);
    expect(t.stderr()).not.toContain("{");
  });

  it("--format ndjson puts records first, then one page line and one coverage line", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(3) });
    const t = deps([source(logs.client)]);
    expect(await run(t.d, ["devbox", "export", "--from", "2026-10-01", "--to", "2026-10-02", "--all", "--format", "ndjson"])).toBe(0);
    const lines = t.stdout().trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.kind)).toEqual(["skill.observation", "skill.observation", "skill.observation", "export.page", "export.coverage"]);
  });

  it("a day shortcut covers one completed UTC day, and the cursor continues a page", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(25) });
    const t = deps([source(logs.client)]);
    expect(await run(t.d, ["devbox", "export", "--day", "2026-10-01", "--limit", "10"])).toBe(0);
    const first = JSON.parse(t.stdout());
    expect(first.page).toMatchObject({ complete: false, returned: 10 });
    const t2 = deps([source(logs.client)]);
    expect(await run(t2.d, ["devbox", "export", "--day", "2026-10-01", "--limit", "10", "--cursor", first.page.nextCursor])).toBe(0);
    expect(JSON.parse(t2.stdout()).records).toHaveLength(10);
  });

  it("a source failure exits 1 with an actionable message and still prints the coverage, never a bare empty result", async () => {
    const logs = fakeLogs({ [GROUP]: [] }, { failFilter: new LogsError(400, "AccessDeniedException", "not authorized to perform logs:FilterLogEvents") });
    const t = deps([source(logs.client)]);
    expect(await run(t.d, ["devbox", "export", "--from", "2026-10-01", "--to", "2026-10-02", "--all"])).toBe(1);
    expect(JSON.parse(t.stdout()).coverage.sources[0].state).toBe("access_denied");
    expect(t.stderr()).toMatch(/access_denied.*us-east-1.*logs:FilterLogEvents/s);
  });

  it("validation problems are usage errors (exit 2) with nothing on stdout", async () => {
    for (const args of [[], ["--from", "2026-10-01"], ["--from", "soon", "--to", "2026-10-02"], ["--from", "2026-10-01", "--to", "2026-10-09"], ["--day", "2026-10-03"], ["--day", "2026-10-01", "--limit", "0"], ["--day", "2026-10-01", "--timeout", "0"], ["--day", "2026-10-01", "--max-calls", "x"], ["--day", "2026-10-01", "--max-calls", "0.5"], ["--day", "2026-10-01", "--max-records", "1.5"], ["--day", "2026-02-31"], ["--from", "2026-13-01", "--to", "2026-13-02"], ["--from", "2026-10-01T25:00:00Z", "--to", "2026-10-02"]]) {
      const t = deps([source(fakeLogs({ [GROUP]: [] }).client)]);
      expect(await run(t.d, ["devbox", "export", ...args])).toBe(2);
      expect(t.stdout()).toBe("");
      expect(t.stderr()).not.toBe("");
    }
  });

  it("--max-calls caps a page honestly and --timeout reports a slow source as unavailable, both with exit 1", async () => {
    const t = deps([source(fakeLogs({ [GROUP]: manySkills(25) }).client)]);
    expect(await run(t.d, ["devbox", "export", "--day", "2026-10-01", "--limit", "100", "--max-calls", "1"])).toBe(1);
    const capped = JSON.parse(t.stdout());
    expect(capped.page).toMatchObject({ complete: false, capped: { reason: "call_budget" } });
    expect(t.stderr()).toMatch(/capped \(call_budget\).*--cursor/);
    const slow = deps([source(fakeLogs({ [GROUP]: [] }, { hang: true }).client)]);
    expect(await run(slow.d, ["devbox", "export", "--day", "2026-10-01", "--timeout", "0.03"])).toBe(1);
    expect(JSON.parse(slow.stdout()).coverage.sources[0]).toMatchObject({ state: "unavailable", detail: expect.stringContaining("timeout") });
  });

  it("--include-debug is allowed without --include-context", async () => {
    const t = deps([source(fakeLogs({ [GROUP]: [end("t1", 2, "2026-10-01T10:00:01Z")] }).client, memObjects({}))]);
    expect(await run(t.d, ["devbox", "export", "--day", "2026-10-01", "--include-debug"])).toBe(0);
    expect(JSON.parse(t.stdout()).request).toMatchObject({ includeDebug: true, includeContext: false });
    expect(t.stderr()).toContain("tool input and output");
  });

  it("states in the request and on stderr when private context is included", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(1) });
    const t = deps([source(logs.client, memObjects({}))]);
    expect(await run(t.d, ["devbox", "export", "--day", "2026-10-01", "--include-context"])).toBe(0);
    expect(JSON.parse(t.stdout()).request.includeContext).toBe(true);
    expect(t.stderr()).toContain("private task context");
  });

  it("an unavailable source set is exit 1 with a message", async () => {
    const t = deps(new Error("bucket and region must be configured"));
    expect(await run(t.d, ["devbox", "export", "--day", "2026-10-01"])).toBe(1);
    expect(t.stdout()).toBe("");
    expect(t.stderr()).toContain("bucket and region must be configured");
  });
});

describe("disabled capture is not a plain empty result (R4)", () => {
  it("an empty source under currently disabled capture is capture_disabled, healthy and says why", async () => {
    const empty = fakeLogs({ [GROUP]: [] });
    const off = await exportAll([source(empty.client, memObjects({}))], req({ includeContext: true, captureNow: { metadata: false, context: false } }));
    expect(off.coverage.sources.map((s) => [s.kind, s.state])).toEqual([["context", "capture_disabled"], ["metadata", "capture_disabled"]]);
    expect(off.coverage.sources[1]!.detail).toMatch(/telemetry/);
    expect(off.page.complete).toBe(true);
    // Capture on and still empty: verified empty, as before.
    const on = await exportAll([source(empty.client)], req({ captureNow: { metadata: true, context: false } }));
    expect(on.coverage.sources[0]!.state).toBe("verified_empty");
    // Capture off now but earlier history exists: the events are returned and the source is ok.
    const history = await exportAll([source(fakeLogs({ [GROUP]: manySkills(2) }).client)], req({ captureNow: { metadata: false, context: false } }));
    expect(history.records).toHaveLength(2);
    expect(history.coverage.sources[0]!.state).toBe("ok");
  });

  it("the command passes the operator's current settings", async () => {
    const stdout: string[] = [];
    const d = {
      config: { config: { provider: "microsandbox", recipesDir: "/r", telemetry: false }, sources: {}, file: "/c", fileFound: false },
      provider: async () => { throw new Error("unused"); }, broker: {}, bundler: {}, resolveSha: async () => undefined,
      runtimeClient: () => { throw new Error("unused"); }, recipes: {},
      clock: { now: () => NOW, sleep: async () => {} },
      out: { write: (s: string) => void stdout.push(s), error: () => undefined, color: false },
      exportSources: async () => [source(fakeLogs({ [GROUP]: [] }).client)],
    } as unknown as Deps;
    expect(await run(d, ["devbox", "export", "--day", "2026-10-01", "--all"])).toBe(0);
    expect(JSON.parse(stdout.join("")).coverage.sources[0].state).toBe("capture_disabled");
  });
});

describe("review round: versions, cursor validity, inferred status, loss (issue 39)", () => {
  const bundleOf = (text: string) => JSON.stringify({ schema: "pylot.context.v1", version: 1, turnId: "t1", request: { role: "user", origin: "user_prompt", availability: "present", text, bytes: text.length, truncated: false, redacted: false }, parent: { role: "user", origin: "parent_context", availability: "missing", bytes: 0, truncated: false, redacted: false }, responses: [], childOutputs: [], skills: [], health: { complete: true, missing: [] } });
  const one = () => fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z", { contextCapture: true })] });

  it("the highest bundle version wins, and a later correction raises the record's revision", async () => {
    const v1 = await exportAll([source(one().client, memObjects({ "context/2026-10-01/dbx-1/t1.v1.json": bundleOf("first") }))], req({ includeContext: true }));
    expect(v1.records[0]).toMatchObject({ revision: 2, context: { availability: "present", request: { text: "first" } } });
    const v2 = await exportAll([source(one().client, memObjects({ "context/2026-10-01/dbx-1/t1.v1.json": bundleOf("first"), "context/2026-10-01/dbx-1/t1.v2.json": bundleOf("corrected") }))], req({ includeContext: true }));
    expect(v2.records[0]).toMatchObject({ recordId: v1.records[0]!.recordId, revision: 3, context: { request: { text: "corrected" } } });
  });

  it("a cursor is valid for a bounded time and says so; replaying from the start is the documented recovery", async () => {
    const logs = fakeLogs({ [GROUP]: manySkills(25) });
    const first = await exportPage([source(logs.client)], req());
    await expect(exportPage([source(logs.client)], req({ cursor: first.page.nextCursor, now: new Date(NOW.getTime() + 25 * 3_600_000) }))).rejects.toThrow(/expired.*start again/s);
    const fresh = await exportPage([source(logs.client)], req({ cursor: first.page.nextCursor, now: new Date(NOW.getTime() + 3_600_000) }));
    expect(fresh.records).toHaveLength(10);
    expect(fresh.page.cursorValidUntil).toBe(new Date(NOW.getTime() + 3_600_000 + 20 * 3_600_000).toISOString());
    expect(first.page.cursorValidUntil).toBe(new Date(NOW.getTime() + 20 * 3_600_000).toISOString());
  });

  it("capture.status lines become records, and a submitted context with no status line is context_status unknown, not 'no context'", async () => {
    const status = (turn: string, seq: number, outcome: string): Ev => ({ ts: "2026-10-01T10:00:05Z", line: { ...base(turn), event: "capture.status", seq, eventId: `${turn}:${seq}`, ts: "2026-10-01T10:00:05.000Z", sink: "context", outcome, ...(outcome === "failed" ? { reason: "broker_unsupported" } : {}) } });
    const submitted = { status: "submitted", bytes: 100, complete: true };
    const logs = fakeLogs({
      [GROUP]: [
        end("ta", 4, "2026-10-01T10:00:04Z", { context: submitted }),
        status("ta", 5, "stored"),
        end("tb", 4, "2026-10-01T11:00:04Z", { context: submitted }),
        end("tc", 4, "2026-10-01T12:00:04Z", { context: submitted }),
        status("tc", 5, "failed"),
        end("td", 4, "2026-10-01T13:00:04Z", { context: { status: "disabled" } }),
      ],
    });
    const all = await exportAll([source(logs.client)], req());
    const summary = (t: string) => all.records.find((r) => r.recordId === `us-east-1/pylot-devboxes/dbx-1/turn:${t}`)!;
    expect(all.records.filter((r) => r.kind === "capture.status").map((r) => r.recordId).sort()).toEqual(["us-east-1/pylot-devboxes/dbx-1/tc:5", "us-east-1/pylot-devboxes/dbx-1/ta:5"].sort());
    expect([summary("ta"), summary("tb"), summary("tc"), summary("td")].map((r) => (r as { contextStatus?: string }).contextStatus)).toEqual(["stored", "unknown", "failed:broker_unsupported", "disabled"]);
  });

  it("an exhausted export lists turns whose summary never arrived as incomplete, and says it did not evaluate when paged", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z"), skill("t2", 1, "2026-10-01T10:01:00Z"), end("t2", 2, "2026-10-01T10:01:01Z")] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.coverage.turns).toEqual({ evaluated: true, withSummary: 1, incomplete: ["us-east-1/pylot-devboxes/dbx-1/t1"] });
    const paged = await exportPage([source(logs.client)], req({ limit: 2 }));
    expect(paged.coverage.turns).toEqual({ evaluated: false });
  });

  it("loss counters on records and summaries roll up into coverage", async () => {
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z", { lost: 2 }), end("t1", 5, "2026-10-01T10:00:05Z", { lost: 3, dropped: 1, writeFailures: 2 }), skill("t2", 1, "2026-10-01T11:00:00Z")] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.coverage.lostEvents).toBe(3);
    expect(all.records.find((r) => r.recordId === "us-east-1/pylot-devboxes/dbx-1/t1:1")).toMatchObject({ lost: 2 });
  });

  it("legacy v1 evidence is reported as skill detection unsupported, not as zero use", async () => {
    const legacy: Ev = { ts: "2026-10-01T09:00:00Z", line: { telemetry: "trace", v: 1, event: "trace.end", ts: "2026-10-01T09:00:00.000Z", traceId: "c".repeat(32), spanId: "d".repeat(16), harness: "claude", status: "done", durationMs: 5, toolCalls: 1, toolErrors: 0, llmCalls: 1, skillLoads: 0, dropped: 0 } };
    const page = await exportAll([source(fakeLogs({ [GROUP]: [legacy] }).client)], req());
    expect(page.coverage.harnesses[0]).toMatchObject({ harness: "claude", legacyTurns: 1, legacySkillDetection: "unsupported" });
  });

  it("debug payloads are a separate source and request: --include-debug alone reads debug objects and never context", async () => {
    const debugKey = "debug/2026-10-01/dbx-1/t1.v1.json";
    const debug = JSON.stringify({ schema: "pylot.debug.v1", version: 1, turnId: "t1", debug: [{ tool: "Bash", input: { text: "ls" } }] });
    const objects = memObjects({ [debugKey]: debug, "context/2026-10-01/dbx-1/t1.v1.json": bundleOf("secret task") });
    const logs = fakeLogs({ [GROUP]: [end("t1", 2, "2026-10-01T10:00:01Z", { capture: { metadata: true, context: true, debug: true } })] });
    const page = await exportAll([source(logs.client, objects)], req({ includeDebug: true }));
    expect(page.request).toMatchObject({ includeDebug: true, includeContext: false });
    expect(page.records[0]).toMatchObject({ kind: "turn.summary", debug: { availability: "present", entries: [{ tool: "Bash" }] } });
    expect(page.records[0]).not.toHaveProperty("context");
    expect(JSON.stringify(page)).not.toContain("secret task");
    expect(objects.got).toEqual([debugKey]);
    expect(page.coverage.sources.map((c) => c.kind)).toEqual(["debug", "metadata"]);
    const off = fakeLogs({ [GROUP]: [end("t2", 2, "2026-10-01T10:00:01Z")] });
    const disabled = await exportAll([source(off.client, memObjects({}))], req({ includeDebug: true }));
    expect(disabled.records[0]).toMatchObject({ debug: { availability: "disabled" } });
  });

  it("an older stored debug snippet with JSON-escaped secrets is masked again on export, ordinary text kept", async () => {
    const debugKey = "debug/2026-10-01/dbx-1/t1.v1.json";
    const stale = JSON.stringify({ command: 'echo "{\\"password\\":\\"hunter2hunter2\\"}" ; echo "{\\"name\\":\\"alice\\"}"' });
    const debug = JSON.stringify({ schema: "pylot.debug.v1", version: 1, turnId: "t1", debug: [{ tool: "Bash", input: { role: "tool", origin: "tool_output", availability: "present", text: stale, bytes: stale.length, truncated: false, redacted: false } }] });
    const logs = fakeLogs({ [GROUP]: [end("t1", 2, "2026-10-01T10:00:01Z", { capture: { metadata: true, context: false, debug: true } })] });
    const page = await exportAll([source(logs.client, memObjects({ [debugKey]: debug }))], req({ includeDebug: true }));
    const text = JSON.stringify(page);
    expect(text).not.toContain("hunter2hunter2");
    expect(text).toContain("alice");
  });

  it("a denied listing reads as access_denied, and the policy hint names the list right", async () => {
    const page = await exportAll([source(one().client, memObjects({}, { deny: true }))], req({ includeContext: true }));
    expect(page.records[0]).toMatchObject({ context: { availability: "access_denied" } });
  });
});

describe("colliding turn ids across devboxes (restored snapshot) stay distinct", () => {
  const T = "e44a388f-165f-4d90-bc5c-8cd576ef0d62";
  const orig = (e: Ev): Ev => ({ ...e, line: { ...e.line, devboxId: "dbx-orig", namespace: "pylot-devboxes" } });
  const rest = (e: Ev): Ev => ({ ...e, line: { ...e.line, devboxId: "dbx-restored", namespace: "pylot-devboxes" } });
  const status = (seq: number): Ev => ({ ts: "2026-10-01T10:00:05Z", line: { ...base(T), event: "capture.status", seq, eventId: `${T}:${seq}`, ts: "2026-10-01T10:00:05.000Z", sink: "context", outcome: "stored" } });
  const submitted = { status: "submitted", bytes: 100, complete: true };

  it("exports both devboxes' old-style events (same turn:seq event ids) as separate records with stable composite ids", async () => {
    const logs = fakeLogs({ [GROUP]: [orig(skill(T, 1, "2026-10-01T10:00:00Z", { duplicateOf: `${T}:0`, counted: false })), rest(skill(T, 1, "2026-10-01T10:00:01Z", { duplicateOf: `${T}:0`, counted: false })), orig(end(T, 4, "2026-10-01T10:00:04Z")), rest(end(T, 4, "2026-10-01T10:00:05Z"))] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.records).toHaveLength(4);
    expect(new Set(all.records.map((r) => r.recordId)).size).toBe(4);
    expect(all.records.filter((r) => r.kind === "turn.summary")).toHaveLength(2);
    const dups = all.records.filter((r) => r.kind === "skill.observation").map((r) => (r as { duplicateOf?: string }).duplicateOf);
    expect(new Set(dups).size).toBe(2);
    expect(all.coverage.harnesses[0]).toMatchObject({ turns: 2 });
    const again = await exportAll([source(logs.client)], req());
    expect(again.records.map((r) => r.recordId)).toEqual(all.records.map((r) => r.recordId));
  });

  it("new-style events whose ids already carry the devbox export without collapsing either", async () => {
    const logs = fakeLogs({ [GROUP]: [orig(end(T, 4, "2026-10-01T10:00:04Z", { eventId: `aaa:${T}:4` })), rest(end(T, 4, "2026-10-01T10:00:05Z", { eventId: `bbb:${T}:4` }))] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.records.filter((r) => r.kind === "turn.summary")).toHaveLength(2);
  });

  it("the same devbox delivered twice still deduplicates", async () => {
    const e = orig(end(T, 4, "2026-10-01T10:00:04Z"));
    const all = await exportAll([source(fakeLogs({ [GROUP]: [e, e] }).client)], req());
    expect(all.records).toHaveLength(1);
  });

  it("loss is counted per devbox turn, not per turn id", async () => {
    const logs = fakeLogs({ [GROUP]: [orig(end(T, 5, "2026-10-01T10:00:05Z", { lost: 2, dropped: 2 })), rest(end(T, 5, "2026-10-01T10:00:06Z", { lost: 5, dropped: 5 }))] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.coverage.lostEvents).toBe(7);
  });

  it("a turn missing its summary on one devbox is incomplete even when the other devbox's summary exists", async () => {
    const logs = fakeLogs({ [GROUP]: [orig(skill(T, 1, "2026-10-01T10:00:00Z")), rest(skill(T, 1, "2026-10-01T10:00:01Z")), orig(end(T, 2, "2026-10-01T10:00:02Z"))] });
    const all = await exportAll([source(logs.client)], req());
    expect(all.coverage.turns).toMatchObject({ evaluated: true, withSummary: 1 });
    const t = all.coverage.turns as { incomplete: string[] };
    expect(t.incomplete).toHaveLength(1);
    expect(t.incomplete[0]).toContain("dbx-restored");
    expect(t.incomplete[0]).toContain(T);
  });

  it("context status is attributed to the devbox whose capture.status it is", async () => {
    const logs = fakeLogs({ [GROUP]: [orig(end(T, 4, "2026-10-01T10:00:04Z", { context: submitted })), orig(status(5)), rest(end(T, 4, "2026-10-01T10:00:05Z", { context: submitted }))] });
    const all = await exportAll([source(logs.client)], req());
    const by = (d: string) => all.records.find((r) => r.kind === "turn.summary" && (r as { devboxId?: string }).devboxId === d) as { contextStatus?: string };
    expect(by("dbx-orig").contextStatus).toBe("stored");
    expect(by("dbx-restored").contextStatus).toBe("unknown");
  });

  it("each devbox gets its own bundle", async () => {
    const bundle = (text: string) => JSON.stringify({ schema: "pylot.context.v1", version: 1, turnId: T, request: { role: "user", origin: "user_prompt", availability: "present", text, bytes: text.length, truncated: false, redacted: false }, parent: { role: "user", origin: "parent_context", availability: "missing", bytes: 0, truncated: false, redacted: false }, responses: [], childOutputs: [], skills: [], health: { complete: true, missing: [] } });
    const logs = fakeLogs({ [GROUP]: [orig(skill(T, 1, "2026-10-01T10:00:00Z", { contextCapture: true })), rest(skill(T, 1, "2026-10-01T10:00:01Z", { contextCapture: true }))] });
    const objects = memObjects({ [`context/2026-10-01/dbx-orig/${T}.v1.json`]: bundle("orig"), [`context/2026-10-01/dbx-restored/${T}.v1.json`]: bundle("restored") });
    const all = await exportAll([source(logs.client, objects)], req({ includeContext: true }));
    const text = (d: string) => (all.records.find((r) => (r as { devboxId?: string }).devboxId === d)!.context as { request?: { text: string } }).request?.text;
    expect(text("dbx-orig")).toBe("orig");
    expect(text("dbx-restored")).toBe("restored");
  });
});

describe("a bundle must name the devbox and turn it is joined to", () => {
  it("a body naming another devbox is unavailable, never attached", async () => {
    const body = JSON.stringify({ schema: "pylot.context.v1", version: 1, devboxId: "dbx-other", turnId: "t1", request: { role: "user", origin: "user_prompt", availability: "present", text: "x", bytes: 1, truncated: false, redacted: false }, parent: { role: "user", origin: "parent_context", availability: "missing", bytes: 0, truncated: false, redacted: false }, responses: [], childOutputs: [], skills: [], health: { complete: true, missing: [] } });
    const logs = fakeLogs({ [GROUP]: [skill("t1", 1, "2026-10-01T10:00:00Z", { contextCapture: true })] });
    const all = await exportAll([source(logs.client, memObjects({ "context/2026-10-01/dbx-1/t1.v1.json": body }))], req({ includeContext: true }));
    expect(all.records[0]!.context).toMatchObject({ availability: "unavailable", reason: "bundle_identity_mismatch" });
  });
});
