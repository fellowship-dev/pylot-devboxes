import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { NS, PREFIX, awsError, event, operatorFetch, world } from "@pylot-devboxes/broker/test-support/aws-fakes";
import type { DevboxProvider } from "@pylot-devboxes/core";
import { run, type Deps } from "./app.js";
import { BrokerError, signRequest, sigv4BrokerClient } from "./broker-client.js";
import type { CliConfig } from "./config.js";
import { awsDenialProof } from "./init.js";
import { fsRecipeStore } from "./recipes.js";

/**
 * scripts/workload-secrets-acceptance.mjs against the real CLI program, the
 * real IAM-signed broker client and the real operator broker (Secrets Manager
 * and S3 faked at the SDK boundary), with the shipped fixture recipe. Direct
 * AWS calls are a synthetic account that denies the operator everything, as
 * the OperatorPolicy does. This proves the script's assertions agree with the
 * broker and CLI it drives; it is not live acceptance.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
// A computed specifier: the script is plain JavaScript outside this package's TypeScript project.
const script = join(repo, "scripts/workload-secrets-acceptance.mjs");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { qualify, receipt, awsClient, KEYS, CHECKS }: any = await import(script);

const URL = "https://operator.lambda-url.us-east-1.on.aws";
const RECIPE = "workload-secrets-fixture";
const ACCOUNT = "000000000000";
const arn = (name: string) => `arn:aws:secretsmanager:us-east-1:${ACCOUNT}:secret:${name}-AbCdEf`;
const SENTINELS = { protected: `${NS}/acceptance/protected-sentinel`, outside: "acceptance/outside-sentinel", legacy: `${NS}/recipes/${RECIPE}` };

type Cli = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
type Aws = (service: string, action: string, body?: Record<string, unknown>) => Promise<{ status: number; code?: string; arn?: string; account?: string }>;

async function harness() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const w = world();
  for (const name of Object.values(SENTINELS)) w.asm.seed(name, { [KEYS.legacy]: "synthetic sentinel" });
  const dir = await mkdtemp(join(tmpdir(), "pd-wsa-recipes-"));
  await copyFile(join(repo, "recipes/workload-secrets-fixture.yaml"), join(dir, `${RECIPE}.yaml`));
  const values = await mkdtemp(join(tmpdir(), "pd-wsa-values-"));
  const fetch = operatorFetch(w.operator);
  const broker = sigv4BrokerClient({ url: URL, credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch, retryDelayMs: 0 });
  const provider = { name: "fake", list: async () => [], listBuilds: async () => [] } as unknown as DevboxProvider;
  const config = { provider: "microsandbox", recipesDir: dir, region: "us-east-1", brokerOperatorUrl: URL, namespace: NS } as CliConfig;
  const cli: Cli = async (args) => {
    // One output per invocation: the script runs two at once.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const deps: Deps = {
      version: "9.9.9",
      config: { config, sources: {} as never, file: join(dir, "config.yaml"), fileFound: false },
      provider: async () => provider,
      broker: async () => broker,
      bundler: { bundle: async () => new Uint8Array() },
      resolveSha: async () => undefined,
      runtimeClient: () => {
        throw new Error("no devbox is contacted");
      },
      recipes: fsRecipeStore(dir),
      clock: { now: () => new Date(), sleep: async () => undefined },
      out: { write: (s) => void stdout.push(s), error: (s) => void stderr.push(s), color: false },
    };
    const code = await run(deps, args);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  };
  /** The operator's direct AWS calls, as awsClient reduces them: its own identity, and an explicit denial of every Secrets Manager action. */
  const aws: Aws = async (service) =>
    service === "sts" ? { status: 200, arn: `arn:aws:iam::${ACCOUNT}:user/${NS}-operator`, account: ACCOUNT } : { status: 400, code: "AccessDenied", denied: true };
  let n = 0;
  const io = {
    cli,
    aws,
    broker,
    unsigned: async (path: string) => {
      const r = await w.operator().handle(event(path, {}, { iam: false }));
      return { status: r.statusCode ?? 200, text: String(r.body ?? "") };
    },
    valueFile: (name: string, value: string) => {
      const f = join(values, `${n++}-${name}`);
      return writeFile(f, value, { flag: "wx" }).then(() => f);
    },
  };
  const opts = { recipe: RECIPE, protectedArn: arn(SENTINELS.protected), outsideArn: arn(SENTINELS.outside), legacyArn: arn(SENTINELS.legacy) };
  expect((await cli(["devbox", "recipe", "sync"])).code).toBe(0);
  const result = (o: Record<string, unknown>) => Object.fromEntries((o.checks as { id: string; result: string }[]).map((c) => [c.id, c.result]));
  return { w, io, opts, result };
}

describe("workload secret acceptance against the real CLI and broker", () => {
  it("passes every check, writes only the fixture's keys in-prefix and leaves the sentinels unchanged", async () => {
    const h = await harness();
    const before = Object.fromEntries(Object.values(SENTINELS).map((s) => [s, h.w.asm.current(s)]));
    const r = await qualify(h.opts, h.io);
    expect(h.result(r)).toEqual(Object.fromEntries(CHECKS.map((id: string) => [id, "pass"])));
    expect(r.checks.find((c: { id: string }) => c.id === "selected-usage").detail).toBe("orphan_complete");
    const bundle = JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string>;
    expect(Object.keys(bundle).sort()).toEqual([KEYS.declared, KEYS.undeclared, ...KEYS.concurrent].sort());
    for (const [s, v] of Object.entries(before)) expect(h.w.asm.current(s)).toBe(v);
  });

  it("a runtime it cannot read leaves the undeclared key unknown with its gaps, which still passes", async () => {
    const h = await harness();
    const cli = h.io.cli;
    // Coverage the CLI could not complete (its devbox listing failed), as it reports it.
    const failing: Cli = async (args) => {
      const r = await cli(args);
      if (args[0] !== "secrets" || args[1] !== "list") return r;
      const j = JSON.parse(r.stdout);
      j.coverage.runtime = [{ region: "us-east-1", devboxes: "unavailable", builds: "complete" }];
      for (const row of j.rows) if (row.usage === "orphan") Object.assign(row, { usage: "unknown", gaps: ["devboxes in us-east-1 unavailable"] });
      return { ...r, stdout: JSON.stringify(j) };
    };
    const r = await qualify(h.opts, { ...h.io, cli: failing });
    expect(r.checks.find((c: { id: string }) => c.id === "selected-usage")).toMatchObject({ result: "pass", detail: "unknown_with_gaps" });
  });
});

describe("an accepted write the broker has not settled yet is replayed as the same operation", () => {
  /** Runs `body` with setTimeout faked, advancing it only while the script waits; returns the fake time it waited. */
  const withFakeDelays = async <T,>(body: () => Promise<T>): Promise<{ value: T; waited: number }> => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let done = false;
      const p = body().finally(() => (done = true));
      let waited = 0;
      while (!done) {
        await new Promise((r) => setImmediate(r));
        if (!done && vi.getTimerCount() > 0) {
          await vi.advanceTimersByTimeAsync(100);
          waited += 100;
        }
      }
      return { value: await p, waited };
    } finally {
      vi.useRealTimers();
    }
  };

  type Result = { checks: { id: string; result: string; detail?: string }[] };
  const checkOf = (r: Result, id: string) => r.checks.find((c) => c.id === id)!;

  /**
   * The broker answers 202 for the undeclared key's set while `unhealed` says so, from SDK-boundary faults on the
   * real broker: index_pending when catalog updates fail once the provider holds the promoted version (replays find
   * it current and only re-index), unconfirmed when the promotion request itself fails (the candidate stays staged
   * on its base, so a replay promotes it). For the second concurrent key, its writer waits for the first one's
   * concurrent write to return, so the fault never reaches the first writer.
   */
  const unsettled = async (state: "index_pending" | "unconfirmed", unhealed: (setsAnswered: number) => boolean, opts: { key?: string; rewrite?: (stdout: string, setsAnswered: number) => string } = {}) => {
    const { key = KEYS.undeclared, rewrite } = opts;
    const h = await harness();
    let armed = false;
    let promoted = false;
    let answered = 0;
    if (state === "index_pending") {
      h.w.asm.after = (op) => void (armed && op === "UpdateSecretVersionStage" && (promoted = true));
      h.w.s3.failPut = (key) => armed && promoted && key.endsWith("catalog.json");
    } else {
      h.w.asm.before = (op) => {
        if (armed && op === "UpdateSecretVersionStage") throw awsError("InternalServiceError", 500);
      };
    }
    const sets: { args: string[]; body?: { state?: string; operationId?: string } }[] = [];
    const cli = h.io.cli;
    let aCalls = 0;
    let aDone!: () => void;
    const aReturned = new Promise<void>((r) => (aDone = r));
    const faulty: Cli = async (args) => {
      const setOf = args[1] === "set" ? args[2] : undefined;
      const concurrentA = setOf === KEYS.concurrent[0] && ++aCalls === 2;
      const faulted = setOf === key;
      if (faulted && key === KEYS.concurrent[1]) await aReturned;
      armed = faulted && unhealed(answered);
      const r = await cli(args);
      armed = false;
      if (concurrentA) aDone();
      if (!faulted) return r;
      const stdout = rewrite ? rewrite(r.stdout, answered) : r.stdout;
      answered++;
      sets.push({ args, body: stdout.startsWith("{") ? JSON.parse(stdout) : undefined });
      return { ...r, stdout };
    };
    const { value: r, waited } = await withFakeDelays<Result>(() => qualify(h.opts, { ...h.io, cli: faulty }));
    const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    return { h, r, waited, sets, flag };
  };

  for (const state of ["index_pending", "unconfirmed"] as const) {
    it(`${state} twice, then settled: replayed with the same file, key and operation id until committed, and every check passes`, async () => {
      const { h, r, waited, sets, flag } = await unsettled(state, (n) => n < 2);
      expect(sets.map((s) => s.body?.state)).toEqual([state, state, "committed"]);
      const id = sets[0]!.body?.operationId;
      expect(id).toEqual(expect.any(String));
      expect(flag(sets[0]!.args, "--operation-id")).toBeUndefined();
      for (const s of sets.slice(1)) expect(flag(s.args, "--operation-id")).toBe(id);
      for (const s of sets) expect([s.body?.operationId, flag(s.args, "--file"), flag(s.args, "--recipe")]).toEqual([id, flag(sets[0]!.args, "--file"), RECIPE]);
      expect(waited).toBeGreaterThan(0);
      expect(h.result(r)).toEqual(Object.fromEntries(CHECKS.map((c: string) => [c, "pass"])));
      expect(checkOf(r, "fingerprint-equal-bytes").detail).toBe("same-operation replays: 2");
      // Replays are not conflicts.
      expect(checkOf(r, "concurrent-writes").detail).toBe("confirmed: 2; conflicts observed: 0");
      // The broker's own operation record settled, under the id first returned.
      expect(JSON.parse(h.w.s3.objects.get(`workload-secrets/operations/${id}.json`)!.body)).toMatchObject({ state: "committed" });
    });

    it(`${state} that never settles fails fingerprint-equal-bytes as unsettled after a bounded number of same-operation replays`, async () => {
      const { r, waited, sets, flag } = await unsettled(state, () => true);
      // Named as unsettled, never as unequal fingerprints.
      expect(checkOf(r, "fingerprint-equal-bytes")).toMatchObject({ result: "fail", detail: `set ${KEYS.undeclared}: exit 1, state ${state}, after 4 same-operation replay(s)` });
      expect(sets.length).toBe(5);
      expect(sets.every((s) => s.body?.state === state)).toBe(true);
      const id = sets[0]!.body?.operationId;
      for (const s of sets.slice(1)) expect([flag(s.args, "--operation-id"), s.body?.operationId, flag(s.args, "--file")]).toEqual([id, id, flag(sets[0]!.args, "--file")]);
      expect(waited).toBe(10_000);
      expect(checkOf(r, "selected-usage").result).toBe("not_run");
      expect(checkOf(r, "no-disclosure").result).toBe("pass");
    });
  }

  it("a concurrent writer's replays are counted as replays, never as conflicts", async () => {
    const { r, sets } = await unsettled("index_pending", (n) => n < 1, { key: KEYS.concurrent[1] });
    expect(sets.map((s) => s.body?.state)).toEqual(["index_pending", "committed"]);
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "pass", detail: "confirmed: 2; conflicts observed: 0; same-operation replays: 1" });
  });

  // Broken controls: a replay answered for another operation, or unreadably, is never taken as settled or replayed on.
  // Only the reply is rewritten (the broker did commit), so the exit stays 0.
  for (const [what, rewrite, shown] of [
    ["committed for another operation id", (out: string) => JSON.stringify({ ...JSON.parse(out), operationId: "00000000-0000-4000-8000-000000000000" }), "committed"],
    ["pending for another operation id", (out: string) => JSON.stringify({ ...JSON.parse(out), state: "index_pending", operationId: "00000000-0000-4000-8000-000000000000" }), "index_pending"],
    ["with no readable reply", () => "", "other"],
  ] as const) {
    it(`a replay answered ${what} fails fingerprint-equal-bytes without another replay`, async () => {
      const { r, sets } = await unsettled("index_pending", (n) => n < 1, { rewrite: (out, n) => (n === 1 ? rewrite(out) : out) });
      expect(sets.length).toBe(2);
      expect(checkOf(r, "fingerprint-equal-bytes")).toMatchObject({ result: "fail", detail: `set ${KEYS.undeclared}: exit 0, state ${shown}, after 1 same-operation replay(s)` });
    });
  }

  // Broken controls: a first pending reply that does not name this operation (an empty or non-canonical id, another
  // key or recipe) is never replayed, so no new operation is written; it fails as unsettled.
  for (const [what, change] of [
    ["an empty operation id", { operationId: "" }],
    ["a non-canonical operation id", { operationId: "not-an-operation-id" }],
    ["another key", { key: KEYS.declared }],
    ["another recipe", { recipe: "other-recipe" }],
  ] as const) {
    it(`a pending reply naming ${what} is not replayed and writes nothing new`, async () => {
      const { h, r, sets } = await unsettled("index_pending", () => true, { rewrite: (out, n) => (n === 0 ? JSON.stringify({ ...JSON.parse(out), ...change }) : out) });
      // The broker recorded two operations only (each is recorded before any write): the declared key's set and this one.
      expect([...h.w.s3.objects.keys()].filter((k) => k.startsWith("workload-secrets/operations/")).length).toBe(2);
      expect(sets.length).toBe(1);
      expect(checkOf(r, "fingerprint-equal-bytes")).toMatchObject({ result: "fail", detail: `set ${KEYS.undeclared}: exit 1, state index_pending` });
      expect(checkOf(r, "selected-usage").result).toBe("not_run");
    });
  }

  it("a committed reply with an empty operation id fails set-list, so the replay check never sends it as a new operation", async () => {
    const { h, r, sets } = await unsettled("index_pending", () => false, { key: KEYS.declared, rewrite: (out, n) => (n === 0 ? JSON.stringify({ ...JSON.parse(out), operationId: "" }) : out) });
    expect([...h.w.s3.objects.keys()].filter((k) => k.startsWith("workload-secrets/operations/")).length).toBe(1);
    expect(sets.length).toBe(1);
    expect(checkOf(r, "set-list")).toMatchObject({ result: "fail", detail: `set ${KEYS.declared}: exit 0, state committed` });
  });

  type OperationRecord = { operationId: string; key: string; baseVersionId: string | null; state: string; supersededBy?: string };
  const records = (h: Awaited<ReturnType<typeof harness>>) =>
    [...h.w.s3.objects].filter(([k]) => k.startsWith("workload-secrets/operations/")).map(([, o]) => JSON.parse(o.body) as OperationRecord);

  /**
   * concurrent-writes as a live run met it, on the real broker: B's set is promoted but its catalog update fails
   * (index_pending); A, released once B has answered, builds on B's version and commits, which marks B superseded;
   * B's same-operation replay, released once A has returned, then settles superseded. `beforeInventory` runs once
   * both writers returned, before the inventory the check reads; `rewrite` changes B's replay reply.
   */
  const supersededConcurrent = async (opts: { beforeInventory?: (h: Awaited<ReturnType<typeof harness>>) => void; rewrite?: (body: Record<string, unknown>) => Record<string, unknown> } = {}) => {
    const h = await harness();
    let armed = false;
    let promoted = false;
    h.w.asm.after = (op) => void (armed && op === "UpdateSecretVersionStage" && (promoted = true));
    h.w.s3.failPut = (key) => armed && promoted && key.endsWith("catalog.json");
    let aCalls = 0;
    let bAnswered!: () => void;
    const bFirst = new Promise<void>((r) => (bAnswered = r));
    let aDone!: () => void;
    const aReturned = new Promise<void>((r) => (aDone = r));
    const b: { args: string[]; body: { state?: string; operationId?: string } }[] = [];
    let injected = false;
    const cli = h.io.cli;
    const ordered: Cli = async (args) => {
      const setOf = args[1] === "set" ? args[2] : undefined;
      const concurrentA = setOf === KEYS.concurrent[0] && ++aCalls === 2;
      const isB = setOf === KEYS.concurrent[1];
      if (concurrentA) await bFirst;
      if (isB && b.length === 1) await aReturned;
      if (opts.beforeInventory && !injected && b.length === 2 && args.join(" ") === "secrets list --json") {
        injected = true;
        opts.beforeInventory(h);
      }
      armed = isB && b.length === 0;
      const r = await cli(args);
      armed = false;
      if (concurrentA) aDone();
      if (!isB) return r;
      const body = b.length === 1 && opts.rewrite ? opts.rewrite(JSON.parse(r.stdout)) : JSON.parse(r.stdout);
      b.push({ args, body });
      if (b.length === 1) bAnswered();
      return { ...r, stdout: JSON.stringify(body) };
    };
    const { value: r } = await withFakeDelays<Result>(() => qualify(h.opts, { ...h.io, cli: ordered }));
    return { h, r, b, injected };
  };

  it("a concurrent write superseded by the other writer, its key kept in the final bundle, passes concurrent-writes", async () => {
    const { h, r, b } = await supersededConcurrent();
    const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
    expect(b.map((x) => x.body.state)).toEqual(["index_pending", "superseded"]);
    const bId = b[0]!.body.operationId!;
    expect([flag(b[1]!.args, "--operation-id"), b[1]!.body.operationId, flag(b[1]!.args, "--file")]).toEqual([bId, bId, flag(b[0]!.args, "--file")]);
    // The broker's own records: A built on B's version and marked B superseded by it.
    const bRec = records(h).find((x) => x.operationId === bId)!;
    const aRec = records(h).find((x) => x.operationId === bRec.supersededBy)!;
    expect([aRec.key, aRec.baseVersionId, aRec.state]).toEqual([KEYS.concurrent[0], bId, "committed"]);
    expect(Object.keys(JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string>).sort()).toEqual([KEYS.declared, KEYS.undeclared, ...KEYS.concurrent].sort());
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "pass", detail: "confirmed: 2 (superseded: 1); conflicts observed: 0; same-operation replays: 1" });
    expect(h.result(r)).toEqual(Object.fromEntries(CHECKS.map((c: string) => [c, "pass"])));
  });

  // Broken controls: superseded is accepted only with the final bundle still holding that write's bytes, and only for
  // a reply that names that operation.
  for (const [what, change] of [
    ["missing", (b: Record<string, string>) => delete b[KEYS.concurrent[1]]],
    ["overwritten", (b: Record<string, string>) => (b[KEYS.concurrent[1]] = "synthetic overwrite")],
  ] as const) {
    it(`a superseded concurrent write whose key is ${what} in the final bundle fails concurrent-writes`, async () => {
      const { r, b, injected } = await supersededConcurrent({
        beforeInventory: (h) => {
          const bundle = JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string>;
          change(bundle);
          h.w.asm.seed(PREFIX + RECIPE, bundle);
        },
      });
      expect([b[1]!.body.state, injected]).toEqual(["superseded", true]);
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: expect.stringContaining("lost an accepted change") });
    });
  }
  for (const [what, change, shown] of [
    ["another key", { key: KEYS.concurrent[0] }, "superseded"],
    ["another operation id", { operationId: "00000000-0000-4000-8000-000000000000" }, "superseded"],
    ["an empty operation id", { operationId: "" }, "superseded"],
  ] as const) {
    it(`a superseded reply naming ${what} fails concurrent-writes`, async () => {
      const { r } = await supersededConcurrent({ rewrite: (body) => ({ ...body, ...change }) });
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: `set ${KEYS.concurrent[1]}: exit 0, state ${shown}, after 1 same-operation replay(s)` });
    });
  }

  it("superseded is accepted only by concurrent-writes: a superseded equal-bytes set fails fingerprint-equal-bytes", async () => {
    const h = await harness();
    let armed = false;
    let promoted = false;
    h.w.asm.after = (op) => void (armed && op === "UpdateSecretVersionStage" && (promoted = true));
    h.w.s3.failPut = (key) => armed && promoted && key.endsWith("catalog.json");
    const states: (string | undefined)[] = [];
    const cli = h.io.cli;
    const another: Cli = async (args) => {
      const undeclared = args[1] === "set" && args[2] === KEYS.undeclared;
      // Another writer commits on top of the accepted, unindexed version before the replay.
      if (undeclared && states.length === 1) await h.io.broker.setWorkloadSecret({ recipe: RECIPE, key: KEYS.concurrent[1], operationId: randomUUID(), value: "synthetic other writer" });
      armed = undeclared && states.length === 0;
      const r = await cli(args);
      armed = false;
      if (undeclared) states.push(JSON.parse(r.stdout).state);
      return r;
    };
    const { value: r } = await withFakeDelays<Result>(() => qualify(h.opts, { ...h.io, cli: another }));
    expect(states).toEqual(["index_pending", "superseded"]);
    expect(checkOf(r, "fingerprint-equal-bytes")).toMatchObject({ result: "fail", detail: `set ${KEYS.undeclared}: exit 0, state superseded, after 1 same-operation replay(s)` });
  });
  /**
   * concurrent-writes when the provider's compare refuses one writer, on the real broker and FakeAsm's native
   * compare: B stages its candidate, and right after B's last check of the base (before its promotion) A runs
   * whole and commits. B's promotion, conditional on the base, is refused; a promotion was sent, so B is unconfirmed
   * and stays so through every same-operation replay, as the broker documents. `seedB`: B already holds an earlier
   * value. `beforeInventory` runs once both writers returned, before the inventory the check reads.
   */
  const casLoser = async (opts: { seedB?: boolean; beforeBaseline?: (h: Awaited<ReturnType<typeof harness>>) => void; beforeInventory?: (h: Awaited<ReturnType<typeof harness>>) => void; rewrite?: (key: string, body: Record<string, unknown>) => Record<string, unknown> } = {}) => {
    const h = await harness();
    if (opts.seedB) h.w.asm.seed(PREFIX + RECIPE, { [KEYS.concurrent[1]]: "synthetic earlier value" });
    let phase = false;
    let staged = false;
    let raced = false;
    let release!: () => void;
    const aGate = new Promise<void>((r) => (release = r));
    let aDone!: () => void;
    const aReturned = new Promise<void>((r) => (aDone = r));
    h.w.asm.after = async (op) => {
      if (!phase) return;
      if (op === "PutSecretValue" && !staged) staged = true;
      else if (op === "DescribeSecret" && staged && !raced) {
        raced = true;
        release();
        await aReturned;
      }
    };
    let aCalls = 0;
    let fullLists = 0;
    let injected = false;
    const b: { state?: string; operationId?: string }[] = [];
    const cli = h.io.cli;
    const ordered: Cli = async (args) => {
      const setOf = args[1] === "set" ? args[2] : undefined;
      const concurrentA = setOf === KEYS.concurrent[0] && ++aCalls === 2;
      if (setOf === KEYS.concurrent[1]) phase = true;
      if (concurrentA) await aGate;
      // The second full inventory is the one taken just before the concurrent writes (the first is the fixture check).
      if (args.join(" ") === "secrets list --json" && ++fullLists === 2) opts.beforeBaseline?.(h);
      if (opts.beforeInventory && !injected && b.length === 5 && args.join(" ") === "secrets list --json") {
        injected = true;
        opts.beforeInventory(h);
      }
      const r = await cli(args);
      if (concurrentA) aDone();
      if (!concurrentA && setOf !== KEYS.concurrent[1]) return r;
      const body = JSON.parse(r.stdout);
      if (setOf === KEYS.concurrent[1]) b.push(body);
      return opts.rewrite ? { ...r, stdout: JSON.stringify(opts.rewrite(setOf!, body)) } : r;
    };
    const { value: r } = await withFakeDelays<Result>(() => qualify(h.opts, { ...h.io, cli: ordered }));
    return { h, r, b, injected, bundle: () => JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string> };
  };

  for (const [before, seedB, current] of [
    ["absent", false, "baseline absent"],
    ["present", true, "baseline"],
  ] as const) {
    it(`a writer the provider's compare refuses stays unconfirmed, its key as before (${before}), and concurrent-writes passes on the confirmed one`, async () => {
      const { h, r, b, bundle } = await casLoser({ seedB });
      expect(b.map((x) => x.state)).toEqual(Array(5).fill("unconfirmed"));
      const bId = b[0]!.operationId!;
      expect(b.every((x) => x.operationId === bId)).toBe(true);
      // The native compare refused B's promotion: A's version is current; B never wrote under another operation.
      expect(h.w.asm.calls.some((c) => c.op === "UpdateSecretVersionStage" && c.input.MoveToVersionId === bId)).toBe(true);
      const aRec = records(h).find((x) => x.key === KEYS.concurrent[0] && x.state === "committed" && x.operationId === h.w.asm.holder(PREFIX + RECIPE));
      expect(aRec).toBeDefined();
      expect(records(h).filter((x) => x.key === KEYS.concurrent[1]).map((x) => x.operationId)).toEqual([bId]);
      expect(bundle()[KEYS.concurrent[1]]).toBe(seedB ? "synthetic earlier value" : undefined);
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "pass", detail: `confirmed: 1; unconfirmed: 1 (current: ${current}); conflicts observed: 0; same-operation replays: 4` });
      expect(h.result(r)).toEqual(Object.fromEntries(CHECKS.map((c: string) => [c, "pass"])));
    });
  }

  // Broken controls for the refused writer: the confirmed winner lost, or the unconfirmed key at a value it never had
  // (a third value, or a previous value gone), fail concurrent-writes.
  for (const [what, seedB, change, detail] of [
    ["the confirmed winner's key lost", false, (x: Record<string, string>) => delete x[KEYS.concurrent[0]], "lost an accepted change"],
    ["a third value for the unconfirmed key (absent before)", false, (x: Record<string, string>) => (x[KEYS.concurrent[1]] = "synthetic third value"), `${KEYS.concurrent[1]}: unconfirmed, and its current value is neither its value before the writes nor the one requested`],
    ["a third value for the unconfirmed key (present before)", true, (x: Record<string, string>) => (x[KEYS.concurrent[1]] = "synthetic third value"), `${KEYS.concurrent[1]}: unconfirmed, and its current value is neither its value before the writes nor the one requested`],
    ["the unconfirmed key's previous value missing", true, (x: Record<string, string>) => delete x[KEYS.concurrent[1]], `${KEYS.concurrent[1]}: unconfirmed, and its current value is neither its value before the writes nor the one requested`],
  ] as const) {
    it(`a refused writer with ${what} fails concurrent-writes`, async () => {
      const { r, b, injected } = await casLoser({
        seedB,
        beforeInventory: (h) => {
          const x = JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string>;
          change(x);
          h.w.asm.seed(PREFIX + RECIPE, x);
        },
      });
      expect([b.at(-1)?.state, injected]).toEqual(["unconfirmed", true]);
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: expect.stringContaining(detail) });
    });
  }

  // Broken controls: the refused writer's replies (or the confirmed winner's) keep their state and operation id but
  // carry malformed metadata; with the key otherwise as before, that is insufficient evidence and fails, with no
  // further write and no new operation.
  for (const [what, change] of [
    ["no fingerprint", (x: Record<string, unknown>) => ({ ...x, fingerprint: undefined })],
    ["a fingerprint with an invalid domain", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), domain: "not-a-domain" } })],
    ["a fingerprint with an invalid digest", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), digest: "abc" } })],
    ["a fingerprint with another algorithm", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), algorithm: "sha256" } })],
    ["a fingerprint with an extra field", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), value: "synthetic" } })],
    ["a numeric fingerprint domain", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), domain: 1234567890123456 } })],
    ["an array fingerprint domain", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), domain: [(x.fingerprint as { domain: string }).domain] } })],
    ["an array fingerprint digest", (x: Record<string, unknown>) => ({ ...x, fingerprint: { ...(x.fingerprint as object), digest: [(x.fingerprint as { digest: string }).digest] } })],
    ["another bundle's secret id", (x: Record<string, unknown>) => ({ ...x, secretId: `${PREFIX}other-recipe` })],
    ["no secret id", (x: Record<string, unknown>) => ({ ...x, secretId: undefined })],
  ] as const) {
    it(`a refused writer whose replies carry ${what} fails concurrent-writes as insufficient evidence, its key as before`, async () => {
      const { h, r, b, bundle } = await casLoser({ seedB: true, rewrite: (key, body) => (key === KEYS.concurrent[1] ? change(body) : body) });
      const bId = b[0]!.operationId!;
      expect([b.length, b.every((x) => x.state === "unconfirmed" && x.operationId === bId)]).toEqual([5, true]);
      expect(records(h).filter((x) => x.key === KEYS.concurrent[1]).map((x) => x.operationId)).toEqual([bId]);
      expect(bundle()[KEYS.concurrent[1]]).toBe("synthetic earlier value");
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: `set ${KEYS.concurrent[1]}: exit 1, state unconfirmed, after 4 same-operation replay(s): insufficient evidence` });
    });
  }

  it("a confirmed winner whose reply names another bundle's secret id fails concurrent-writes", async () => {
    const { r } = await casLoser({ seedB: true, rewrite: (key, body) => (key === KEYS.concurrent[0] ? { ...body, secretId: `${PREFIX}other-recipe` } : body) });
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: `set ${KEYS.concurrent[0]}: exit 0, state committed` });
  });

  // Broken controls: after the race, the fixture bundle is no longer fully listable. B gets a non-string value the
  // broker cannot list (counted in the bundle's unlisted, with no row), or the bundle's text is not JSON (invalid). An
  // absent row is then not proof of absence, so concurrent-writes fails, though A and the unrelated keys are intact.
  for (const [what, corrupt] of [
    ["a non-string value for the unconfirmed key", (h: Awaited<ReturnType<typeof harness>>) => h.w.asm.seed(PREFIX + RECIPE, { ...(JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as object), [KEYS.concurrent[1]]: 42 })],
    ["a bundle whose text is not JSON", (h: Awaited<ReturnType<typeof harness>>) => h.w.asm.seed(PREFIX + RECIPE, undefined, "synthetic invalid text")],
  ] as const) {
    it(`a refused writer, absent before, with ${what} after the race fails concurrent-writes`, async () => {
      const { r, b, injected } = await casLoser({ beforeInventory: corrupt });
      expect([b.at(-1)?.state, injected]).toEqual(["unconfirmed", true]);
      expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: "the fixture bundle is not present and fully listable after the concurrent writes" });
    });
  }

  it("a fixture bundle with an unlisted value just before the concurrent writes fails concurrent-writes before any write", async () => {
    const { h, r, b } = await casLoser({ beforeBaseline: (h) => h.w.asm.seed(PREFIX + RECIPE, { ...(JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as object), [KEYS.concurrent[1]]: 42 }) });
    expect(b).toEqual([]);
    // No concurrent operation was recorded: only the fingerprint check's earlier set of A.
    expect(records(h).filter((x) => KEYS.concurrent.includes(x.key)).map((x) => x.key)).toEqual([KEYS.concurrent[0]]);
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: "the fixture bundle is not present and fully listable before the concurrent writes" });
  });

  it("concurrent writes that all stay unconfirmed fail concurrent-writes: nothing was confirmed", async () => {
    const h = await harness();
    let phase = false;
    // Every promotion fails once the concurrent writes begin: each stays staged on its base, unconfirmed.
    h.w.asm.before = (op) => {
      if (phase && op === "UpdateSecretVersionStage") throw awsError("InternalServiceError", 500);
    };
    let aCalls = 0;
    const cli = h.io.cli;
    const failing: Cli = async (args) => {
      if (args[1] === "set" && (args[2] === KEYS.concurrent[1] || (args[2] === KEYS.concurrent[0] && ++aCalls === 2))) phase = true;
      return cli(args);
    };
    const { value: r } = await withFakeDelays<Result>(() => qualify(h.opts, { ...h.io, cli: failing }));
    const unconfirmed = (k: string) => `set ${k}: exit 1, state unconfirmed, after 4 same-operation replay(s)`;
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: `no concurrent write was confirmed: ${unconfirmed(KEYS.concurrent[0])}; ${unconfirmed(KEYS.concurrent[1])}` });
  });

  it("a concurrent write left index_pending through every replay fails concurrent-writes", async () => {
    const { r } = await unsettled("index_pending", () => true, { key: KEYS.concurrent[1] });
    expect(checkOf(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: `set ${KEYS.concurrent[1]}: exit 1, state index_pending, after 4 same-operation replay(s)` });
  });
});


describe("the probes' AWS calls (awsClient, with the CLI's signer and init's awsDenialProof)", () => {
  const canary = "pylot fixture 0123456789abcdef";
  const client = (reply: (body: string) => Response, seen: { auth?: string; target?: string }[] = []) =>
    awsClient({
      signRequest,
      awsDenialProof,
      credentials: { accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" },
      region: "us-east-1",
      fetch: async (_url: string, init: RequestInit) => {
        const h = init.headers as Record<string, string>;
        seen.push({ auth: h.authorization, target: h["x-amz-target"] });
        return reply(String(init.body));
      },
    });

  it("signs with the given key and keeps a known code, never the reply's text", async () => {
    const seen: { auth?: string; target?: string }[] = [];
    const denied = client(() => new Response(JSON.stringify({ __type: "AccessDeniedException", message: canary }), { status: 400 }), seen);
    expect(await denied("secretsmanager", "GetSecretValue", { SecretId: "x" })).toEqual({ status: 400, code: "AccessDenied", denied: true });
    expect(seen[0]).toMatchObject({ auth: expect.stringMatching(/^AWS4-HMAC-SHA256 Credential=AKIDSYNTHETIC\/\d{8}\/us-east-1\/secretsmanager\/aws4_request/), target: "secretsmanager.GetSecretValue" });
    const missing = client(() => new Response(JSON.stringify({ __type: "ResourceNotFoundException" }), { status: 400 }));
    expect(await missing("secretsmanager", "DescribeSecret", { SecretId: "x" })).toEqual({ status: 400, code: "ResourceNotFoundException", denied: false });
    const granted = client(() => new Response(JSON.stringify({ SecretString: canary }), { status: 200 }));
    expect(JSON.stringify(await granted("secretsmanager", "GetSecretValue", { SecretId: "x" }))).not.toContain(canary);
  });

  it("an error type, header or STS code that quotes the request becomes HTTP<status>", async () => {
    const echo = (body: string) => JSON.parse(body).SecretString as string;
    const header = client((b) => new Response("{}", { status: 400, headers: { "x-amzn-errortype": `${echo(b)}:http://internal` } }));
    const typed = client((b) => new Response(JSON.stringify({ __type: `com.amazon#${echo(b)}` }), { status: 400 }));
    for (const call of [header, typed]) expect(await call("secretsmanager", "PutSecretValue", { SecretId: "x", SecretString: canary })).toEqual({ status: 400, code: "HTTP400", denied: false });
    const sts = client(() => new Response(`<ErrorResponse><Error><Code>${canary}</Code></Error></ErrorResponse>`, { status: 400 }));
    expect(await sts("sts", "GetCallerIdentity")).toEqual({ status: 400, code: "HTTP400", denied: false });
    const ok = client(() => new Response(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/op</Arn><Account>${ACCOUNT}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`, { status: 200 }));
    expect(await ok("sts", "GetCallerIdentity")).toEqual({ status: 200, arn: `arn:aws:iam::${ACCOUNT}:user/op`, account: ACCOUNT });
  });
});

describe("direct-asm-denied through the real awsClient: only an explicit denial proves it", () => {
  /** Every Secrets Manager call answers reply(); STS answers the operator's identity. */
  const viaClient = async (reply: () => Response) => {
    const h = await harness();
    const aws = awsClient({
      signRequest,
      awsDenialProof,
      credentials: { accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" },
      region: "us-east-1",
      fetch: async (url: string) =>
        new globalThis.URL(url).hostname.startsWith("sts.")
          ? new Response(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::${ACCOUNT}:user/${NS}-operator</Arn><Account>${ACCOUNT}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`, { status: 200 })
          : reply(),
    });
    return qualify(h.opts, { ...h.io, aws });
  };
  const check = (r: { checks: { id: string; result: string; detail?: string }[] }) => r.checks.find((c) => c.id === "direct-asm-denied")!;

  it("an explicit AccessDenied or AccessDeniedException passes", async () => {
    for (const reply of [
      () => new Response(JSON.stringify({ __type: "AccessDeniedException", message: "synthetic" }), { status: 400 }),
      () => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }),
    ])
      expect(check(await viaClient(reply)).result).toBe("pass");
  });

  it("a 403 signature mismatch, an unclassified 403 page or a lookalike code is no denial proof", async () => {
    for (const [reply, shown] of [
      [() => new Response(JSON.stringify({ __type: "SignatureDoesNotMatch", message: "synthetic" }), { status: 403 }), "SignatureDoesNotMatch"],
      [() => new Response("<html><body>Forbidden</body></html>", { status: 403, headers: { "content-type": "text/html" } }), "HTTP 403"],
      [() => new Response(JSON.stringify({ __type: "AccessDeniedExceptionLookalike" }), { status: 400 }), "HTTP 400"],
    ] as const) {
      const c = check(await viaClient(reply));
      expect(c.result).toBe("fail");
      expect(c.detail).toContain(`GetSecretValue: ${shown}`);
    }
  });
});

describe("broken controls: each defect fails its own check", () => {
  const failed = (r: { checks: { id: string; result: string; detail?: string }[] }, id: string) => r.checks.find((c) => c.id === id)!;

  it("an operator that can read a secret directly fails direct-asm-denied", async () => {
    const h = await harness();
    const aws = h.io.aws;
    const r = await qualify(h.opts, { ...h.io, aws: (async (s, a, b) => (s === "secretsmanager" && a === "GetSecretValue" && String(b?.SecretId).includes("outside") ? { status: 200 } : aws(s, a, b))) as Aws });
    expect(failed(r, "direct-asm-denied")).toMatchObject({ result: "fail", detail: expect.stringContaining("outside sentinel GetSecretValue: allowed") });
  });

  it("a missing sentinel is never denial proof", async () => {
    const h = await harness();
    const aws = h.io.aws;
    const r = await qualify(h.opts, { ...h.io, aws: (async (s, a, b) => (s === "secretsmanager" && String(b?.SecretId).includes("protected") ? { status: 400, code: "ResourceNotFoundException" } : aws(s, a, b))) as Aws });
    expect(failed(r, "direct-asm-denied")).toMatchObject({ result: "fail", detail: expect.stringContaining("no denial proof") });
  });

  it("a session granted from the old layout fails legacy-no-fallback", async () => {
    const h = await harness();
    const createSession = h.io.broker.createSession;
    const broker = { ...h.io.broker, createSession: async (req: { recipe: string }) => (req.recipe === RECIPE ? { token: "synthetic" } : createSession(req as never)) };
    const r = await qualify(h.opts, { ...h.io, broker });
    expect(failed(r, "legacy-no-fallback")).toMatchObject({ result: "fail" });
  });

  it("a crafted recipe name the broker accepts fails broker-crafted-refused", async () => {
    const h = await harness();
    const list = h.io.broker.listWorkloadSecrets;
    const broker = { ...h.io.broker, listWorkloadSecrets: async (req: { recipe?: string }) => (req.recipe?.startsWith("arn:") ? { rows: [] } : list(req as never)) };
    const r = await qualify(h.opts, { ...h.io, broker });
    expect(failed(r, "broker-crafted-refused")).toMatchObject({ result: "fail", detail: expect.stringContaining("list: accepted") });
  });

  it("a crafted name answered not_found instead of refused fails broker-crafted-refused (absence is not denial)", async () => {
    const h = await harness();
    const set = h.io.broker.setWorkloadSecret;
    const broker = { ...h.io.broker, setWorkloadSecret: async (req: { recipe: string }) => (req.recipe.includes("/") ? Promise.reject(new BrokerError(404, "not found", "not_found")) : set(req as never)) };
    const r = await qualify(h.opts, { ...h.io, broker });
    expect(failed(r, "broker-crafted-refused")).toMatchObject({ result: "fail", detail: expect.stringContaining("set: HTTP 404 not_found") });
  });

  it("orphan claimed with incomplete coverage fails selected-usage", async () => {
    const h = await harness();
    const cli = h.io.cli;
    const falsified: Cli = async (args) => {
      const r = await cli(args);
      if (args[1] !== "list" || args[2] !== KEYS.undeclared) return r;
      const j = JSON.parse(r.stdout);
      j.coverage.assignments = "incomplete";
      return { ...r, stdout: JSON.stringify(j) };
    };
    const r = await qualify(h.opts, { ...h.io, cli: falsified });
    expect(failed(r, "selected-usage").result).toBe("fail");
    expect(failed(r, "replay").result).toBe("not_run");
  });

  // Either writer may land last, so the loss is injected only once both have returned, before the inventory the
  // check reads. "b-first" holds A's concurrent write until B returned: the order a fast B produces by chance.
  for (const order of ["natural", "b-first"] as const) {
    it(`a lost key after concurrent writes fails concurrent-writes (${order} order)`, async () => {
      const h = await harness();
      const cli = h.io.cli;
      let bDone!: () => void;
      const bReturned = new Promise<void>((r) => (bDone = r));
      // A is set twice (the fingerprint check, then concurrently with B); B once, concurrently.
      let aCalls = 0;
      let concurrentReturned = 0;
      let injected = false;
      const lossy: Cli = async (args) => {
        const setOf = args[1] === "set" ? args[2] : undefined;
        const concurrentA = setOf === KEYS.concurrent[0] && ++aCalls === 2;
        const concurrent = concurrentA || setOf === KEYS.concurrent[1];
        if (order === "b-first" && concurrentA) await bReturned;
        if (!injected && concurrentReturned === 2 && args[1] === "list" && args[2] === "--json") {
          injected = true;
          // Replaced outside the condition: the first concurrent key is gone.
          const b = JSON.parse(h.w.asm.current(PREFIX + RECIPE)!) as Record<string, string>;
          delete b[KEYS.concurrent[0]];
          h.w.asm.seed(PREFIX + RECIPE, b);
        }
        const r = await cli(args);
        if (concurrent) concurrentReturned++;
        if (setOf === KEYS.concurrent[1]) bDone();
        return r;
      };
      const r = await qualify(h.opts, { ...h.io, cli: lossy });
      expect(injected).toBe(true);
      expect(failed(r, "concurrent-writes")).toMatchObject({ result: "fail", detail: expect.stringContaining("lost an accepted change") });
    });
  }

  it("output that echoes the value file fails no-disclosure", async () => {
    const h = await harness();
    const cli = h.io.cli;
    const echoing: Cli = async (args) => {
      const r = await cli(args);
      const i = args.indexOf("--file");
      return i < 0 ? r : { ...r, stdout: r.stdout, stderr: r.stderr + (await readFile(args[i + 1]!, "utf8")) };
    };
    const r = await qualify(h.opts, { ...h.io, cli: echoing });
    expect(failed(r, "no-disclosure").result).toBe("fail");
  });

  it("provider and broker error codes that quote a request never reach the checks or the receipt", async () => {
    const h = await harness();
    const quoted: string[] = [];
    // Replies whose error code is the request's own value, as a hostile or broken endpoint could answer.
    const aws: Aws = async (service, action, body) => {
      if (action !== "PutSecretValue") return h.io.aws(service, action, body);
      quoted.push(String(body?.SecretString));
      return { status: 400, code: String(body?.SecretString) };
    };
    const setWorkloadSecret = async (req: { value: string }) => {
      quoted.push(req.value);
      throw new BrokerError(400, "refused", req.value);
    };
    const r = await qualify(h.opts, { ...h.io, aws, broker: { ...h.io.broker, setWorkloadSecret } });
    const published = JSON.stringify(receipt(r));
    expect(quoted.length).toBeGreaterThan(0);
    for (const v of quoted) expect(published).not.toContain(v);
    expect(failed(r, "direct-asm-denied")).toMatchObject({ result: "fail", detail: expect.stringContaining("PutSecretValue: HTTP 400") });
    expect(failed(r, "no-disclosure").result).toBe("pass");
  });

  it("a fixture recipe whose bundle holds other keys is refused before any write", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + RECIPE, { REAL_TOKEN: "synthetic" });
    const r = await qualify(h.opts, h.io);
    expect(failed(r, "fixture")).toMatchObject({ result: "fail", detail: expect.stringContaining("dedicated recipe") });
    expect(JSON.parse(h.w.asm.current(PREFIX + RECIPE)!)).toEqual({ REAL_TOKEN: "synthetic" });
    expect(failed(r, "no-disclosure").result).toBe("not_run");
  });
});
