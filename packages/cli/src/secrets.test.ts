import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PREFIX, event, operatorFetch, world } from "@pylot-devboxes/broker/test-support/aws-fakes";
import { BROKER_ROUTES, workloadDeclaration, WORKLOAD_SECRET_VALUE_MAX_BYTES, type BuildRef, type DevboxInfo, type DevboxProvider, type WorkloadSecretFingerprint } from "@pylot-devboxes/core";
import { run, type Deps } from "./app.js";
import { sigv4BrokerClient } from "./broker-client.js";
import { profileConfig, type CliConfig, type LoadedConfig, type RegionProfile } from "./config.js";
import { createMcpServer, type McpRegions } from "./mcp/server.js";
import { fsRecipeStore } from "./recipes.js";
import { fingerprintLabels, parseSecretSelector, readSecretValueFile } from "./secrets.js";

/**
 * `pylot secrets` and the MCP secrets tools, end to end: the real CLI program
 * and MCP server, the real IAM-signed broker client and the real operator
 * broker (Secrets Manager and S3 faked at the SDK boundary), recipes from YAML
 * files and value files on disk. Every value here is synthetic.
 */

/** Set by a test: an opened handle reports this size, as a file that grows after it was checked does. */
const statSize: { lie?: number } = vi.hoisted(() => ({}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const fh = await real.open(...args);
      if (statSize.lie === undefined) return fh;
      const stat = fh.stat.bind(fh);
      return Object.assign(fh, { stat: async () => Object.assign(await stat(), { size: statSize.lie }) });
    },
  };
});

const URL = "https://operator.lambda-url.us-east-1.on.aws";
const T0 = new Date("2026-06-01T00:00:00Z");
const SHARED = "synthetic-shared-token";

const yaml = (name: string, secrets: string[]) => `name: ${name}\nrepos:\n  - repo: acme/${name}\nsecrets:\n${secrets.map((s) => `  ${s}: env`).join("\n")}\n`;

async function tmp(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

const mkfifo = (path: string) => execFileSync("mkfifo", [path]);
/** Settles within ms or fails the test: a read that blocks on a FIFO must not hang the suite. */
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms))]);
}

async function harness(opts: { recipes?: Record<string, string[]> } = {}) {
  const w = world();
  const dir = await tmp("pd-secrets-recipes-");
  for (const [name, secrets] of Object.entries(opts.recipes ?? { web: ["VERCEL_TOKEN", "DATABASE_URL"], site: ["VERCEL_TOKEN"], api: ["API_KEY"] })) await writeFile(join(dir, `${name}.yaml`), yaml(name, secrets));
  const files = await tmp("pd-secrets-files-");
  /** Every request that reached the operator URL, by path. */
  const requests: string[] = [];
  /** Fault injection at the transport: after the broker handled the request, the reply is lost. */
  const net: { loseReply?: (path: string) => boolean; refuse?: (path: string, body: string) => Error | Response | undefined } = {};
  const served = operatorFetch(w.operator);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new globalThis.URL(String(input)).pathname;
    requests.push(path);
    const refused = net.refuse?.(path, String(init?.body ?? ""));
    if (refused instanceof Response) return refused;
    if (refused) throw refused;
    const res = await served(input, init);
    if (net.loseReply?.(path)) throw new TypeError("fetch failed");
    return res;
  }) as typeof globalThis.fetch;
  const broker = sigv4BrokerClient({ url: URL, credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch, clientVersion: "9.9.9" });
  const devboxes: DevboxInfo[] = [];
  const builds: BuildRef[] = [];
  const fail: { list?: Error } = {};
  const provider = {
    name: "fake",
    async list() {
      if (fail.list) throw fail.list;
      return devboxes;
    },
    async listBuilds() {
      return builds;
    },
  } as unknown as DevboxProvider;
  const recipes = fsRecipeStore(dir);
  const config: CliConfig = { provider: "microsandbox", recipesDir: dir, region: "us-east-1", brokerOperatorUrl: URL } as CliConfig;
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
    recipes,
    clock: { now: () => new Date(), sleep: async () => undefined },
    out: { write: (s) => void stdout.push(s), error: (s) => void stderr.push(s), color: false },
  };
  const cli = async (...args: string[]) => {
    stdout.length = 0;
    stderr.length = 0;
    const code = await run(deps, args);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  };
  const json = async (...args: string[]) => {
    const r = await cli(...args, "--json");
    expect(r.code, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as Record<string, unknown>;
  };
  const mcp = async (env: Record<string, string> = {}, regions?: McpRegions) => {
    const handle = createMcpServer({ version: "9.9.9", config, provider: async () => provider, broker: async () => broker, runtimeClient: deps.runtimeClient, recipes, clock: { now: () => new Date(), sleep: async () => undefined }, env, stateDir: await tmp("pd-secrets-mcp-"), ...(regions ? { regions } : {}) });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await handle.server.connect(serverSide);
    const client = new Client({ name: "claude-code", version: "2.1.285" });
    await client.connect(clientSide);
    const tools = (await client.listTools()).tools;
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<{ content: { text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean }>;
    return { tools, call };
  };
  const file = async (name: string, data: string | Uint8Array) => {
    const p = join(files, name);
    await writeFile(p, data);
    return p;
  };
  const bundle = (recipe: string) => {
    const t = w.asm.current(PREFIX + recipe);
    return t === undefined ? undefined : (JSON.parse(t) as Record<string, string>);
  };
  /** Two region profiles served by the one operator broker (one inventory), each with its own provider. */
  const twoRegions = (): McpRegions => {
    const east: RegionProfile = { name: "east", region: "us-east-1", brokerOperatorUrl: URL };
    const west: RegionProfile = { name: "west", region: "us-west-2", brokerOperatorUrl: URL };
    return { profiles: [east, west], default: east, configFor: (p) => ({ ...config, region: p.region!, brokerOperatorUrl: p.brokerOperatorUrl! }), provider: async () => provider, broker: async () => broker };
  };
  return { w, dir, files, file, requests, net, devboxes, builds, fail, cli, json, mcp, bundle, broker, twoRegions, deps, recipes };
}

type Row = { recipe: string; key: string; fingerprint: WorkloadSecretFingerprint | null; usage: string; gaps: string[]; stored: string; declared: string };
const rowsOf = (j: Record<string, unknown>) => j.rows as Row[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the value file adapter", () => {
  it("reads exact bytes: a byte-order mark, CRLF, trailing newlines and an empty value are kept", async () => {
    const d = await tmp("pd-value-");
    for (const value of ["﻿with-bom\r\n", "two-newlines\n\n", "", "  spaced  ", "ünïcødé ✓"]) {
      const p = join(d, randomUUID());
      await writeFile(p, value, "utf8");
      expect(await readSecretValueFile(p)).toBe(value);
    }
  });

  it("follows a symlink to a regular file, and refuses one to a FIFO", async () => {
    const d = await tmp("pd-value-");
    await writeFile(join(d, "real"), "synthetic-linked");
    await symlink(join(d, "real"), join(d, "link"));
    expect(await readSecretValueFile(join(d, "link"))).toBe("synthetic-linked");
    mkfifo(join(d, "fifo"));
    await symlink(join(d, "fifo"), join(d, "fifo-link"));
    await expect(within(2000, readSecretValueFile(join(d, "fifo-link")))).rejects.toThrow(/not a regular file/);
  });

  it("refuses a directory, a FIFO without a writer (without blocking), a device and a missing file", async () => {
    const d = await tmp("pd-value-");
    await mkdir(join(d, "dir"));
    mkfifo(join(d, "fifo"));
    await expect(readSecretValueFile(join(d, "dir"))).rejects.toThrow(/not a regular file \(directory\)/);
    await expect(within(2000, readSecretValueFile(join(d, "fifo")))).rejects.toThrow(/not a regular file \(FIFO\)/);
    await expect(readSecretValueFile("/dev/zero")).rejects.toThrow(/not a regular file \(character device\)/);
    await expect(readSecretValueFile(join(d, "absent"))).rejects.toThrow(/cannot open .*absent: ENOENT/);
  });

  it("takes at most the value limit, and refuses one byte more", async () => {
    const d = await tmp("pd-value-");
    await writeFile(join(d, "max"), "x".repeat(WORKLOAD_SECRET_VALUE_MAX_BYTES));
    expect((await readSecretValueFile(join(d, "max"))).length).toBe(WORKLOAD_SECRET_VALUE_MAX_BYTES);
    await writeFile(join(d, "over"), "x".repeat(WORKLOAD_SECRET_VALUE_MAX_BYTES + 1));
    await expect(readSecretValueFile(join(d, "over"))).rejects.toThrow(new RegExp(`larger than ${WORKLOAD_SECRET_VALUE_MAX_BYTES} bytes`));
  });

  it("reads at most one byte past the limit, even from a file that grew after its size was checked", async () => {
    const d = await tmp("pd-value-");
    await writeFile(join(d, "grew"), "x".repeat(WORKLOAD_SECRET_VALUE_MAX_BYTES + 4096));
    statSize.lie = 16;
    try {
      await expect(readSecretValueFile(join(d, "grew"))).rejects.toThrow(new RegExp(`larger than ${WORKLOAD_SECRET_VALUE_MAX_BYTES} bytes`));
    } finally {
      delete statSize.lie;
    }
  });

  it("refuses invalid UTF-8 instead of replacing it, and never quotes the file", async () => {
    const d = await tmp("pd-value-");
    const p = join(d, "bad");
    await writeFile(p, Buffer.concat([Buffer.from("synthetic-visible-prefix"), Buffer.from([0xc3, 0x28])]));
    const err = await readSecretValueFile(p).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/not valid UTF-8/);
    expect((err as Error).message).not.toContain("synthetic-visible-prefix");
  });
});

describe("selectors", () => {
  it("an unqualified name selects that key in every recipe; RECIPE/KEY exactly one; nothing else is a selector", () => {
    expect(parseSecretSelector(undefined)).toEqual({});
    expect(parseSecretSelector("VERCEL_TOKEN")).toEqual({ key: "VERCEL_TOKEN" });
    expect(parseSecretSelector("web/VERCEL_TOKEN")).toEqual({ recipe: "web", key: "VERCEL_TOKEN" });
    for (const bad of ["", "web/", "/KEY", "a/b/KEY", "Web/KEY", "web/lower", "arn:aws:secretsmanager:us-east-1:000000000000:secret:x", "../web/KEY", "pylot-devboxes/broker/fingerprint-key", "K".repeat(129)]) {
      expect(() => parseSecretSelector(bad), bad).toThrow(/selector|recipe|key/);
    }
  });
});

describe("fingerprint labels", () => {
  const fp = (digest: string, domain = "0123456789abcdef"): WorkloadSecretFingerprint => ({ algorithm: "hmac-sha256", domain, digest });
  it("abbreviates to at least 12 hex digits, and longer wherever unequal digests would otherwise look alike", () => {
    const a = fp("aaaaaaaaaaaaaaaa" + "1".repeat(48));
    const b = fp("aaaaaaaaaaaaaaaa" + "2".repeat(48));
    const c = fp("c".repeat(64));
    const labels = fingerprintLabels([a, b, c, a, null], "0123456789abcdef");
    expect(labels(a)).toBe(labels(fp(a.digest)));
    expect(labels(a)).not.toBe(labels(b));
    expect(labels(a)).toBe("aaaaaaaaaaaaaaaa1…");
    expect(labels(c)).toBe(`${"c".repeat(17)}…`);
    expect(fingerprintLabels([c], "0123456789abcdef")(c)).toBe("cccccccccccc…");
    expect(labels(null)).toBe("-");
  });
  it("marks a fingerprint from another comparison domain as incomparable", () => {
    const labels = fingerprintLabels([fp("d".repeat(64), "ffffffffffffffff")], "0123456789abcdef");
    expect(labels(fp("d".repeat(64), "ffffffffffffffff"))).toMatch(/other domain/);
  });
});

describe("pylot secrets list (R1-R3)", () => {
  it("lists every registered key; a name lists that key in every recipe with equal values sharing a fingerprint (AE1)", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: SHARED, DATABASE_URL: "synthetic-db" });
    h.w.asm.seed(PREFIX + "site", { VERCEL_TOKEN: SHARED });
    h.w.asm.seed(PREFIX + "api", { API_KEY: "synthetic-api" });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);

    const all = await h.json("secrets", "list");
    expect(rowsOf(all).map((r) => `${r.recipe}/${r.key}`).sort()).toEqual(["api/API_KEY", "site/VERCEL_TOKEN", "web/DATABASE_URL", "web/VERCEL_TOKEN"]);
    expect(all.region).toBe("us-east-1");

    const vercel = rowsOf(await h.json("secrets", "list", "VERCEL_TOKEN"));
    expect(vercel.map((r) => r.recipe).sort()).toEqual(["site", "web"]);
    expect(vercel[0]!.fingerprint).toMatchObject({ algorithm: "hmac-sha256", domain: expect.stringMatching(/^[0-9a-f]{16}$/), digest: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(vercel[0]!.fingerprint).toEqual(vercel[1]!.fingerprint);

    expect(rowsOf(await h.json("secrets", "list", "web/VERCEL_TOKEN")).map((r) => r.recipe)).toEqual(["web"]);
    expect(rowsOf(await h.json("secrets", "list", "NOT_THERE"))).toEqual([]);
    expect(rowsOf(await h.json("secrets", "list", "api/VERCEL_TOKEN"))).toEqual([]);

    const human = await h.cli("secrets", "list");
    expect(human.code).toBe(0);
    for (const v of [SHARED, "synthetic-db", "synthetic-api"]) expect(human.stdout + human.stderr).not.toContain(v);
    expect(human.stdout).toMatch(/hmac-sha256/);
    expect(human.stdout).toMatch(/abbreviated/);
    expect(human.stdout).toContain(`${vercel[0]!.fingerprint!.digest.slice(0, 12)}…`);
  });

  it("an undeclared key is orphan only while every source is complete; an unlisted region makes it unknown, and says why (AE2)", async () => {
    const h = await harness({ recipes: { web: ["DATABASE_URL"] } });
    h.w.asm.seed(PREFIX + "web", { DATABASE_URL: "synthetic-db", LEFTOVER: "synthetic-old" });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const row = (j: Record<string, unknown>) => rowsOf(j).find((r) => r.key === "LEFTOVER")!;
    expect(row(await h.json("secrets", "list")).usage).toBe("orphan");
    h.fail.list = new Error("synthetic list outage");
    const j = await h.json("secrets", "list", "LEFTOVER");
    expect(row(j).usage).toBe("unknown");
    expect(row(j).gaps.join("\n")).toMatch(/devboxes in region us-east-1 could not be listed/);
    const human = await h.cli("secrets", "list", "LEFTOVER");
    expect(human.stdout).toMatch(/unknown/);
    expect(human.stdout).toMatch(/could not be listed/);
    expect(human.stdout).toMatch(/devboxes unavailable/);
  });

  it("shows a missing key and its null fingerprint instead of hiding them", async () => {
    const h = await harness({ recipes: { web: ["DATABASE_URL", "NOT_STORED"] } });
    h.w.asm.seed(PREFIX + "web", { DATABASE_URL: "synthetic-db" });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const missing = rowsOf(await h.json("secrets", "list", "NOT_STORED"));
    expect(missing).toMatchObject([{ recipe: "web", key: "NOT_STORED", stored: "missing", fingerprint: null }]);
    const human = await h.cli("secrets", "list");
    expect(human.stdout).toMatch(/NOT_STORED\s+-\s+missing/);
  });

  it("is read-only: listing writes nothing, and never syncs declarations", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: SHARED });
    const before = { s3: h.w.s3.dump(), asm: h.w.asm.writes().length };
    const j = await h.json("secrets", "list");
    expect((j.coverage as { declarations: string }).declarations).toBe("none");
    expect(await h.cli("secrets", "list")).toMatchObject({ code: 0, stdout: expect.stringMatching(/pylot devbox recipe sync/) });
    expect({ s3: h.w.s3.dump(), asm: h.w.asm.writes().length }).toEqual(before);
    expect(h.requests).not.toContain("/v1/workload-secrets/declarations/sync");
  });

  it("refuses a malformed selector before any broker request", async () => {
    const h = await harness();
    for (const bad of ["a/b/KEY", "arn:aws:secretsmanager:us-east-1:000000000000:secret:x", "web/lower"]) {
      const r = await h.cli("secrets", "list", bad);
      expect(r.code, bad).toBe(2);
      expect(r.stderr, bad).toMatch(/not a secret selector/);
    }
    expect(h.requests).toEqual([]);
  });
});

describe("list detail over the broker's own records", () => {
  it("an assignment's deliveries read as observed lower bounds: the counts summed over its records, the latest last delivery", async () => {
    const h = await harness({ recipes: { web: ["VERCEL_TOKEN"] } });
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-v1" });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const s = await h.broker.createSession({ devboxId: "box-1", recipe: "web", repos: ["acme/web"], harness: "claude", harnessAccess: "direct", secrets: ["VERCEL_TOKEN"], ttlSeconds: 3600, declaration: workloadDeclaration(await h.recipes.load("web")) });
    const deliver = async (at: number) => {
      vi.setSystemTime(T0.getTime() + at * 1000);
      expect((await h.w.devbox().handle(event(BROKER_ROUTES.env, undefined, { token: s.sessionToken }))).statusCode).toBe(200);
    };
    await deliver(10);
    await deliver(20);
    // A new version: its deliveries are another record.
    expect((await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("v2", "synthetic-v2"))).code).toBe(0);
    await deliver(30);
    const j = await h.json("secrets", "list", "web/VERCEL_TOKEN");
    const records = (j.deliveries as { versionId: string | null; deliveries: number; lastDeliveredAt: string }[]).filter((d) => d);
    expect(records.length).toBeGreaterThan(1);
    const sum = records.reduce((n, d) => n + d.deliveries, 0);
    const latest = records.map((d) => d.lastDeliveredAt).sort().at(-1)!;
    expect(sum).toBe(3);
    expect(latest).toBe(new Date(T0.getTime() + 30_000).toISOString());
    const human = await h.cli("secrets", "list", "web/VERCEL_TOKEN");
    expect(human.stdout).toContain(`at least 3 deliveries observed, last observed ${latest}`);
    expect(human.stdout + human.stderr).not.toMatch(/synthetic-v[12]/);
    const m = await (await h.mcp()).call("secrets_list", { name: "web/VERCEL_TOKEN" });
    expect(m.structuredContent.secrets).toEqual(j);
  });

  it("entries left out of the rows are counted, never named", async () => {
    const h = await harness({ recipes: { web: ["GOOD"] } });
    const text = '{"GOOD":"synthetic-good","password=SYNTHETIC_IN_KEY":"x","NOT_TEXT":5,"TWICE":"a","TWICE":"b"}';
    h.w.asm.seed(PREFIX + "web", undefined, text);
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const j = await h.json("secrets", "list");
    expect((j.bundles as { recipe: string; unlisted?: unknown }[]).find((b) => b.recipe === "web")!.unlisted).toEqual({ invalidKeys: 1, nonStringValues: 1, duplicateKeys: 1 });
    const human = await h.cli("secrets", "list");
    expect(human.stdout).toMatch(/bundle web: not in the rows: 1 entry whose key is not a workload secret key \(not shown\); 1 key\(s\) whose value is not text; 1 key\(s\) that appear more than once/);
    const m = await (await h.mcp()).call("secrets_list", {});
    for (const out of [human.stdout + human.stderr, JSON.stringify(j), JSON.stringify(m)]) expect(out).not.toContain("SYNTHETIC_IN_KEY");
    expect(m.structuredContent.secrets).toEqual(j);
  });
});

describe("pylot secrets set (R4)", () => {
  it("writes the file's exact bytes to one key and keeps every other key; no output carries the value", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db" });
    const value = "﻿synthetic-new-token\n";
    const r = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("v", value));
    expect(r.code, r.stderr).toBe(0);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: value, DATABASE_URL: "synthetic-db" });
    expect(r.stdout).toMatch(/committed web\/VERCEL_TOKEN/);
    expect(r.stdout).toMatch(/operation [0-9a-f-]{36}/);
    expect(r.stdout + r.stderr).not.toContain("synthetic-new-token");

    const j = await h.json("secrets", "set", "DATABASE_URL", "--recipe", "web", "--file", await h.file("e", ""));
    expect(j).toMatchObject({ region: "us-east-1", state: "committed", recipe: "web", key: "DATABASE_URL", fingerprint: { algorithm: "hmac-sha256" } });
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: value, DATABASE_URL: "" });
    // The listed fingerprint is the one the write reported.
    expect(rowsOf(await h.json("secrets", "list", "web/DATABASE_URL"))[0]!.fingerprint).toEqual(j.fingerprint);
  });

  it("creates the bundle of a recipe that has none", async () => {
    const h = await harness();
    const r = await h.cli("secrets", "set", "API_KEY", "--recipe", "api", "--file", await h.file("v", "synthetic-api"));
    expect(r.code, r.stderr).toBe(0);
    expect(h.bundle("api")).toEqual({ API_KEY: "synthetic-api" });
  });

  it("refuses a directory, FIFO, missing, oversized or invalid UTF-8 file before any broker request", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old" });
    await mkdir(join(h.files, "dir"));
    mkfifo(join(h.files, "fifo"));
    const inputs = [join(h.files, "dir"), join(h.files, "fifo"), join(h.files, "absent"), await h.file("big", "x".repeat(WORKLOAD_SECRET_VALUE_MAX_BYTES + 1)), await h.file("bad", Buffer.from([0x66, 0xff]))];
    for (const p of inputs) {
      const r = await within(5000, h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", p));
      expect(r.code, p).toBe(2);
      expect(r.stderr, p).toMatch(/not a regular file|cannot open|larger than|not valid UTF-8/);
    }
    expect(h.requests).toEqual([]);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: "synthetic-old" });
  });

  it("takes no value on the command line, and needs the key, the recipe and the file", async () => {
    const h = await harness();
    const f = await h.file("v", "synthetic");
    for (const args of [
      ["secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--value", "synthetic-inline"],
      ["secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--value", "synthetic-inline"],
      ["secrets", "set", "VERCEL_TOKEN", "synthetic-inline", "--recipe", "web", "--file", f],
      ["secrets", "set", "VERCEL_TOKEN", "--recipe", "web"],
      ["secrets", "set", "VERCEL_TOKEN", "--file", f],
      ["secrets", "set", "--recipe", "web", "--file", f],
      ["secrets", "set", "web/VERCEL_TOKEN", "--recipe", "web", "--file", f],
      ["secrets", "set", "VERCEL_TOKEN", "--recipe", "../x", "--file", f],
      ["secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--operation-id", "not-a-uuid"],
    ]) {
      const r = await h.cli(...args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stderr, args.join(" ")).not.toMatch(/unknown command/);
      expect(r.stdout + r.stderr).not.toContain("synthetic-inline");
    }
    expect(h.requests).toEqual([]);
  });

  it("a lost reply reports the operation id; retrying it reconciles the one write instead of making another (KTD5)", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db" });
    const f = await h.file("v", "synthetic-new");
    h.net.loseReply = (p) => p === "/v1/workload-secrets/set";
    const lost = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f);
    expect(lost.code).toBe(1);
    const id = /--operation-id ([0-9a-f-]{36})/.exec(lost.stderr)?.[1];
    expect(id, lost.stderr).toBeDefined();
    expect(lost.stderr).toMatch(/unknown|not confirmed/);
    expect(lost.stdout + lost.stderr).not.toContain("synthetic-new");
    // Not retried behind the operator's back, and never under a new id.
    expect(h.requests.filter((p) => p === "/v1/workload-secrets/set")).toHaveLength(1);
    const puts = () => h.w.asm.writes().filter((c) => c.op === "PutSecretValue" || c.op === "CreateSecret").length;
    const written = puts();

    delete h.net.loseReply;
    const again = await h.json("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--operation-id", id!);
    expect(again).toMatchObject({ state: "committed", operationId: id });
    expect(puts()).toBe(written);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: "synthetic-new", DATABASE_URL: "synthetic-db" });

    // The same id with other bytes is another update: refused, nothing written.
    const other = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("w", "synthetic-other"), "--operation-id", id!);
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/operation_id_reused|different update/);
    expect(h.bundle("web")!.VERCEL_TOKEN).toBe("synthetic-new");
  });

  it("an unconfirmed transport failure reports the operation id without quoting the request", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old" });
    // A transport whose error text quotes what it was sending.
    h.net.refuse = (p, body) => (p === "/v1/workload-secrets/set" ? new Error(`socket hang up while sending ${body}`) : undefined);
    const r = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("v", "synthetic-quoted"));
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/--operation-id [0-9a-f-]{36}/);
    expect(r.stdout + r.stderr).not.toContain("synthetic-quoted");
    expect(r.stderr).not.toMatch(/authorization|AWS4-HMAC/i);
  });

  it("a hostile transport or broker reply carrying the value never reaches CLI or MCP output; refusal and unknown outcome stay distinct", async () => {
    // Upper case and underscores, so it also passes for an error code.
    const VALUE = "SYNTHETIC_SENTINEL_VALUE";
    const reply = (status: number, body: string) => () => new Response(body, { status });
    const hostile = (body: unknown) => JSON.stringify({ error: { code: VALUE, message: `echo ${String(body)}` } });
    const cases: { name: string; respond: (body: string) => Error | Response; unsettled: boolean }[] = [
      { name: "thrown error with a hostile name, message and cause code", unsettled: true, respond: (body) => Object.assign(new Error(`sent ${body}`), { name: `Err${VALUE}`, cause: { code: VALUE, message: body } }) },
      { name: "500 with a hostile code and message", unsettled: true, respond: (body) => new Response(hostile(body), { status: 500 }) },
      { name: "503 plain-text body echoing the request", unsettled: true, respond: (body) => reply(503, body)() },
      { name: "409 with a hostile code and message", unsettled: false, respond: (body) => new Response(hostile(body), { status: 409 }) },
      { name: "409 with a known code and a hostile message", unsettled: false, respond: (body) => new Response(JSON.stringify({ error: { code: "workload_secret_conflict", message: `echo ${body}` } }), { status: 409 }) },
      { name: "400 plain-text body echoing the request", unsettled: false, respond: (body) => reply(400, body)() },
      { name: "403 from the IAM layer echoing the request", unsettled: false, respond: (body) => new Response(JSON.stringify({ Message: `Forbidden ${body}` }), { status: 403 }) },
    ];
    for (const c of cases) {
      const h = await harness();
      h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old" });
      h.net.refuse = (p, body) => (p === "/v1/workload-secrets/set" ? c.respond(body) : undefined);
      const f = await h.file("v", VALUE);
      const human = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f);
      const json = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--json");
      const mcp = await (await h.mcp()).call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: f });
      for (const out of [human.stdout + human.stderr, json.stdout + json.stderr, JSON.stringify(mcp)]) expect(out, c.name).not.toContain(VALUE);
      expect([human.code, json.code, mcp.structuredContent.exit], c.name).toEqual([1, 1, 1]);
      if (c.unsettled) {
        expect(human.stderr, c.name).toMatch(/not confirmed[\s\S]*--operation-id [0-9a-f-]{36}/);
        expect(JSON.parse(json.stdout), c.name).toMatchObject({ state: "unconfirmed", operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(mcp.structuredContent.operation_id, c.name).toMatch(/^[0-9a-f-]{36}$/);
      } else {
        expect(human.stderr, c.name).toMatch(/refused/);
        expect(human.stderr + json.stdout, c.name).not.toMatch(/not confirmed|--operation-id/);
        expect(mcp.structuredContent.operation_id ?? null, c.name).toBeNull();
      }
      expect(h.bundle("web"), c.name).toEqual({ VERCEL_TOKEN: "synthetic-old" });
    }
  });

  it("a 2xx reply is projected to the set result: free-form detail and unknown fields never reach output; a malformed one stays unknown under the same id", async () => {
    const VALUE = "SYNTHETIC_SENTINEL_VALUE";
    const FP = { algorithm: "hmac-sha256", domain: "0123456789abcdef", digest: "a".repeat(64) };
    const result = (body: string, over: Record<string, unknown> = {}) => {
      const req = JSON.parse(body) as { operationId: string; recipe: string; key: string };
      return { state: "committed", operationId: req.operationId, recipe: req.recipe, key: req.key, secretId: PREFIX + req.recipe, versionId: req.operationId, changed: true, fingerprint: FP, ...over };
    };
    const cases: { name: string; status: number; reply: (body: string) => string; state?: string }[] = [
      { name: "200 committed with a hostile detail and an unknown field", status: 200, state: "committed", reply: (b) => JSON.stringify(result(b, { detail: `echo ${VALUE}`, value: VALUE, echoed: { v: VALUE } })) },
      { name: "202 unconfirmed with a hostile detail", status: 202, state: "unconfirmed", reply: (b) => JSON.stringify(result(b, { state: "unconfirmed", detail: `echo ${VALUE}` })) },
      { name: "202 index_pending with a hostile detail", status: 202, state: "index_pending", reply: (b) => JSON.stringify(result(b, { state: "index_pending", detail: VALUE })) },
      { name: "200 without a fingerprint", status: 200, reply: (b) => JSON.stringify(result(b, { fingerprint: VALUE })) },
      { name: "200 naming another operation", status: 200, reply: (b) => JSON.stringify(result(b, { operationId: "00000000-0000-4000-8000-000000000000" })) },
      { name: "200 with an invented state", status: 200, reply: (b) => JSON.stringify(result(b, { state: VALUE })) },
      { name: "200 with a hostile secret id", status: 200, reply: (b) => JSON.stringify(result(b, { secretId: `${PREFIX}web${VALUE}` })) },
      { name: "200 with a 64-character version that is not the operation id", status: 200, reply: (b) => JSON.stringify(result(b, { versionId: VALUE.padEnd(64, "X") })) },
      { name: "200 that is not JSON", status: 200, reply: () => `${VALUE} not json` },
    ];
    for (const c of cases) {
      const h = await harness();
      h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old" });
      h.net.refuse = (p, body) => (p === "/v1/workload-secrets/set" ? new Response(c.reply(body), { status: c.status }) : undefined);
      const f = await h.file("v", VALUE);
      const human = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f);
      const json = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--json");
      const mcp = await (await h.mcp()).call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: f });
      for (const out of [human.stdout + human.stderr, json.stdout + json.stderr, JSON.stringify(mcp)]) expect(out, c.name).not.toContain(VALUE);
      const record = JSON.parse(json.stdout) as Record<string, unknown>;
      if (c.state) {
        expect(record, c.name).toMatchObject({ state: c.state, recipe: "web", key: "VERCEL_TOKEN", secretId: PREFIX + "web", fingerprint: FP, operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(Object.keys(record).sort(), c.name).toEqual(["changed", "fingerprint", "key", "operationId", "recipe", "region", "secretId", "state", "versionId", ...(c.state === "committed" ? [] : ["detail"])].sort());
        expect((mcp.structuredContent.secret as Record<string, unknown>).state, c.name).toBe(c.state);
        expect(human.code, c.name).toBe(c.state === "committed" ? 0 : 1);
      } else {
        // Not a set result: the outcome is unknown, never committed, and the same id settles it.
        expect([human.code, json.code, mcp.structuredContent.exit], c.name).toEqual([1, 1, 1]);
        expect(record, c.name).toMatchObject({ state: "unconfirmed", operationId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
        expect(human.stderr, c.name).toMatch(/not confirmed[\s\S]*--operation-id [0-9a-f-]{36}/);
        expect(human.stdout + JSON.stringify(mcp), c.name).not.toMatch(/committed/);
        if (c.name.includes("not JSON")) expect(human.stderr, c.name).toMatch(/the broker returned an unreadable reply/);
        expect(human.stderr, c.name).not.toMatch(/in transit/);
        expect(mcp.structuredContent.operation_id, c.name).toMatch(/^[0-9a-f-]{36}$/);
      }
    }
  });

  /** Writer B commits DATABASE_URL when writer A reaches `at` (A has read the base). */
  function race(h: Awaited<ReturnType<typeof harness>>, at: "PutSecretValue" | "UpdateSecretVersionStage") {
    const state = { raced: false };
    h.w.asm.before = async (op) => {
      if (op !== at || state.raced) return;
      state.raced = true;
      h.w.asm.before = undefined;
      const b = await h.broker.setWorkloadSecret({ recipe: "web", key: "DATABASE_URL", value: "synthetic-db-new", operationId: randomUUID() });
      expect(b.state).toBe("committed");
    };
    return state;
  }

  it("B landing during A's promotion leaves A unconfirmed, never overwriting B; the same id does not claim it, and the advice says to check first", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db-old", UNRELATED: "synthetic-keep" });
    const raced = race(h, "UpdateSecretVersionStage");
    const f = await h.file("a", "synthetic-new");
    const a = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f);
    expect(raced.raced).toBe(true);
    expect(a.code).toBe(1);
    expect(a.stdout).toMatch(/^unconfirmed web\/VERCEL_TOKEN/);
    const id = /--operation-id ([0-9a-f-]{36})/.exec(a.stderr)?.[1];
    expect(a.stderr).toMatch(/cannot be proven[\s\S]*check the current value's fingerprint with pylot secrets list/);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db-new", UNRELATED: "synthetic-keep" });
    const again = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", f, "--operation-id", id!, "--json");
    expect(again.code).toBe(1);
    expect(JSON.parse(again.stdout)).toMatchObject({ state: "unconfirmed", operationId: id });
    const m = await (await h.mcp()).call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: f, operation_id: id });
    expect(m.structuredContent).toMatchObject({ exit: 1, operation_id: id, secret: { state: "unconfirmed" } });
    expect(String(m.structuredContent.next_step)).toMatch(/secrets_list/);
    expect(h.bundle("web")!.DATABASE_URL).toBe("synthetic-db-new");
  });

  it("two writers from the same version: the stale promotion is refused, and a new operation keeps both changes (AE4)", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db-old", UNRELATED: "synthetic-keep" });
    // Writer B lands DATABASE_URL after A read the base, before A's promotion is sent: provably stale.
    const raced = race(h, "PutSecretValue");
    const a = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("a", "synthetic-new"));
    expect(raced.raced).toBe(true);
    expect(a.code).toBe(1);
    expect(a.stderr).toMatch(/^error: refused: [\s\S]*nothing was overwritten[\s\S]*workload_secret_conflict/);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db-new", UNRELATED: "synthetic-keep" });
    const retry = await h.cli("secrets", "set", "VERCEL_TOKEN", "--recipe", "web", "--file", await h.file("a2", "synthetic-new"));
    expect(retry.code, retry.stderr).toBe(0);
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: "synthetic-new", DATABASE_URL: "synthetic-db-new", UNRELATED: "synthetic-keep" });
  });
});

describe("peer region coverage: one usage calculation through the CLI and MCP wiring", () => {
  /**
   * Profiles east (selected), west (the same operator broker, configured
   * with a trailing slash) and other (another broker). Only west holds the
   * image that baked baker/TOKEN; the key is no longer declared, so only that
   * image keeps it from being orphan. other's devbox is another
   * installation's: reading it would add a gap that is not this inventory's.
   */
  async function peers() {
    const h = await harness({ recipes: { baker: ["TOKEN"] } });
    const BAKER = (secrets: string) => `name: baker\nrepos:\n  - repo: acme/baker\nsecrets:\n${secrets}\nsource: bake\nbake:\n  secrets: true\n`;
    await writeFile(join(h.dir, "baker.yaml"), BAKER("  TOKEN: env"));
    h.w.asm.seed(PREFIX + "baker", { TOKEN: "synthetic-baked", OTHER: "synthetic-other" });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const { workloadDeclaration } = await import("@pylot-devboxes/core");
    const artifactId = randomUUID();
    // Built in west: its artifact names that region.
    const prepared = await h.broker.prepareBuild({ recipe: "baker", declaration: workloadDeclaration(await h.recipes.load("baker")), artifactId, targetRegion: "us-west-2" });
    expect(prepared.secrets.kind).toBe("baked");
    // The recipe stops declaring TOKEN; the image baked with it stays in west.
    await writeFile(join(h.dir, "baker.yaml"), BAKER("  OTHER: env"));
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);

    const region = (builds: BuildRef[], devboxes: DevboxInfo[] = []) => {
      const state = { calls: 0, fail: undefined as Error | undefined };
      const provider = {
        name: "fake",
        async list() {
          state.calls++;
          if (state.fail) throw state.fail;
          return devboxes;
        },
        async listBuilds() {
          state.calls++;
          if (state.fail) throw state.fail;
          return builds;
        },
      } as unknown as DevboxProvider;
      return { state, provider };
    };
    const providers = {
      east: region([]),
      west: region([{ buildId: "baker@1", recipe: "baker", imageRef: "img-baker", status: "succeeded", createdAt: T0.toISOString(), secrets: { kind: "baked", artifactId } }]),
      other: region([], [{ devboxId: "elsewhere", providerId: "mv-elsewhere", recipe: "baker", harness: "claude", state: "running", createdAt: T0.toISOString(), tags: {} }]),
    };
    const base = h.deps.config.config;
    const profiles: RegionProfile[] = [
      { name: "east", region: "us-east-1", brokerOperatorUrl: URL },
      { name: "west", region: "us-west-2", brokerOperatorUrl: `${URL}/` },
      { name: "other", region: "eu-west-1", brokerOperatorUrl: "https://another.lambda-url.eu-west-1.on.aws" },
    ];
    const shared = { ...base } as CliConfig & Record<string, unknown>;
    for (const k of ["region", "brokerOperatorUrl"]) delete shared[k];
    const loaded: LoadedConfig = { config: { ...shared, region: "us-east-1", brokerOperatorUrl: URL } as CliConfig, sources: {} as never, file: h.deps.config.file, fileFound: true, profiles, defaultRegion: "east" };
    // other's broker is never this inventory's: it refuses every call.
    const foreign = sigv4BrokerClient({ url: profiles[2]!.brokerOperatorUrl!, credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch });
    const name = (p: RegionProfile) => p.name as keyof typeof providers;
    h.deps.config = loaded;
    h.deps.regional = { provider: async (p) => providers[name(p)].provider, broker: async (p) => (name(p) === "other" ? foreign : h.broker) };
    const regions: McpRegions = { profiles, default: profiles[0]!, configFor: (p) => profileConfig(loaded, p), provider: async (p) => providers[name(p)].provider, broker: async (p) => (name(p) === "other" ? foreign : h.broker) };
    const token = (j: Record<string, unknown>) => rowsOf(j).find((r) => r.recipe === "baker" && r.key === "TOKEN")!;
    const viaMcp = async () => {
      const r = await (await h.mcp({}, regions)).call("secrets_list", { name: "baker/TOKEN" });
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      return r.structuredContent.secrets as Record<string, unknown>;
    };
    return { h, providers, token, viaMcp };
  }

  it("a key only a same-broker peer's retained image holds is in use, not orphan, through both CLI and MCP; another broker's region is not read", async () => {
    const { h, providers, token, viaMcp } = await peers();
    const cli = await h.json("secrets", "list", "baker/TOKEN");
    expect(token(cli)).toMatchObject({ declared: "undeclared", usage: "in_use", gaps: [] });
    expect((token(cli) as unknown as { artifacts: { retention: string; buildIds: string[] }[] }).artifacts).toMatchObject([{ retention: "retained", buildIds: ["baker@1"] }]);
    const mcp = await viaMcp();
    expect(mcp).toEqual(cli);
    expect(providers.west.state.calls).toBeGreaterThan(0);
    expect(providers.other.state.calls).toBe(0);
  });

  it("with that peer unreadable the key is unknown, naming the region, through both CLI and MCP", async () => {
    const { h, providers, token, viaMcp } = await peers();
    providers.west.state.fail = new Error("synthetic west outage");
    const cli = await h.json("secrets", "list", "baker/TOKEN");
    expect(token(cli).usage).toBe("unknown");
    expect(token(cli).gaps.join("\n")).toMatch(/builds in region west could not be listed/);
    expect(await viaMcp()).toEqual(cli);
    expect(providers.other.state.calls).toBe(0);
  });
});

describe("MCP secrets tools", () => {
  it("secrets_list returns the CLI's JSON for every selector form", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: SHARED, DATABASE_URL: "synthetic-db" });
    h.w.asm.seed(PREFIX + "site", { VERCEL_TOKEN: SHARED });
    expect((await h.cli("devbox", "recipe", "sync")).code).toBe(0);
    const m = await h.mcp();
    for (const sel of [undefined, "VERCEL_TOKEN", "web/VERCEL_TOKEN", "NOT_THERE"]) {
      const cli = await h.json("secrets", "list", ...(sel ? [sel] : []));
      const r = await m.call("secrets_list", sel ? { name: sel } : {});
      expect(r.isError, r.content[0]?.text).toBeFalsy();
      expect(r.structuredContent.secrets, String(sel)).toEqual(cli);
      expect(JSON.stringify(r)).not.toContain(SHARED);
    }
  });

  it("secrets_set takes a local file path only and writes its exact bytes in process", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old", DATABASE_URL: "synthetic-db" });
    const m = await h.mcp();
    const set = m.tools.find((t) => t.name === "secrets_set")!;
    expect(Object.keys(set.inputSchema.properties ?? {}).sort()).toEqual(["file", "name", "operation_id", "recipe", "region"]);
    const value = "synthetic-mcp\r\n";
    const r = await m.call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: await h.file("v", value) });
    expect(r.isError, r.content[0]?.text).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ status: "done", exit: 0, secret: { state: "committed", recipe: "web", key: "VERCEL_TOKEN" } });
    expect(h.bundle("web")).toEqual({ VERCEL_TOKEN: value, DATABASE_URL: "synthetic-db" });
    expect(JSON.stringify(r)).not.toContain("synthetic-mcp");

    const before = h.requests.length;
    for (const args of [
      { name: "VERCEL_TOKEN", recipe: "web", value: "synthetic-inline" },
      { name: "VERCEL_TOKEN", recipe: "web", file: "relative/path" },
      { name: "VERCEL_TOKEN", recipe: "web", file: join(h.files, "absent") },
    ]) {
      const bad = await m.call("secrets_set", args);
      expect(bad.structuredContent.exit, JSON.stringify(args)).toBe(2);
      expect(String(bad.structuredContent.failure_reason), JSON.stringify(args)).toMatch(!("file" in args) ? /invalid arguments/ : args.file.startsWith("/") ? /cannot open .*ENOENT/ : /absolute path/);
      expect(JSON.stringify(bad)).not.toContain("synthetic-inline");
    }
    expect(h.requests.length).toBe(before);
  });

  it("secrets_set reports the operation id of an unconfirmed write, for a retry with it", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: "synthetic-old" });
    const m = await h.mcp();
    const f = await h.file("v", "synthetic-new");
    h.net.loseReply = (p) => p === "/v1/workload-secrets/set";
    const lost = await m.call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: f });
    expect(lost.structuredContent).toMatchObject({ status: "error", exit: 1, operation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(String(lost.structuredContent.next_step)).toContain(String(lost.structuredContent.operation_id));
    delete h.net.loseReply;
    const again = await m.call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: f, operation_id: lost.structuredContent.operation_id });
    expect(again.structuredContent).toMatchObject({ exit: 0, secret: { state: "committed", operationId: lost.structuredContent.operation_id } });
  });

  it("recipe_sync registers the declarations, with the CLI's result", async () => {
    const viaCli = await harness();
    const cli = await viaCli.json("devbox", "recipe", "sync");
    const h = await harness();
    const r = await (await h.mcp()).call("recipe_sync", {});
    expect(r.structuredContent).toMatchObject({ exit: 0, results: [{ region: "us-east-1", revision: 1, previousRevision: 0, recipesAdded: ["api", "site", "web"] }] });
    expect(r.structuredContent.results).toEqual(cli);
    expect((await h.broker.declarations()).revision).toBe(1);
  });

  it("with region profiles, recipe_sync without a region syncs each one, and secrets_list reads every region sharing the broker", async () => {
    const h = await harness();
    h.w.asm.seed(PREFIX + "web", { VERCEL_TOKEN: SHARED });
    const m = await h.mcp({}, h.twoRegions());
    const sync = await m.call("recipe_sync", {});
    expect(sync.structuredContent).toMatchObject({ exit: 0, results: [{ profile: "east", region: "us-east-1", revision: 1 }, { profile: "west", region: "us-west-2", revision: 1 }] });
    expect(h.requests.filter((p) => p.endsWith("/declarations/sync"))).toHaveLength(1);
    const list = await m.call("secrets_list", { name: "VERCEL_TOKEN" });
    const secrets = list.structuredContent.secrets as { region: string; coverage: { runtime: { region: string }[] } };
    expect(secrets.region).toBe("us-east-1");
    expect(secrets.coverage.runtime).toHaveLength(2);
  });

  it("U3-3: profiles naming one broker (a trailing-slash alias too) sync it once; distinct brokers each sync, in the CLI and MCP", async () => {
    // One broker under two spellings of its URL.
    const h = await harness();
    const east: RegionProfile = { name: "east", region: "us-east-1", brokerOperatorUrl: URL };
    const west: RegionProfile = { name: "west", region: "us-west-2", brokerOperatorUrl: `${URL}/` };
    h.deps.config = { ...h.deps.config, profiles: [east, west], defaultRegion: "east" };
    h.deps.regional = { provider: async () => h.deps.provider as never, broker: async () => h.broker };
    const viaCli = (await h.json("devbox", "recipe", "sync")) as unknown as Record<string, unknown>[];
    expect(viaCli).toMatchObject([{ profile: "east", revision: 1, previousRevision: 0 }, { profile: "west", revision: 1, previousRevision: 0 }]);
    expect(viaCli.some((r) => "error" in r)).toBe(false);
    expect(h.requests.filter((p) => p.endsWith("/declarations/sync"))).toHaveLength(1);
    const m = await h.mcp({}, { profiles: [east, west], default: east, configFor: (p) => ({ ...h.deps.config.config, region: p.region!, brokerOperatorUrl: p.brokerOperatorUrl! }), provider: async () => h.deps.provider as never, broker: async () => h.broker });
    const sync = await m.call("recipe_sync", {});
    expect(sync.structuredContent).toMatchObject({ exit: 0, results: [{ profile: "east", revision: 1, unchanged: true }, { profile: "west", revision: 1, unchanged: true }] });
    expect(h.requests.filter((p) => p.endsWith("/declarations/sync"))).toHaveLength(2);

    // Two brokers: each gets its own sync and its own result.
    const other = world();
    const URL2 = "https://operator2.lambda-url.us-west-2.on.aws";
    const broker2 = sigv4BrokerClient({ url: URL2, credentials: async () => ({ accessKeyId: "AKIDSYNTHETIC", secretAccessKey: "synthetic" }), fetch: operatorFetch(other.operator) });
    const west2: RegionProfile = { name: "west", region: "us-west-2", brokerOperatorUrl: URL2 };
    const d = await harness();
    d.deps.config = { ...d.deps.config, profiles: [east, west2], defaultRegion: "east" };
    d.deps.regional = { provider: async () => d.deps.provider as never, broker: async (p) => (p.name === "west" ? broker2 : d.broker) };
    expect(await d.json("devbox", "recipe", "sync")).toMatchObject([{ profile: "east", revision: 1 }, { profile: "west", revision: 1 }]);
    expect([(await d.broker.declarations()).revision, (await broker2.declarations()).revision]).toEqual([1, 1]);
  });

  it("read-only mode lists secrets but exposes no write: neither secrets_set nor recipe_sync", async () => {
    const h = await harness();
    const m = await h.mcp({ PYLOT_MCP_TOOLS: "read" });
    const names = m.tools.map((t) => t.name);
    expect(names).toContain("secrets_list");
    expect(names).not.toContain("secrets_set");
    expect(names).not.toContain("recipe_sync");
    const r = await m.call("secrets_set", { name: "VERCEL_TOKEN", recipe: "web", file: await h.file("v", "x") });
    expect(r.isError).toBe(true);
    expect(h.requests).toEqual([]);
  });
});
