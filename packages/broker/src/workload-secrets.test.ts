import { createHmac, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BROKER_ROUTES, compareFingerprints, decodeWorkloadSecretValue, type SessionClaims, type WorkloadSecretListResponse, type WorkloadSecretRow } from "@pylot-devboxes/core";
import type { Broker } from "./handler.js";
import { signSessionToken, verifySessionToken } from "./tokens.js";
import { ENV, FP_KEY, FP_NAME, KEY, PREFIX, awsError, event, world } from "./test-support/aws-fakes.js";
import { brokerFromEnv } from "./lambda.js";

const SENTINEL = "SYNTHETIC-SENTINEL-VALUE-7f3a";

const responses: string[] = [];
async function call(b: Broker, path: string, body: unknown, opts: Parameters<typeof event>[2] = {}) {
  const r = await b.handle(event(path, body, opts));
  responses.push(r.body ?? "");
  return { status: r.statusCode, body: JSON.parse(r.body ?? "{}") };
}
const set = (b: Broker, recipe: string, key: string, value: string, operationId: string = randomUUID()) => call(b, BROKER_ROUTES.workloadSecretsSet, { recipe, key, operationId, value });
const list = async (b: Broker, body: Record<string, string> = {}) => {
  const r = await call(b, BROKER_ROUTES.workloadSecretsList, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as WorkloadSecretListResponse;
};
const row = (l: WorkloadSecretListResponse, recipe: string, key: string) => {
  const found = l.rows.find((r) => r.recipe === recipe && r.key === key);
  expect(found, `row ${recipe}/${key}`).toBeDefined();
  return found as WorkloadSecretRow;
};
/** The pinned fingerprint: purpose label and exact UTF-8 value bytes, no recipe or key name. */
const digest = (value: string, key = FP_KEY) => createHmac("sha256", key).update("pylot.workload-secret.value.v1\0").update(Buffer.from(value, "utf8")).digest("hex");
const bundleOf = (w: ReturnType<typeof world>, recipe: string) => {
  const text = w.asm.current(PREFIX + recipe);
  expect(text, `bundle ${recipe}`).toBeDefined();
  return JSON.parse(text!);
};

const logs: string[] = [];
beforeEach(() => {
  logs.length = 0;
  responses.length = 0;
  vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("workload secret fingerprints (AE1)", () => {
  it("equal exact bytes in different recipes and keys share a full digest in one domain; other bytes differ", async () => {
    const w = world();
    const x = w.operator();
    for (const [recipe, key, value] of [["web-app", "DB_PASSWORD", "same-value"], ["api", "UPSTREAM_TOKEN", "same-value"], ["web-app", "OTHER", "same-value "]] as const) {
      expect((await set(x, recipe, key, value)).status).toBe(200);
    }
    const l = await list(w.operator());
    const a = row(l, "web-app", "DB_PASSWORD").fingerprint!;
    const b = row(l, "api", "UPSTREAM_TOKEN").fingerprint!;
    const c = row(l, "web-app", "OTHER").fingerprint!;
    expect(a).toEqual({ algorithm: "hmac-sha256", domain: l.comparison.domain, digest: digest("same-value") });
    expect(b).toEqual(a);
    expect(c.digest).toBe(digest("same-value "));
    expect([compareFingerprints(a, b), compareFingerprints(a, c)]).toEqual(["equal", "different"]);
  });

  it("another fingerprint key is another domain: the same value is incomparable, never equal or different", async () => {
    const one = world();
    const two = world("another-synthetic-fingerprint-key".padEnd(48, "g"));
    await set(one.operator(), "web-app", "A", "same-value");
    await set(two.operator(), "web-app", "A", "same-value");
    const a = row(await list(one.operator()), "web-app", "A").fingerprint!;
    const b = row(await list(two.operator()), "web-app", "A").fingerprint!;
    expect(a.domain).not.toBe(b.domain);
    expect(compareFingerprints(a, b)).toBe("incomparable");
  });

  it("fingerprints exact bytes: a BOM and a trailing newline are part of the value, lone surrogates and invalid UTF-8 are refused", async () => {
    const w = world();
    const x = w.operator();
    expect((await set(x, "web-app", "BOM", "\uFEFFvalue")).status).toBe(200);
    expect((await set(x, "web-app", "NL", "value\n")).status).toBe(200);
    expect((await set(x, "web-app", "REPL", "\uFFFD")).status).toBe(200);
    expect(bundleOf(w, "web-app")).toEqual({ BOM: "\uFEFFvalue", NL: "value\n", REPL: "\uFFFD" });
    const l = await list(x);
    expect(row(l, "web-app", "BOM").fingerprint!.digest).toBe(digest("\uFEFFvalue"));
    expect(row(l, "web-app", "NL").fingerprint!.digest).not.toBe(digest("value"));
    // A lone surrogate would encode as U+FFFD and collide with the real one.
    const lone = await call(x, BROKER_ROUTES.workloadSecretsSet, `{"recipe":"web-app","key":"LONE","operationId":"${randomUUID()}","value":"\\ud800"}`);
    expect(lone.status).toBe(400);
    const invalid = Buffer.concat([Buffer.from(`{"recipe":"web-app","key":"BAD","operationId":"${randomUUID()}","value":"`), Buffer.from([0xff, 0xfe]), Buffer.from(`"}`)]);
    expect((await call(x, BROKER_ROUTES.workloadSecretsSet, undefined, { raw: invalid })).status).toBe(400);
    expect(Object.keys(bundleOf(w, "web-app"))).toEqual(["BOM", "NL", "REPL"]);
    // The file adapter contract: exact bytes, BOM kept, invalid UTF-8 refused.
    expect(decodeWorkloadSecretValue(Buffer.from("\uFEFFvalue\n"))).toBe("\uFEFFvalue\n");
    expect(() => decodeWorkloadSecretValue(Buffer.from([0x61, 0xff]))).toThrow();
  });
});

describe("workload secret inventory", () => {
  it("legacy keys keep unknown dates and a first-observed date; real adds and changes are dated; list never writes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    const w = world();
    w.asm.seed(PREFIX + "web-app", { LEGACY: "legacy-value", OTHER: "other-value" });
    const x = w.operator();
    // Not registered yet: a qualified list reads the bundle, records nothing.
    let l = await list(x, { recipe: "web-app" });
    // No declaration snapshot yet: declared is unknown, never "undeclared"; usage is the CLI's verdict, not the broker's.
    expect(l.coverage).toEqual({ bundles: "requested", declarations: "none", assignments: "complete", artifacts: "complete", deliveries: "complete" });
    expect(l.declarations).toEqual({ revision: 0 });
    expect(l.bundles).toEqual([expect.objectContaining({ recipe: "web-app", registered: false, state: "present", createdAt: expect.any(String), lastChangedAt: expect.any(String) })]);
    expect(row(l, "web-app", "LEGACY")).toMatchObject({ createdAt: null, changedAt: null, firstObservedAt: null, index: "unindexed", stored: "present", declared: "unknown" });
    expect(row(l, "web-app", "LEGACY")).not.toHaveProperty("usage");
    expect([w.s3.puts(), w.asm.writes()]).toEqual([[], []]);

    vi.setSystemTime(new Date("2026-03-02T00:00:00Z"));
    expect((await set(x, "web-app", "ADDED", "added-value")).body).toMatchObject({ state: "committed", changed: true });
    vi.setSystemTime(new Date("2026-03-03T00:00:00Z"));
    l = await list(x);
    expect(l.coverage.bundles).toBe("registered");
    expect(row(l, "web-app", "ADDED")).toMatchObject({ createdAt: "2026-03-02T00:00:00.000Z", changedAt: "2026-03-02T00:00:00.000Z", firstObservedAt: "2026-03-02T00:00:00.000Z", index: "current" });
    expect(row(l, "web-app", "LEGACY")).toMatchObject({ createdAt: null, changedAt: null, firstObservedAt: "2026-03-02T00:00:00.000Z", index: "current" });
    // Bundle dates are the provider's and describe the bundle, not a key.
    expect(l.bundles[0]!.lastChangedAt).not.toBe(row(l, "web-app", "LEGACY").changedAt);

    vi.setSystemTime(new Date("2026-03-04T00:00:00Z"));
    expect((await set(x, "web-app", "LEGACY", "legacy-changed")).body).toMatchObject({ state: "committed", changed: true });
    vi.setSystemTime(new Date("2026-03-05T00:00:00Z"));
    // The same bytes again: accepted, but not a change.
    expect((await set(x, "web-app", "LEGACY", "legacy-changed")).body).toMatchObject({ state: "committed", changed: false });
    l = await list(x);
    expect(row(l, "web-app", "LEGACY")).toMatchObject({ createdAt: null, changedAt: "2026-03-04T00:00:00.000Z", firstObservedAt: "2026-03-02T00:00:00.000Z" });

    const before = [w.s3.puts().length, w.asm.writes().length, w.s3.dump()];
    for (let i = 0; i < 3; i++) await list(w.operator(), i === 0 ? {} : { key: "LEGACY" });
    expect([w.s3.puts().length, w.asm.writes().length, w.s3.dump()]).toEqual(before);
  });

  it("selects every row, every bundle's matches for a bare key, one qualified row, and nothing for a missing match", async () => {
    const w = world();
    const x = w.operator();
    await set(x, "web-app", "SHARED", "one");
    await set(x, "web-app", "ONLY_WEB", "two");
    await set(x, "api", "SHARED", "three");
    const pairs = (l: WorkloadSecretListResponse) => l.rows.map((r) => `${r.recipe}/${r.key}`).sort();
    expect(pairs(await list(x))).toEqual(["api/SHARED", "web-app/ONLY_WEB", "web-app/SHARED"]);
    expect(pairs(await list(x, { key: "SHARED" }))).toEqual(["api/SHARED", "web-app/SHARED"]);
    expect(pairs(await list(x, { recipe: "api", key: "SHARED" }))).toEqual(["api/SHARED"]);
    expect(pairs(await list(x, { recipe: "web-app" }))).toEqual(["web-app/ONLY_WEB", "web-app/SHARED"]);
    expect((await list(x, { key: "MISSING" })).rows).toEqual([]);
    expect((await list(x, { recipe: "api", key: "ONLY_WEB" })).rows).toEqual([]);
    const absent = await list(x, { recipe: "never-made" });
    expect([absent.rows, absent.bundles]).toEqual([[], [expect.objectContaining({ recipe: "never-made", registered: false, state: "absent" })]]);
  });

  it("validates the bounded body and the fixed recipe and key grammar before any provider or bucket access", async () => {
    const w = world();
    const x = w.operator();
    const op = randomUUID();
    const good = { recipe: "web-app", key: "A", operationId: op, value: "v" };
    const badLists = [{ secretId: `${PREFIX}web-app` }, { prefix: "team/" }, { recipe: "web-app", region: "us-west-2" }, { recipe: "web-app", accountId: "000000000000" }, { recipe: "web-app", arn: "arn:aws:secretsmanager:us-east-1:000000000000:secret:x" },
      { recipe: "../web-app" }, { recipe: "web-app/x" }, { recipe: `${PREFIX}web-app` }, { recipe: "arn:aws:secretsmanager:us-east-1:000000000000:secret:x" }, { key: "lower" }, { key: "A".repeat(129) }, { key: 1 }];
    for (const body of badLists) expect((await call(x, BROKER_ROUTES.workloadSecretsList, body)).status, JSON.stringify(body)).toBe(400);
    const badSets = [{ ...good, operationId: undefined }, { ...good, operationId: "not-a-uuid" }, { ...good, operationId: op.toUpperCase() }, { ...good, value: 1 }, { ...good, value: undefined }, { ...good, value: "x".repeat(32_769) },
      { ...good, secretId: `${PREFIX}web-app` }, { ...good, prefix: "team/" }, { ...good, recipe: "../x" }, { ...good, key: "a-b" }, { ...good, valueBase64: "dg==" }];
    for (const body of badSets) expect((await call(x, BROKER_ROUTES.workloadSecretsSet, body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect((await call(x, BROKER_ROUTES.workloadSecretsSet, "x".repeat(300_000))).status).toBe(400);
    expect((await call(x, BROKER_ROUTES.workloadSecretsList, good, { iam: false })).status).toBe(403);
    expect((await call(x, BROKER_ROUTES.workloadSecretsSet, good, { iam: false })).status).toBe(403);
    expect((await call(x, BROKER_ROUTES.workloadSecretsList, {}, { method: "GET" })).status).toBe(405);
    expect([w.asm.bundleCalls(), w.asm.calls.map((c) => c.input.SecretId), w.s3.ops]).toEqual([[], [], []]);
    // The devbox URL never serves them.
    const dev = w.devbox();
    expect((await call(dev, BROKER_ROUTES.workloadSecretsList, {}, { token: signSessionToken(claims(), KEY) })).status).toBe(404);
    expect((await call(dev, BROKER_ROUTES.workloadSecretsSet, good, { token: signSessionToken(claims(), KEY) })).status).toBe(404);
  });
});

function claims(over: Partial<SessionClaims> = {}): SessionClaims {
  const now = Math.floor(Date.now() / 1000);
  return { sub: "box1", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: ["DATABASE_URL"], restore: ["box1"], scope: "full", iat: now, exp: now + 3600, ...over };
}

describe("one-way key updates (AE4)", () => {
  it("a stale writer conflicts instead of losing a concurrent update; unrelated keys keep their exact bytes", async () => {
    const w = world();
    const original = '{\n  "KEEP": "caf\\u00e9",\n  "N": 1.50,\n  "A": "a0"\n}\n';
    w.asm.seed(PREFIX + "web-app", undefined, original);
    const x = w.operator();
    const y = w.operator();
    const opB = randomUUID();
    let raced = false;
    w.asm.before = async (op, input) => {
      if (op === "PutSecretValue" && input.ClientRequestToken === opB && !raced) {
        raced = true;
        expect((await set(x, "web-app", "A", "a1")).status).toBe(200);
      }
    };
    const b = await set(y, "web-app", "B", "b1", opB);
    // The accepted concurrent value survives: this is what a missing compare loses.
    expect(w.asm.current(PREFIX + "web-app")).toBe('{\n  "KEEP": "caf\\u00e9",\n  "N": 1.50,\n  "A": "a1"\n}\n');
    expect([b.status, b.body.error?.code]).toEqual([409, "workload_secret_conflict"]);
    // A replay of the stale operation keeps its observed base: still a conflict, never a rebase.
    expect((await set(y, "web-app", "B", "b1", opB)).status).toBe(409);
    expect(w.asm.current(PREFIX + "web-app")).toBe('{\n  "KEEP": "caf\\u00e9",\n  "N": 1.50,\n  "A": "a1"\n}\n');
    // Retrying is the client's explicit choice: a new operation against the new base.
    expect((await set(y, "web-app", "B", "b1")).status).toBe(200);
    expect(w.asm.current(PREFIX + "web-app")).toBe('{\n  "KEEP": "caf\\u00e9",\n  "N": 1.50,\n  "A": "a1",\n  "B": "b1"\n}\n');
    // Staging never touched AWSCURRENT; one fixed candidate label, not one label per operation.
    const stages = w.asm.calls.filter((c) => c.op === "PutSecretValue").map((c) => c.input.VersionStages);
    expect(new Set(stages.map((s) => JSON.stringify(s)))).toEqual(new Set([JSON.stringify(["PYLOT_CANDIDATE"])]));
  });

  it("a writer that loses the race after its check is refused by the provider's compare: nothing overwritten, no new-operation retry", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { KEEP: "k", A: "a0" });
    const x = w.operator();
    const y = w.operator();
    const opB = randomUUID();
    let staged = false;
    let raced = false;
    // The concurrent writer lands right after this writer's last check of the base, before its promotion.
    w.asm.after = async (op, input) => {
      if (op === "PutSecretValue" && input.ClientRequestToken === opB) staged = true;
      else if (op === "DescribeSecret" && staged && !raced) {
        raced = true;
        expect((await set(x, "web-app", "A", "a1")).status).toBe(200);
      }
    };
    const b = await set(y, "web-app", "B", "b1", opB);
    const base = w.asm.calls.find((c) => c.op === "UpdateSecretVersionStage" && c.input.MoveToVersionId === opB)!.input.RemoveFromVersionId;
    expect(w.asm.secrets.get(PREFIX + "web-app")!.versions.get(base)!.text).toBe(JSON.stringify({ KEEP: "k", A: "a0" }));
    // The accepted concurrent value survives: only the provider's compare stops this one.
    expect(bundleOf(w, "web-app")).toEqual({ KEEP: "k", A: "a1" });
    // A promotion was sent, so its refusal is not provable: unconfirmed, never a silent retry under a new id.
    expect([b.status, b.body.state]).toEqual([202, "unconfirmed"]);
    expect(w.asm.calls.filter((c) => c.op === "PutSecretValue").map((c) => c.input.ClientRequestToken).filter((t) => t !== opB)).toHaveLength(1);
    expect((await set(y, "web-app", "B", "b1", opB)).body.state).toBe("unconfirmed");
    expect(bundleOf(w, "web-app")).toEqual({ KEEP: "k", A: "a1" });
  });

  it("a create race conflicts and never overwrites the bundle another writer created", async () => {
    const w = world();
    const x = w.operator();
    const y = w.operator();
    const opB = randomUUID();
    let raced = false;
    w.asm.before = async (op, input) => {
      if (op === "CreateSecret" && input.ClientRequestToken === opB && !raced) {
        raced = true;
        expect((await set(x, "new-app", "A", "from-x")).status).toBe(200);
      }
    };
    const b = await set(y, "new-app", "B", "from-y", opB);
    expect(bundleOf(w, "new-app")).toEqual({ A: "from-x" });
    expect([b.status, b.body.error?.code]).toEqual([409, "workload_secret_conflict"]);
    expect(w.asm.calls.filter((c) => c.op === "CreateSecret" && c.input.ClientRequestToken === opB).map((c) => c.input.Name)).toEqual([`${PREFIX}new-app`]);
  });

  it("refuses an ambiguous bundle (duplicate key) and a reused operation id, writing nothing", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", undefined, '{"A":"one","A":"two"}');
    const x = w.operator();
    expect((await set(x, "web-app", "A", "three")).status).toBe(409);
    expect(w.asm.writes()).toEqual([]);
    const op = randomUUID();
    expect((await set(x, "api", "A", "one", op)).status).toBe(200);
    expect((await set(x, "api", "A", "different", op)).body.error.code).toBe("operation_id_reused");
    expect((await set(x, "api", "B", "one", op)).body.error.code).toBe("operation_id_reused");
    expect(bundleOf(w, "api")).toEqual({ A: "one" });
  });
});

describe("reconciliation by operation and version", () => {
  it("a lost acknowledgement reconciles to the same accepted operation and version", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    let dropped = false;
    w.asm.after = (o) => {
      if (o === "UpdateSecretVersionStage" && !dropped) {
        dropped = true;
        throw awsError("TimeoutError", 504);
      }
    };
    const first = await set(x, "web-app", "A", "a1", op);
    expect([first.status, first.body]).toEqual([200, expect.objectContaining({ state: "committed", operationId: op, versionId: op, changed: true })]);
    const writes = w.asm.writes().length;
    const catalog = w.s3.dump();
    // The client lost the response and replays from another container.
    const replay = await set(w.operator(), "web-app", "A", "a1", op);
    expect(replay.body).toEqual(first.body);
    expect([w.asm.writes().length, w.s3.dump()]).toEqual([writes, catalog]);
  });

  it("provider success with an index failure is pending, visible as such, and repaired by the same operation", async () => {
    const w = world();
    const x = w.operator();
    expect((await set(x, "web-app", "A", "a0")).status).toBe(200);
    const op = randomUUID();
    const value = `${SENTINEL}-indexed`;
    let promoted = false;
    let healed = false;
    w.asm.after = (o) => void (o === "UpdateSecretVersionStage" && (promoted = true));
    w.s3.failPut = (key) => promoted && !healed && key.endsWith("catalog.json");
    const first = await set(x, "web-app", "A", value, op);
    expect([first.status, first.body]).toEqual([202, expect.objectContaining({ state: "index_pending", operationId: op, versionId: op })]);
    expect(bundleOf(w, "web-app").A).toBe(value);
    // Another container lists the provider's committed value, flagged as not yet indexed.
    let l = await list(w.operator(), { recipe: "web-app" });
    expect(row(l, "web-app", "A")).toMatchObject({ versionId: op, fingerprint: { digest: digest(value) }, index: "stale" });
    expect(l.bundles[0]!.pendingOperations).toEqual([expect.objectContaining({ operationId: op, key: "A" })]);
    healed = true;
    const again = await set(w.operator(), "web-app", "A", value, op);
    expect([again.status, again.body]).toEqual([200, expect.objectContaining({ state: "committed", versionId: op, changed: true })]);
    l = await list(x);
    expect(row(l, "web-app", "A")).toMatchObject({ index: "current", changedAt: expect.any(String) });
    expect(l.bundles[0]!.pendingOperations).toEqual([]);
    expect(w.s3.dump()).not.toContain(SENTINEL);
  });

  it("registers a new bundle as pending before creating it, so a create never leaves an unknown bundle", async () => {
    const w = world();
    const x = w.operator();
    w.s3.failPut = (key) => key.endsWith("catalog.json");
    const op = randomUUID();
    const refused = await set(x, "new-app", "A", "a1", op);
    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(w.asm.secrets.has(PREFIX + "new-app")).toBe(false);
    let created = false;
    w.asm.after = (o) => void (o === "CreateSecret" && (created = true));
    w.s3.failPut = (key) => created && key.endsWith("catalog.json");
    // The replay that makes the first provider write registers first too, and so does a fresh create.
    expect((await set(x, "new-app", "A", "a1", op)).body).toMatchObject({ state: "index_pending", created: true });
    created = false;
    const fresh = randomUUID();
    expect((await set(x, "other-app", "B", "b1", fresh)).body).toMatchObject({ state: "index_pending", created: true });
    const l = await list(w.operator());
    expect(l.bundles).toEqual([
      expect.objectContaining({ recipe: "new-app", registered: true, state: "present", pendingOperations: [expect.objectContaining({ operationId: op })] }),
      expect.objectContaining({ recipe: "other-app", registered: true, state: "present", pendingOperations: [expect.objectContaining({ operationId: fresh })] }),
    ]);
    expect(l.rows.map((r) => `${r.recipe}/${r.key}`)).toEqual(["new-app/A", "other-app/B"]);
  });

  it("a replay keeps its observed base: re-promotes only while the base is current, never over a later commit", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    let fail = true;
    w.asm.before = (o, input) => {
      if (o === "UpdateSecretVersionStage" && fail && input.MoveToVersionId !== later) throw awsError("ServiceUnavailableException", 503);
    };
    let later = "";
    const opA = randomUUID();
    expect((await set(x, "web-app", "A", "a1", opA)).body).toMatchObject({ state: "unconfirmed", operationId: opA });
    expect(bundleOf(w, "web-app")).toEqual({ A: "a0" });
    // Unchanged base: the same operation finishes.
    fail = false;
    expect((await set(x, "web-app", "A", "a1", opA)).body).toMatchObject({ state: "committed", versionId: opA });

    const opC = randomUUID();
    fail = true;
    expect((await set(x, "web-app", "C", "c1", opC)).body).toMatchObject({ state: "unconfirmed" });
    later = randomUUID();
    expect((await set(x, "web-app", "B", "b1", later)).body).toMatchObject({ state: "committed" });
    fail = false;
    const replay = await set(x, "web-app", "C", "c1", opC);
    expect([replay.status, replay.body.state]).toEqual([202, "unconfirmed"]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "a1", B: "b1" });
    expect(w.asm.holder(PREFIX + "web-app")).toBe(later);
  });

  it("a committed operation superseded before its index caught up reports superseded, from provider state", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    let promoted = false;
    w.asm.after = (o) => void (o === "UpdateSecretVersionStage" && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", op)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    expect((await set(x, "web-app", "B", "b1")).body.state).toBe("committed");
    const replay = await set(x, "web-app", "A", "a1", op);
    expect([replay.status, replay.body]).toEqual([200, expect.objectContaining({ state: "superseded", versionId: op })]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "a1", B: "b1" });
    expect((await list(x)).bundles[0]!.pendingOperations).toEqual([]);
  });
});

describe("refusal only when provable", () => {
  /** The version exists and is readable by id, with no staging label left: superseded twice. */
  const unlabelled = (w: ReturnType<typeof world>, recipe: string, versionId: string) => w.asm.secrets.get(PREFIX + recipe)!.versions.get(versionId)?.stages.size;

  it("a promotion that committed, was superseded twice, then answers invalid from an SDK retry is unconfirmed, never a conflict", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    let fired = false;
    w.asm.after = async (o, input) => {
      if (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op && !fired) {
        fired = true;
        // Applied; two later writers build on it before the retried request's answer arrives.
        expect((await set(x, "web-app", "B", "b1")).body.state).toBe("committed");
        expect((await set(x, "web-app", "C", "c1")).body.state).toBe("committed");
        throw awsError("InvalidParameterException");
      }
    };
    const r = await set(x, "web-app", "A", "a1", op);
    // The value was committed: the later writes carry it.
    expect(bundleOf(w, "web-app")).toEqual({ A: "a1", B: "b1", C: "c1" });
    expect(unlabelled(w, "web-app", op)).toBe(0);
    // Never a conflict. The later commits built on it, and their marks prove it committed and was replaced.
    expect([r.status, r.body.state, r.body.error]).toEqual([200, "superseded", undefined]);
    // A replay returns the settled outcome, never rebased or re-promoted.
    const writes = w.asm.writes().length;
    const again = await set(w.operator(), "web-app", "A", "a1", op);
    expect([again.status, again.body.state]).toEqual([200, "committed"]);
    expect([w.asm.writes().length, bundleOf(w, "web-app")]).toEqual([writes, { A: "a1", B: "b1", C: "c1" }]);
  });

  it("a create that succeeded, was superseded twice, then answers exists from an SDK retry is unconfirmed, never a conflict", async () => {
    const w = world(FP_KEY, { retryingWrites: true });
    const x = w.operator();
    const op = randomUUID();
    let fired = false;
    w.asm.after = async (o, input) => {
      if (o === "CreateSecret" && input.ClientRequestToken === op && !fired) {
        fired = true;
        expect((await set(x, "new-app", "B", "b1")).body.state).toBe("committed");
        expect((await set(x, "new-app", "C", "c1")).body.state).toBe("committed");
        throw awsError("ResourceExistsException");
      }
    };
    const r = await set(x, "new-app", "A", "a1", op);
    expect(bundleOf(w, "new-app")).toEqual({ A: "a1", B: "b1", C: "c1" });
    expect(unlabelled(w, "new-app", op)).toBe(0);
    expect([r.status, r.body.state]).toEqual([200, "superseded"]);
  });

  it("a replay of the same operation from another container that promoted but could not index keeps the original from claiming a refusal", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const one = w.operator();
    const two = w.operator();
    const op = randomUUID();
    let raced = false;
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op && (promoted = true));
    w.asm.before = async (o, input) => {
      if (o === "PutSecretValue" && input.ClientRequestToken === op && !raced) {
        raced = true;
        // The client timed out and replays elsewhere: that container commits the value but cannot index it.
        w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
        expect((await set(two, "web-app", "A", "a1", op)).body.state).toBe("index_pending");
        w.s3.failPut = undefined;
        expect((await set(two, "web-app", "B", "b1")).body.state).toBe("committed");
        expect((await set(two, "web-app", "C", "c1")).body.state).toBe("committed");
      }
    };
    const r = await set(one, "web-app", "A", "a1", op);
    expect(bundleOf(w, "web-app")).toEqual({ A: "a1", B: "b1", C: "c1" });
    expect([r.status, r.body.state]).toEqual([202, "unconfirmed"]);
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${op}.json`)!.body).state).not.toBe("rejected");
  });
});

describe("recipe and key names are own properties", () => {
  it("a recipe named constructor registers, replays, lists and serializes like any other", async () => {
    const w = world();
    w.asm.seed(PREFIX + "constructor", { A: "a0" });
    const x = w.operator();
    // Not registered yet: nothing inherited from the catalog object.
    const before = await list(x, { recipe: "constructor" });
    expect(before.bundles).toEqual([expect.objectContaining({ recipe: "constructor", registered: false, state: "present", pendingOperations: [] })]);
    expect(row(before, "constructor", "A")).toMatchObject({ index: "unindexed", firstObservedAt: null });
    const op = randomUUID();
    expect((await set(x, "constructor", "A", "a1", op)).body).toMatchObject({ state: "committed", recipe: "constructor", secretId: `${PREFIX}constructor` });
    expect((await set(w.operator(), "constructor", "A", "a1", op)).body.state).toBe("committed");
    expect((await set(x, "constructor", "B", "b1")).body.state).toBe("committed");
    const l = await list(w.operator());
    expect(l.bundles).toEqual([expect.objectContaining({ recipe: "constructor", registered: true, state: "present", pendingOperations: [] })]);
    expect(row(l, "constructor", "A")).toMatchObject({ index: "current", createdAt: null, changedAt: expect.any(String) });
    expect(row(l, "constructor", "B")).toMatchObject({ index: "current", createdAt: expect.any(String) });
    expect((await list(x, { recipe: "constructor" })).rows.map((r) => r.key)).toEqual(["A", "B"]);
    const catalog = JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body);
    expect(Object.keys(catalog.bundles)).toEqual(["constructor"]);
    expect(Object.keys(catalog.bundles.constructor.keys)).toEqual(["A", "B"]);
  });

  it("stored keys that are not env names are counted, never listed: key text can carry a value", async () => {
    const w = world();
    const long = "K".repeat(129);
    const text = `{"constructor":"c","toString":"t","__proto__":"p","password=${SENTINEL}":"x","${long}":"y","N":1,"A":"a0"}`;
    w.asm.seed(PREFIX + "web-app", undefined, text);
    w.asm.seed(PREFIX + "dup-app", undefined, '{"D":"one","E":"e","D":"two"}');
    const x = w.operator();
    expect((await set(x, "web-app", "A", "a1")).body.state).toBe("committed");
    // Every other byte of the bundle is kept.
    expect(w.asm.current(PREFIX + "web-app")).toBe(text.replace('"A":"a0"', '"A":"a1"'));
    const l = await list(w.operator());
    expect(l.rows.filter((r) => r.recipe === "web-app").map((r) => r.key)).toEqual(["A"]);
    expect(l.bundles.find((b) => b.recipe === "web-app")!.unlisted).toEqual({ invalidKeys: 5, nonStringValues: 1, duplicateKeys: 0 });
    expect(row(l, "web-app", "A").index).toBe("current");
    // Catalogued only as eligible keys.
    expect(Object.keys(JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body).bundles["web-app"].keys)).toEqual(["A"]);
    // Duplicates are flagged; the valid keys still list (with the value delivery uses).
    const dup = await list(x, { recipe: "dup-app" });
    expect(dup.rows.map((r) => [r.key, r.fingerprint!.digest])).toEqual([["D", digest("two")], ["E", digest("e")]]);
    expect(dup.bundles[0]!.unlisted).toEqual({ invalidKeys: 0, nonStringValues: 0, duplicateKeys: 1 });
    expect((await list(x, { recipe: "api" })).bundles[0]).not.toHaveProperty("unlisted");
    for (const out of [...responses, ...logs, w.s3.dump()]) {
      expect(out).not.toContain(SENTINEL);
      expect(out).not.toContain("password=");
      expect(out).not.toContain(long);
    }
  });
});

describe("operation records are ancestors only in their own recipe, for their own candidate", () => {
  const catalogOf = (w: ReturnType<typeof world>) => JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body);
  const recordOf = (w: ReturnType<typeof world>, id: string) => JSON.parse(w.s3.objects.get(`workload-secrets/operations/${id}.json`)!.body);
  /** A version written outside the broker, with a chosen id (version ids are per bundle). */
  const imported = (w: ReturnType<typeof world>, recipe: string, text: string, id: string) =>
    w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: PREFIX + recipe, ClientRequestToken: id, SecretString: text } });
  async function pendingIn(w: ReturnType<typeof world>, x: Broker, recipe: string, key: string, value: string) {
    const op = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op && (promoted = true));
    w.s3.failPut = (k) => promoted && k.endsWith("catalog.json");
    expect((await set(x, recipe, key, value, op)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    return op;
  }

  it("another recipe's operation built on a same-id imported version never marks this recipe's operation", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    w.asm.seed(PREFIX + "api", { A: "a0" });
    const x = w.operator();
    const P = await pendingIn(w, x, "web-app", "A", "a1");
    // The api bundle holds an imported version with the same id, and the same bytes.
    await imported(w, "api", w.asm.current(PREFIX + "web-app")!, P);
    const opC = randomUUID();
    expect((await set(x, "api", "B", "b1", opC)).body.state).toBe("committed");
    expect(recordOf(w, P).supersededBy).toBeUndefined();
    // P is still current in its own recipe: it settles and indexes normally.
    const replay = await set(w.operator(), "web-app", "A", "a1", P);
    expect([replay.status, replay.body.state]).toEqual([200, "committed"]);
    expect(catalogOf(w).bundles["web-app"].versionId).toBe(P);
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "A")).toMatchObject({ index: "current", versionId: P });
  });

  it("another recipe's record never links this recipe's ancestry to its newer index", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "api", { A: "a0" });
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const catalog = () => JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body);
    const P = randomUUID();
    // api: Q is built on an imported version that happens to have id P; Q's index fails.
    await imported(w, "api", '{"A":"imported"}', P);
    const Q = await pendingIn(w, x, "api", "Q", "q1");
    // Then, behind a gap written outside the broker, R commits and indexes in api.
    await imported(w, "api", '{"A":"out"}', randomUUID());
    const R = randomUUID();
    expect((await set(x, "api", "R", "r1", R)).body.state).toBe("committed");
    const indexed = catalog().bundles["api"];
    expect(indexed.versionId).toBe(R);
    // web-app: an imported version has id R, and a web-app operation with id P is built on it.
    await imported(w, "web-app", '{"A":"web"}', R);
    expect((await set(x, "web-app", "W", "w1", P)).body.state).toBe("committed");
    expect(recordOf(w, P)).toMatchObject({ recipe: "web-app", baseVersionId: R });
    // A stale-read replay of api's Q must not prove R older through web-app's records (Q -> P -> R).
    w.asm.staleDescribe = { versions: { [Q]: ["AWSCURRENT"] }, left: 20 };
    const replay = await set(w.operator(), "api", "Q", "q1", Q);
    w.asm.staleDescribe = undefined;
    expect([catalog().bundles["api"].versionId, catalog().bundles["api"].keys]).toEqual([R, indexed.keys]);
    expect(replay.body.state).toBe("index_pending");
  });

  it("a pending record whose id now names a foreign version in its own recipe is never marked as an accepted ancestor", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const X = randomUUID();
    // X's write never lands and nothing can be read back afterwards, so it stays pending.
    let fail = false;
    w.asm.before = (o, input) => {
      if (o === "PutSecretValue" && input.ClientRequestToken === X) fail = true;
      if (fail && ((o === "PutSecretValue" && input.ClientRequestToken === X) || (o === "GetSecretValue" && input.VersionId === X) || (o === "DescribeSecret" && input.SecretId === `${PREFIX}web-app`))) throw awsError("ServiceUnavailableException", 503);
    };
    expect((await set(x, "web-app", "A", "x1", X)).body.state).toBe("unconfirmed");
    fail = false;
    w.asm.before = undefined;
    expect(recordOf(w, X).state).toBe("pending");
    // Outside the broker, a different text takes id X and becomes current; C is built on it.
    await imported(w, "web-app", '{"A":"foreign"}', X);
    const opC = randomUUID();
    expect((await set(x, "web-app", "C", "c1", opC)).body.state).toBe("committed");
    expect(recordOf(w, X).supersededBy).toBeUndefined();
    expect((await set(x, "web-app", "A", "x1", X)).body.error?.code).toBe("operation_id_reused");
  });
});

describe("per-key dates come from the accepted version", () => {
  const catalogOfFile = (w: ReturnType<typeof world>) => JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body);
  const versionCreated = (w: ReturnType<typeof world>, recipe: string, id: string) => new Date(w.asm.secrets.get(PREFIX + recipe)!.versions.get(id)!.created).toISOString();
  /** One set whose provider write succeeds but whose index write fails. */
  async function unindexed(w: ReturnType<typeof world>, x: Broker, key: string, value: string) {
    const op = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op && (promoted = true));
    w.s3.failPut = (k) => promoted && k.endsWith("catalog.json");
    expect((await set(x, "web-app", key, value, op)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    return op;
  }

  it("a key added or changed and indexed a day later is dated by its accepted version's provider creation time, not the reconciliation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-05-01T10:00:00Z"));
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opAdd = await unindexed(w, x, "NEWKEY", "n1");
    const added = versionCreated(w, "web-app", opAdd);
    expect(added.startsWith("2026-05-01")).toBe(true);
    vi.setSystemTime(new Date("2026-05-02T09:00:00Z"));
    expect((await set(x, "web-app", "NEWKEY", "n1", opAdd)).body.state).toBe("committed");
    let l = await list(x, { recipe: "web-app" });
    expect(row(l, "web-app", "NEWKEY")).toMatchObject({ createdAt: added, changedAt: added, firstObservedAt: "2026-05-02T09:00:00.000Z", index: "current" });
    // A legacy key's change, also indexed late: changed at its version's creation, created still unknown.
    vi.setSystemTime(new Date("2026-05-03T10:00:00Z"));
    const opChange = await unindexed(w, x, "A", "a1");
    const changed = versionCreated(w, "web-app", opChange);
    vi.setSystemTime(new Date("2026-05-04T09:00:00Z"));
    expect((await set(x, "web-app", "A", "a1", opChange)).body.state).toBe("committed");
    l = await list(x, { recipe: "web-app" });
    expect(row(l, "web-app", "A")).toMatchObject({ createdAt: null, changedAt: changed, firstObservedAt: "2026-05-02T09:00:00.000Z" });
    // The unselected key keeps its own dates.
    expect(row(l, "web-app", "NEWKEY")).toMatchObject({ createdAt: added, changedAt: added });
  });

  it("a no-op set keeps the key's change date only when the catalog provably held the same value", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T10:00:00Z"));
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0", K: "k0" });
    const x = w.operator();
    const opX = randomUUID();
    expect((await set(x, "web-app", "A", "x-value", opX)).body).toMatchObject({ state: "committed", changed: true });
    const before = row(await list(x, { recipe: "web-app" }), "web-app", "A");
    const otherBefore = row(await list(x, { recipe: "web-app" }), "web-app", "K");
    expect(before.changedAt).toBe(versionCreated(w, "web-app", opX));
    // Ordinary no-op: the catalog held exactly this value, so its change date stands.
    vi.setSystemTime(new Date("2026-06-02T10:00:00Z"));
    expect((await set(x, "web-app", "A", "x-value")).body).toMatchObject({ state: "committed", changed: false });
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "A")).toMatchObject({ changedAt: before.changedAt, createdAt: before.createdAt });
    // Outside the broker, A becomes y-value; the next set writes the same y-value (a no-op against its base).
    vi.setSystemTime(new Date("2026-06-03T10:00:00Z"));
    await w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: `${PREFIX}web-app`, ClientRequestToken: randomUUID(), SecretString: '{"A":"y-value","K":"k0"}' } });
    vi.setSystemTime(new Date("2026-06-04T10:00:00Z"));
    expect((await set(x, "web-app", "A", "y-value")).body).toMatchObject({ state: "committed", changed: false });
    const l = await list(x, { recipe: "web-app" });
    // x-value's date is not y-value's: when y-value arrived is unknown.
    expect(row(l, "web-app", "A")).toMatchObject({ index: "current", fingerprint: { digest: digest("y-value") }, changedAt: null, createdAt: before.createdAt, firstObservedAt: before.firstObservedAt });
    expect(row(l, "web-app", "K")).toMatchObject({ createdAt: otherBefore.createdAt, changedAt: otherBefore.changedAt, firstObservedAt: otherBefore.firstObservedAt });
  });

  it("after the fingerprint key changes, a no-op set cannot prove the old catalog value: its change date is unknown", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    expect((await set(w.operator(), "web-app", "A", "x-value")).body.state).toBe("committed");
    expect(row(await list(w.operator(), { recipe: "web-app" }), "web-app", "A").changedAt).toEqual(expect.any(String));
    // A new key is a new comparison domain (a fresh container reads it).
    w.asm.secrets.delete(FP_NAME);
    w.asm.seed(FP_NAME, { key: "rotated-synthetic-fingerprint-key".padEnd(48, "r") });
    const y = w.operator();
    expect((await set(y, "web-app", "A", "x-value")).body).toMatchObject({ state: "committed", changed: false });
    expect(row(await list(y, { recipe: "web-app" }), "web-app", "A")).toMatchObject({ index: "current", changedAt: null });
  });

  it("an accepted promotion whose version is not yet readable by id stays index_pending until it is, then indexes with its date", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    let promoted = false;
    let lagged = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op && (promoted = true));
    w.asm.before = (o, input) => {
      if (promoted && !lagged && o === "GetSecretValue" && input.VersionId === op) {
        lagged = true;
        throw awsError("ResourceNotFoundException");
      }
    };
    const first = await set(x, "web-app", "NEWKEY", "n1", op);
    expect(lagged).toBe(true);
    expect([first.status, first.body.state]).toEqual([202, "index_pending"]);
    const c = catalogOfFile(w).bundles["web-app"];
    expect([c.versionId === op, c.pending.map((p: { operationId: string }) => p.operationId)]).toEqual([false, [op]]);
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${op}.json`)!.body).state).toBe("pending");
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "NEWKEY").index).not.toBe("current");
    // Visible now: the same operation settles and indexes, dated by its version.
    w.asm.before = undefined;
    const replay = await set(w.operator(), "web-app", "NEWKEY", "n1", op);
    expect([replay.status, replay.body.state]).toEqual([200, "committed"]);
    expect(catalogOfFile(w).bundles["web-app"]).toMatchObject({ versionId: op, pending: [] });
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "NEWKEY")).toMatchObject({ index: "current", createdAt: versionCreated(w, "web-app", op) });
  });

  it("a by-id read that does not show the exact candidate never settles or indexes the operation", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    w.asm.after = (o, input) => {
      if (o === "UpdateSecretVersionStage" && input.MoveToVersionId === op) w.asm.readOverride = { versionId: op, text: '{"A":"a0","NEWKEY":"not-the-candidate"}', left: 1 };
    };
    const first = await set(x, "web-app", "NEWKEY", "n1", op);
    expect([first.status, first.body.state]).toEqual([202, "index_pending"]);
    expect(catalogOfFile(w).bundles["web-app"].pending.map((p: { operationId: string }) => p.operationId)).toEqual([op]);
    expect(catalogOfFile(w).bundles["web-app"].keys.NEWKEY).toBeUndefined();
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${op}.json`)!.body).state).toBe("pending");
    w.asm.after = undefined;
    expect((await set(w.operator(), "web-app", "NEWKEY", "n1", op)).body.state).toBe("committed");
    expect(catalogOfFile(w).bundles["web-app"].keys.NEWKEY.fingerprint.digest).toBe(digest("n1"));
  });

  it("without a provider creation date the accepted key's dates stay unknown, never the broker's clock", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    w.asm.omitCreatedDate = true;
    const x = w.operator();
    expect((await set(x, "web-app", "NEWKEY", "n1")).body.state).toBe("committed");
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "NEWKEY")).toMatchObject({ createdAt: null, changedAt: null, firstObservedAt: expect.any(String), index: "current" });
  });
});

describe("single-attempt refusals", () => {
  it("a create refusal the SDK reports after more than one attempt is not a conflict, whatever the client was configured as", async () => {
    const w = world();
    const x = w.operator();
    const y = w.operator();
    const opB = randomUUID();
    let raced = false;
    w.asm.before = async (o, input) => {
      if (o === "CreateSecret" && input.ClientRequestToken === opB && !raced) {
        raced = true;
        expect((await set(x, "new-app", "A", "from-x")).status).toBe(200);
        throw Object.assign(new Error("exists"), { name: "ResourceExistsException", $metadata: { httpStatusCode: 400, attempts: 2 } });
      }
    };
    const b = await set(y, "new-app", "B", "from-y", opB);
    expect(bundleOf(w, "new-app")).toEqual({ A: "from-x" });
    expect([b.status, b.body.state, b.body.error?.code]).toEqual([202, "unconfirmed", undefined]);
  });
});

describe("catalog provenance follows provider evidence", () => {
  const catalogOf = (w: ReturnType<typeof world>) => JSON.parse(w.s3.objects.get("workload-secrets/catalog.json")!.body);

  it("a delayed reconciliation of an older operation never regresses the catalog a later one indexed (equal provider timestamps)", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    expect((await set(x, "web-app", "A", "a-seed")).body.state).toBe("committed");
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    const opB = randomUUID();
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect(indexed.keys.NEWKEY.createdAt).toEqual(expect.any(String));
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    expect([replay.status, replay.body.state]).toEqual([200, "superseded"]);
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY, after.pending]).toEqual([opB, indexed.keys.NEWKEY, []]);
    const l = await list(x, { recipe: "web-app" });
    expect(row(l, "web-app", "NEWKEY")).toMatchObject({ index: "current", createdAt: indexed.keys.NEWKEY.createdAt });
  });

  it("a reconciliation whose provider reads still show its older version current never undoes a later commit's index", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    const opB = randomUUID();
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${opA}.json`)!.body).supersededBy).toBe(opB);
    // Every describe the replay makes is stale: opA still looks current.
    w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT", "PYLOT_CANDIDATE"] }, left: 10 };
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    w.asm.staleDescribe = undefined;
    expect(replay.body.state).toBe("superseded");
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY, after.pending]).toEqual([opB, indexed.keys.NEWKEY, []]);
  });

  it("three generations: a stale-read replay of the oldest never regresses the catalog the newest indexed", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    const opB = randomUUID();
    const opC = randomUUID();
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
    expect((await set(x, "web-app", "OTHER", "o1", opC)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect([indexed.versionId, indexed.keys.OTHER.createdAt]).toEqual([opC, expect.any(String)]);
    // Every describe the replay makes is stale: opA looks current, with nothing (no AWSPREVIOUS) proving otherwise.
    w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT"] }, left: 20 };
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    w.asm.staleDescribe = undefined;
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY, after.keys.OTHER]).toEqual([opC, indexed.keys.NEWKEY, indexed.keys.OTHER]);
    expect(replay.body.state).toBe("superseded");
  });

  it("three generations whose middle one also missed its index: a stale-read replay of either older one never regresses the newest", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const [opA, opB, opC] = [randomUUID(), randomUUID(), randomUUID()];
    let promoted = "";
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && (promoted = input.MoveToVersionId));
    // A and B both commit at the provider and record nothing more (catalog and A's record unwritable meanwhile).
    let writing = opA;
    w.s3.failPut = (key) => promoted === writing && (key.endsWith("catalog.json") || key.endsWith(`${opA}.json`));
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    writing = opB;
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    expect((await set(x, "web-app", "OTHER", "o1", opC)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect([indexed.versionId, indexed.keys.OTHER.createdAt]).toEqual([opC, expect.any(String)]);
    for (const [op, key, value] of [[opA, "A", "a1"], [opB, "NEWKEY", "n1"]] as const) {
      w.asm.staleDescribe = { versions: { [op]: ["AWSCURRENT"] }, left: 20 };
      const replay = await set(w.operator(), "web-app", key, value, op);
      w.asm.staleDescribe = undefined;
      // C marked both (A first) before it indexed, so the stale read proves nothing against them.
      expect(replay.body.state, key).toBe("superseded");
      expect(catalogOf(w).bundles["web-app"].versionId, key).toBe(opC);
      expect(catalogOf(w).bundles["web-app"].keys.OTHER, key).toEqual(indexed.keys.OTHER);
    }
    expect([opA, opB].map((op) => JSON.parse(w.s3.objects.get(`workload-secrets/operations/${op}.json`)!.body).supersededBy)).toEqual([opB, opC]);
    expect(catalogOf(w).bundles["web-app"].pending).toEqual([]);
  });

  it("a marker interrupted mid-walk leaves no older ancestor unmarked behind a marked newer one", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const [opA, opB, opC, opD] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    let promoted = "";
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && (promoted = input.MoveToVersionId));
    let writing = opA;
    w.s3.failPut = (key) => promoted === writing && (key.endsWith("catalog.json") || key.endsWith(`${opA}.json`));
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    writing = opB;
    expect((await set(x, "web-app", "B", "b1", opB)).body.state).toBe("index_pending");
    // C dies after its first mark: the second mark write fails.
    let marks = 0;
    w.s3.failPut = (key) => key.includes("/operations/") && key !== `workload-secrets/operations/${opC}.json` && promoted === opC && ++marks === 2;
    expect((await set(x, "web-app", "C", "c1", opC)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    expect((await set(x, "web-app", "D", "d1", opD)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect(indexed.versionId).toBe(opD);
    // Every older one is marked, whichever mark was lost; a stale-read replay of each regresses nothing.
    for (const [op, key, value] of [[opA, "A", "a1"], [opB, "B", "b1"], [opC, "C", "c1"]] as const) {
      w.asm.staleDescribe = { versions: { [op]: ["AWSCURRENT"] }, left: 20 };
      expect((await set(w.operator(), "web-app", key, value, op)).body.state, key).toBe("superseded");
      w.asm.staleDescribe = undefined;
      expect(catalogOf(w).bundles["web-app"].versionId, key).toBe(opD);
      expect(catalogOf(w).bundles["web-app"].keys.D, key).toEqual(indexed.keys.D);
    }
  });

  it("a later commit between the indexing operation's catalog and record reads, with a stale provider read, is never undone", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const [opA, opB] = [randomUUID(), randomUUID()];
    let armed = false;
    let raced = false;
    w.asm.after = (o, input) => void (o === "GetSecretValue" && input.VersionId === opA && w.asm.holder(PREFIX + "web-app") === opA && (armed = true));
    // The first catalog or own-record read of opA's index check: B commits right after it, then opA's describe is stale.
    w.s3.afterGet = async (key) => {
      if (!armed || raced || !(key.endsWith("catalog.json") || key.endsWith(`${opA}.json`))) return;
      raced = true;
      expect((await set(w.operator(), "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
      w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT"] }, left: 1 };
    };
    const a = await set(x, "web-app", "A", "a1", opA);
    w.asm.staleDescribe = undefined;
    expect(raced).toBe(true);
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY?.createdAt]).toEqual([opB, expect.any(String)]);
    expect(a.body.state).toBe("superseded");
  });

  it("unproven either way (replaced outside the broker, one stale read): stays index_pending and leaves the catalog alone", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    expect((await set(x, "web-app", "KEEP", "k1")).body.state).toBe("committed");
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    // Two writes outside the broker: no operation record marks opA, and it keeps no AWSPREVIOUS.
    for (const text of ['{"A":"out-1"}', '{"A":"out-2"}']) await w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: `${PREFIX}web-app`, ClientRequestToken: randomUUID(), SecretString: text } });
    const before = catalogOf(w);
    // The replay's first read is stale (opA current); the check inside the catalog write is not.
    w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT"] }, left: 1 };
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    expect([replay.status, replay.body.state]).toEqual([202, "index_pending"]);
    expect(catalogOf(w)).toEqual(before);
    expect(before.bundles["web-app"].pending.map((p: { operationId: string }) => p.operationId)).toEqual([opA]);
  });

  it("an older operation behind an out-of-band gap stays index_pending under stale reads, never overwriting the newer index", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    // X: a write outside the broker becomes current, so no operation record links B back to A.
    await w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: `${PREFIX}web-app`, ClientRequestToken: randomUUID(), SecretString: '{"A":"x1"}' } });
    const [opB, opC] = [randomUUID(), randomUUID()];
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
    expect((await set(x, "web-app", "OTHER", "o1", opC)).body.state).toBe("committed");
    const indexed = catalogOf(w).bundles["web-app"];
    expect([indexed.versionId, indexed.keys.OTHER?.createdAt]).toEqual([opC, expect.any(String)]);
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${opA}.json`)!.body).supersededBy).toBeUndefined();
    w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT"] }, left: 20 };
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    w.asm.staleDescribe = undefined;
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY, after.keys.OTHER]).toEqual([opC, indexed.keys.NEWKEY, indexed.keys.OTHER]);
    expect([replay.status, replay.body.state]).toEqual([202, "index_pending"]);
  });

  it("a reused version id's operation record never links an older operation's ancestry to a newer index", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const outsideWrite = (text: string, id: string = randomUUID()) => w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: `${PREFIX}web-app`, ClientRequestToken: id, SecretString: text } }).then(() => id);
    const Y = await outsideWrite('{"A":"y1"}');
    const opA = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opA && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "A", "a1", opA)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    await outsideWrite('{"A":"z1"}');
    const opB = randomUUID();
    expect((await set(x, "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
    // A caller reuses Y (opA's base) as an operation id: refused, but its record names opB as its base.
    expect((await set(x, "web-app", "A", "reuse", Y)).body.error?.code).toBe("operation_id_reused");
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${Y}.json`)!.body).baseVersionId).toBe(opB);
    const indexed = catalogOf(w).bundles["web-app"];
    w.asm.staleDescribe = { versions: { [opA]: ["AWSCURRENT"] }, left: 20 };
    const replay = await set(w.operator(), "web-app", "A", "a1", opA);
    w.asm.staleDescribe = undefined;
    expect([catalogOf(w).bundles["web-app"].versionId, catalogOf(w).bundles["web-app"].keys.NEWKEY]).toEqual([opB, indexed.keys.NEWKEY]);
    expect(replay.body.state).toBe("index_pending");
  });

  it("a child that observed the catalog before its parent indexed still indexes after it (proven ancestry)", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opP = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opP && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "P", "p1", opP)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    w.asm.after = undefined;
    const opQ = randomUUID();
    let ran = false;
    // Q has observed the catalog (P not indexed) and staged on P; P's replay indexes before Q promotes.
    w.asm.before = async (o, input) => {
      if (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opQ && !ran) {
        ran = true;
        expect((await set(w.operator(), "web-app", "P", "p1", opP)).body.state).toBe("committed");
        expect(catalogOf(w).bundles["web-app"].versionId).toBe(opP);
      }
    };
    const q = await set(x, "web-app", "Q", "q1", opQ);
    expect(ran).toBe(true);
    expect([q.status, q.body.state]).toEqual([200, "committed"]);
    expect(catalogOf(w).bundles["web-app"].versionId).toBe(opQ);
  });

  it("a broker write after an out-of-band edit still indexes on top of the known catalog", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opG = randomUUID();
    expect((await set(x, "web-app", "G", "g1", opG)).body.state).toBe("committed");
    await w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: `${PREFIX}web-app`, ClientRequestToken: randomUUID(), SecretString: '{"A":"edited","G":"g1"}' } });
    const opD = randomUUID();
    expect((await set(x, "web-app", "D", "d1", opD)).body.state).toBe("committed");
    const c = catalogOf(w).bundles["web-app"];
    expect([c.versionId, c.keys.D?.createdAt, c.keys.G?.createdAt, c.keys.A?.changedAt]).toEqual([opD, expect.any(String), expect.any(String), null]);
    // And the next one, built on that, too.
    expect((await set(x, "web-app", "E", "e1")).body.state).toBe("committed");
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "E").index).toBe("current");
  });

  it("a normal chain whose parent missed its index still indexes the child, and the parent then settles", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    expect((await set(x, "web-app", "A", "g1")).body.state).toBe("committed");
    const opP = randomUUID();
    let promoted = false;
    w.asm.after = (o, input) => void (o === "UpdateSecretVersionStage" && input.MoveToVersionId === opP && (promoted = true));
    w.s3.failPut = (key) => promoted && key.endsWith("catalog.json");
    expect((await set(x, "web-app", "P", "p1", opP)).body.state).toBe("index_pending");
    w.s3.failPut = undefined;
    const opQ = randomUUID();
    expect((await set(x, "web-app", "Q", "q1", opQ)).body.state).toBe("committed");
    const c = catalogOf(w).bundles["web-app"];
    expect([c.versionId, Object.keys(c.keys).sort(), c.keys.Q.createdAt]).toEqual([opQ, ["A", "P", "Q"], expect.any(String)]);
    expect((await set(x, "web-app", "P", "p1", opP)).body.state).toBe("superseded");
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.Q, after.pending]).toEqual([opQ, c.keys.Q, []]);
    // Later operations keep indexing normally.
    expect((await set(x, "web-app", "R", "r1")).body.state).toBe("committed");
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "R").index).toBe("current");
  });

  it("an operation whose version stops being current while it is indexed leaves the later commit's index alone", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opA = randomUUID();
    const opB = randomUUID();
    let raced = false;
    // opA is current when it finalizes; opB commits and indexes before opA's catalog write.
    w.asm.after = async (o, input) => {
      if (o === "GetSecretValue" && input.VersionId === opA && !raced && w.asm.holder(PREFIX + "web-app") === opA) {
        raced = true;
        expect((await set(w.operator(), "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
      }
    };
    const a = await set(x, "web-app", "A", "a1", opA);
    expect(raced).toBe(true);
    // Not claimed as indexed-and-current: it was replaced before it could be indexed.
    expect([a.status, a.body.state]).toEqual([200, "superseded"]);
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY?.createdAt, after.pending]).toEqual([opB, expect.any(String), []]);
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "NEWKEY")).toMatchObject({ index: "current", createdAt: expect.any(String) });
  });

  it("later commits landing right after the indexing operation's provider check are never undone by its catalog write", async () => {
    const w = world();
    w.asm.freezeCreated = true;
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const opA = randomUUID();
    const opB = randomUUID();
    let armed = false;
    let raced = false;
    w.asm.after = async (o, input) => {
      // opA reads its committed version to index it; its next describe is the check inside the catalog write.
      if (o === "GetSecretValue" && input.VersionId === opA && w.asm.holder(PREFIX + "web-app") === opA) armed = true;
      else if (o === "DescribeSecret" && armed && !raced) {
        raced = true;
        // Two of them, so the catalog's one-step lineage (built on opA) alone cannot tell opA is older.
        expect((await set(w.operator(), "web-app", "NEWKEY", "n1", opB)).body.state).toBe("committed");
        expect((await set(w.operator(), "web-app", "OTHER", "o1", opC)).body.state).toBe("committed");
      }
    };
    const opC = randomUUID();
    const a = await set(x, "web-app", "A", "a1", opA);
    expect(raced).toBe(true);
    const after = catalogOf(w).bundles["web-app"];
    expect([after.versionId, after.keys.NEWKEY?.createdAt, after.keys.OTHER?.createdAt]).toEqual([opC, expect.any(String), expect.any(String)]);
    expect(a.body.state).toBe("superseded");
  });

  it("a concurrent rejection of the operation record stops the write before any promotion (F4)", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    const key = `workload-secrets/operations/${op}.json`;
    // Whenever this operation's record is written conditionally, another writer settles it as rejected first.
    w.s3.beforePut = (k, input) => {
      if (k === key && input.IfMatch) w.s3.overwrite(key, JSON.stringify({ ...JSON.parse(w.s3.objects.get(key)!.body), state: "rejected", settledAt: new Date().toISOString() }) + "\n");
    };
    const r = await set(x, "web-app", "A", "a1", op);
    expect([r.status, r.body.error?.code]).toEqual([409, "workload_secret_conflict"]);
    expect(w.asm.calls.filter((c) => c.op === "UpdateSecretVersionStage" && c.input.MoveToVersionId === op)).toEqual([]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "a0" });
    w.s3.beforePut = undefined;
    expect((await set(x, "web-app", "A", "a1", op)).status).toBe(409);
  });

  it("a settlement record lost to another writer is not reported as committed", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    const op = randomUUID();
    const key = `workload-secrets/operations/${op}.json`;
    w.s3.beforePut = (k, input) => {
      const rec = w.s3.objects.get(k) && JSON.parse(w.s3.objects.get(k)!.body);
      if (k === key && input.IfMatch && JSON.parse(String(input.Body)).state === "committed") w.s3.overwrite(key, JSON.stringify({ ...rec, settledAt: new Date().toISOString() }) + "\n");
    };
    const r = await set(x, "web-app", "A", "a1", op);
    expect(bundleOf(w, "web-app")).toEqual({ A: "a1" });
    expect([r.status, r.body.state]).toEqual([202, "index_pending"]);
    w.s3.beforePut = undefined;
    expect((await set(x, "web-app", "A", "a1", op)).body.state).toBe("committed");
  });

  it("an SDK-retried create refused as existing, then a stale read of its version, is unconfirmed, never a conflict", async () => {
    const w = world(FP_KEY, { retryingWrites: true });
    const x = w.operator();
    const op = randomUUID();
    let fired = false;
    w.asm.after = (o, input) => {
      if (o === "CreateSecret" && input.ClientRequestToken === op && !fired) {
        fired = true;
        // Applied; the retry's answer is "exists", and the next read has not caught up with the write.
        w.asm.staleReads = 1;
        throw awsError("ResourceExistsException");
      }
    };
    const r = await set(x, "new-app", "A", "a1", op);
    expect(bundleOf(w, "new-app")).toEqual({ A: "a1" });
    expect([r.status, r.body.error?.code]).not.toEqual([409, "workload_secret_conflict"]);
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${op}.json`)!.body).state).not.toBe("rejected");
  });

  it("a replay whose earlier create was sent never turns a later refusal into a conflict", async () => {
    const w = world();
    const x = w.operator();
    const op = randomUUID();
    let dropped = false;
    w.asm.after = (o, input) => {
      if (o === "CreateSecret" && input.ClientRequestToken === op && !dropped) {
        dropped = true;
        w.asm.staleReads = 1;
        throw awsError("TimeoutError", 504);
      }
    };
    expect((await set(x, "new-app", "A", "a1", op)).body.state).toBe("unconfirmed");
    w.asm.after = undefined;
    expect((await set(x, "new-app", "B", "b1")).body.state).toBe("committed");
    expect((await set(x, "new-app", "C", "c1")).body.state).toBe("committed");
    // The provider has since dropped the deprecated version, and the replay's first read is stale.
    w.asm.secrets.get(PREFIX + "new-app")!.versions.delete(op);
    w.asm.staleReads = 1;
    const replay = await set(w.operator(), "new-app", "A", "a1", op);
    expect([replay.status, replay.body.error?.code]).not.toEqual([409, "workload_secret_conflict"]);
    // B built on it and committed: proven replaced, from the bucket.
    expect(replay.body.state).toBe("superseded");
    expect(bundleOf(w, "new-app")).toEqual({ A: "a1", B: "b1", C: "c1" });
  });
});

describe("operation ids that are already provider versions", () => {
  /** A write outside the broker: a new version that takes AWSCURRENT, with no operation record. */
  const outside = (w: ReturnType<typeof world>, recipe: string, value: unknown, id: string = randomUUID()) =>
    w.asm.send({ constructor: { name: "PutSecretValueCommand" }, input: { SecretId: PREFIX + recipe, ClientRequestToken: id, SecretString: JSON.stringify(value) } }).then(() => id);
  const promotions = (w: ReturnType<typeof world>, id: string) => w.asm.calls.filter((c) => c.op === "UpdateSecretVersionStage" && c.input.MoveToVersionId === id);
  /** The harm first: no promotion of the foreign version, the current bundle as it was, nothing reported accepted. */
  const unharmed = (w: ReturnType<typeof world>, r: { body: Record<string, unknown> }, P: string, current: unknown, label: string) => {
    expect(promotions(w, P), label).toEqual([]);
    expect(bundleOf(w, "web-app"), label).toEqual(current);
    expect(["committed", "superseded", "index_pending"], label).not.toContain(r.body.state);
  };

  it("the current version's id as a new operation id is refused; nothing claims the requested value", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "old", KEEP: "accepted" });
    const P = w.asm.holder(PREFIX + "web-app")!;
    const x = w.operator();
    for (const attempt of ["first", "retry"]) {
      const r = await set(attempt === "first" ? x : w.operator(), "web-app", "A", "new", P);
      unharmed(w, r, P, { A: "old", KEEP: "accepted" }, attempt);
      expect([r.status, r.body.error?.code], attempt).toEqual([409, "operation_id_reused"]);
      expect(r.body.fingerprint, attempt).toBeUndefined();
    }
    expect(bundleOf(w, "web-app")).toEqual({ A: "old", KEEP: "accepted" });
    expect(promotions(w, P)).toEqual([]);
    expect(row(await list(x, { recipe: "web-app" }), "web-app", "A").fingerprint!.digest).toBe(digest("old"));
  });

  it("an old unlabeled version's id as a new operation id never promotes that old version over the current one", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "old", KEEP: "older" });
    const P = w.asm.holder(PREFIX + "web-app")!;
    await outside(w, "web-app", { A: "between", KEEP: "older" });
    await outside(w, "web-app", { A: "current", KEEP: "accepted" });
    expect(w.asm.secrets.get(PREFIX + "web-app")!.versions.get(P)!.stages.size).toBe(0);
    for (const attempt of ["first", "retry"]) {
      const r = await set(w.operator(), "web-app", "A", "new", P);
      unharmed(w, r, P, { A: "current", KEEP: "accepted" }, attempt);
      expect([r.status, r.body.error?.code], attempt).toEqual([409, "operation_id_reused"]);
    }
    expect(promotions(w, P)).toEqual([]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "current", KEEP: "accepted" });
  });

  it("when a stale read hides the existing version, the exact-candidate check still refuses it, first call and retry", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "old", KEEP: "older" });
    const P = w.asm.holder(PREFIX + "web-app")!;
    await outside(w, "web-app", { A: "between", KEEP: "older" });
    await outside(w, "web-app", { A: "current", KEEP: "accepted" });
    // Every by-id read of P before the first write answers not-found.
    let hidden = true;
    w.asm.before = (o, input) => {
      if (hidden && o === "GetSecretValue" && input.VersionId === P) throw awsError("ResourceNotFoundException");
      if (o === "PutSecretValue" && input.ClientRequestToken === P) hidden = false;
    };
    const first = await set(w.operator(), "web-app", "A", "new", P);
    unharmed(w, first, P, { A: "current", KEEP: "accepted" }, "first");
    const retry = await set(w.operator(), "web-app", "A", "new", P);
    unharmed(w, retry, P, { A: "current", KEEP: "accepted" }, "retry");
    expect([retry.status, retry.body.error?.code]).toEqual([409, "operation_id_reused"]);
    expect(promotions(w, P)).toEqual([]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "current", KEEP: "accepted" });
    expect(JSON.parse(w.s3.objects.get(`workload-secrets/operations/${P}.json`)!.body).state).toBe("rejected");
  });

  it("a version id the same text would also match is still not proof: the candidate covers every field, not the selected key", async () => {
    const w = world();
    // P holds the requested A already, but with different other fields than the operation's candidate.
    w.asm.seed(PREFIX + "web-app", { A: "new", KEEP: "older" });
    const P = w.asm.holder(PREFIX + "web-app")!;
    await outside(w, "web-app", { A: "current", KEEP: "accepted" });
    let hidden = true;
    w.asm.before = (o, input) => {
      if (hidden && o === "GetSecretValue" && input.VersionId === P) throw awsError("ResourceNotFoundException");
      if (o === "PutSecretValue" && input.ClientRequestToken === P) hidden = false;
    };
    const first = await set(w.operator(), "web-app", "A", "new", P);
    unharmed(w, first, P, { A: "current", KEEP: "accepted" }, "first");
    const retry = await set(w.operator(), "web-app", "A", "new", P);
    unharmed(w, retry, P, { A: "current", KEEP: "accepted" }, "retry");
    expect(retry.body.error?.code).toBe("operation_id_reused");
    expect(promotions(w, P)).toEqual([]);
    expect(bundleOf(w, "web-app")).toEqual({ A: "current", KEEP: "accepted" });
  });

  it("another bundle's version id is an ordinary operation id here (version ids are per bundle)", async () => {
    const w = world();
    w.asm.seed(PREFIX + "api", { A: "api" });
    const P = w.asm.holder(PREFIX + "api")!;
    w.asm.seed(PREFIX + "web-app", { A: "old" });
    expect((await set(w.operator(), "web-app", "A", "new", P)).body.state).toBe("committed");
    expect(bundleOf(w, "web-app")).toEqual({ A: "new" });
    // The operation id now belongs to that update; using it for the other bundle is reuse.
    expect((await set(w.operator(), "api", "A", "new", P)).body.error?.code).toBe("operation_id_reused");
    expect(bundleOf(w, "api")).toEqual({ A: "api" });
  });
});

describe("disclosure and delivery", () => {
  it("a provider error name equal to a letters-only value never reaches a response, log or retained metadata", async () => {
    // Letters only, so it passes any identifier-shaped check on an error name.
    const ALPHA = "SyntheticAlphaSentinelQwertyZx";
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    expect((await sync(x, 0, { "web-app": decl({ A: "env" }) })).status).toBe(200);
    const granted = await session(x, { secrets: ["A"], declaration: decl({ A: "env" }) });
    // The set's provider write fails with an error whose name is the value being written.
    w.asm.before = (o, input) => {
      if (o === "PutSecretValue" && input.SecretId === `${PREFIX}web-app`) throw awsError(ALPHA, 500, "synthetic");
    };
    const r = await set(x, "web-app", "A", ALPHA);
    expect(r.body.state).toBe("unconfirmed");
    // The devbox read fails the same way.
    w.asm.before = (o, input) => {
      if (o === "GetSecretValue" && input.SecretId === `${PREFIX}web-app`) throw awsError(ALPHA, 500, "synthetic");
    };
    expect((await call(w.devbox(), BROKER_ROUTES.env, undefined, { token: granted.body.sessionToken })).status).toBe(500);
    expect(logs.some((l) => l.includes("request.failed"))).toBe(true);
    for (const out of [...responses, ...logs, w.s3.dump()]) expect(out).not.toContain(ALPHA);
    // Known provider names keep their meaning: a not-found read is still a missing secret.
    w.asm.before = (o, input) => {
      if (o === "GetSecretValue" && input.SecretId === `${PREFIX}web-app`) throw awsError("ResourceNotFoundException", 400);
    };
    expect((await call(w.devbox(), BROKER_ROUTES.env, undefined, { token: granted.body.sessionToken })).status).toBe(404);
  });

  it("a hostile provider error name and message never reach a response or log", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    const x = w.operator();
    // A recorded session (U3), so the delivery below reaches the provider read.
    expect((await sync(x, 0, { "web-app": decl({ A: "env" }) })).status).toBe(200);
    const granted = await session(x, { secrets: ["A"], declaration: decl({ A: "env" }) });
    w.asm.before = (o, input) => {
      if (o === "GetSecretValue" && input.SecretId === `${PREFIX}web-app`) throw awsError(`Exception: ${SENTINEL}`, 500, `upstream ${SENTINEL}`);
    };
    const r = await set(x, "web-app", "A", "a1");
    expect(r.status).toBe(500);
    const dev = await call(w.devbox(), BROKER_ROUTES.env, undefined, { token: granted.body.sessionToken });
    expect(dev.status).toBe(500);
    expect(logs.some((l) => l.includes("request.failed"))).toBe(true);
    for (const out of [...responses, ...logs]) expect(out).not.toContain(SENTINEL);
  });

  it("never discloses a value in responses, logs or retained metadata, including upstream error text", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a0" });
    w.asm.seed(PREFIX + "broken", undefined, `{"A": "${SENTINEL}-broken"`);
    const x = w.operator();
    expect((await set(x, "web-app", "A", `${SENTINEL}-1`)).status).toBe(200);
    // An upstream exception that quotes the request.
    let echo = true;
    w.asm.before = (o, input) => {
      if (o === "PutSecretValue" && echo) {
        echo = false;
        throw awsError("ValidationException", 400, `upstream rejected ${input.SecretString}`);
      }
    };
    const failed = await set(x, "web-app", "A", `${SENTINEL}-2`);
    expect(failed.body.state).toBe("unconfirmed");
    // A recorded session, so the delivery below reaches the provider.
    expect((await sync(x, 0, { "web-app": decl({ A: "env" }) })).status).toBe(200);
    const granted = await session(x, { secrets: ["A"], declaration: decl({ A: "env" }) });
    w.asm.before = (o, input) => {
      if (o === "GetSecretValue" && input.SecretId === `${PREFIX}web-app`) throw awsError("InternalServiceError", 500, `upstream failed reading ${SENTINEL}`);
    };
    expect((await set(x, "web-app", "A", `${SENTINEL}-3`)).status).toBeGreaterThanOrEqual(500);
    const dev = await call(w.devbox(), BROKER_ROUTES.env, undefined, { token: granted.body.sessionToken });
    expect(dev.status).toBe(500);
    w.asm.before = undefined;
    // Malformed JSON quoting a value: parse errors quote their input.
    expect((await set(x, "broken", "A", "x")).status).toBe(422);
    const l = await list(x, { recipe: "broken" });
    expect(l.bundles[0]!.state).toBe("invalid");
    await list(x);
    expect(responses.length).toBeGreaterThan(5);
    expect(logs.length).toBeGreaterThan(0);
    for (const text of [...responses, ...logs, w.s3.dump()]) expect(text).not.toContain(SENTINEL);
  });

  it("separate prewarmed containers read workload bundles uncached: no warm cache serves the old value", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { DATABASE_URL: "synthetic-old" });
    const writer = w.operator();
    const reader = w.operator();
    const devbox = w.devbox();
    expect((await sync(writer, 0, { "web-app": decl({ DATABASE_URL: "env" }) })).status).toBe(200);
    const tok = (await call(writer, BROKER_ROUTES.sessions, { devboxId: "box1", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: ["DATABASE_URL"], declaration: decl({ DATABASE_URL: "env" }), ttlSeconds: 600, clientApi: 3 })).body.sessionToken;
    const env = async () => (await call(devbox, BROKER_ROUTES.env, undefined, { token: tok })).body;
    // Warm both other containers.
    expect(await env()).toEqual({ env: { DATABASE_URL: "synthetic-old" } });
    const warm = await list(reader, { recipe: "web-app" });
    const op = randomUUID();
    expect((await set(writer, "web-app", "DATABASE_URL", "synthetic-new", op)).body.state).toBe("committed");
    expect(await env()).toEqual({ env: { DATABASE_URL: "synthetic-new" } });
    const l = await list(reader, { recipe: "web-app" });
    expect(row(l, "web-app", "DATABASE_URL")).toMatchObject({ versionId: op, fingerprint: { digest: digest("synthetic-new") } });
    expect(l.bundles[0]!.versionId).toBe(op);
    expect(row(warm, "web-app", "DATABASE_URL").versionId).not.toBe(op);
    // Session creation in the warm reader sees the new bundle's keys too.
    expect((await set(writer, "web-app", "ADDED", "synthetic-added")).status).toBe(200);
    // Sessions are granted only for the registered declaration.
    expect((await sync(reader, 1, { "web-app": decl({ ADDED: "env" }) })).status).toBe(200);
    const session = await call(reader, BROKER_ROUTES.sessions, { devboxId: "box2", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: ["ADDED"], ttlSeconds: 600, clientApi: 2 });
    expect(session.status).toBe(201);
  });
});

type Decl = { secrets: Record<string, "env" | "proxy">; bakeSecrets: boolean };
const decl = (secrets: Decl["secrets"], bakeSecrets = false): Decl => ({ secrets, bakeSecrets });
const declarations = async (b: Broker) => {
  const r = await call(b, BROKER_ROUTES.workloadDeclarations, {});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};
const sync = (b: Broker, expectedRevision: number, recipes: Record<string, Decl>, extra: Record<string, unknown> = {}) => call(b, BROKER_ROUTES.workloadDeclarationsSync, { expectedRevision, recipes, ...extra });
const session = (b: Broker, over: Record<string, unknown> = {}) =>
  call(b, BROKER_ROUTES.sessions, { devboxId: "box1", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: [], ttlSeconds: 600, clientApi: 3, ...over });
const prepareBuild = (b: Broker, body: Record<string, unknown>) => call(b, BROKER_ROUTES.workloadSecretsBuild, body);
const refs = (pairs: string[]) => pairs.map((p) => ({ recipe: p.split("/")[0], key: p.split("/")[1] }));

describe("recipe declarations (R1)", () => {
  it("publishes one complete revisioned snapshot, reports added and removed references, and never touches a secret", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { A: "a-value", B: "b-value" });
    w.asm.seed(PREFIX + "worker", { C: "c-value" });
    const x = w.operator();
    expect(await declarations(x)).toEqual({ revision: 0, recipes: {} });
    const first = await sync(x, 0, { "web-app": decl({ A: "env", B: "proxy", UNSET: "env" }), worker: decl({ C: "env" }), dormant: decl({}) }, { clientVersion: "9.9.9" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ revision: 1, previousRevision: 0, unchanged: false, added: refs(["web-app/A", "web-app/B", "web-app/UNSET", "worker/C"]), removed: [], recipesAdded: ["dormant", "web-app", "worker"], recipesRemoved: [] });
    expect(await declarations(w.operator())).toMatchObject({ revision: 1, publishedBy: "arn:aws:iam::000000000000:user/op", clientVersion: "9.9.9", recipes: { worker: decl({ C: "env" }) } });

    // A writer that did not see revision 1 cannot replace it, whatever it sends.
    const stale = await sync(x, 0, { "web-app": decl({ A: "env" }) });
    expect([stale.status, stale.body.error.code]).toEqual([409, "declarations_conflict"]);
    expect((await declarations(x)).revision).toBe(1);
    // The same snapshot again is no new revision.
    expect((await sync(x, 1, { "web-app": decl({ A: "env", B: "proxy", UNSET: "env" }), worker: decl({ C: "env" }), dormant: decl({}) })).body).toMatchObject({ revision: 1, unchanged: true, added: [], removed: [] });

    let l = await list(x);
    expect(l.declarations).toMatchObject({ revision: 1 });
    expect(l.coverage.declarations).toBe("registered");
    expect(row(l, "web-app", "B")).toMatchObject({ declared: "declared", visibility: "proxy", stored: "present" });
    // A declared key that is not in the bundle stays visible.
    expect(row(l, "web-app", "UNSET")).toMatchObject({ declared: "declared", stored: "missing", fingerprint: null });
    expect(l.bundles.find((b) => b.recipe === "dormant")).toMatchObject({ registered: true, state: "absent" });

    const asmWrites = w.asm.writes().length;
    const second = await sync(x, 1, { "web-app": decl({ A: "env" }) });
    expect(second.body).toMatchObject({ revision: 2, previousRevision: 1, added: [], removed: refs(["web-app/B", "web-app/UNSET", "worker/C"]), recipesRemoved: ["dormant", "worker"], recipesChanged: ["web-app"] });
    // Removing a reference deletes nothing: every bundle keeps its exact keys, and stays in the inventory.
    expect(w.asm.writes().length).toBe(asmWrites);
    expect([bundleOf(w, "web-app"), bundleOf(w, "worker")]).toEqual([{ A: "a-value", B: "b-value" }, { C: "c-value" }]);
    l = await list(x);
    expect(row(l, "web-app", "B")).toMatchObject({ declared: "undeclared", stored: "present" });
    expect(row(l, "worker", "C")).toMatchObject({ declared: "undeclared", stored: "present" });
    expect(l.rows.find((r) => r.key === "UNSET")).toBeUndefined();
  });

  it("refuses an invalid or partial snapshot before replacing anything", async () => {
    const w = world();
    const x = w.operator();
    expect((await sync(x, 0, { "web-app": decl({ A: "env" }) })).status).toBe(200);
    const objects = w.s3.dump();
    for (const body of [
      { recipes: { "web-app": decl({}) } },
      { expectedRevision: -1, recipes: {} },
      { expectedRevision: 1, recipes: { "Web App": decl({}) } },
      { expectedRevision: 1, recipes: { "web-app": decl({ lower: "env" }) } },
      { expectedRevision: 1, recipes: { "web-app": { secrets: { A: "plain" }, bakeSecrets: false } } },
      { expectedRevision: 1, recipes: { "web-app": { secrets: { A: "env" } } } },
      { expectedRevision: 1, recipes: { "web-app": { ...decl({}), value: "x" } } },
      { expectedRevision: 1, recipes: [] },
      { expectedRevision: 1, recipes: {}, prefix: "team/" },
    ]) {
      expect((await call(x, BROKER_ROUTES.workloadDeclarationsSync, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call(x, BROKER_ROUTES.workloadDeclarationsSync, { expectedRevision: 1, recipes: {} }, { iam: false })).status).toBe(403);
    expect(w.s3.dump()).toBe(objects);
    expect((await declarations(x)).revision).toBe(1);
  });
});

describe("assignments and delivery (R3, R5)", () => {
  it("grants a session only for the registered declaration and records its original names, separately from later declarations", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { DATABASE_URL: "synthetic-v1-db", STRIPE_KEY: "synthetic-stripe" });
    const x = w.operator();
    const both = decl({ DATABASE_URL: "env", STRIPE_KEY: "proxy" });
    const none = await session(x, { recipe: "web-app", secrets: ["DATABASE_URL"] });
    expect([none.status, none.body.error.code]).toEqual([409, "declaration_stale"]);
    expect(none.body.error.message).toContain("pylot devbox recipe sync");
    expect((await sync(x, 0, { "web-app": both })).status).toBe(200);
    for (const over of [
      { recipe: "api", secrets: [] },
      { secrets: ["DATABASE_URL"], declaration: decl({ DATABASE_URL: "env" }) },
      // Names alone (an older CLI) must still match.
      { secrets: ["DATABASE_URL"] },
      { secrets: ["DATABASE_URL", "STRIPE_KEY"], declaration: decl({ DATABASE_URL: "env", STRIPE_KEY: "env" }) },
    ]) {
      const r = await session(x, over);
      expect([r.status, r.body.error?.code], JSON.stringify(over)).toEqual([409, "declaration_stale"]);
    }
    const before = (await list(x)).assignments.length;
    expect(before).toBe(0);
    const ok = await session(x, { secrets: ["DATABASE_URL", "STRIPE_KEY"], declaration: both });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const v1 = w.asm.holder(PREFIX + "web-app");
    let l = await list(x);
    expect(l.assignments).toEqual([
      expect.objectContaining({ devboxId: "box1", recipe: "web-app", names: ["DATABASE_URL", "STRIPE_KEY"], checkedVersionId: v1, declarationRevision: 1, expiresAt: ok.body.expiresAt }),
    ]);

    // The value changes between authorization and delivery: delivery records what it actually read.
    const op = randomUUID();
    expect((await set(x, "web-app", "DATABASE_URL", "synthetic-v2-db", op)).body.state).toBe("committed");
    const env = await call(w.devbox(), BROKER_ROUTES.env, undefined, { token: ok.body.sessionToken });
    expect(env.body).toEqual({ env: { DATABASE_URL: "synthetic-v2-db", STRIPE_KEY: "synthetic-stripe" } });
    l = await list(x);
    expect(l.deliveries).toEqual([expect.objectContaining({ devboxId: "box1", recipe: "web-app", names: ["DATABASE_URL", "STRIPE_KEY"], versionId: op })]);
    expect(l.assignments[0]!.checkedVersionId).toBe(v1);
    expect(row(l, "web-app", "DATABASE_URL").versionId).toBe(op);

    // A changed declaration never rewrites the assignment.
    expect((await sync(x, 1, { "web-app": decl({ DATABASE_URL: "env" }) })).status).toBe(200);
    l = await list(x);
    expect(row(l, "web-app", "STRIPE_KEY").declared).toBe("undeclared");
    expect(l.assignments).toEqual([expect.objectContaining({ names: ["DATABASE_URL", "STRIPE_KEY"], declarationRevision: 1 })]);

    // Management reads and writes are not deliveries; list writes nothing at all.
    const puts = w.s3.puts().length;
    await list(x, { recipe: "web-app" });
    await list(x, { key: "STRIPE_KEY" });
    expect(w.s3.puts().length).toBe(puts);
    await set(x, "web-app", "DATABASE_URL", "synthetic-v3-db");
    expect((await list(x)).deliveries).toHaveLength(1);
  });

  it("records every session, even one with no secret names, and refuses a session it cannot record", async () => {
    const w = world();
    const x = w.operator();
    expect((await sync(x, 0, { plain: decl({}) })).status).toBe(200);
    expect((await session(x, { recipe: "plain", devboxId: "box-plain" })).status).toBe(201);
    expect((await list(x, { recipe: "plain" })).assignments).toEqual([expect.objectContaining({ devboxId: "box-plain", names: [], checkedVersionId: null })]);
    w.s3.failPut = (key) => key.includes("/assignments/");
    const r = await session(x, { recipe: "plain", devboxId: "box-unrecorded" });
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(r.body).not.toHaveProperty("sessionToken");
  });

  it("unreadable assignment, artifact or delivery records make that coverage incomplete, never empty", async () => {
    const w = world();
    const x = w.operator();
    expect((await sync(x, 0, { plain: decl({}) })).status).toBe(200);
    expect((await session(x, { recipe: "plain" })).status).toBe(201);
    w.s3.objects.set("workload-secrets/artifacts/not-a-record.json", { body: "{", etag: '"x"' });
    let l = await list(x);
    expect(l.coverage).toMatchObject({ assignments: "complete", artifacts: "incomplete", deliveries: "complete" });
    // Well-formed JSON that is not a record (another schema, a value-bearing shape) is not evidence either.
    w.s3.objects.set("workload-secrets/deliveries/box1/foreign.json", { body: JSON.stringify({ schema: "other", env: { A: "x" } }), etag: '"y"' });
    expect((await list(x)).coverage.deliveries).toBe("incomplete");
    w.s3.failList = (prefix) => prefix.includes("assignments/");
    l = await list(x);
    expect(l.coverage.assignments).toBe("incomplete");
  });
});

describe("bake artifacts (R5)", () => {
  it("pins the bake read to the bundle version it records, and records a no-secret build as none", async () => {
    const w = world();
    w.asm.seed(PREFIX + "baker", { TOKEN: "synthetic-t1", PROXIED: "synthetic-p" });
    const x = w.operator();
    const baker = decl({ TOKEN: "env", PROXIED: "proxy" }, true);
    expect((await sync(x, 0, { baker, plain: decl({ TOKEN: "env" }) })).status).toBe(200);
    const v1 = w.asm.holder(PREFIX + "baker");
    const id = randomUUID();
    const prepared = await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: id, targetRegion: "us-east-1" });
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(200);
    // Only env secrets reach a bake script; the proxied one never enters the image.
    expect(prepared.body).toEqual({ declarationRevision: 1, secrets: { kind: "baked", artifactId: id, names: ["TOKEN"], versionId: v1 } });
    expect((await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: id, targetRegion: "us-east-1" })).body).toEqual(prepared.body);
    expect((await set(x, "baker", "TOKEN", "synthetic-t2")).body.state).toBe("committed");
    const l = await list(x);
    expect(l.artifacts).toEqual([expect.objectContaining({ artifactId: id, recipe: "baker", names: ["TOKEN"], versionId: v1, declarationRevision: 1, targetRegion: "us-east-1" })]);
    expect(row(l, "baker", "TOKEN").versionId).not.toBe(v1);

    expect((await prepareBuild(x, { recipe: "plain", declaration: decl({ TOKEN: "env" }), artifactId: randomUUID() })).body).toEqual({ declarationRevision: 1, secrets: { kind: "none" } });
    const stale = await prepareBuild(x, { recipe: "baker", declaration: decl({ TOKEN: "env", PROXIED: "proxy" }), artifactId: randomUUID() });
    expect([stale.status, stale.body.error.code]).toEqual([409, "declaration_stale"]);
    expect((await prepareBuild(x, { recipe: "unregistered", declaration: decl({}), artifactId: randomUUID() })).status).toBe(409);
    expect((await list(x)).artifacts).toHaveLength(1);
  });
});

describe("R3 follow-up: last delivery, record before grant, legacy grants, any recipe name", () => {
  const token = (b: { body: { sessionToken: string } }) => b.body.sessionToken;
  const env = (w: ReturnType<typeof world>, tok: string) => call(w.devbox(), BROKER_ROUTES.env, undefined, { token: tok });

  it("repeated deliveries advance the last observed delivery; list and set never do; a failed record write is logged, not reported", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-04-01T00:00:00Z"));
    const w = world();
    w.asm.seed(PREFIX + "web-app", { DATABASE_URL: "synthetic-db" });
    const x = w.operator();
    expect((await sync(x, 0, { "web-app": decl({ DATABASE_URL: "env" }) })).status).toBe(200);
    const s = await session(x, { secrets: ["DATABASE_URL"], declaration: decl({ DATABASE_URL: "env" }), ttlSeconds: 3600 });
    expect(s.status).toBe(201);
    const v1 = w.asm.holder(PREFIX + "web-app");
    vi.setSystemTime(new Date("2026-04-01T00:01:00Z"));
    expect((await env(w, token(s))).status).toBe(200);
    vi.setSystemTime(new Date("2026-04-01T00:05:00Z"));
    expect((await env(w, token(s))).status).toBe(200);
    const one = { devboxId: "box1", versionId: v1, names: ["DATABASE_URL"], firstDeliveredAt: "2026-04-01T00:01:00.000Z", lastDeliveredAt: "2026-04-01T00:05:00.000Z", deliveries: 2 };
    expect((await list(x)).deliveries).toEqual([expect.objectContaining(one)]);
    // Management reads and an unrelated write are not deliveries.
    vi.setSystemTime(new Date("2026-04-01T00:09:00Z"));
    await list(x, { recipe: "web-app" });
    expect((await set(x, "web-app", "OTHER", "synthetic-other")).status).toBe(200);
    expect((await list(x)).deliveries).toEqual([expect.objectContaining(one)]);
    // A record write that fails still delivers (no new gating), is logged, and is never reported as observed.
    w.s3.failPut = (key) => key.includes("/deliveries/");
    vi.setSystemTime(new Date("2026-04-01T00:12:00Z"));
    expect((await env(w, token(s))).status).toBe(200);
    expect(logs.some((l) => l.includes("credentials.env.unrecorded"))).toBe(true);
    w.s3.failPut = undefined;
    expect((await list(x)).deliveries).toEqual([expect.objectContaining(one)]);
  });

  it("an operator broker without its metadata store grants nothing and does not claim the guarded features", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { DATABASE_URL: "synthetic-db" });
    const { BUCKET_NAME: _bucket, ...noBucket } = ENV;
    const bare = brokerFromEnv(noBucket, { secretsManager: w.asm });
    const version = await call(bare, BROKER_ROUTES.version, undefined, { method: "GET" });
    expect(version.status).toBe(200);
    expect(version.body.features).not.toContain("workload-secret-declarations");
    expect(version.body.features).not.toContain("workload-secret-management");
    for (const secrets of [["DATABASE_URL"], []]) {
      const r = await call(bare, BROKER_ROUTES.sessions, { devboxId: "box1", recipe: "web-app", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets, ttlSeconds: 600, clientApi: 3 });
      expect([r.status, r.body.error?.code], JSON.stringify(secrets)).toEqual([503, "not_configured"]);
      expect(r.body).not.toHaveProperty("sessionToken");
    }
    // Nothing of the workload tree was read.
    expect(w.asm.bundleCalls()).toEqual([]);
    // The devbox broker without it delivers no workload secret either.
    const devBare = brokerFromEnv({ ...noBucket, BROKER_MODE: "devbox", TELEMETRY_SINKS: "none" }, { secretsManager: w.asm });
    const r = await call(devBare, BROKER_ROUTES.env, undefined, { token: signSessionToken(claims(), KEY) });
    expect(r.status).toBe(503);
    expect(w.asm.bundleCalls()).toEqual([]);
  });

  it("a token signed before grants were recorded delivers no workload secret; a recorded one matching its claims does", async () => {
    const w = world();
    w.asm.seed(PREFIX + "web-app", { DATABASE_URL: "synthetic-db" });
    const x = w.operator();
    // A first-party token from the API 2 broker: valid key, workload names, no assignment record.
    const legacy = await env(w, signSessionToken(claims({ secrets: ["DATABASE_URL"] }), KEY));
    expect([legacy.status, legacy.body.error.code]).toEqual([403, "grant_unrecorded"]);
    expect(legacy.body.error.message).toMatch(/recreate the devbox/);
    expect(w.asm.bundleCalls()).toEqual([]);
    expect((await sync(x, 0, { "web-app": decl({ DATABASE_URL: "env" }) })).status).toBe(200);
    const s = await session(x, { secrets: ["DATABASE_URL"], declaration: decl({ DATABASE_URL: "env" }) });
    expect((await env(w, token(s))).body).toEqual({ env: { DATABASE_URL: "synthetic-db" } });
    // The record is matched against the claims: same identity, other names, recipe or expiry is not this grant.
    const recorded = verifySessionToken(token(s), { current: KEY }, { now: Math.floor(Date.now() / 1000) });
    for (const over of [{ secrets: ["DATABASE_URL", "EXTRA"] }, { recipe: "other" }, { exp: recorded.exp + 3600 }]) {
      const r = await env(w, signSessionToken({ ...recorded, ...over }, KEY));
      expect([r.status, r.body.error?.code], JSON.stringify(over)).toEqual([403, "grant_unrecorded"]);
    }
    // Same devbox, a token the broker never recorded (another issue time): refused.
    const forged = claims({ sub: "box1", secrets: ["DATABASE_URL"] });
    const other = await env(w, signSessionToken({ ...forged, iat: forged.iat - 7, exp: forged.exp - 7 }, KEY));
    expect([other.status, other.body.error.code]).toEqual([403, "grant_unrecorded"]);
    // A session without workload names needs no record to ask for none.
    expect((await env(w, signSessionToken(claims({ secrets: [] }), KEY))).body).toEqual({ env: {} });
  });

  it("a recipe named constructor syncs, gets sessions, changes and is removed like any other", async () => {
    const w = world();
    w.asm.seed(PREFIX + "constructor", { A: "synthetic-a", B: "synthetic-b" });
    const x = w.operator();
    // A named list of the not yet catalogued bundle: unregistered, no pending operations.
    expect((await list(x, { recipe: "constructor" })).bundles).toEqual([expect.objectContaining({ recipe: "constructor", registered: false, pendingOperations: [] })]);
    // Unregistered while a snapshot exists: a stale declaration, never a lookup on the object prototype.
    expect((await sync(x, 0, { other: decl({}) })).status).toBe(200);
    for (const over of [{ recipe: "constructor", secrets: ["A"] }, { recipe: "constructor", secrets: [] }]) {
      const early = await session(x, over);
      expect([early.status, early.body.error?.code], JSON.stringify(over)).toEqual([409, "declaration_stale"]);
    }
    const unregisteredBuild = await prepareBuild(x, { recipe: "constructor", declaration: decl({}), artifactId: randomUUID() });
    expect([unregisteredBuild.status, unregisteredBuild.body.error?.code]).toEqual([409, "declaration_stale"]);
    const first = await sync(x, 1, { constructor: decl({ A: "env" }) });
    expect(first.body).toMatchObject({ revision: 2, added: refs(["constructor/A"]), recipesAdded: ["constructor"], recipesRemoved: ["other"] });
    let l = await list(x);
    expect(l.bundles).toEqual([expect.objectContaining({ recipe: "constructor", registered: true, state: "present" }), expect.objectContaining({ recipe: "other", registered: true })]);
    expect(row(l, "constructor", "A")).toMatchObject({ declared: "declared", visibility: "env" });
    expect(row(l, "constructor", "B")).toMatchObject({ declared: "undeclared" });
    const s = await session(x, { recipe: "constructor", secrets: ["A"], declaration: decl({ A: "env" }) });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect((await env(w, token(s))).body).toEqual({ env: { A: "synthetic-a" } });
    expect((await sync(x, 2, { constructor: decl({ A: "env", B: "proxy" }) })).body).toMatchObject({ revision: 3, added: refs(["constructor/B"]), recipesChanged: ["constructor"] });
    expect((await prepareBuild(x, { recipe: "constructor", declaration: decl({ A: "env", B: "proxy" }), artifactId: randomUUID() })).body).toMatchObject({ secrets: { kind: "none" } });
    expect((await sync(x, 3, {})).body).toMatchObject({ revision: 4, removed: refs(["constructor/A", "constructor/B"]), recipesRemoved: ["constructor"] });
    l = await list(x);
    expect(row(l, "constructor", "A")).toMatchObject({ declared: "undeclared" });
    expect(l.assignments).toEqual([expect.objectContaining({ recipe: "constructor", names: ["A"] })]);
  });
});

describe("U2 key eligibility with U3 declared keys", () => {
  it("stored rows are only listable keys and invalid key text is never echoed; a declared key the bundle lacks stays visible", async () => {
    const w = world();
    const raw = `{"A":"a1","password=${SENTINEL}":"x","NUM":1,"A":"a2","OK":"ok"}`;
    w.asm.seed(PREFIX + "web-app", undefined, raw);
    const x = w.operator();
    expect((await sync(x, 0, { "web-app": decl({ A: "env", DECLARED_ONLY: "env", NUM: "env" }) })).status).toBe(200);
    const l = await list(x);
    expect(l.bundles[0]!.unlisted).toEqual({ invalidKeys: 1, nonStringValues: 1, duplicateKeys: 1 });
    expect(l.rows.map((r) => `${r.key}:${r.stored}:${r.declared}`).sort()).toEqual(["A:present:declared", "DECLARED_ONLY:missing:declared", "NUM:unreadable:declared", "OK:present:undeclared"]);
    // The duplicate is listed with the value delivery uses, the last.
    expect(row(l, "web-app", "A").fingerprint?.digest).toBe(digest("a2"));
    for (const out of [...responses, ...logs, w.s3.dump()]) expect(out).not.toContain(SENTINEL);
  });
});

describe("U3 review: build artifacts carry their region and a pinned version", () => {
  it("refuses a secret-bearing build with no target region or no current bundle version, recording nothing; a no-secret build needs neither", async () => {
    const w = world();
    const x = w.operator();
    const baker = decl({ TOKEN: "env" }, true);
    expect((await sync(x, 0, { baker, plain: decl({}) })).status).toBe(200);
    // No bundle yet: an unpinned bake would read whatever is current when it runs.
    const none = await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: randomUUID(), targetRegion: "us-east-1" });
    expect([none.status, none.body.error?.code]).toEqual([409, "workload_bundle_missing"]);
    expect(none.body.error.message).toMatch(/no current version/);
    w.asm.seed(PREFIX + "baker", { TOKEN: "synthetic-t1" });
    const untargeted = await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: randomUUID() });
    expect([untargeted.status, untargeted.body.error?.code]).toEqual([400, "bad_request"]);
    for (const targetRegion of ["", "us-east-1/../x", "arn:aws:secretsmanager:us-east-1:000000000000:secret:x", "x".repeat(40)]) {
      expect((await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: randomUUID(), targetRegion })).status, targetRegion).toBe(400);
    }
    expect((await list(x)).artifacts).toEqual([]);
    expect((await prepareBuild(x, { recipe: "plain", declaration: decl({}), artifactId: randomUUID() })).body).toEqual({ declarationRevision: 1, secrets: { kind: "none" } });
    const ok = await prepareBuild(x, { recipe: "baker", declaration: baker, artifactId: randomUUID(), targetRegion: "eu-west-1" });
    expect(ok.body.secrets).toMatchObject({ kind: "baked", versionId: w.asm.holder(PREFIX + "baker") });
    expect((await list(x)).artifacts).toEqual([expect.objectContaining({ targetRegion: "eu-west-1" })]);
  });
});
