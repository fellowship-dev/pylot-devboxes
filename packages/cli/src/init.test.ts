import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { run, type Deps } from "./app.js";
import { loadConfig, profilesOf, selectRegion, type LoadedConfig } from "./config.js";
import type { GithubEnv } from "./github-setup.js";
import { awsError, httpInitAws, isPlaceholder, runInit, type AwsResult, type InitAws, type InitEnv, type SecretState } from "./init.js";
import { CDK_CLI_VERSION, type OnboardEnv } from "./onboard.js";

const FILE = "/home/u/.config/pylot-devboxes/config.yaml";
const OUTPUTS = {
  OperatorUrl: "https://op.lambda-url.us-east-1.on.aws/",
  DevboxUrl: "https://dev.lambda-url.us-east-1.on.aws/",
  BucketName: "pylot-devboxes-bucket-abc",
  ExecutionRoleArn: "arn:aws:iam::111122223333:role/pylot-devboxes-microvm-exec-us-east-1",
  BuildRoleArn: "arn:aws:iam::111122223333:role/pylot-devboxes-microvm-build-us-east-1",
  WorkloadSecretPrefix: "pylot/xyz/",
  OperatorPolicyArn: "arn:aws:iam::111122223333:policy/pylot-devboxes-operator-us-east-1",
};
const SECRET_VALUE = "-----BEGIN RSA PRIVATE KEY-----do-not-print";

type Secrets = Record<string, AwsResult<SecretState>>;
const ok = <T>(value: T): AwsResult<T> => ({ ok: true, value });
const denied = { ok: false, code: "AccessDenied", message: "not authorized" } as const;
const notHere = { ok: false, code: "NotInThisTest", message: "not used here" } as const;

function fakeAws(over: Partial<InitAws> & { secrets?: Secrets } = {}): InitAws & { calls: string[]; stored: Record<string, string> } {
  const calls: string[] = [];
  const stored: Record<string, string> = {};
  const secrets: Secrets = {
    "pylot-devboxes/broker/signing-keys": ok("set"),
    "pylot-devboxes/github-app": ok("set"),
    "pylot-devboxes/harness/claude": ok("set"),
    "pylot-devboxes/harness/codex": ok("missing"),
    ...over.secrets,
  };
  return {
    calls,
    stored,
    putSecret: async (_r, name, value, create) => {
      const cur = secrets[name] ?? ok("missing");
      if (!cur.ok) return cur;
      if (cur.value === "missing" && !create) return { ok: false, code: "ResourceNotFoundException", message: "no such secret" };
      calls.push(`put ${name}`);
      stored[name] = value;
      secrets[name] = ok(JSON.parse(value).token === "" ? "placeholder" : "set");
      return ok(cur.value === "missing" ? ("created" as const) : ("updated" as const));
    },
    callerIdentity: async (r) => (calls.push(`sts ${r}`), ok({ account: "111122223333", arn: "arn:aws:iam::111122223333:user/ops" })),
    microvms: async () => ok(true as const),
    describeStack: async (r, s) => (calls.push(`cfn ${r} ${s}`), ok({ status: "CREATE_COMPLETE", outputs: { ...OUTPUTS } })),
    secret: async (_r, name) => secrets[name] ?? ok("missing"),
    // The operator handoff has its own tests (init-operator.test.ts) against a synthetic account.
    directRead: async () => notHere,
    credentialKey: async () => notHere,
    iamUser: async () => notHere,
    createIamUser: async () => notHere,
    attachUserPolicy: async () => notHere,
    accessKeys: async () => notHere,
    createAccessKey: async () => notHere,
    deactivateAccessKey: async () => notHere,
    workloadSecretCheck: async () => notHere,
    ...over,
  };
}

function harness(opts: { aws?: InitAws; files?: Record<string, string>; env?: Record<string, string>; github?: GithubEnv } = {}) {
  const files: Record<string, string> = { ...opts.files };
  const written: string[] = [];
  const copies: Array<[string, string]> = [];
  let stdout = "";
  let stderr = "";
  const ie: InitEnv = {
    aws: opts.aws ?? fakeAws(),
    env: opts.env ?? {},
    home: "/home/u",
    readFile: (p) => files[p],
    writeFile: (p, d) => {
      written.push(p);
      files[p] = d;
    },
    copyFile: (a, b) => {
      copies.push([a, b]);
      files[b] = files[a]!;
    },
    now: () => new Date("2026-10-11T12:00:00.000Z"),
    sleep: async () => undefined,
    awsWith: () => fakeAws(),
    reserveFile: (p, d) => (p in files ? false : ((files[p] = d), true)),
    removeFile: (p) => void delete files[p],
    ...(opts.github ? { github: opts.github } : {}),
  };
  const out = { write: (s: string) => void (stdout += s), error: (s: string) => void (stderr += s), color: false };
  const loaded: LoadedConfig = loadConfig({ env: opts.env ?? {}, home: "/home/u", cwd: "/work", readFile: (p) => files[p] });
  return { ie, out, loaded, files, written, copies, get stdout() { return stdout; }, get stderr() { return stderr; } };
}

describe("runInit", () => {
  it("writes the config from the stack outputs and reports ready", async () => {
    const h = harness();
    const code = await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out);
    expect(code).toBe(0);
    expect(h.written).toEqual([FILE]);
    const cfg = loadConfig({ env: {}, home: "/home/u", cwd: "/work", readFile: (p) => h.files[p] }).config;
    expect(cfg).toMatchObject({
      provider: "lambda-microvm",
      region: "us-east-1",
      namespace: "pylot-devboxes",
      bucket: OUTPUTS.BucketName,
      executionRoleArn: OUTPUTS.ExecutionRoleArn,
      buildRoleArn: OUTPUTS.BuildRoleArn,
      brokerOperatorUrl: OUTPUTS.OperatorUrl,
      brokerDevboxUrl: OUTPUTS.DevboxUrl,
      workloadSecretPrefix: OUTPUTS.WorkloadSecretPrefix,
    });
    expect(h.stdout).toContain("✓ stack pylot-devboxes");
    expect(h.stdout).toContain("✓ harness credentials  claude");
    expect(h.stdout).toContain("– GitHub App installation");
    expect(h.stdout).toContain("ready:");
    // Onboarding states the capture defaults and that nothing goes to the maintainers.
    expect(h.stdout).toContain("Run `pylot devbox capture` for effective settings");
    expect(h.stdout).toMatch(/execution metadata.*defaults to off.*your own CloudWatch logs.*telemetry true/);
    expect(h.stdout).toMatch(/private task context.*defaults to off.*requires metadata.*captureContext true/);
    expect(h.stdout).toMatch(/usage counts for the Pylot maintainers default to off, and then nothing is sent to them.*Only a person at a terminal/);
  });

  it("checks the deployed broker's version against this CLI (issue 9)", async () => {
    const asked: string[] = [];
    const current = harness({ aws: fakeAws({ brokerVersion: async (url, region) => (asked.push(`${region} ${url}`), { kind: "ok", info: { apiVersion: 3, features: ["version", "native-direct", "workload-secrets", "workload-secret-declarations"], minClientApi: 1 } }) }) });
    expect(await runInit({ region: "us-east-1" }, current.loaded, current.ie, current.out)).toBe(0);
    expect(asked).toEqual([`us-east-1 ${OUTPUTS.OperatorUrl}`]);
    expect(current.stdout).toContain("✓ broker version  broker API 3");

    // A broker without version reporting reads the legacy recipe tree: a failure, not a warning.
    const legacy = harness({ aws: fakeAws({ brokerVersion: async () => ({ kind: "legacy" }) }) });
    expect(await runInit({ region: "us-east-1" }, legacy.loaded, legacy.ie, legacy.out)).toBe(1);
    expect(legacy.stdout).toContain("✗ broker version  incompatible");
    expect(legacy.stdout).toMatch(/predates the workload secret prefix this CLI needs: redeploy the stack.*cdk deploy/);

    const old = harness({ aws: fakeAws({ brokerVersion: async () => ({ kind: "ok", info: { apiVersion: 1, features: ["version"], minClientApi: 1 } }) }) });
    expect(await runInit({ region: "us-east-1" }, old.loaded, old.ie, old.out)).toBe(1);
    expect(old.stdout).toContain("✗ broker version  incompatible");
    expect(old.stdout).toMatch(/broker is older than this CLI \(broker API 1, this CLI needs 3; missing native-direct, workload-secrets, workload-secret-declarations\): redeploy the stack/);

    const noBoundary = harness({ aws: fakeAws({ brokerVersion: async () => ({ kind: "ok", info: { apiVersion: 3, features: ["native-direct", "telemetry-context", "workload-secret-declarations"], minClientApi: 1 } }) }) });
    expect(await runInit({ region: "us-east-1" }, noBoundary.loaded, noBoundary.ie, noBoundary.out)).toBe(1);
    expect(noBoundary.stdout).toMatch(/broker is older than this CLI \(missing workload-secrets\): redeploy the stack/);

    const iam = harness({ aws: fakeAws({ brokerVersion: async () => ({ kind: "error", status: 403, message: 'HTTP 403: {"Message":"Forbidden."}' }) }) });
    expect(await runInit({ region: "us-east-1" }, iam.loaded, iam.ie, iam.out)).toBe(0);
    expect(iam.stdout).toMatch(/broker version: .*propagate.*OperatorPolicy/);
  });

  it("publishes the recipe declarations with the same operation as recipe sync, and reports a directory that does not read", async () => {
    const served = { kind: "ok" as const, info: { apiVersion: 3, features: ["native-direct", "workload-secrets", "workload-secret-declarations"], minClientApi: 1 } };
    const synced: string[] = [];
    const h = harness({ aws: fakeAws({ brokerVersion: async () => served, recipeSync: async (url, region, dir) => (synced.push(`${region} ${url} ${dir}`), ok({ revision: 1, previousRevision: 0, unchanged: false, added: [{ recipe: "web", key: "A" }], removed: [], recipesAdded: ["web"], recipesRemoved: [], recipesChanged: [] })) }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(0);
    expect(synced).toEqual([`us-east-1 ${OUTPUTS.OperatorUrl} ${h.loaded.config.recipesDir}`]);
    expect(h.stdout).toContain("✓ recipe declarations  revision 1: +1 -0 secret reference(s)");
    const bad = harness({ aws: fakeAws({ brokerVersion: async () => served, recipeSync: async () => ({ ok: false, code: "RecipesUnreadable", message: "recipes directory /r does not exist" }) }) });
    expect(await runInit({ region: "us-east-1" }, bad.loaded, bad.ie, bad.out)).toBe(0);
    expect(bad.stdout).toMatch(/recipe declarations  RecipesUnreadable: recipes directory \/r does not exist/);
    const dry = harness({ aws: fakeAws({ brokerVersion: async () => served, recipeSync: async () => { throw new Error("must not run"); } }) });
    await runInit({ region: "us-east-1", dryRun: true }, dry.loaded, dry.ie, dry.out);
    expect(dry.stdout).toContain("recipe declarations  dry run");
  });

  it("a stack without the WorkloadSecretPrefix output is older than this CLI: upgrade it, write nothing", async () => {
    const { WorkloadSecretPrefix: _w, ...older } = OUTPUTS;
    const h = harness({ aws: fakeAws({ describeStack: async () => ok({ status: "UPDATE_COMPLETE", outputs: { ...older } }) }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ stack pylot-devboxes  missing outputs: WorkloadSecretPrefix");
    expect(h.stdout).toMatch(/the stack is older than this CLI: upgrade it/);
    expect(h.written).toEqual([]);
  });

  it("backs up an existing file and keeps the operator's own keys", async () => {
    const h = harness({ files: { [FILE]: "# mine\nrecipesDir: /src/recipes\nbucket: old\n" } });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(0);
    const backup = `${FILE}.bak-2026-10-11T12-00-00-000Z`;
    expect(h.copies).toEqual([[FILE, backup]]);
    expect(h.files[backup]).toContain("# mine");
    expect(h.files[FILE]).toContain("recipesDir: /src/recipes");
    expect(h.files[FILE]).toContain(`bucket: ${OUTPUTS.BucketName}`);
  });

  it("does not rewrite an up-to-date file", async () => {
    const h = harness();
    await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out);
    const again = harness({ files: { [FILE]: h.files[FILE]! } });
    expect(await runInit({ region: "us-east-1" }, again.loaded, again.ie, again.out)).toBe(0);
    expect(again.written).toEqual([]);
    expect(again.stdout).toContain("(up to date)");
  });

  it("--dry-run prints the config and writes nothing", async () => {
    const h = harness({ files: { [FILE]: "bucket: old\n" } });
    expect(await runInit({ region: "us-east-1", dryRun: true }, h.loaded, h.ie, h.out)).toBe(0);
    expect(h.written).toEqual([]);
    expect(h.copies).toEqual([]);
    expect(h.stdout).toContain(`would write ${FILE}`);
    expect(h.stdout).toContain(`brokerOperatorUrl: ${OUTPUTS.OperatorUrl}`);
  });

  it("uses --namespace for the stack and secret names, --stack overrides the stack", async () => {
    const aws = fakeAws({ secrets: { "team/github-app": ok("set"), "team/broker/signing-keys": ok("set"), "team/harness/codex": ok("set") } });
    const h = harness({ aws });
    expect(await runInit({ region: "eu-west-1", namespace: "team", stack: "team-prod" }, h.loaded, h.ie, h.out)).toBe(0);
    expect(aws.calls).toContain("cfn eu-west-1 team-prod");
    expect(h.files[FILE]).toContain("namespace: team");
    expect(h.stdout).toContain("✓ harness credentials  codex");
  });

  it("points at cdk deploy when the stack does not exist", async () => {
    const h = harness({ aws: fakeAws({ describeStack: async () => ok(undefined) }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.written).toEqual([]);
    expect(h.stdout).toContain("✗ stack pylot-devboxes  not found in us-east-1");
    expect(h.stdout).toContain("pylot devbox init --region us-east-1 --deploy");
    expect(h.stdout).toContain("– config file");
    expect(h.stdout).toContain("not ready");
  });

  it("fails on a stack that is not deployed cleanly", async () => {
    const h = harness({ aws: fakeAws({ describeStack: async () => ok({ status: "ROLLBACK_COMPLETE", outputs: {} }) }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ stack pylot-devboxes  ROLLBACK_COMPLETE");
  });

  it("flags the GitHub App placeholder without printing secret values", async () => {
    const h = harness({ aws: fakeAws({ secrets: { "pylot-devboxes/github-app": ok("placeholder") } }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ secret pylot-devboxes/github-app  still REPLACE_ME");
    expect(h.stdout).toContain("`pylot devbox init --github`");
    expect(h.stdout + h.stderr).not.toContain(SECRET_VALUE);
  });

  it("requires at least one harness credential", async () => {
    const h = harness({ aws: fakeAws({ secrets: { "pylot-devboxes/harness/claude": ok("missing") } }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ harness credentials");
  });

  it("degrades for an operator identity that cannot read the stack or secrets", async () => {
    const all = Object.fromEntries(["broker/signing-keys", "github-app", "harness/claude", "harness/codex"].map((n) => [`pylot-devboxes/${n}`, denied]));
    const h = harness({ aws: fakeAws({ describeStack: async () => denied, secrets: all }) });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("run init once with the deploy identity");
    expect(h.stdout).toContain("! secret pylot-devboxes/github-app");
    expect(h.stdout).toContain("! harness credentials");
  });

  it("stops early without credentials or a region", async () => {
    const noCreds = harness({ aws: fakeAws({ callerIdentity: async () => ({ ok: false, code: "CredentialsProviderError", message: "no creds" }) }) });
    expect(await runInit({ region: "us-east-1" }, noCreds.loaded, noCreds.ie, noCreds.out)).toBe(1);
    expect(noCreds.stdout).toContain("✗ AWS credentials");
    expect(noCreds.stdout).toMatch(/New setup: .*aws configure --profile pylot-bootstrap.*Existing operator: export AWS_PROFILE=<operator-profile>.*aws sso login/);
    expect(noCreds.stdout).not.toContain("stack");

    const noRegion = harness();
    expect(await runInit({}, noRegion.loaded, noRegion.ie, noRegion.out)).toBe(1);
    expect(noRegion.stdout).toContain("pass --region");
  });

  it("takes the region from the environment and notes env overrides", async () => {
    const h = harness({ env: { AWS_REGION: "us-west-2", PYLOT_DEVBOXES_BUCKET: "env-bucket" } });
    expect(await runInit({}, h.loaded, h.ie, h.out)).toBe(0);
    expect(h.files[FILE]).toContain("region: us-west-2");
    expect(h.stderr).toContain("environment variables still override region, bucket");
  });

  it("reports a region without Lambda MicroVMs", async () => {
    const h = harness({ aws: fakeAws({ microvms: async () => ({ ok: false, code: "NotAvailable", message: "HTTP 404" }) }) });
    expect(await runInit({ region: "sa-east-1" }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ Lambda MicroVMs in sa-east-1");
  });
});

describe("pylot devbox init (command)", () => {
  it("is registered and maps not-ready to exit 1", async () => {
    const h = harness({ aws: fakeAws({ describeStack: async () => ok(undefined) }) });
    const deps = { config: h.loaded, out: h.out, initEnv: async () => h.ie } as unknown as Deps;
    expect(await run(deps, ["devbox", "init", "--region", "us-east-1", "--dry-run"])).toBe(1);
    expect(h.stdout).toContain("not found in us-east-1");
    const ready = harness();
    const deps2 = { config: ready.loaded, out: ready.out, initEnv: async () => ready.ie } as unknown as Deps;
    expect(await run(deps2, ["devbox", "init", "--region", "us-east-1", "--dry-run"])).toBe(0);
  });
});

describe("helpers", () => {
  it("isPlaceholder", () => {
    expect(isPlaceholder(undefined)).toBe(true);
    expect(isPlaceholder("REPLACE_ME")).toBe(true);
    expect(isPlaceholder('{"appId":"REPLACE_ME","privateKey":"REPLACE_ME"}')).toBe(true);
    expect(isPlaceholder('{"appId":"123","privateKey":""}')).toBe(true);
    expect(isPlaceholder(JSON.stringify({ appId: "123", privateKey: SECRET_VALUE }))).toBe(false);
  });

  it("awsError reads query XML and JSON errors", () => {
    expect(awsError(400, "<ErrorResponse><Error><Code>ValidationError</Code><Message>Stack with id x does not exist</Message></Error></ErrorResponse>")).toEqual({
      code: "ValidationError",
      message: "Stack with id x does not exist",
    });
    expect(awsError(400, '{"__type":"ResourceNotFoundException","message":"nope"}').code).toBe("ResourceNotFoundException");
    expect(awsError(403, '{"Message":"User is not authorized"}').code).toBe("AccessDenied");
  });
});

describe("httpInitAws", () => {
  const creds = async () => ({ accessKeyId: "AKID", secretAccessKey: "secret" });
  function fetcher(routes: (url: string, init: RequestInit) => { status: number; body: string }) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      const r = routes(url, init);
      return new Response(r.body, { status: r.status });
    }) as unknown as typeof fetch;
    return { f, seen };
  }

  it("signs requests and parses DescribeStacks outputs", async () => {
    const { f, seen } = fetcher(() => ({
      status: 200,
      body: `<DescribeStacksResponse><DescribeStacksResult><Stacks><member><StackStatus>UPDATE_COMPLETE</StackStatus><Outputs>
        <member><OutputKey>BucketName</OutputKey><OutputValue>b-1</OutputValue><ExportName>x</ExportName></member>
        <member><Description>d</Description><OutputValue>https://a.example/?x=1&amp;y=2</OutputValue><OutputKey>OperatorUrl</OutputKey></member>
      </Outputs></member></Stacks></DescribeStacksResult></DescribeStacksResponse>`,
    }));
    const r = await httpInitAws(creds, f).describeStack("us-east-1", "pylot-devboxes");
    expect(r).toEqual({ ok: true, value: { status: "UPDATE_COMPLETE", outputs: { BucketName: "b-1", OperatorUrl: "https://a.example/?x=1&y=2" } } });
    expect(seen[0]!.url).toBe("https://cloudformation.us-east-1.amazonaws.com/");
    expect(String(seen[0]!.init.body)).toContain("Action=DescribeStacks");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d+\/us-east-1\/cloudformation\/aws4_request/);
  });

  it("maps a missing stack to undefined and a 404 MicroVMs route to NotAvailable", async () => {
    const { f } = fetcher((url) =>
      url.includes("cloudformation")
        ? { status: 400, body: "<ErrorResponse><Error><Code>ValidationError</Code><Message>Stack with id s does not exist</Message></Error></ErrorResponse>" }
        : { status: 404, body: '{"message":"Not Found"}' },
    );
    const aws = httpInitAws(creds, f);
    expect(await aws.describeStack("us-east-1", "s")).toEqual({ ok: true, value: undefined });
    expect(await aws.microvms("ap-south-2")).toMatchObject({ ok: false, code: "NotAvailable" });
  });

  it("checks secrets by name and compares values without returning them", async () => {
    const { f, seen } = fetcher((_url, init) => {
      const target = (init.headers as Record<string, string>)["x-amz-target"];
      const id = (JSON.parse(String(init.body)) as { SecretId: string }).SecretId;
      if (id === "ns/absent") return { status: 400, body: '{"__type":"ResourceNotFoundException","message":"x"}' };
      if (target === "secretsmanager.DescribeSecret") return { status: 200, body: '{"Name":"x"}' };
      const value = id === "ns/github-app" ? '{"appId":"REPLACE_ME","privateKey":"REPLACE_ME"}' : JSON.stringify({ appId: "1", privateKey: SECRET_VALUE });
      return { status: 200, body: JSON.stringify({ SecretString: value }) };
    });
    const aws = httpInitAws(creds, f);
    expect(await aws.secret("us-east-1", "ns/github-app", true)).toEqual({ ok: true, value: "placeholder" });
    const real = await aws.secret("us-east-1", "ns/real", true);
    expect(real).toEqual({ ok: true, value: "set" });
    expect(JSON.stringify(real)).not.toContain(SECRET_VALUE);
    expect(await aws.secret("us-east-1", "ns/absent", false)).toEqual({ ok: true, value: "missing" });
    // Existence-only checks never call GetSecretValue.
    const gets = seen.filter((s) => (s.init.headers as Record<string, string>)["x-amz-target"] === "secretsmanager.GetSecretValue");
    expect(gets).toHaveLength(2);
  });

  it("creates a missing secret with a ClientRequestToken (the raw API requires one)", async () => {
    const { f, seen } = fetcher((_url, init) => {
      const target = (init.headers as Record<string, string>)["x-amz-target"];
      const body = JSON.parse(String(init.body)) as { ClientRequestToken?: string };
      if (!/^[0-9a-f-]{36}$/.test(body.ClientRequestToken ?? "")) return { status: 400, body: '{"__type":"InvalidRequestException","message":"You must provide a ClientRequestToken value."}' };
      if (target === "secretsmanager.PutSecretValue") return { status: 400, body: '{"__type":"ResourceNotFoundException","message":"x"}' };
      return { status: 200, body: '{"Name":"ns/harness/codex"}' };
    });
    expect(await httpInitAws(creds, f).putSecret("us-east-2", "ns/harness/codex", "{}", true)).toEqual({ ok: true, value: "created" });
    expect(seen.map((s) => (s.init.headers as Record<string, string>)["x-amz-target"])).toEqual(["secretsmanager.PutSecretValue", "secretsmanager.CreateSecret"]);
  });

  it("reports network failures (e.g. no endpoint in the region)", async () => {
    const f = (async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    }) as unknown as typeof fetch;
    expect(await httpInitAws(creds, f).callerIdentity("xx-nowhere-1")).toEqual({ ok: false, code: "NetworkError", message: "ENOTFOUND" });
  });
});

// ---- GitHub credentials --------------------------------------------------

const PEM = "-----BEGIN RSA PRIVATE KEY-----\nfake-key-do-not-print\n-----END RSA PRIVATE KEY-----\n";
const PAT = `github_pat_${"A1".repeat(20)}`;

/** A fake api.github.com (manifest conversion, GET /user). */
async function fakeGithubApi() {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url === "/app-manifests/temp-code/conversions") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: 4242, slug: "pylot-devboxes-ab12", name: "pylot-devboxes-ab12", html_url: "https://github.com/apps/pylot-devboxes-ab12", owner: { login: "acme" }, pem: PEM }));
    } else if (req.method === "GET" && req.url === "/user") {
      const good = req.headers.authorization === `Bearer ${PAT}`;
      res.writeHead(good ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(good ? { login: "octo" } : { message: "Bad credentials" }));
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Plays the user's browser and github.com: submits nothing, just follows the redirect GitHub would make. */
function githubEnv(apiBase: string, over: Partial<GithubEnv> = {}): GithubEnv & { opened: string[] } {
  const opened: string[] = [];
  return {
    opened,
    fetch: (...a) => fetch(...a),
    async openBrowser(url) {
      opened.push(url);
      if (!url.startsWith("http://127.0.0.1")) return false;
      const html = await (await fetch(url)).text();
      const state = /\?state=([0-9a-f]+)"/.exec(html)![1]!;
      const redirect = /redirect_url&quot;:&quot;([^&]+)&quot;/.exec(html)![1]!;
      await fetch(`${redirect}?code=temp-code&state=${state}`);
      return true;
    },
    random: (n) => "ab12cd34".repeat(4).slice(0, n * 2),
    timeoutMs: 5_000,
    readStdin: async () => `${PAT}\n`,
    readFile: (p) => {
      if (p !== "/tmp/token.txt") throw new Error(`ENOENT: ${p}`);
      return PAT;
    },
    webBase: "https://github.example",
    apiBase,
    ...over,
  };
}

describe("runInit --github", () => {
  it("creates the App, stores it, opens the install page and the check turns ✓", async () => {
    const api = await fakeGithubApi();
    try {
      const aws = fakeAws({ secrets: { "pylot-devboxes/github-app": ok("placeholder") } });
      const gh = githubEnv(api.base);
      const h = harness({ aws, github: gh });
      expect(await runInit({ region: "us-east-1", github: true }, h.loaded, h.ie, h.out)).toBe(0);
      expect(JSON.parse(aws.stored["pylot-devboxes/github-app"]!)).toEqual({ appId: "4242", privateKey: PEM });
      expect(api.seen).toEqual(["POST /app-manifests/temp-code/conversions"]);
      expect(gh.opened[1]).toBe("https://github.example/apps/pylot-devboxes-ab12/installations/new");
      expect(h.stdout).toContain("deploy identity");
      expect(h.stdout).toContain("✓ GitHub App → pylot-devboxes/github-app  pylot-devboxes-ab12 (id 4242, owner acme)");
      expect(h.stdout).toContain("https://github.example/apps/pylot-devboxes-ab12/installations/new");
      expect(h.stdout).toContain("✓ secret pylot-devboxes/github-app");
      expect(h.stdout + h.stderr).not.toContain("fake-key");
    } finally {
      await api.close();
    }
  });

  it("refuses before touching GitHub when the secret is set, missing or unreadable", async () => {
    const cases: Array<[AwsResult<SecretState>, string]> = [
      [ok("set"), "already set"],
      [ok("missing"), "deploy the stack first"],
      [denied, "AWS_PROFILE=<deploy-profile>"],
    ];
    for (const [state, text] of cases) {
      const gh = githubEnv("http://unused.invalid");
      const h = harness({ aws: fakeAws({ secrets: { "pylot-devboxes/github-app": state } }), github: gh });
      expect(await runInit({ region: "us-east-1", github: true }, h.loaded, h.ie, h.out)).toBe(1);
      expect(h.stdout).toContain(text);
      expect(gh.opened).toEqual([]);
    }
  });

  it("explains how to recover when storing fails after the App exists", async () => {
    const api = await fakeGithubApi();
    try {
      const aws = fakeAws({ secrets: { "pylot-devboxes/github-app": ok("placeholder") }, putSecret: async () => denied });
      const h = harness({ aws, github: githubEnv(api.base) });
      expect(await runInit({ region: "us-east-1", github: true }, h.loaded, h.ie, h.out)).toBe(1);
      expect(h.stdout).toContain("storing failed: AccessDenied");
      expect(h.stdout).toContain("generate a new private key");
      expect(h.stdout + h.stderr).not.toContain("fake-key");
    } finally {
      await api.close();
    }
  });

  it("skips under --dry-run", async () => {
    const gh = githubEnv("http://unused.invalid");
    const h = harness({ github: gh });
    await runInit({ region: "us-east-1", github: true, dryRun: true }, h.loaded, h.ie, h.out);
    expect(h.stdout).toContain("– GitHub App → pylot-devboxes/github-app  --dry-run");
    expect(gh.opened).toEqual([]);
  });
});

describe("runInit --github-token", () => {
  it("reads stdin, verifies, stores {token, repos} and the check turns ✓ without echoing the token", async () => {
    const api = await fakeGithubApi();
    try {
      const aws = fakeAws({ secrets: { "pylot-devboxes/github-app": ok("placeholder") } });
      const h = harness({ aws, github: githubEnv(api.base) });
      expect(await runInit({ region: "us-east-1", githubToken: true, githubRepos: "acme/web,acme/api" }, h.loaded, h.ie, h.out)).toBe(0);
      expect(JSON.parse(aws.stored["pylot-devboxes/github-token"]!)).toEqual({ token: PAT, repos: ["acme/web", "acme/api"] });
      expect(api.seen).toEqual(["GET /user"]);
      expect(h.stdout).toContain("✓ GitHub token → pylot-devboxes/github-token  user octo; repos: acme/web, acme/api");
      expect(h.stdout).toContain("credential proxy");
      expect(h.stdout).toContain("– secret pylot-devboxes/github-app  still REPLACE_ME; using pylot-devboxes/github-token");
      expect(h.stdout).toContain("✓ secret pylot-devboxes/github-token");
      expect(h.stdout + h.stderr).not.toContain(PAT);
    } finally {
      await api.close();
    }
  });

  it("reads a file, skips verification with --no-verify and warns on classic tokens", async () => {
    const classic = `ghp_${"b".repeat(36)}`;
    const aws = fakeAws();
    const h = harness({ aws, github: githubEnv("http://unused.invalid", { readFile: () => classic }) });
    expect(await runInit({ region: "us-east-1", githubTokenFile: "/tmp/token.txt", verify: false }, h.loaded, h.ie, h.out)).toBe(0);
    expect(JSON.parse(aws.stored["pylot-devboxes/github-token"]!)).toEqual({ token: classic });
    expect(h.stdout).toContain("! classic token (ghp_)");
    expect(h.stdout).toContain("personal-access-tokens/new");
    expect(h.stdout).not.toContain(classic);
  });

  it("rejects malformed or invalid tokens and stores nothing", async () => {
    const api = await fakeGithubApi();
    try {
      for (const [token, text] of [
        ["not-a-token", "not a GitHub personal access token"],
        [`github_pat_${"Z".repeat(30)}`, "HTTP 401 Bad credentials"],
      ] as const) {
        const aws = fakeAws();
        const h = harness({ aws, github: githubEnv(api.base, { readStdin: async () => token }) });
        expect(await runInit({ region: "us-east-1", githubToken: true }, h.loaded, h.ie, h.out)).toBe(1);
        expect(h.stdout).toContain(text);
        expect(aws.stored).toEqual({});
        expect(h.stdout).not.toContain(token);
      }
    } finally {
      await api.close();
    }
  });

  it("will not mix --github and --github-token", async () => {
    const h = harness({ github: githubEnv("http://unused.invalid") });
    expect(await runInit({ region: "us-east-1", github: true, githubToken: true }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("alternatives");
  });

  it("is wired into the command (stdin, --github-repos, --no-verify)", async () => {
    const aws = fakeAws();
    const h = harness({ aws, github: githubEnv("http://unused.invalid") });
    const deps = { config: h.loaded, out: h.out, initEnv: async () => h.ie } as unknown as Deps;
    expect(await run(deps, ["devbox", "init", "--region", "us-east-1", "--github-token", "--github-repos", "acme/web", "--no-verify"])).toBe(0);
    expect(JSON.parse(aws.stored["pylot-devboxes/github-token"]!)).toEqual({ token: PAT, repos: ["acme/web"] });
  });
});

describe("httpInitAws.putSecret", () => {
  it("puts, and creates only when asked", async () => {
    const targets: string[] = [];
    const f = (async (_url: string, init: RequestInit) => {
      const target = (init.headers as Record<string, string>)["x-amz-target"]!;
      targets.push(target);
      if (target === "secretsmanager.PutSecretValue") return new Response('{"__type":"ResourceNotFoundException","message":"x"}', { status: 400 });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const aws = httpInitAws(async () => ({ accessKeyId: "AKID", secretAccessKey: "secret" }), f);
    expect(await aws.putSecret("us-east-1", "ns/github-app", "{}", false)).toMatchObject({ ok: false, code: "ResourceNotFoundException" });
    expect(await aws.putSecret("us-east-1", "ns/github-token", "{}", true)).toEqual({ ok: true, value: "created" });
    expect(targets).toEqual(["secretsmanager.PutSecretValue", "secretsmanager.PutSecretValue", "secretsmanager.CreateSecret"]);
  });
});

describe("init with region profiles (U11)", () => {
  const OUT2 = { ...OUTPUTS, OperatorUrl: "https://op2/", DevboxUrl: "https://dev2/", BucketName: "bucket-2", ExecutionRoleArn: "arn:e2", BuildRoleArn: "arn:b2" };
  const aws2 = () => fakeAws({ describeStack: async (r) => ok({ status: "CREATE_COMPLETE", outputs: r === "us-east-2" ? { ...OUT2 } : { ...OUTPUTS } }) });
  const reload = (files: Record<string, string>) => loadConfig({ env: {}, home: "/home/u", cwd: "/work", readFile: (p) => files[p] });

  it("a second region turns a flat file into profiles, keeping the first as defaultRegion and the shared keys on top", async () => {
    const first = harness({ files: { [FILE]: "recipesDir: /src/recipes\n" } });
    expect(await runInit({ region: "us-east-1" }, first.loaded, first.ie, first.out)).toBe(0);
    const h = harness({ aws: aws2(), files: { [FILE]: first.files[FILE]! } });
    expect(await runInit({ region: "us-east-2" }, h.loaded, h.ie, h.out)).toBe(0);
    const c = reload(h.files);
    expect(profilesOf(c).map((p) => [p.name, p.bucket])).toEqual([["us-east-1", OUTPUTS.BucketName], ["us-east-2", "bucket-2"]]);
    expect(c.defaultRegion).toBe("us-east-1");
    expect(c.config).toMatchObject({ recipesDir: "/src/recipes", namespace: "pylot-devboxes", region: "us-east-1" });
    expect(selectRegion(c, "us-east-2").config).toMatchObject({ bucket: "bucket-2", brokerDevboxUrl: "https://dev2/", recipesDir: "/src/recipes" });
    // Re-running for a region updates its profile in place; an up-to-date file is left alone.
    const again = harness({ aws: aws2(), files: { [FILE]: h.files[FILE]! } });
    expect(await runInit({ region: "us-east-2" }, again.loaded, again.ie, again.out)).toBe(0);
    expect(again.written).toEqual([]);
  });

  it("adds a profile to a file that already has profiles, appending it to regionOrder and keeping harnesses", async () => {
    const files = { [FILE]: "provider: lambda-microvm\nregionOrder: [us-east-1]\nregions:\n  us-east-1:\n    bucket: b1\n    harnesses: [claude, codex]\n" };
    const h = harness({ aws: aws2(), files });
    expect(await runInit({ region: "us-east-2" }, h.loaded, h.ie, h.out)).toBe(0);
    const c = reload(h.files);
    expect(profilesOf(c).map((p) => [p.name, p.bucket, p.harnesses])).toEqual([["us-east-1", "b1", ["claude", "codex"]], ["us-east-2", "bucket-2", undefined]]);
  });

  it("init for an AWS region already held by a differently named profile updates that profile, never a duplicate", async () => {
    const files = { [FILE]: "provider: lambda-microvm\ndefaultRegion: virginia\nregions:\n  virginia:\n    region: us-east-1\n    bucket: b1\n  ohio:\n    region: us-east-2\n    bucket: old-bucket\n    harnesses: [claude]\n" };
    const h = harness({ aws: aws2(), files });
    expect(await runInit({ region: "us-east-2" }, h.loaded, h.ie, h.out)).toBe(0);
    const c = reload(h.files);
    expect(profilesOf(c).map((p) => [p.name, p.region, p.bucket, p.harnesses])).toEqual([["virginia", "us-east-1", "b1", undefined], ["ohio", "us-east-2", "bucket-2", ["claude"]]]);
    expect(c.defaultRegion).toBe("virginia");
  });

  it("the command takes the global --region and refuses auto", async () => {
    const h = harness({ aws: aws2(), files: { [FILE]: "region: us-east-1\nbucket: b1\n" } });
    const deps = { config: h.loaded, out: h.out, initEnv: async () => h.ie } as unknown as Deps;
    expect(await run(deps, ["devbox", "init", "--region", "us-east-2"])).toBe(0);
    expect(profilesOf(reload(h.files)).map((p) => p.name)).toEqual(["us-east-1", "us-east-2"]);
    expect(await run(deps, ["devbox", "--region", "auto", "init"])).toBe(2);
  });
});

// ---- guided onboarding (deploy, model logins, quota) ----------------------

const CLAUDE_TOKEN = "sk-ant-oat01-" + "x".repeat(95);
const CODEX_AUTH = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "acc-do-not-print", refresh_token: "ref-do-not-print", id_token: "idt", account_id: "acct" } });

function fakeOnboard(over: Partial<OnboardEnv> & { answers?: Record<string, boolean>; codexAuth?: string } = {}) {
  const runs: Array<{ cmd: string; args: string[]; env?: Record<string, string | undefined>; cwd?: string }> = [];
  const asked: string[] = [];
  let disposed = 0;
  let cleaned = 0;
  const ob: OnboardEnv = {
    interactive: false,
    ask: async (q) => (asked.push(q), Object.entries(over.answers ?? {}).some(([k, v]) => v && q.includes(k))),
    readSecret: async () => CLAUDE_TOKEN,
    readFile: () => CLAUDE_TOKEN + "\n",
    run: async (cmd, args, env, cwd) => (runs.push({ cmd, args, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) }), 0),
    assemblyDir: "/pkg/assembly/",
    requiredBootstrapVersion: 6,
    stageAssembly: () => ({ dir: "/tmp/stage/assembly", cleanup: () => void cleaned++ }),
    codexLogin: async () => ({ ok: true, authJson: over.codexAuth ?? CODEX_AUTH, dispose: () => void disposed++ }),
    ...over,
  };
  return { ob, runs, asked, get disposed() { return disposed; }, get cleaned() { return cleaned; } };
}

/** A stack that appears once `cdk deploy` ran; CDKToolkit present unless bootstrapped is false. */
function deployableAws(o: { bootstrapped?: boolean; bootstrapVersion?: string; secrets?: Secrets; runs: () => Array<{ args: string[] }> }) {
  return fakeAws({
    secrets: o.secrets,
    describeStack: async (_r, s) => {
      if (s === "CDKToolkit") return ok(o.bootstrapped === false && !o.runs().some((r) => r.args.includes("bootstrap")) ? undefined : { status: "UPDATE_COMPLETE", outputs: { BootstrapVersion: o.bootstrapVersion ?? "30" } });
      return ok(o.runs().some((r) => r.args.includes("deploy")) ? { status: "CREATE_COMPLETE", outputs: { ...OUTPUTS } } : undefined);
    },
  });
}

describe("runInit --deploy", () => {
  it("bootstraps a fresh region, deploys the bundled assembly and says how to hand off to the operator", async () => {
    const f = fakeOnboard();
    const h = harness({ aws: deployableAws({ bootstrapped: false, runs: () => f.runs }) });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "eu-west-1", deploy: true }, h.loaded, h.ie, h.out)).toBe(0);
    expect(f.runs.map((r) => r.args.slice(1, 3))).toEqual([
      [`aws-cdk@${CDK_CLI_VERSION}`, "bootstrap"],
      [`aws-cdk@${CDK_CLI_VERSION}`, "deploy"],
    ]);
    expect(f.runs[0]!.args).toContain("aws://111122223333/eu-west-1");
    const deploy = f.runs[1]!;
    expect(deploy.cmd).toBe("npx");
    // From a private copy: cdk writes into the assembly, and the installed package may be read-only.
    expect(deploy.args).toEqual(expect.arrayContaining(["--app", "/tmp/stage/assembly", "pylot-devboxes", "--require-approval", "broadening"]));
    expect(deploy.cwd).toBe("/tmp/stage");
    expect(f.cleaned).toBe(1);
    expect(deploy.env).toMatchObject({ AWS_REGION: "eu-west-1", AWS_DEFAULT_REGION: "eu-west-1", CDK_DEFAULT_ACCOUNT: "111122223333" });
    expect(h.stdout).toContain("✓ CDK bootstrap  111122223333/eu-west-1");
    expect(h.stdout).toContain("✓ deploy stack pylot-devboxes");
    expect(h.stdout).toContain(`! operator policy  ${OUTPUTS.OperatorPolicyArn}`);
    expect(h.stdout).toContain("pylot devbox init --region eu-west-1 --operator");
    expect(h.stdout).toContain(`For a role or SSO, attach ${OUTPUTS.OperatorPolicyArn} yourself`);
    expect(h.written).toEqual([FILE]);
  });

  it("skips the bootstrap when CDKToolkit exists and approves IAM changes with --yes", async () => {
    const f = fakeOnboard();
    const h = harness({ aws: deployableAws({ runs: () => f.runs }) });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", deploy: true, yes: true }, h.loaded, h.ie, h.out)).toBe(0);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0]!.args).toEqual(expect.arrayContaining(["--require-approval", "never"]));
  });

  it("bootstraps again when CDKToolkit is older than the assembly needs", async () => {
    const f = fakeOnboard();
    const h = harness({ aws: deployableAws({ bootstrapVersion: "5", runs: () => f.runs }) });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", deploy: true }, h.loaded, h.ie, h.out)).toBe(0);
    expect(f.runs.map((r) => r.args[2])).toEqual(["bootstrap", "deploy"]);
    expect(h.stdout).toContain("bootstrap version 5 < 6");
  });

  it("explains a refused deployment without a terminal", async () => {
    const f = fakeOnboard({ run: async () => 1 });
    const h = harness({ aws: deployableAws({ runs: () => [] }) });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", deploy: true }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("✗ deploy stack pylot-devboxes  cdk deploy exited 1");
    expect(h.stdout).toContain("IAM changes need approval: run from a terminal, or add --yes");
  });

  it("deploys only the default namespace and needs a bundled assembly", async () => {
    const f = fakeOnboard();
    const team = harness({ aws: fakeAws({ describeStack: async () => ok(undefined) }) });
    team.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", namespace: "team", deploy: true }, team.loaded, team.ie, team.out)).toBe(1);
    expect(team.stdout).toContain("the bundled stack is for namespace pylot-devboxes");
    expect(team.stdout).toContain("npx cdk deploy -c namespace=team");
    expect(f.runs).toEqual([]);

    const bare = harness({ aws: fakeAws({ describeStack: async () => ok(undefined) }) });
    bare.ie.onboard = { ...f.ob, assemblyDir: undefined };
    expect(await runInit({ region: "us-east-1", deploy: true }, bare.loaded, bare.ie, bare.out)).toBe(1);
    expect(bare.stdout).toContain("this CLI build has no bundled stack");
    expect(f.runs).toEqual([]);
  });

  it("deploys nothing with --dry-run", async () => {
    const f = fakeOnboard();
    const h = harness();
    h.ie.onboard = f.ob;
    await runInit({ region: "us-east-1", deploy: true, dryRun: true }, h.loaded, h.ie, h.out);
    expect(h.stdout).toContain("– deploy stack pylot-devboxes  --dry-run: nothing deployed");
    expect(f.runs).toEqual([]);
  });
});

describe("runInit quota line", () => {
  it("reports the quota, warns when it is low and skips when it cannot be read", async () => {
    const big = harness({ aws: fakeAws({ quota: async () => ok({ value: 1024, unit: "Gigabytes" }) }) });
    await runInit({ region: "us-east-1" }, big.loaded, big.ie, big.out);
    expect(big.stdout).toContain("✓ MicroVM memory quota  1024 GB (about 256 4 GB devboxes at once)");

    const low = harness({ aws: fakeAws({ quota: async () => ok({ value: 8, unit: "Gigabytes" }) }) });
    expect(await runInit({ region: "us-east-2" }, low.loaded, low.ie, low.out)).toBe(0);
    expect(low.stdout).toContain("! MicroVM memory quota  8 GB: about 2 4 GB devboxes at once");
    expect(low.stdout).toContain("aws service-quotas request-service-quota-increase --region us-east-2 --service-code lambda --quota-code L-CD1C0CC4");

    const no = harness({ aws: fakeAws({ quota: async () => denied }) });
    await runInit({ region: "us-east-1" }, no.loaded, no.ie, no.out);
    expect(no.stdout).toContain("– MicroVM memory quota  this identity cannot read it");
  });
});

describe("runInit --claude", () => {
  const secrets = { "pylot-devboxes/harness/claude": ok("missing" as const), "pylot-devboxes/harness/codex": ok("missing" as const) };

  it("runs claude setup-token on a terminal, then stores the pasted token without printing it", async () => {
    const aws = fakeAws({ secrets });
    const f = fakeOnboard({ interactive: true });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", claude: true }, h.loaded, h.ie, h.out)).toBe(0);
    expect(f.runs).toEqual([{ cmd: "claude", args: ["setup-token"] }]);
    expect(JSON.parse(aws.stored["pylot-devboxes/harness/claude"]!)).toEqual({ claudeOauthToken: CLAUDE_TOKEN });
    expect(h.stdout).toContain("✓ Claude Code login → pylot-devboxes/harness/claude  created");
    expect(h.stdout + h.stderr).not.toContain(CLAUDE_TOKEN);
  });

  it("reads stdin off a terminal and a file with --claude-token-file", async () => {
    for (const opts of [{ claude: true }, { claudeTokenFile: "/private/claude.txt" }]) {
      const aws = fakeAws({ secrets });
      const f = fakeOnboard();
      const h = harness({ aws });
      h.ie.onboard = f.ob;
      expect(await runInit({ region: "us-east-1", ...opts }, h.loaded, h.ie, h.out)).toBe(0);
      expect(f.runs).toEqual([]);
      expect(JSON.parse(aws.stored["pylot-devboxes/harness/claude"]!).claudeOauthToken).toBe(CLAUDE_TOKEN);
    }
  });

  it("never runs setup-token or prompts with --no-input, even on a terminal", async () => {
    const aws = fakeAws({ secrets });
    const f = fakeOnboard({ interactive: true });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", claude: true, input: false }, h.loaded, h.ie, h.out)).toBe(0);
    expect(f.runs).toEqual([]);
    expect(JSON.parse(aws.stored["pylot-devboxes/harness/claude"]!).claudeOauthToken).toBe(CLAUDE_TOKEN);
  });

  it("refuses an API key, and an existing login without --overwrite", async () => {
    const aws = fakeAws({ secrets });
    const f = fakeOnboard({ readSecret: async () => "sk-ant-api03-" + "y".repeat(40) });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-1", claude: true }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("API keys are not supported yet");
    expect(aws.stored).toEqual({});

    const set = fakeAws();
    const g = harness({ aws: set });
    g.ie.onboard = fakeOnboard({ interactive: true }).ob;
    expect(await runInit({ region: "us-east-1", claude: true }, g.loaded, g.ie, g.out)).toBe(1);
    expect(g.stdout).toContain("✗ Claude Code login → pylot-devboxes/harness/claude  already set");
    expect(g.stdout).toContain("pass --overwrite");
    expect(set.stored).toEqual({});
  });
});

describe("runInit --codex", () => {
  it("stores a fresh native login with a new stream id and removes the private home", async () => {
    const aws = fakeAws();
    const f = fakeOnboard();
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-2", codex: true }, h.loaded, h.ie, h.out)).toBe(0);
    const stored = JSON.parse(aws.stored["pylot-devboxes/harness/codex"]!);
    expect(stored.codexAuthJson).toBe(CODEX_AUTH);
    expect(stored.codexAuthStreamId).toMatch(/^[0-9a-f-]{36}$/);
    expect(f.disposed).toBe(1);
    expect(h.stdout).toContain("✓ Codex login → pylot-devboxes/harness/codex  created");
    expect(h.stdout).toContain("✓ harness credentials  claude, codex");
    expect(h.stdout + h.stderr).not.toMatch(/do-not-print/);
  });

  it("rejects a login without genuine refresh credentials, and reports a failed login", async () => {
    const aws = fakeAws();
    const f = fakeOnboard({ codexAuth: JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-x" }) });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-2", codex: true }, h.loaded, h.ie, h.out)).toBe(1);
    expect(h.stdout).toContain("the native login is not a ChatGPT login");
    expect(f.disposed).toBe(1);
    expect(aws.stored).toEqual({});

    const g = harness({ aws: fakeAws() });
    g.ie.onboard = fakeOnboard({ codexLogin: async () => ({ ok: false, message: "codex login exited 1; its private home is kept for diagnosis: /tmp/x" }) }).ob;
    expect(await runInit({ region: "us-east-2", codex: true }, g.loaded, g.ie, g.out)).toBe(1);
    expect(g.stdout).toContain("codex login exited 1");
  });

  it("removes the private home when storing throws (expired AWS credentials)", async () => {
    const aws = fakeAws({
      putSecret: async () => {
        throw new Error("The security token included in the request is expired");
      },
    });
    const f = fakeOnboard();
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    expect(await runInit({ region: "us-east-2", codex: true }, h.loaded, h.ie, h.out)).toBe(1);
    expect(f.disposed).toBe(1);
    expect(h.stdout).toContain("storing failed: The security token included in the request is expired");
  });

  it("asks before replacing a login on a terminal", async () => {
    const aws = fakeAws({ secrets: { "pylot-devboxes/harness/codex": ok("set") } });
    const f = fakeOnboard({ interactive: true, answers: {} });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    await runInit({ region: "us-east-2", codex: true, overwrite: true }, h.loaded, h.ie, h.out);
    expect(h.stdout).toContain("Down every Codex devbox there first");
    expect(h.stdout).toContain("– Codex login → pylot-devboxes/harness/codex  kept the current login");
    expect(aws.stored).toEqual({});
  });
});

describe("runInit guided", () => {
  it("offers the missing steps on a terminal and re-runs the checklist with the accepted ones", async () => {
    const f = fakeOnboard({ interactive: true, answers: { Deploy: true, Codex: true } });
    const aws = deployableAws({
      runs: () => f.runs,
      secrets: { "pylot-devboxes/github-app": ok("placeholder"), "pylot-devboxes/harness/claude": ok("missing"), "pylot-devboxes/harness/codex": ok("missing") },
    });
    const h = harness({ aws });
    h.ie.onboard = f.ob;
    await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out);
    expect(f.asked.map((q) => q.split(" ")[0])).toEqual(["Deploy", "Store", "Store", "Create"]);
    expect(f.runs.map((r) => r.args[2])).toEqual(["deploy"]);
    expect(JSON.parse(aws.stored["pylot-devboxes/harness/codex"]!).codexAuthJson).toBe(CODEX_AUTH);
    expect(h.stdout).toContain("✓ deploy stack pylot-devboxes");
    // The second pass asks nothing more.
    expect(f.asked).toHaveLength(4);
  });

  it("never prompts without a terminal or with --no-input", async () => {
    for (const [interactive, input] of [[false, undefined], [true, false]] as const) {
      const f = fakeOnboard({ interactive, answers: { Deploy: true } });
      const h = harness({ aws: fakeAws({ describeStack: async () => ok(undefined) }) });
      h.ie.onboard = f.ob;
      expect(await runInit({ region: "us-east-1", ...(input === false ? { input } : {}) }, h.loaded, h.ie, h.out)).toBe(1);
      expect(f.asked).toEqual([]);
      expect(f.runs).toEqual([]);
    }
  });
});

describe("runInit harness list note", () => {
  it("warns when a region profile's harnesses list hides a stored login", async () => {
    const files = {
      [FILE]: "provider: lambda-microvm\nnamespace: pylot-devboxes\ndefaultRegion: us-east-1\nregions:\n  us-east-1: {}\n  us-east-2:\n    harnesses: [claude]\n",
    };
    const h = harness({ files, aws: fakeAws({ secrets: { "pylot-devboxes/harness/codex": ok("set") } }) });
    expect(await runInit({ region: "us-east-2" }, h.loaded, h.ie, h.out)).toBe(0);
    expect(h.stdout).toContain("! region profile us-east-2  harnesses lists claude, not codex");
  });
});
