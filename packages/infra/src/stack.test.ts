import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cpLink = (target: string, path: string) => symlinkSync(target, path, "dir");
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DevboxesStack, MICROVM_SERVICE_PRINCIPAL, PLACEHOLDER, stageBrokerCode } from "./stack.js";

// Synthesizing takes seconds of CPU, and many more on a busy machine. How long is not what these tests are about.
vi.setConfig({ testTimeout: 120_000 });

let codeDir: string;
beforeAll(() => {
  codeDir = mkdtempSync(join(tmpdir(), "devboxes-broker-"));
  mkdirSync(join(codeDir, "dist"));
  writeFileSync(join(codeDir, "package.json"), '{"type":"module"}');
  writeFileSync(join(codeDir, "dist", "lambda.js"), "export const handler = async () => ({ statusCode: 200 });");
});

function synth(namespace?: string, extra: Partial<ConstructorParameters<typeof DevboxesStack>[2]> = {}) {
  const app = new cdk.App();
  const stack = new DevboxesStack(app, "Test", {
    ...(namespace ? { namespace } : {}),
    ...extra,
    brokerCodePath: codeDir,
    env: { account: "000000000000", region: "us-east-1" },
  });
  return { stack, template: Template.fromStack(stack) };
}

/** Flatten Fn::Join / plain strings into one comparable string. */
function flat(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(flat).join("");
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if ("Fn::Join" in o) {
      const [sep, parts] = o["Fn::Join"] as [string, unknown[]];
      return parts.map(flat).join(sep);
    }
    if ("Ref" in o) return `{${String(o.Ref)}}`;
    if ("Fn::GetAtt" in o) return `{${(o["Fn::GetAtt"] as string[]).join(".")}}`;
  }
  return JSON.stringify(v);
}

function policyStatements(template: Template, roleLogicalIdPrefix: string) {
  const policies = template.findResources("AWS::IAM::Policy");
  return Object.values(policies)
    .filter((p) => (p.Properties.Roles as { Ref: string }[]).some((r) => r.Ref.startsWith(roleLogicalIdPrefix)))
    .flatMap((p) => p.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown; Condition?: unknown }[]);
}

/**
 * The real broker build, staged as the Lambda asset and loaded outside the
 * workspace: only the AWS SDK is provided from outside, as the Node.js Lambda
 * runtime does, so a dependency the asset forgot cannot be found anywhere else.
 */
describe("the staged broker asset", () => {
  const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const brokerDir = join(workspace, "packages", "broker");

  function isolatedTask(): string {
    if (!existsSync(join(brokerDir, "dist", "lambda.js"))) throw new Error("packages/broker is not built: run npm run build before this test");
    const root = mkdtempSync(join(tmpdir(), "broker-asset-"));
    const task = join(root, "var", "task");
    cpSync(stageBrokerCode(brokerDir), task, { recursive: true, dereference: true });
    mkdirSync(join(root, "node_modules"));
    symlinkSync(realpathSync(join(workspace, "node_modules", "@aws-sdk")), join(root, "node_modules", "@aws-sdk"), "dir");
    // Nothing between the task and the filesystem root may hold a workspace package.
    for (let d = task; dirname(d) !== d; d = dirname(d)) {
      for (const name of ["zod", "@pylot-devboxes"]) expect(existsSync(join(d, "node_modules", name)), `${d}/node_modules/${name}`).toBe(d === task);
    }
    return task;
  }
  const load = (task: string, body: string) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", body], { cwd: task, env: { PATH: process.env.PATH ?? "", AWS_REGION: "us-east-1" }, encoding: "utf8" });

  const PROBE = `
    const { brokerFromEnv } = await import("./dist/lambda.js");
    const { BrokerSecrets } = await import("./dist/secrets.js");
    const source = { getJson: async () => undefined };
    const out = {};
    const custom = new BrokerSecrets(source, "pylot-devboxes", "pylot/xyz/");
    out.id = custom.workloadSecretId("web");
    out.default = new BrokerSecrets(source, "pylot-devboxes").workloadPrefix;
    for (const bad of ["pylot-devboxes/", "pylot-devboxes/harness/", "pylot-devboxes/recipes/", "arn:aws:secretsmanager:us-east-1:000000000000:secret:x/", "x/../y/"]) {
      try { new BrokerSecrets(source, "pylot-devboxes", bad); out[bad] = "accepted"; } catch (e) { out[bad] = e.code; }
    }
    try { custom.workloadSecretId("../recipes/deploy"); out.traversal = "accepted"; } catch (e) { out.traversal = e.status; }
    try { brokerFromEnv({ BROKER_MODE: "operator", WORKLOAD_SECRET_PREFIX: "pylot-devboxes/broker/" }); out.env = "accepted"; } catch (e) { out.env = e.code; }
    const broker = brokerFromEnv({ BROKER_MODE: "operator", WORKLOAD_SECRET_PREFIX: "pylot/xyz/" });
    const v = await broker.handle({ rawPath: "/v1/version", requestContext: { http: { method: "GET" }, authorizer: { iam: {} } } });
    out.version = [v.statusCode, JSON.parse(v.body).features];
    console.log(JSON.stringify(out));
  `;

  it("ships core and zod as real files and enforces core's workload boundary when loaded in isolation", () => {
    const task = isolatedTask();
    for (const f of ["node_modules/@pylot-devboxes/core/dist/index.js", "node_modules/@pylot-devboxes/core/package.json", "node_modules/zod/package.json", "node_modules/zod/index.js"]) expect(existsSync(join(task, f)), f).toBe(true);
    const r = load(task, PROBE);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      id: "pylot/xyz/web",
      default: "pylot-devboxes/workloads/recipes/",
      "pylot-devboxes/": "not_configured",
      "pylot-devboxes/harness/": "not_configured",
      "pylot-devboxes/recipes/": "not_configured",
      "arn:aws:secretsmanager:us-east-1:000000000000:secret:x/": "not_configured",
      "x/../y/": "not_configured",
      traversal: 400,
      env: "not_configured",
      // Built without BUCKET_NAME: no metadata store, so the guarded features are not claimed.
      version: [200, ["native-direct", "telemetry-context", "workload-secrets"]],
    });
  });

  it("fails to load when core or zod is missing from the asset: nothing outside it hides the gap", () => {
    for (const missing of ["zod", "@pylot-devboxes/core"]) {
      const task = isolatedTask();
      rmSync(join(task, "node_modules", missing), { recursive: true });
      const r = load(task, PROBE);
      expect(r.status, missing).not.toBe(0);
      expect(r.stderr, missing).toContain(`Cannot find package '${missing}'`);
    }
  });
});

describe("DevboxesStack", () => {
  it("runs the broker as two Node 22 arm64 functions: buffered IAM URL, streaming bearer URL", () => {
    const { template } = synth();
    template.resourceCountIs("AWS::Lambda::Function", 2);
    for (const [mode, handler, timeout] of [
      ["operator", "dist/lambda.handler", 15],
      ["devbox", "dist/lambda.streamHandler", 900],
    ] as const) {
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: `pylot-devboxes-broker-${mode}`,
        Runtime: "nodejs22.x",
        Architectures: ["arm64"],
        Handler: handler,
        Timeout: timeout,
        Environment: { Variables: Match.objectLike({ BROKER_MODE: mode, SECRET_PREFIX: "pylot-devboxes" }) },
      });
    }
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "pylot-devboxes-broker-devbox",
      Environment: { Variables: Match.objectLike({ BUCKET_NAME: { Ref: Match.stringLikeRegexp("^Bucket") } }) },
    });
    const urls = template.findResources("AWS::Lambda::Url");
    const byTarget = Object.values(urls).map((u) => [flat(u.Properties.TargetFunctionArn), u.Properties.AuthType, u.Properties.InvokeMode]);
    expect(byTarget).toEqual(
      expect.arrayContaining([
        [expect.stringContaining("BrokerOperator"), "AWS_IAM", undefined],
        [expect.stringContaining("BrokerDevbox"), "NONE", "RESPONSE_STREAM"],
      ]),
    );
    expect(byTarget).toHaveLength(2);
    // Only the devbox function is publicly invokable, and only via its URL.
    const perms = Object.values(template.findResources("AWS::Lambda::Permission"));
    expect(perms.every((p) => flat(p.Properties.FunctionName).includes("BrokerDevbox"))).toBe(true);
    expect(perms.map((p) => p.Properties.Action).sort()).toEqual(["lambda:InvokeFunction", "lambda:InvokeFunctionUrl"]);
  });

  it("scopes broker secret reads to the namespace prefix, per mode", () => {
    const { template } = synth();
    const resources = (prefix: string) =>
      policyStatements(template, prefix)
        .filter((s) => [s.Action].flat().includes("secretsmanager:GetSecretValue"))
        .flatMap((s) => [s.Resource].flat().map(flat));
    const op = resources("BrokerOperatorRole");
    const dev = resources("BrokerDevboxRole");
    for (const role of ["BrokerOperatorRole", "BrokerDevboxRole", "MicrovmBuildRole"]) {
      const reads = resources(role);
      expect(reads.some((r) => r.endsWith("pylot-devboxes/workloads/recipes/*"))).toBe(true);
      expect(reads.some((r) => r.endsWith("pylot-devboxes/recipes/*"))).toBe(false);
    }
    for (const r of [...op, ...dev]) expect(r).toMatch(/:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes\//);
    expect(op.some((r) => r.includes("github-app") || r.includes("harness"))).toBe(false);
    expect(dev.some((r) => r.endsWith("pylot-devboxes/github-app-??????"))).toBe(true);
    expect(dev.some((r) => r.endsWith("pylot-devboxes/github-token-??????"))).toBe(true);
    expect(op.some((r) => r.includes("github-token"))).toBe(false);
    expect(dev.some((r) => r.endsWith("pylot-devboxes/harness/*"))).toBe(true);
    // Telemetry sink settings (OTLP auth headers) are readable by the devbox broker only.
    expect(dev.some((r) => r.endsWith("pylot-devboxes/telemetry/*"))).toBe(true);
    expect(op.some((r) => r.includes("telemetry"))).toBe(false);
    // The fingerprint key: an exact secret read by the operator broker only, never by a workload-facing role.
    expect(op.filter((r) => r.includes("fingerprint-key"))).toEqual([expect.stringMatching(/secret:pylot-devboxes\/broker\/fingerprint-key-\?{6}$/)]);
    for (const role of ["BrokerDevboxRole", "MicrovmBuildRole", "MicrovmExecutionRole"]) expect(JSON.stringify(policyStatements(template, role)), role).not.toContain("fingerprint-key");
    // Writes: Codex refresh write-back to its own secret, and the operator's versioned workload updates under the prefix.
    const writes = policyStatements(template, "Broker").filter((s) => [s.Action].flat().some((a) => a.startsWith("secretsmanager:") && a !== "secretsmanager:GetSecretValue"));
    expect(writes.map((s) => [s.Action, flat(s.Resource)])).toEqual([
      [["secretsmanager:DescribeSecret", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecretVersionStage"], expect.stringMatching(/secret:pylot-devboxes\/workloads\/recipes\/\*$/)],
      ["secretsmanager:PutSecretValue", expect.stringMatching(/secret:pylot-devboxes\/harness\/codex-\?{6}$/)],
    ]);
    expect(policyStatements(template, "BrokerOperatorRole")).toContainEqual(expect.objectContaining({ Action: expect.arrayContaining(["secretsmanager:UpdateSecretVersionStage"]) }));
    expect(policyStatements(template, "BrokerDevboxRole")).toContainEqual(expect.objectContaining({ Action: "secretsmanager:PutSecretValue" }));
    // No wildcard secret access anywhere.
    for (const s of [...policyStatements(template, "Broker")]) expect(flat(s.Resource)).not.toBe("*");
  });

  it("grants recipe-secret reads on the configured workload prefix only, and tells the broker that prefix", () => {
    const { stack, template } = synth(undefined, { workloadSecretPrefix: "pylot-devboxes/workloads/team-a/" });
    expect(stack.workloadSecretPrefix).toBe("pylot-devboxes/workloads/team-a/");
    const reads = (role: string) =>
      policyStatements(template, role)
        .filter((st) => [st.Action].flat().includes("secretsmanager:GetSecretValue"))
        .flatMap((st) => [st.Resource].flat().map(flat));
    for (const role of ["BrokerOperatorRole", "BrokerDevboxRole", "MicrovmBuildRole"]) {
      const r = reads(role);
      expect(r, role).toContainEqual(expect.stringMatching(/:secret:pylot-devboxes\/workloads\/team-a\/\*$/));
      // Neither the default nor the legacy tree.
      expect(r.some((x) => x.includes("workloads/recipes") || /secret:pylot-devboxes\/recipes/.test(x)), role).toBe(false);
    }
    // The build role reads workload bundles and nothing else in Secrets Manager.
    expect(reads("MicrovmBuildRole")).toEqual([expect.stringMatching(/:secret:pylot-devboxes\/workloads\/team-a\/\*$/)]);
    for (const mode of ["operator", "devbox"]) {
      template.hasResourceProperties("AWS::Lambda::Function", {
        FunctionName: `pylot-devboxes-broker-${mode}`,
        Environment: { Variables: Match.objectLike({ SECRET_PREFIX: "pylot-devboxes", WORKLOAD_SECRET_PREFIX: "pylot-devboxes/workloads/team-a/" }) },
      });
    }
    template.hasOutput("WorkloadSecretPrefix", { Value: "pylot-devboxes/workloads/team-a/", Export: { Name: "pylot-devboxes-WorkloadSecretPrefix" } });
  });

  it("grants a fixed different-root workload prefix on all three roles, keeping the resource namespace", () => {
    const { stack, template } = synth(undefined, { workloadSecretPrefix: "pylot/xyz/" });
    expect([stack.namespace, stack.workloadSecretPrefix]).toEqual(["pylot-devboxes", "pylot/xyz/"]);
    for (const role of ["BrokerOperatorRole", "BrokerDevboxRole", "MicrovmBuildRole"]) {
      const reads = policyStatements(template, role)
        .filter((st) => [st.Action].flat().includes("secretsmanager:GetSecretValue"))
        .flatMap((st) => [st.Resource].flat().map(flat));
      expect(reads, role).toContainEqual(expect.stringMatching(/:secretsmanager:us-east-1:000000000000:secret:pylot\/xyz\/\*$/));
      expect(reads.some((x) => /secret:pylot-devboxes\/(recipes|workloads)/.test(x)), role).toBe(false);
    }
    template.hasResourceProperties("AWS::Lambda::Function", { Environment: { Variables: Match.objectLike({ SECRET_PREFIX: "pylot-devboxes", WORKLOAD_SECRET_PREFIX: "pylot/xyz/" }) } });
    template.hasOutput("WorkloadSecretPrefix", { Value: "pylot/xyz/" });
    // Resource names keep the namespace; the namespace grammar still takes no slash paths.
    template.hasResourceProperties("AWS::Lambda::Function", { FunctionName: "pylot-devboxes-broker-operator" });
    expect(() => synth("pylot/xyz")).toThrow(/namespace/);
  });

  it("rejects workload prefixes that overlap the platform secrets or are ARNs, paths or wildcards", () => {
    for (const bad of [
      "",
      "pylot-devboxes/",
      "pylot-devboxes/recipes/",
      "pylot-devboxes/harness/",
      "pylot-devboxes/broker/",
      "pylot-devboxes/github-app/",
      "pylot-devboxes/telemetry/",
      "pylot-devboxes/harness/claude/",
      "pylot-devboxes/broker/signing-keys/",
      "pylot-devboxes/workloads/recipes",
      "pylot-devboxes/workloads/../recipes/",
      "pylot-devboxes/workloads/*/",
      "arn:aws:secretsmanager:us-east-1:000000000000:secret:pylot-devboxes/workloads/recipes/",
    ]) {
      expect(() => synth(undefined, { workloadSecretPrefix: bad }), bad).toThrow(/workload secret prefix/);
    }
    // Protection covers this installation's namespace and every other installation's platform trees.
    expect(() => synth("acme-boxes", { workloadSecretPrefix: "acme-boxes/" })).toThrow(/workload secret prefix/);
    expect(() => synth("acme-boxes", { workloadSecretPrefix: "acme-boxes/harness/" })).toThrow(/workload secret prefix/);
    for (const peer of ["pylot-devboxes/harness/", "team-b/harness/", "team-b/broker/", "team-b/recipes/", "team-b/harness/claude/", "team-b/", "pylot/"]) {
      expect(() => synth("team-a", { workloadSecretPrefix: peer }), peer).toThrow(/workload secret prefix/);
    }
  });

  it("grants no role a read on another installation's protected credentials, and keeps independent custom roots", () => {
    for (const good of ["team-b/workloads/recipes/", "pylot/xyz/", "team/apps/"]) {
      const { template } = synth("team-a", { workloadSecretPrefix: good });
      const resources = Object.values(template.findResources("AWS::IAM::Policy")).flatMap((p) => (p.Properties.PolicyDocument.Statement as { Resource: unknown }[]).flatMap((st) => [st.Resource].flat().map(flat)));
      expect(resources.some((r) => r.endsWith(`:secret:${good}*`)), good).toBe(true);
      expect(resources.filter((r) => /:secret:[a-z0-9-]+\/(harness|broker|recipes|github-app|github-token|telemetry)\//.test(r) && !r.includes(":secret:team-a/")), good).toEqual([]);
    }
  });

  it("gives operator identities no Secrets Manager access at all", () => {
    const { template } = synth();
    const managed = Object.values(template.findResources("AWS::IAM::ManagedPolicy"));
    expect(managed.length).toBeGreaterThanOrEqual(3);
    for (const m of managed) {
      const actions = (m.Properties.PolicyDocument.Statement as { Action: string | string[] }[]).flatMap((st) => [st.Action].flat());
      expect(actions.filter((a) => a.toLowerCase().startsWith("secretsmanager:") || a === "*")).toEqual([]);
    }
    // ListSecrets is granted to nobody: no role can enumerate secrets outside its fixed names and prefixes.
    const every = Object.values(template.findResources("AWS::IAM::Policy")).flatMap((pol) => (pol.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[]).map((st) => ({ actions: [st.Action].flat(), resource: flat(st.Resource) })));
    expect(every.flatMap((st) => st.actions).filter((a) => /^secretsmanager:(List|\*)/.test(a))).toEqual([]);
    // DescribeSecret only for the operator broker's workload bundles.
    const describes = every.filter((st) => st.actions.includes("secretsmanager:DescribeSecret"));
    expect(describes.map((st) => st.resource)).toEqual([expect.stringMatching(/secret:pylot-devboxes\/workloads\/recipes\/\*$/)]);
    expect(policyStatements(template, "BrokerOperatorRole").some((st) => [st.Action].flat().includes("secretsmanager:DescribeSecret"))).toBe(true);
  });

  it("gives operator identities no IAM action but passing the two MicroVM roles", () => {
    // The operator handoff deactivates the bootstrap key: the operator must not be able to mint keys, users or policies itself.
    const { template } = synth();
    for (const m of Object.values(template.findResources("AWS::IAM::ManagedPolicy"))) {
      const statements = m.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[];
      const iamActions = statements.flatMap((st) => [st.Action].flat()).filter((a) => a.toLowerCase().startsWith("iam:"));
      expect(iamActions.filter((a) => a !== "iam:PassRole")).toEqual([]);
      for (const st of statements.filter((s) => [s.Action].flat().includes("iam:PassRole"))) {
        expect([st.Resource].flat().map((r) => JSON.stringify(r))).toEqual([expect.stringContaining("MicrovmExecutionRole"), expect.stringContaining("MicrovmBuildRole")]);
      }
    }
  });

  it("without bakeSecrets the build role reads no secret", () => {
    const { template } = synth(undefined, { bakeSecrets: false });
    expect(policyStatements(template, "MicrovmBuildRole").flatMap((st) => [st.Action].flat()).filter((a) => a.startsWith("secretsmanager:"))).toEqual([]);
  });

  it("gives S3 access to the devbox broker only: sessions/* for presigning, locks/* for the refresh lock, usage/* create-only", () => {
    const { template } = synth();
    const s3 = (prefix: string) =>
      policyStatements(template, prefix)
        .filter((s) => [s.Action].flat().some((a) => a.startsWith("s3:")))
        .map((s) => [[s.Action].flat().sort(), flat(s.Resource).replace(/^.*\}/, "")]);
    expect(s3("BrokerDevboxRole")).toEqual([
      [["s3:GetObject", "s3:PutObject"], "/sessions/*"],
      [["s3:DeleteObject", "s3:GetObject", "s3:PutObject"], "/locks/*"],
      [["s3:PutObject"], "/usage/*"],
      [["s3:PutObject"], "/context/*"],
      [["s3:PutObject"], "/debug/*"],
      // Grants it checks, delivery records it advances; no other workload secret metadata.
      [["s3:GetObject"], "/workload-secrets/assignments/*"],
      [["s3:GetObject", "s3:PutObject"], "/workload-secrets/deliveries/*"],
      [["s3:ListBucket"], ""],
    ]);
    expect(policyStatements(template, "BrokerDevboxRole").find((st) => st.Action === "s3:ListBucket")?.Condition).toEqual({ StringLike: { "s3:prefix": ["workload-secrets/assignments/*", "workload-secrets/deliveries/*"] } });
    // The operator broker: the workload secret catalog and operation records only.
    expect(s3("BrokerOperatorRole")).toEqual([
      [["s3:GetObject", "s3:PutObject"], "/workload-secrets/*"],
      [["s3:ListBucket"], ""],
    ]);
    expect(policyStatements(template, "BrokerOperatorRole").find((st) => st.Action === "s3:ListBucket")?.Condition).toEqual({ StringLike: { "s3:prefix": ["workload-secrets/*"] } });
    template.hasResourceProperties("AWS::Lambda::Function", { FunctionName: "pylot-devboxes-broker-operator", Environment: { Variables: Match.objectLike({ BUCKET_NAME: Match.anyValue() }) } });
    expect(s3("MicrovmExecutionRole")).toEqual([]);
  });

  it("creates the signing-key, separate random fingerprint-key and placeholder GitHub App secrets", () => {
    const { template } = synth();
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "pylot-devboxes/broker/signing-keys",
      GenerateSecretString: Match.objectLike({ GenerateStringKey: "current", PasswordLength: 64 }),
    });
    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      Name: "pylot-devboxes/broker/fingerprint-key",
      GenerateSecretString: Match.objectLike({ GenerateStringKey: "key", PasswordLength: 64 }),
    });
    // Retained: a replaced key is a new comparison domain.
    const fpKey = Object.values(template.findResources("AWS::SecretsManager::Secret")).find((r) => r.Properties.Name === "pylot-devboxes/broker/fingerprint-key");
    expect([fpKey!.DeletionPolicy, fpKey!.UpdateReplacePolicy]).toEqual(["RetainExceptOnCreate", "Retain"]);
    const gh = Object.values(template.findResources("AWS::SecretsManager::Secret")).find((s) => s.Properties.Name === "pylot-devboxes/github-app");
    expect(JSON.parse(flat(gh!.Properties.SecretString))).toEqual({ appId: PLACEHOLDER, privateKey: PLACEHOLDER });
  });

  it("locks down the persistence bucket", () => {
    const { template } = synth();
    template.hasResourceProperties("AWS::S3::Bucket", {
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ Prefix: "sessions/", ExpirationInDays: 30, Status: "Enabled" }),
          Match.objectLike({ Prefix: "usage/", ExpirationInDays: 90, Status: "Enabled" }),
          Match.objectLike({ Prefix: "context/", ExpirationInDays: 30, Status: "Enabled" }),
          Match.objectLike({ Prefix: "debug/", ExpirationInDays: 7, Status: "Enabled" }),
          Match.objectLike({ Prefix: "locks/codex-refresh", ExpirationInDays: 1, Status: "Enabled" }),
          Match.objectLike({ Prefix: "builds/", ExpirationInDays: 30, Status: "Enabled" }),
        ]),
      },
    });
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: "Deny", Action: "s3:*", Condition: { Bool: { "aws:SecureTransport": "false" } } }),
        ]),
      },
    });
  });

  it("lets Lambda MicroVMs assume execution and build roles with only their prefixes", () => {
    const { template } = synth();
    for (const name of ["microvm-exec", "microvm-build"]) {
      template.hasResourceProperties("AWS::IAM::Role", {
        RoleName: `pylot-devboxes-${name}-us-east-1`,
        AssumeRolePolicyDocument: {
          Statement: [Match.objectLike({ Action: ["sts:AssumeRole", "sts:TagSession"], Principal: { Service: MICROVM_SERVICE_PRINCIPAL } })],
        },
      });
    }
    const exec = policyStatements(template, "MicrovmExecutionRole");
    expect(exec.flatMap((s) => [s.Action].flat()).every((a) => a.startsWith("logs:"))).toBe(true);
    const logs = exec.find((s) => [s.Action].flat().includes("logs:PutLogEvents"))!;
    for (const r of [logs.Resource].flat().map(flat)) expect(r).toContain("log-group:/aws/lambda-microvms/pylot-devboxes-*");
    const build = policyStatements(template, "MicrovmBuildRole").filter((s) => [s.Action].flat().includes("s3:GetObject"));
    expect(build.map((s) => flat(s.Resource))).toEqual([expect.stringMatching(/\/builds\/\*$/)]);
  });

  it("lets operators invoke the operator function only through its URL", () => {
    const { template } = synth();
    const policy = Object.values(template.findResources("AWS::IAM::ManagedPolicy"))[0]!;
    const statements = policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, string>> }[];
    const invoke = statements.filter((st) => [st.Action].flat().some((a) => a.startsWith("lambda:Invoke")));
    expect(invoke.map((st) => st.Action).sort()).toEqual(["lambda:InvokeFunction", "lambda:InvokeFunctionUrl"]);
    const fn = invoke.find((st) => st.Action === "lambda:InvokeFunction")!;
    expect(fn.Condition).toEqual({ Bool: { "lambda:InvokedViaFunctionUrl": "true" } });
  });

  it("lets operators read, query and set retention on only our MicroVM log groups", () => {
    const { template } = synth();
    const policy = Object.values(template.findResources("AWS::IAM::ManagedPolicy"))[0]!;
    const statements = policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[];
    const logs = statements.filter((st) => [st.Action].flat().some((a) => a.startsWith("logs:")));
    expect(logs).toHaveLength(5);
    expect([logs[0]!.Action].flat().sort()).toEqual(["logs:DescribeLogStreams", "logs:FilterLogEvents", "logs:GetLogEvents"]);
    for (const r of [logs[0]!.Resource].flat().map(flat)) expect(r).toContain("log-group:/aws/lambda-microvms/pylot-devboxes-*");
    // Retention (issue #4): PutRetentionPolicy on our groups only.
    expect(logs[1]!.Action).toBe("logs:PutRetentionPolicy");
    const retention = [logs[1]!.Resource].flat().map(flat);
    expect(retention).toHaveLength(1);
    expect(retention[0]).toMatch(/log-group:\/aws\/lambda-microvms\/pylot-devboxes-\*$/);
    // DescribeLogGroups (metadata only) needs "*": IAM cannot scope it. Its statement holds nothing else.
    expect(logs[2]).toMatchObject({ Action: "logs:DescribeLogGroups", Resource: "*" });
    // Logs Insights: StartQuery on our groups only; reading or stopping a query by id cannot be scoped.
    expect(logs[3]!.Action).toBe("logs:StartQuery");
    for (const r of [logs[3]!.Resource].flat().map(flat)) expect(r).toContain("log-group:/aws/lambda-microvms/pylot-devboxes-*");
    expect([logs[4]!.Action].flat().sort()).toEqual(["logs:GetQueryResults", "logs:StopQuery"]);
    expect(logs[4]!.Resource).toBe("*");
  });

  it("lets operators delete only our image versions and read only the MicroVM memory quota", () => {
    const { template } = synth();
    const policy = Object.values(template.findResources("AWS::IAM::ManagedPolicy"))[0]!;
    const statements = policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[];
    const actions = statements.flatMap((st) => [st.Action].flat());
    expect(actions).not.toContain("lambda:UpdateMicrovmImageVersion");
    expect(actions).not.toContain("lambda:DeleteMicrovmImage");
    const del = statements.filter((st) => [st.Action].flat().includes("lambda:DeleteMicrovmImageVersion"));
    expect(del).toHaveLength(1);
    expect([del[0]!.Action].flat()).toEqual(["lambda:DeleteMicrovmImageVersion"]);
    expect([del[0]!.Resource].flat().map(flat)).toEqual([expect.stringMatching(/:lambda:us-east-1:000000000000:microvm-image:pylot-devboxes-\*$/)]);
    const quota = statements.filter((st) => [st.Action].flat().some((a) => a.startsWith("servicequotas:")));
    expect(quota).toHaveLength(1);
    expect([quota[0]!.Action].flat()).toEqual(["servicequotas:GetServiceQuota"]);
    expect([quota[0]!.Resource].flat().map(flat)).toEqual([expect.stringMatching(/:servicequotas:us-east-1:000000000000:lambda\/L-CD1C0CC4$/)]);
  });

  it("lets operators read and list turn records, never write them", () => {
    const { template } = synth();
    const policy = Object.values(template.findResources("AWS::IAM::ManagedPolicy"))[0]!;
    const statements = policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown; Condition?: Record<string, Record<string, string[]>> }[];
    const usage = statements.filter((st) => flat(st.Resource).includes("/usage/"));
    expect(usage.map((st) => [st.Action].flat())).toEqual([["s3:GetObject"]]);
    const list = statements.find((st) => [st.Action].flat().includes("s3:ListBucket"))!;
    expect(list.Condition!.StringLike!["s3:prefix"]).toEqual(["devboxes/*", "usage/*"]);
  });

  it("keeps reading private context a separate, optional grant from reading metadata", () => {
    const { template } = synth();
    const policies = Object.values(template.findResources("AWS::IAM::ManagedPolicy")).map((p) => p.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[]);
    const withContext = policies.filter((statements) => statements.some((st) => flat(st.Resource).includes("/context/")));
    // Exactly one managed policy mentions context/, and it grants only reading and listing it.
    expect(withContext).toHaveLength(1);
    expect(withContext[0]!.map((st) => [st.Action].flat())).toEqual([["s3:GetObject"], ["s3:ListBucket"]]);
    // The main operator policy, which every existing operator has, cannot read, list or write context/ or debug/.
    const main = policies.find((statements) => statements.some((st) => flat(st.Resource).includes("/usage/")))!;
    expect(main.some((st) => flat(st.Resource).includes("/context/") || flat(st.Resource).includes("/debug/"))).toBe(false);
    const listing = main.filter((st) => [st.Action].flat().includes("s3:ListBucket"));
    expect(JSON.stringify(listing)).not.toMatch(/context|debug/);
    expect(JSON.stringify(main)).not.toMatch(/context\/|debug\//);
    // Debug payloads (tool input and output) are a third grant: whoever reads context does not thereby read them.
    const withDebug = policies.filter((statements) => statements.some((st) => flat(st.Resource).includes("/debug/")));
    expect(withDebug).toHaveLength(1);
    expect(withDebug[0]!.map((st) => [st.Action].flat())).toEqual([["s3:GetObject"], ["s3:ListBucket"]]);
    expect(JSON.stringify(withContext[0])).not.toContain("debug/");
    template.hasOutput("OperatorDebugPolicyArn", {});
    template.hasOutput("OperatorContextPolicyArn", {});
    // Retention of context is its own setting.
    const custom = synth(undefined, { contextRetentionDays: 7 }).template;
    custom.hasResourceProperties("AWS::S3::Bucket", { LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Prefix: "usage/", ExpirationInDays: 90 }), Match.objectLike({ Prefix: "context/", ExpirationInDays: 7 })]) } });
  });

  it("configures telemetry sinks and retention on the devbox broker", () => {
    const { template } = synth(undefined, { telemetrySinks: "log,otlp", telemetryEnv: { TELEMETRY_OTLP_ENDPOINT: "https://otel.example/v1/traces" }, usageRetentionDays: 30 });
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "pylot-devboxes-broker-devbox",
      Environment: { Variables: Match.objectLike({ TELEMETRY_SINKS: "log,otlp", TELEMETRY_OTLP_ENDPOINT: "https://otel.example/v1/traces" }) },
    });
    template.hasResourceProperties("AWS::S3::Bucket", { LifecycleConfiguration: { Rules: Match.arrayWith([Match.objectLike({ Prefix: "usage/", ExpirationInDays: 30 })]) } });
    synth().template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "pylot-devboxes-broker-devbox",
      Environment: { Variables: Match.objectLike({ TELEMETRY_SINKS: "log" }) },
    });
    expect(() => synth(undefined, { telemetryEnv: { OTEL_SECRET: "x" } })).toThrow(/TELEMETRY_/);
  });

  it("stages the broker with core, core's own runtime dependencies and its telemetry sinks under node_modules", () => {
    const root = mkdtempSync(join(tmpdir(), "devboxes-stage-"));
    const broker = join(root, "packages", "broker");
    const sink = join(root, "packages", "telemetry", "log");
    const core = join(root, "packages", "core");
    const schema = join(root, "node_modules", "schema-lib");
    for (const d of [join(broker, "dist"), join(broker, "src"), join(sink, "dist"), join(core, "dist"), join(core, "src"), join(schema, "v3"), join(schema, "src"), join(root, "node_modules", "@pylot-devboxes")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(core, "package.json"), JSON.stringify({ name: "@pylot-devboxes/core", type: "module", dependencies: { "schema-lib": "^3" } }));
    writeFileSync(join(core, "dist", "index.js"), "export const core = true;");
    writeFileSync(join(core, "src", "index.ts"), "export const core = true;");
    writeFileSync(join(schema, "package.json"), JSON.stringify({ name: "schema-lib", type: "module" }));
    writeFileSync(join(schema, "index.js"), "export * from './v3/x.js';");
    writeFileSync(join(schema, "v3", "x.js"), "export const z = 1;");
    writeFileSync(join(schema, "src", "index.ts"), "export const z = 1;");
    cpLink(core, join(root, "node_modules", "@pylot-devboxes", "core"));
    writeFileSync(join(broker, "package.json"), JSON.stringify({ type: "module", dependencies: { "@pylot-devboxes/core": "*", "@pylot-devboxes/telemetry-log": "*" } }));
    writeFileSync(join(broker, "dist", "lambda.js"), "export {}");
    writeFileSync(join(broker, "src", "lambda.ts"), "export {}");
    writeFileSync(join(sink, "package.json"), JSON.stringify({ name: "@pylot-devboxes/telemetry-log", devDependencies: { "@pylot-devboxes/core": "*" } }));
    writeFileSync(join(sink, "dist", "index.js"), "export const createSink = () => ({ name: 'log' });");
    // npm workspaces link packages into the root node_modules.
    cpLink(sink, join(root, "node_modules", "@pylot-devboxes", "telemetry-log"));
    const out = stageBrokerCode(broker);
    expect(existsSync(join(out, "dist", "lambda.js"))).toBe(true);
    expect(existsSync(join(out, "src"))).toBe(false);
    expect(readFileSync(join(out, "node_modules", "@pylot-devboxes", "telemetry-log", "dist", "index.js"), "utf8")).toContain("createSink");
    // The broker imports core at runtime (the workload secret contract), so core and its dependency ship as real files.
    expect(readFileSync(join(out, "node_modules", "@pylot-devboxes", "core", "dist", "index.js"), "utf8")).toContain("core");
    expect(existsSync(join(out, "node_modules", "@pylot-devboxes", "core", "src"))).toBe(false);
    expect(readFileSync(join(out, "node_modules", "schema-lib", "v3", "x.js"), "utf8")).toContain("z");
    expect(existsSync(join(out, "node_modules", "schema-lib", "src"))).toBe(false);

    // Core's dependencies must be closed: one with dependencies of its own is refused, not half-shipped.
    writeFileSync(join(schema, "package.json"), JSON.stringify({ name: "schema-lib", dependencies: { leftpad: "1" } }));
    expect(() => stageBrokerCode(broker)).toThrow(/schema-lib.*runtime dependencies/);
    writeFileSync(join(schema, "package.json"), JSON.stringify({ name: "schema-lib", type: "module" }));
    rmSync(join(core, "dist"), { recursive: true });
    expect(() => stageBrokerCode(broker)).toThrow(/@pylot-devboxes\/core is not built/);
    mkdirSync(join(core, "dist"));
    writeFileSync(join(core, "dist", "index.js"), "export const core = true;");

    // Telemetry sinks still may have none.
    writeFileSync(join(sink, "package.json"), JSON.stringify({ name: "@pylot-devboxes/telemetry-log", dependencies: { leftpad: "1" } }));
    expect(() => stageBrokerCode(broker)).toThrow(/telemetry-log has runtime dependencies/);
  });

  it("exports the URLs, bucket and role ARNs", () => {
    const { template } = synth();
    for (const o of ["OperatorUrl", "DevboxUrl", "BucketName", "ExecutionRoleArn", "BuildRoleArn", "WorkloadSecretPrefix", "OperatorPolicyArn"]) {
      template.hasOutput(o, { Export: { Name: `pylot-devboxes-${o}` } });
    }
    template.hasOutput("WorkloadSecretPrefix", { Value: "pylot-devboxes/workloads/recipes/" });
  });

  it("prefixes every named resource with the namespace", () => {
    const { template } = synth("acme-boxes");
    const json = template.toJSON() as { Resources: Record<string, { Type: string; Properties?: Record<string, unknown> }> };
    const nameKeys = ["FunctionName", "RoleName", "Name", "LogGroupName", "ManagedPolicyName"];
    let checked = 0;
    for (const res of Object.values(json.Resources)) {
      for (const k of nameKeys) {
        const v = res.Properties?.[k];
        if (v === undefined || res.Type === "AWS::S3::Bucket" || res.Type === "AWS::Lambda::Permission") continue;
        const s = flat(v);
        expect(s, `${res.Type}.${k}`).toMatch(/^(\/aws\/lambda\/)?acme-boxes[-/]/);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(10);
    expect(JSON.stringify(json)).not.toContain("pylot-devboxes-broker");
    template.hasResourceProperties("AWS::Lambda::Function", { Environment: { Variables: Match.objectLike({ SECRET_PREFIX: "acme-boxes", WORKLOAD_SECRET_PREFIX: "acme-boxes/workloads/recipes/" }) } });
  });

  it("rejects invalid namespaces", () => {
    expect(() => new DevboxesStack(new cdk.App(), "Bad", { namespace: "Bad_NS", brokerCodePath: codeDir })).toThrow(/namespace/);
  });

  it("keeps a stable resource inventory", () => {
    const { template } = synth();
    const counts: Record<string, number> = {};
    for (const r of Object.values((template.toJSON() as { Resources: Record<string, { Type: string }> }).Resources)) counts[r.Type] = (counts[r.Type] ?? 0) + 1;
    expect(counts).toMatchInlineSnapshot(`
      {
        "AWS::IAM::ManagedPolicy": 3,
        "AWS::IAM::Policy": 4,
        "AWS::IAM::Role": 4,
        "AWS::Lambda::Function": 2,
        "AWS::Lambda::Permission": 2,
        "AWS::Lambda::Url": 2,
        "AWS::Logs::LogGroup": 2,
        "AWS::S3::Bucket": 1,
        "AWS::S3::BucketPolicy": 1,
        "AWS::SecretsManager::Secret": 3,
      }
    `);
  });
});


it("never expires native writer custody under locks/native-codex", () => {
  const { template } = synth();
  const buckets = Object.values(template.findResources("AWS::S3::Bucket"));
  const rules = buckets.flatMap((b: any) => b.Properties.LifecycleConfiguration.Rules);
  expect(rules.some((r: any) => r.Prefix === "locks/")).toBe(false);
  expect(rules.some((r: any) => r.Prefix === "locks/codex-refresh")).toBe(true);
});
