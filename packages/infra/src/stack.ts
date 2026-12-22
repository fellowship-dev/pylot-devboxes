import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { FINGERPRINT_KEY_SECRET, STACK_NAMESPACE_PATTERN, TAGS, WORKLOAD_SECRET_METADATA_PREFIX, defaultWorkloadSecretPrefix, workloadSecretPrefixSchema } from "@pylot-devboxes/core";

/**
 * The always-on part of pylot-devboxes: the broker (two Lambda functions
 * behind two Function URLs), its secrets, the persistence bucket and the IAM
 * roles Lambda MicroVMs assume. MicroVM images and runs are created by the CLI
 * at runtime, not by this stack.
 */

export const DEFAULT_NAMESPACE = "pylot-devboxes";
/** Placeholder written into the GitHub App secret; the broker refuses to use it. */
export const PLACEHOLDER = "REPLACE_ME";
/**
 * Service principal Lambda MicroVMs use to assume build and execution roles,
 * with sts:AssumeRole and sts:TagSession.
 * Source: https://docs.aws.amazon.com/lambda/latest/dg/microvms-security.html#microvms-security-trust-policies
 */
export const MICROVM_SERVICE_PRINCIPAL = "lambda.amazonaws.com";

/**
 * Bucket prefixes. VMs never touch the bucket directly: they get presigned
 * URLs for sessions/ from the broker. locks/ holds the broker's Codex refresh lock.
 */
export const SESSIONS_PREFIX = "sessions/";
export const BUILDS_PREFIX = "builds/";
/** Service Quotas code for "Max allocated ARM_64 MicroVM memory" (service code "lambda"). */
export const MICROVM_MEMORY_QUOTA_CODE = "L-CD1C0CC4";
export const LOCKS_PREFIX = "locks/";
/** Turn records, one immutable object per turn (ADR 0008). Written by the devbox broker, read by `pylot devbox usage`. */
export const USAGE_PREFIX = "usage/";
/**
 * Private context bundles, one create-only object per turn, only when the operator enabled context capture
 * (ADR 0008, Amendment 2026-10-24). A prefix of its own so it has its own lifecycle rule and its own read permission.
 */
export const CONTEXT_PREFIX = "context/";
/**
 * Targeted debug excerpts (tool input and output), only for a boot that asked for them and only until it expires:
 * their own prefix, a short lifecycle and a third read grant, because tool payloads and file bodies are a stronger
 * disclosure than task context.
 */
export const DEBUG_PREFIX = "debug/";
/** Broker dependencies that ship inside its Lambda asset (the rest is type-only or in the Node.js runtime). */
const SHIPPED_DEP = /^@pylot-devboxes\/(core$|telemetry-)/;
/** Shipped workspace packages that may have runtime dependencies of their own (shipped with them). */
const WITH_DEPS = "@pylot-devboxes/core";
/** The devbox function streams LLM responses; one turn's request can run this long. */
const DEVBOX_TIMEOUT = cdk.Duration.minutes(15);

const here = dirname(fileURLToPath(import.meta.url));

export interface DevboxesStackProps extends cdk.StackProps {
  /** Prefix for every named resource and the secrets path. Default "pylot-devboxes". */
  namespace?: string;
  /**
   * Where recipe (workload) secret bundles live: `<prefix><recipe>`. Any root
   * (independent of `namespace`) of two to four lowercase segments, each ending
   * in "/", whose second segment is not a platform tree name (broker,
   * github-app, github-token, harness, telemetry, the legacy recipes/), so it
   * neither contains nor sits inside any installation's platform trees.
   * Default `<namespace>/workloads/recipes/`. The broker and every recipe-secret
   * grant use only this prefix.
   */
  workloadSecretPrefix?: string;
  /** Let the MicroVM build role read workload secrets, for recipes with bake.secrets. Default true. */
  bakeSecrets?: boolean;
  /**
   * Directory deployed as the broker Lambda code. Defaults to packages/broker,
   * which must be built first (`npm run build`). Its package.json declares
   * `"type": "module"`, so dist/handler.js loads as ESM.
   */
  brokerCodePath?: string;
  /** Override only if AWS changes the MicroVM service principal. */
  microvmServicePrincipal?: string;
  /** Days before objects under sessions/ expire. Default 30. */
  sessionRetentionDays?: number;
  /** Days before turn records under usage/ expire. Default 90. */
  usageRetentionDays?: number;
  /** Days before private context objects under context/ expire. Default 30. Objects exist only for operators who enabled context capture. */
  contextRetentionDays?: number;
  /** Days before targeted debug excerpts under debug/ expire. Default 7. */
  debugRetentionDays?: number;
  /** Broker TELEMETRY_SINKS: comma list of sinks (packages/telemetry/*). Default "log"; "none" disables. */
  telemetrySinks?: string;
  /**
   * Extra non-secret telemetry settings for the devbox broker, as environment
   * variables that must start with TELEMETRY_ (e.g. TELEMETRY_OTLP_ENDPOINT,
   * TELEMETRY_PRICES). Secrets go in `<ns>/telemetry/<sink>`, never here.
   */
  telemetryEnv?: Record<string, string>;
  /** Hard cap on broker session lifetime, seconds. Default 8 hours (the MicroVM cap). */
  maxSessionTtlSeconds?: number;
}

export class DevboxesStack extends cdk.Stack {
  readonly namespace: string;
  readonly workloadSecretPrefix: string;
  readonly bucket: s3.Bucket;
  readonly operatorFunction: lambda.Function;
  readonly devboxFunction: lambda.Function;
  readonly operatorUrl: lambda.FunctionUrl;
  readonly devboxUrl: lambda.FunctionUrl;
  readonly executionRole: iam.Role;
  readonly buildRole: iam.Role;
  readonly operatorPolicy: iam.ManagedPolicy;
  /** Read access to private context (context/*). Separate from operatorPolicy so reading metadata does not grant reading task content. */
  readonly operatorContextPolicy: iam.ManagedPolicy;
  /** Read access to targeted debug excerpts (debug/*), separate from both the metadata and the context grants. */
  readonly operatorDebugPolicy: iam.ManagedPolicy;

  constructor(scope: Construct, id: string, props: DevboxesStackProps = {}) {
    super(scope, id, props);
    const ns = props.namespace ?? DEFAULT_NAMESPACE;
    if (!STACK_NAMESPACE_PATTERN.test(ns)) throw new Error(`namespace "${ns}" must match ${STACK_NAMESPACE_PATTERN}`);
    this.namespace = ns;
    const parsed = workloadSecretPrefixSchema(ns).safeParse(props.workloadSecretPrefix ?? defaultWorkloadSecretPrefix(ns));
    if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
    const workloadPrefix = parsed.data;
    this.workloadSecretPrefix = workloadPrefix;
    cdk.Tags.of(this).add(TAGS.managed, "true");
    cdk.Tags.of(this).add(`${DEFAULT_NAMESPACE}:namespace`, ns);

    const secretArn = (name: string) =>
      this.formatArn({ service: "secretsmanager", resource: "secret", resourceName: name, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME });
    // Secrets Manager appends "-XXXXXX" to every secret ARN.
    const exactSecret = (name: string) => secretArn(`${ns}/${name}-??????`);
    const secretTree = (name: string) => secretArn(`${ns}/${name}/*`);
    // The only recipe-secret grant, for every role that reads recipe bundles.
    const workloadSecrets = secretArn(`${workloadPrefix}*`);
    const microvmLogGroups = [
      this.formatArn({ service: "logs", resource: "log-group", resourceName: `/aws/lambda-microvms/${ns}-*`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME }),
      this.formatArn({ service: "logs", resource: "log-group", resourceName: `/aws/lambda-microvms/${ns}-*:*`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME }),
    ];
    const regional = (suffix: string) => `${ns}-${suffix}-${this.region}`;

    // ---- Persistence and build contexts --------------------------------
    this.bucket = new s3.Bucket(this, "Bucket", {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // Kept on update and delete, but removed when a first deployment rolls back,
      // so a retry does not trip over leftovers (RetainExceptOnCreate).
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      lifecycleRules: [
        { id: "expire-sessions", prefix: SESSIONS_PREFIX, expiration: cdk.Duration.days(props.sessionRetentionDays ?? 30) },
        { id: "expire-usage", prefix: USAGE_PREFIX, expiration: cdk.Duration.days(props.usageRetentionDays ?? 90) },
        { id: "expire-context", prefix: CONTEXT_PREFIX, expiration: cdk.Duration.days(props.contextRetentionDays ?? 30) },
        { id: "expire-debug", prefix: DEBUG_PREFIX, expiration: cdk.Duration.days(props.debugRetentionDays ?? 7) },
        // Only the legacy refresh-call mutex expires. Native writer custody must never expire.
        { id: "expire-locks", prefix: `${LOCKS_PREFIX}codex-refresh`, expiration: cdk.Duration.days(1) },
        // Build contexts are only read while an image builds; stale zips just cost storage.
        { id: "expire-builds", prefix: BUILDS_PREFIX, expiration: cdk.Duration.days(30) },
        { id: "abort-multipart", abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) },
      ],
    });

    // ---- Secrets ---------------------------------------------------------
    new secretsmanager.Secret(this, "SigningKeys", {
      secretName: `${ns}/broker/signing-keys`,
      description: "HS256 keys for broker session tokens. Rotate by moving current to previous and setting a new current.",
      generateSecretString: { secretStringTemplate: "{}", generateStringKey: "current", passwordLength: 64, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });
    // Its own random key, never the signing keys: a new key is a new comparison domain, so it is retained.
    new secretsmanager.Secret(this, "FingerprintKey", {
      secretName: `${ns}/${FINGERPRINT_KEY_SECRET}`,
      description: "HMAC key for workload secret value fingerprints. Readable by the operator broker only; replacing it makes earlier fingerprints incomparable.",
      generateSecretString: { secretStringTemplate: "{}", generateStringKey: "key", passwordLength: 64, excludePunctuation: true },
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });
    new secretsmanager.Secret(this, "GitHubApp", {
      secretName: `${ns}/github-app`,
      description: `GitHub App id and private key. The broker refuses the ${PLACEHOLDER} placeholder.`,
      secretObjectValue: {
        appId: cdk.SecretValue.unsafePlainText(PLACEHOLDER),
        privateKey: cdk.SecretValue.unsafePlainText(PLACEHOLDER),
      },
      removalPolicy: cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
    });

    // ---- Broker ----------------------------------------------------------
    const code = lambda.Code.fromAsset(stageBrokerCode(props.brokerCodePath ?? resolve(here, "../../broker")), {
      exclude: ["*.tsbuildinfo", "**/*.test.*", "**/*.map", "*.md"],
    });
    for (const k of Object.keys(props.telemetryEnv ?? {})) {
      if (!/^TELEMETRY_[A-Z0-9_]+$/.test(k) || k === "TELEMETRY_SINKS") throw new Error(`telemetryEnv key "${k}" must match TELEMETRY_* (use telemetrySinks for TELEMETRY_SINKS)`);
    }
    const brokerFn = (mode: "operator" | "devbox", readable: string[], extra: { handler: string; timeout: cdk.Duration; env?: Record<string, string> }) => {
      const name = `${ns}-broker-${mode}`;
      const role = new iam.Role(this, `Broker${mode === "operator" ? "Operator" : "Devbox"}Role`, {
        roleName: regional(`broker-${mode}`),
        assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
      });
      role.addToPolicy(new iam.PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources: readable }));
      return new lambda.Function(this, mode === "operator" ? "BrokerOperator" : "BrokerDevbox", {
        functionName: name,
        description: `pylot-devboxes broker (${mode})`,
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: extra.handler,
        code,
        role,
        memorySize: 256,
        timeout: extra.timeout,
        environment: {
          BROKER_MODE: mode,
          SECRET_PREFIX: ns,
          WORKLOAD_SECRET_PREFIX: workloadPrefix,
          MAX_SESSION_TTL_SECONDS: String(props.maxSessionTtlSeconds ?? 8 * 3600),
          NODE_OPTIONS: "--enable-source-maps",
          ...extra.env,
        },
        logGroup: new logs.LogGroup(this, `${mode === "operator" ? "Operator" : "Devbox"}Logs`, {
          logGroupName: `/aws/lambda/${name}`,
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: cdk.RemovalPolicy.DESTROY,
        }),
      });
    };
    // Operator mode signs tokens and checks requested secret names against the recipe's workload bundle.
    // It also manages workload bundles (metadata-only list, one-way key update), fingerprinting values
    // with its own key; no other role reads that key.
    this.operatorFunction = brokerFn("operator", [exactSecret("broker/signing-keys"), exactSecret(FINGERPRINT_KEY_SECRET), workloadSecrets], {
      handler: "dist/lambda.handler",
      timeout: cdk.Duration.seconds(15),
      env: { BUCKET_NAME: this.bucket.bucketName },
    });
    const operatorRole = this.operatorFunction.role!;
    // Versioned updates of bundles under the workload prefix only: create-if-absent, a staged candidate,
    // and the compare-and-move of AWSCURRENT. No ListSecrets: bundles are found through the catalog.
    operatorRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["secretsmanager:DescribeSecret", "secretsmanager:CreateSecret", "secretsmanager:PutSecretValue", "secretsmanager:UpdateSecretVersionStage"], resources: [workloadSecrets] }),
    );
    // The catalog and operation records (metadata, never values), with the list right S3 needs to answer a missing object with 404.
    operatorRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject"], resources: [this.bucket.arnForObjects(`${WORKLOAD_SECRET_METADATA_PREFIX}*`)] }));
    operatorRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn], conditions: { StringLike: { "s3:prefix": [`${WORKLOAD_SECRET_METADATA_PREFIX}*`] } } }),
    );
    // Devbox mode verifies tokens, hands out scoped credentials and presigned
    // URLs, and proxies LLM calls (streamed).
    // It also reads <ns>/telemetry/* (sink settings such as OTLP auth headers); nothing else does.
    // <ns>/github-token is optional and operator-created: a fine-grained PAT used when the App is not
    // configured. Like the App key, it never reaches a VM (the in-VM credential proxy asks the broker).
    this.devboxFunction = brokerFn("devbox", [exactSecret("broker/signing-keys"), exactSecret("github-app"), exactSecret("github-token"), secretTree("harness"), workloadSecrets, secretTree("telemetry")], {
      handler: "dist/lambda.streamHandler",
      timeout: DEVBOX_TIMEOUT,
      env: { BUCKET_NAME: this.bucket.bucketName, TELEMETRY_SINKS: props.telemetrySinks ?? "log", ...props.telemetryEnv },
    });
    const devboxRole = this.devboxFunction.role!;
    // Codex refresh write-back: the only secret the broker writes.
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["secretsmanager:PutSecretValue"], resources: [exactSecret("harness/codex")] }));
    // Presigned URLs carry the signer's permissions.
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject"], resources: [this.bucket.arnForObjects(`${SESSIONS_PREFIX}*`)] }));
    devboxRole.addToPrincipalPolicy(
      new iam.PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], resources: [this.bucket.arnForObjects(`${LOCKS_PREFIX}*`)] }),
    );
    // Turn records: create-only writes (If-None-Match), no reads or deletes.
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [this.bucket.arnForObjects(`${USAGE_PREFIX}*`)] }));
    // Private context bundles: create-only writes, no reads or deletes, and the broker never forwards them to a sink.
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [this.bucket.arnForObjects(`${CONTEXT_PREFIX}*`)] }));
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [this.bucket.arnForObjects(`${DEBUG_PREFIX}*`)] }));
    // Workload secret metadata (names, versions, times; never values), and nothing else of it: the session grants
    // the env route checks before any delivery, and the delivery records it advances (read-modify-write on the ETag).
    // ListBucket on just these prefixes so a missing record is a 404, not a 403.
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [this.bucket.arnForObjects(`${WORKLOAD_SECRET_METADATA_PREFIX}assignments/*`)] }));
    devboxRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject", "s3:PutObject"], resources: [this.bucket.arnForObjects(`${WORKLOAD_SECRET_METADATA_PREFIX}deliveries/*`)] }));
    devboxRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket"],
        resources: [this.bucket.bucketArn],
        conditions: { StringLike: { "s3:prefix": [`${WORKLOAD_SECRET_METADATA_PREFIX}assignments/*`, `${WORKLOAD_SECRET_METADATA_PREFIX}deliveries/*`] } },
      }),
    );

    this.operatorUrl = this.operatorFunction.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
    this.devboxUrl = this.devboxFunction.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE, invokeMode: lambda.InvokeMode.RESPONSE_STREAM });

    // ---- Lambda MicroVM roles -------------------------------------------
    const microvmPrincipal = () => new iam.SessionTagsPrincipal(new iam.ServicePrincipal(props.microvmServicePrincipal ?? MICROVM_SERVICE_PRINCIPAL));
    const logStatement = new iam.PolicyStatement({ actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"], resources: microvmLogGroups });

    this.executionRole = new iam.Role(this, "MicrovmExecutionRole", {
      roleName: regional("microvm-exec"),
      description: "Assumed by Lambda MicroVMs at runtime: logs only. Everything else goes through the broker.",
      assumedBy: microvmPrincipal(),
    });
    this.executionRole.addToPolicy(logStatement);

    this.buildRole = new iam.Role(this, "MicrovmBuildRole", {
      roleName: regional("microvm-build"),
      description: "Assumed by Lambda MicroVMs during image builds: build contexts and logs only.",
      assumedBy: microvmPrincipal(),
    });
    this.buildRole.addToPolicy(logStatement);
    this.buildRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [this.bucket.arnForObjects(`${BUILDS_PREFIX}*`)] }));
    // Only used by recipes with bake.secrets (ADR 0007): the bake script reads the recipe's workload bundle.
    if (props.bakeSecrets ?? true) {
      this.buildRole.addToPolicy(new iam.PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources: [workloadSecrets] }));
    }

    // ---- Operator policy (attach to the humans/CI that run the CLI) -----
    const imageArn = this.formatArn({ service: "lambda", resource: "microvm-image", resourceName: `${ns}-*`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME });
    this.operatorPolicy = new iam.ManagedPolicy(this, "OperatorPolicy", {
      managedPolicyName: regional("operator"),
      description: "What the pylot devbox CLI needs: call the operator URL, drive MicroVMs, use the bucket.",
      statements: [
        new iam.PolicyStatement({ actions: ["lambda:InvokeFunctionUrl"], resources: [this.operatorFunction.functionArn], conditions: { StringEquals: { "lambda:FunctionUrlAuthType": "AWS_IAM" } } }),
        // Function URLs created since October 2025 also require lambda:InvokeFunction.
        new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [this.operatorFunction.functionArn], conditions: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } } }),
        // Verified live: CreateMicrovmImage (and the TagResource it implies) authorize against "*".
        new iam.PolicyStatement({ actions: ["lambda:ListMicrovms", "lambda:ListMicrovmImages", "lambda:CreateMicrovmImage", "lambda:TagResource", "lambda:ListTags"], resources: ["*"] }),
        new iam.PolicyStatement({
          // Scoped to our images, following AWS's least-privilege example. MicroVM
          // instances have no taggable ARN (docs/validation/lambda-microvm.md).
          actions: [
            "lambda:CreateMicrovmImage",
            "lambda:UpdateMicrovmImage",
            "lambda:GetMicrovmImage",
            "lambda:RunMicrovm",
            "lambda:GetMicrovm",
            "lambda:SuspendMicrovm",
            "lambda:ResumeMicrovm",
            "lambda:TerminateMicrovm",
            "lambda:CreateMicrovmAuthToken",
          ],
          resources: [imageArn],
        }),
        new iam.PolicyStatement({
          actions: ["iam:PassRole"],
          resources: [this.executionRole.roleArn, this.buildRole.roleArn],
          conditions: { StringEquals: { "iam:PassedToService": MICROVM_SERVICE_PRINCIPAL } },
        }),
        new iam.PolicyStatement({
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: [this.bucket.arnForObjects(`${BUILDS_PREFIX}*`), this.bucket.arnForObjects("devboxes/*")],
        }),
        // `pylot devbox usage` reads turn records; operators never write them.
        new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [this.bucket.arnForObjects(`${USAGE_PREFIX}*`)] }),
        // `pylot devbox init` reads this stack's outputs.
        new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [this.stackId] }),
        // Devbox state lives in devboxes/<id>.json (ADR 0006); list() pages that prefix.
        new iam.PolicyStatement({
          actions: ["s3:ListBucket"],
          resources: [this.bucket.bucketArn],
          conditions: { StringLike: { "s3:prefix": ["devboxes/*", `${USAGE_PREFIX}*`] } },
        }),
        new iam.PolicyStatement({ actions: ["lambda:ListMicrovmImageVersions", "lambda:GetMicrovmImageVersion", "lambda:ListMicrovmImageBuilds"], resources: [imageArn] }),
        // `pylot devbox builds prune`. The service authorization reference lists the
        // microvmImage ARN as the only resource for version actions (no version
        // sub-ARN), so this covers every version of our images and nothing else.
        new iam.PolicyStatement({ actions: ["lambda:DeleteMicrovmImageVersion"], resources: [imageArn] }),
        // Quota preflight (KTD10): GetServiceQuota supports the quota ARN. Service code
        // "lambda", L-CD1C0CC4 = "Max allocated ARM_64 MicroVM memory" (verified with
        // ListServiceQuotas); images are ARM_64 only (provider.ts cpuConfigurations).
        new iam.PolicyStatement({
          actions: ["servicequotas:GetServiceQuota"],
          resources: [this.formatArn({ service: "servicequotas", resource: "lambda", resourceName: MICROVM_MEMORY_QUOTA_CODE })],
        }),
        // Builds and runs pass the AWS-managed INTERNET_EGRESS network connector (verified live).
        new iam.PolicyStatement({
          actions: ["lambda:PassNetworkConnector"],
          resources: [cdk.Arn.format({ service: "lambda", account: "aws", resource: "network-connector", resourceName: "*", arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME }, this)],
        }),
        // Instance actions authorize against the MicroVM itself, not its image.
        new iam.PolicyStatement({
          actions: ["lambda:GetMicrovm", "lambda:SuspendMicrovm", "lambda:ResumeMicrovm", "lambda:TerminateMicrovm", "lambda:CreateMicrovmAuthToken", "lambda:CreateMicrovmShellAuthToken"],
          resources: [this.formatArn({ service: "lambda", resource: "microvm", resourceName: "*", arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })],
        }),
        // `pylot devbox logs` and `builds --logs`: read-only, our images' log groups only.
        new iam.PolicyStatement({ actions: ["logs:FilterLogEvents", "logs:GetLogEvents", "logs:DescribeLogStreams"], resources: microvmLogGroups }),
        // `build` and `up` set a retention on those groups (issue #4; Lambda creates them with no expiry).
        new iam.PolicyStatement({ actions: ["logs:PutRetentionPolicy"], resources: [microvmLogGroups[0]!] }),
        // The default retention only goes on a group with none, which takes a read. DescribeLogGroups cannot be
        // scoped to a log-group prefix (IAM authorizes it against the account's log-group list), so it needs "*".
        // It returns log group metadata (names, retention, sizes), never log events.
        new iam.PolicyStatement({ actions: ["logs:DescribeLogGroups"], resources: ["*"] }),
        // The documented Logs Insights trace queries: starting one is scoped to our groups; reading or stopping
        // a query by id cannot be scoped to a resource, and only returns results of queries the caller could start.
        new iam.PolicyStatement({ actions: ["logs:StartQuery"], resources: microvmLogGroups }),
        new iam.PolicyStatement({ actions: ["logs:GetQueryResults", "logs:StopQuery"], resources: ["*"] }),
      ],
    });

    // Reading private task context is a separate grant: `pylot devbox export --include-context` needs it, metadata export does not.
    this.operatorContextPolicy = new iam.ManagedPolicy(this, "OperatorContextPolicy", {
      description: "Read private task context (context/*, with the list right S3 needs to tell a missing object from a denied one) captured by devboxes whose operator enabled context capture. Optional: attach only to people who may read task content.",
      statements: [
        new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [this.bucket.arnForObjects(`${CONTEXT_PREFIX}*`)] }),
        // Without ListBucket, S3 answers a read of a key that does not exist with 403, which export would misreport as a denied permission.
        new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn], conditions: { StringLike: { "s3:prefix": [`${CONTEXT_PREFIX}*`] } } }),
      ],
    });

    this.operatorDebugPolicy = new iam.ManagedPolicy(this, "OperatorDebugPolicy", {
      description: "Read targeted debug excerpts (debug/*: tool input and output of boots that asked for debug capture), with the list right S3 needs to tell a missing object from a denied one. Optional and separate from the context grant.",
      statements: [
        new iam.PolicyStatement({ actions: ["s3:GetObject"], resources: [this.bucket.arnForObjects(`${DEBUG_PREFIX}*`)] }),
        new iam.PolicyStatement({ actions: ["s3:ListBucket"], resources: [this.bucket.bucketArn], conditions: { StringLike: { "s3:prefix": [`${DEBUG_PREFIX}*`] } } }),
      ],
    });

    // ---- Outputs ---------------------------------------------------------
    const out = (id: string, value: string, description: string) => new cdk.CfnOutput(this, id, { value, description, exportName: `${ns}-${id}` });
    out("OperatorUrl", this.operatorUrl.url, "Broker URL for POST /v1/sessions (SigV4, AWS_IAM)");
    out("DevboxUrl", this.devboxUrl.url, "Broker URL for devboxes: credentials, persistence, LLM proxy (session token)");
    out("BucketName", this.bucket.bucketName, "Persistence, build-context and lock bucket");
    out("ExecutionRoleArn", this.executionRole.roleArn, "MicroVM execution role (RunMicrovm executionRoleArn)");
    out("BuildRoleArn", this.buildRole.roleArn, "MicroVM build role (CreateMicrovmImage buildRoleArn)");
    out("WorkloadSecretPrefix", workloadPrefix, "Secrets Manager prefix of recipe secret bundles (<prefix><recipe>); the broker and build role read only these");
    out("OperatorPolicyArn", this.operatorPolicy.managedPolicyArn, "Attach to operators of the pylot devbox CLI");
    out("OperatorDebugPolicyArn", this.operatorDebugPolicy.managedPolicyArn, "Optional: attach to people who may read targeted debug excerpts (pylot devbox export --include-debug)");
    out("OperatorContextPolicyArn", this.operatorContextPolicy.managedPolicyArn, "Optional: attach to people who may read private task context (pylot devbox export --include-context)");
  }
}

/**
 * The broker Lambda asset: the broker package (package.json, dist/) plus the
 * workspace packages it imports, under node_modules/: core (the shared
 * contracts, e.g. the workload secret prefix) with its own runtime
 * dependencies, and the telemetry sinks. Sinks must have no runtime
 * dependencies, and core's must have none of their own, because nothing else
 * is installed; the AWS SDK comes from the Node.js Lambda runtime. Staged into
 * a deterministic temp directory so repeated synths reuse one path.
 */
export function stageBrokerCode(brokerDir: string): string {
  const pkgFile = join(brokerDir, "package.json");
  if (!existsSync(pkgFile)) throw new Error(`${brokerDir} has no package.json; build the broker first (npm run build)`);
  const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { dependencies?: Record<string, string> };
  const out = join(tmpdir(), `pylot-devboxes-broker-${createHash("sha256").update(realpathSync(brokerDir)).digest("hex").slice(0, 12)}`);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const copyPackage = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    cpSync(join(from, "package.json"), join(to, "package.json"));
    if (existsSync(join(from, "dist"))) cpSync(join(from, "dist"), join(to, "dist"), { recursive: true, dereference: true });
  };
  copyPackage(brokerDir, out);
  const runtimeDeps = (dir: string) => Object.keys((JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {});
  for (const name of Object.keys(pkg.dependencies ?? {}).filter((n) => SHIPPED_DEP.test(n))) {
    const dir = resolvePackage(name, brokerDir);
    if (!dir) throw new Error(`cannot resolve broker dependency ${name} from ${brokerDir}; run npm install`);
    if (!existsSync(join(dir, "dist", "index.js"))) throw new Error(`${name} is not built (${dir}/dist/index.js missing); run npm run build`);
    const deps = runtimeDeps(dir);
    if (name !== WITH_DEPS && deps.length > 0) throw new Error(`${name} has runtime dependencies (${deps.join(", ")}); broker-shipped sinks must have none`);
    copyPackage(dir, join(out, "node_modules", name));
    for (const dep of deps) {
      const depDir = resolvePackage(dep, dir);
      if (!depDir) throw new Error(`cannot resolve ${dep} (a dependency of ${name}); run npm install`);
      const own = runtimeDeps(depDir);
      if (own.length > 0) throw new Error(`${dep} (a dependency of ${name}) has runtime dependencies (${own.join(", ")}); the broker asset ships none`);
      // The published package as installed, without its TypeScript sources.
      cpSync(depDir, join(out, "node_modules", dep), { recursive: true, dereference: true, filter: (f) => !/^[/\\](src|node_modules)([/\\]|$)/.test(f.slice(depDir.length)) });
    }
  }
  return out;
}

function resolvePackage(name: string, from: string): string | undefined {
  for (let d = resolve(from); ; d = dirname(d)) {
    const candidate = join(d, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(d) === d) return undefined;
  }
}
