import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";
import {
  compareFingerprints,
  isAccessDeniedCode,
  RecipeError,
  TAGS,
  type WorkloadDeclarationsSyncResponse,
  type WorkloadSecretFingerprint,
  type WorkloadSecretSetRequest,
  type WorkloadSecretSetResponse,
} from "@pylot-devboxes/core";
import { CommanderError, type Command } from "commander";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Output } from "./app.js";
import { BrokerError, defaultCredentials, isIamDenied, sigv4BrokerClient, type BrokerVersionProbe, type CredentialProvider } from "./broker-client.js";
import { appendCredentialsProfile, awsProfilePaths, iniSection } from "./aws-profiles.js";
import { UserError } from "./ops/context.js";
import { secretInventory, SecretSetRefused, SecretSetUnsettled, setWorkloadSecret, syncRecipes, TRANSPORT_CODES } from "./ops/secrets.js";
import { fsRecipeStore } from "./recipes.js";
import { assessBrokerVersion } from "./broker-version.js";
import { configPath, profilesOf, REGIONAL_KEYS, type CliConfig, type LoadedConfig } from "./config.js";
import { EXIT } from "./exit-codes.js";
import {
  BUNDLED_NAMESPACE,
  CDK_CLI_VERSION,
  cdkArgs,
  claudeTokenError,
  codexAuthError,
  LOW_QUOTA_GB,
  nodeOnboardEnv,
  QUOTA_CODE,
  QUOTA_SERVICE_CODE,
  type OnboardEnv,
} from "./onboard.js";
import {
  checkTokenFormat,
  createAppFromManifest,
  installUrl,
  nodeGithubEnv,
  parseRepos,
  TOKEN_URL,
  verifyToken,
  type GithubEnv,
} from "./github-setup.js";

/**
 * `pylot devbox init`: the setup checklist, and the guided way through it.
 *
 *   1. AWS identity (sts:GetCallerIdentity), Lambda MicroVMs and the memory quota in the region
 *   2. optionally deploys or upgrades the stack bundled with this CLI (--deploy)
 *   3. the CloudFormation stack's outputs (stack name = namespace by default)
 *   4. writes the config file from them (existing file backed up first)
 *   5. optionally stores credentials: --github (GitHub App, manifest flow) or
 *      --github-token (fine-grained PAT), --claude (claude setup-token),
 *      --codex (dedicated native device login)
 *   6. the stack's secrets exist and the GitHub one is not the placeholder
 *   7. optionally hands off to the operator (--operator, --retire-bootstrap-key):
 *      creates or reuses the IAM user <namespace>-operator with the stack's
 *      OperatorPolicy and its key in the AWS profile of the same name, checks
 *      it with that key alone, then deactivates the bootstrap administrator
 *      key this command runs with and proves AWS rejects it
 *
 * On a terminal with no step flags, init then offers each missing step and
 * re-runs the checklist with the accepted ones. Without a terminal (agents,
 * CI) or with --no-input it never prompts.
 *
 * It reads secret values only to compare them with the placeholder and never
 * prints them. Steps 2, 5 and 7 write to AWS, so they need a (temporary)
 * administrator: the bootstrap identity. The config file holds identifiers,
 * never secrets; the operator's key goes only into its AWS profile.
 * AWS calls are plain signed HTTPS requests (no extra SDK clients).
 */

export const DEFAULT_NAMESPACE = "pylot-devboxes";
/** Must match PLACEHOLDER in @pylot-devboxes/infra. */
export const SECRET_PLACEHOLDER = "REPLACE_ME";

/** Stack output → config key. */
export const OUTPUT_KEYS = {
  OperatorUrl: "brokerOperatorUrl",
  DevboxUrl: "brokerDevboxUrl",
  BucketName: "bucket",
  ExecutionRoleArn: "executionRoleArn",
  BuildRoleArn: "buildRoleArn",
  WorkloadSecretPrefix: "workloadSecretPrefix",
} as const satisfies Record<string, keyof CliConfig>;

export type AwsResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

export type SecretState = "set" | "placeholder" | "missing";

/** The AWS calls init makes. Injectable for tests. */
export interface InitAws {
  callerIdentity(region: string): Promise<AwsResult<{ account: string; arn: string }>>;
  /** Lists MicroVMs once; tells apart "service not in this region" from "denied". */
  microvms(region: string): Promise<AwsResult<true>>;
  describeStack(region: string, stack: string): Promise<AwsResult<{ status: string; outputs: Record<string, string> } | undefined>>;
  /** DescribeSecret, plus GetSecretValue when checkPlaceholder (value compared, never returned). */
  secret(region: string, name: string, checkPlaceholder: boolean): Promise<AwsResult<SecretState>>;
  /**
   * One direct read for a negative permission proof: DescribeSecret ("metadata") or GetSecretValue ("value") alone,
   * the other's answer aside. ok: readable (the value is never parsed or returned). The code is awsDenialProof's:
   * AccessDenied only for an explicit denial, never for any other 403.
   */
  directRead(region: string, name: string, what: "metadata" | "value"): Promise<AwsResult<"readable">>;
  /** PutSecretValue; with create, CreateSecret when the secret does not exist. */
  putSecret(region: string, name: string, value: string, create: boolean): Promise<AwsResult<"updated" | "created">>;
  /** GET /v1/version on the operator URL. Optional: without it init skips the broker version check. */
  brokerVersion?(url: string, region: string): Promise<BrokerVersionProbe>;
  /** `pylot devbox recipe sync` against the operator URL (syncRecipes). Optional: without it init skips the step. */
  recipeSync?(url: string, region: string, recipesDir: string): Promise<AwsResult<WorkloadDeclarationsSyncResponse>>;
  /** The MicroVM memory quota (Service Quotas). Optional: without it init skips the quota line. */
  quota?(region: string): Promise<AwsResult<{ value: number; unit: string } | undefined>>;
  /** The access key these calls are signed with, without a request. temporary: a session (STS) credential. */
  credentialKey(): Promise<AwsResult<{ accessKeyId: string; temporary: boolean }>>;
  // IAM (global), for the operator handoff
  /** GetUser; undefined when there is no such user. */
  iamUser(name: string): Promise<AwsResult<{ arn: string; tags: Record<string, string> } | undefined>>;
  createIamUser(name: string, tags: Record<string, string>): Promise<AwsResult<{ arn: string }>>;
  attachUserPolicy(userName: string, policyArn: string): Promise<AwsResult<true>>;
  accessKeys(userName: string): Promise<AwsResult<Array<{ accessKeyId: string; status: string }>>>;
  /** CreateAccessKey. Code "Uncertain": the reply was lost or unreadable, so a key may exist whose secret nobody holds. */
  createAccessKey(userName: string): Promise<AwsResult<{ accessKeyId: string; secretAccessKey: string }>>;
  /** UpdateAccessKey to Inactive. */
  deactivateAccessKey(userName: string, accessKeyId: string): Promise<AwsResult<true>>;
  /** One workload secret set, then the inventory's row for that key, through the shared set and list operations. */
  workloadSecretCheck(url: string, region: string, req: WorkloadSecretSetRequest): Promise<AwsResult<{ set: WorkloadSecretSetResponse; listed: WorkloadSecretFingerprint | null | undefined }>>;
}

export interface InitEnv {
  aws: InitAws;
  /** AWS calls signed with exactly this key pair: nothing from the environment, profiles or SSO (the operator check). */
  awsWith(key: { accessKeyId: string; secretAccessKey: string }): InitAws;
  env: Record<string, string | undefined>;
  home: string;
  readFile(path: string): string | undefined;
  writeFile(path: string, data: string): void;
  copyFile(from: string, to: string): void;
  now(): Date;
  /** Waits between checks while IAM changes propagate. */
  sleep(ms: number): Promise<void>;
  /** Creates a private (0600) file only when none exists: false when one does. Throws on any other failure. */
  reserveFile(path: string, data: string): boolean;
  /** Removes a file; absent is fine. */
  removeFile(path: string): void;
  /** Needed only for --github / --github-token. */
  github?: GithubEnv;
  /** Needed only for --deploy, --claude, --codex and the guided prompts. */
  onboard?: OnboardEnv;
}

export interface InitOptions {
  namespace?: string;
  region?: string;
  stack?: string;
  dryRun?: boolean;
  /** Create a GitHub App with the manifest flow and store it as <ns>/github-app. */
  github?: boolean;
  githubOrg?: string;
  githubAppName?: string;
  /** Store a personal access token (read from stdin) as <ns>/github-token. */
  githubToken?: boolean;
  githubTokenFile?: string;
  githubRepos?: string;
  /** false with --no-verify: skip GET /user. */
  verify?: boolean;
  /** Replace a credential that is already set. */
  overwrite?: boolean;
  /** Deploy or upgrade the stack bundled with this CLI. */
  deploy?: boolean;
  /** With deploy: approve IAM changes without asking. */
  yes?: boolean;
  /** Store a Claude Code login (claude setup-token) as <ns>/harness/claude. */
  claude?: boolean;
  claudeTokenFile?: string;
  /** Store a dedicated native Codex login as <ns>/harness/codex. */
  codex?: boolean;
  /** false with --no-input: never prompt. */
  input?: boolean;
  /** false on the re-run after the guided prompts. */
  guided?: boolean;
  /** Create or reuse the operator IAM user and AWS profile, and check it with its own key. */
  operator?: boolean;
  /** After the operator check (and every other step) passed: deactivate this key, the one this run signs with. Implies operator. */
  retireBootstrapKey?: string;
}

type Offer = "deploy" | "claude" | "codex" | "github" | "operator";

type Mark = "ok" | "fail" | "skip" | "warn";
interface Check {
  mark: Mark;
  label: string;
  detail?: string;
  next?: string;
}

const READY_STATUS = /^(CREATE|UPDATE|IMPORT)_COMPLETE$|^UPDATE_ROLLBACK_COMPLETE$/;

/** Runs init. Returns the exit code: 0 when every required check passed. */
/** The usual way to switch to the deploy identity is a profile for the same command. */
const RERUN_AS_DEPLOY = "re-run the same command with the deploy identity (e.g. AWS_PROFILE=<deploy-profile> pylot devbox init ...)";

export async function runInit(opts: InitOptions, loaded: LoadedConfig, ie: InitEnv, out: Output): Promise<number> {
  const paint = (code: number) => (s: string) => (out.color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const st = { green: paint(32), red: paint(31), yellow: paint(33), dim: paint(2) };
  const checks: Check[] = [];
  const add = (c: Check) => {
    checks.push(c);
    const mark = { ok: st.green("✓"), fail: st.red("✗"), warn: st.yellow("!"), skip: st.dim("–") }[c.mark];
    out.write(`${mark} ${c.label}${c.detail ? `  ${st.dim(c.detail)}` : ""}\n`);
  };
  const namespace = opts.namespace ?? loaded.config.namespace ?? DEFAULT_NAMESPACE;
  const stack = opts.stack ?? namespace;
  const region = opts.region ?? loaded.config.region;

  if (!region) {
    add({ mark: "fail", label: "region", detail: "not set", next: "pass --region <region> (or set AWS_REGION)" });
    return finish(checks, out);
  }

  // 1. identity and region
  const id = await ie.aws.callerIdentity(region);
  if (!id.ok) {
    // The same handoff again, after a deactivation whose outcome was not seen: the rejection is the proof.
    if (opts.retireBootstrapKey !== undefined && id.code === "InvalidClientTokenId") {
      const key = await ie.aws.credentialKey();
      if (key.ok && key.value.accessKeyId === opts.retireBootstrapKey) return retiredReconcile(opts.retireBootstrapKey, namespace, region, loaded, ie, add, out, checks);
    }
    // A rejected key, wherever this shell found it (the environment, or a profile such as a retired bootstrap one).
    const envKey = ie.env.AWS_ACCESS_KEY_ID;
    const source = envKey ? `in AWS_ACCESS_KEY_ID (${envKey})` : `of AWS profile ${ie.env.AWS_PROFILE || "default"}`;
    const next =
      id.code === "InvalidClientTokenId"
        ? `AWS rejects the key ${source}, for example a retired bootstrap key. Select the operator explicitly: ${selectOperator(namespace)}`
        : "select an AWS identity. New setup: a temporary administrator's access key, because the operator handoff refuses SSO (aws configure --profile pylot-bootstrap, then export AWS_PROFILE=pylot-bootstrap). Existing operator: export AWS_PROFILE=<operator-profile>, and run aws sso login if it uses SSO";
    add({ mark: "fail", label: "AWS credentials", detail: `${id.code}: ${id.message}`, next });
    return finish(checks, out);
  }
  add({ mark: "ok", label: "AWS credentials", detail: `${id.value.arn} (account ${id.value.account})` });

  // The bootstrap identity is captured here, before anything is deployed, stored or created.
  const handoff = !!opts.operator || opts.retireBootstrapKey !== undefined;
  let boot: Bootstrap | undefined;
  if (handoff) {
    const b = await bootstrapIdentity(id.value, namespace, opts.retireBootstrapKey, ie);
    if (!b.ok) {
      add({ mark: "fail", label: "bootstrap identity", detail: b.code === "NotBootstrap" ? b.message : `${b.code}: ${b.message}`, next: BOOTSTRAP_HOWTO });
      return finish(checks, out);
    }
    boot = b.value;
    add({ mark: "ok", label: "bootstrap identity", detail: `${boot.arn} (account ${boot.account}), access key ${boot.accessKeyId}` });
  }
  // Guided: an administrator IAM user key is offered the handoff (reads only).
  const offerable = !handoff && isGuided(opts, ie) ? await bootstrapIdentity(id.value, namespace, undefined, ie) : undefined;

  const mv = await ie.aws.microvms(region);
  if (mv.ok) add({ mark: "ok", label: `Lambda MicroVMs in ${region}` });
  else if (mv.code === "AccessDenied") add({ mark: "warn", label: `Lambda MicroVMs in ${region}`, detail: "reachable, but this identity may not list MicroVMs", next: `attach the stack's OperatorPolicy to the identity that runs pylot devbox` });
  else add({ mark: "fail", label: `Lambda MicroVMs in ${region}`, detail: `${mv.code}: ${mv.message}`, next: "pick a region where Lambda MicroVMs are available (--region)" });

  if (ie.aws.quota) quotaStep(await ie.aws.quota(region), region, add);

  // 2. deploy or upgrade the bundled stack (deploy identity)
  const bundled = namespace === BUNDLED_NAMESPACE && stack === namespace;
  const deployHint = bundled
    ? `with the deploy identity: pylot devbox init --region ${region} --deploy`
    : `the bundled stack is for namespace ${BUNDLED_NAMESPACE}; from a clone: cd packages/infra && npx cdk deploy -c namespace=${namespace}`;
  const deployed = opts.deploy ? await deployStep(opts, stack, region, id.value.account, bundled, ie, add, out) : false;

  // 3. stack outputs
  const ds = await ie.aws.describeStack(region, stack);
  let values: Partial<Record<keyof CliConfig, string>> | undefined;
  let operatorPolicy: string | undefined;
  /** The stack is missing or older than this CLI: init --deploy fixes it. */
  let stackGap = false;
  if (!ds.ok) {
    add({
      mark: "fail",
      label: `stack ${stack}`,
      detail: `${ds.code}: ${ds.message}`,
      next: ds.code === "AccessDenied" ? "run init once with the deploy identity (needs cloudformation:DescribeStacks), or fill the config by hand" : "check --stack/--region",
    });
  } else if (!ds.value) {
    stackGap = true;
    add({ mark: "fail", label: `stack ${stack}`, detail: `not found in ${region}`, next: `deploy it ${deployHint}` });
  } else if (ds.value.status === "ROLLBACK_COMPLETE") {
    // A failed first deployment: CDK deletes it and creates it again.
    stackGap = true;
    add({ mark: "fail", label: `stack ${stack}`, detail: ds.value.status, next: `the first deployment failed; fix the cause and deploy again ${deployHint}` });
  } else if (!READY_STATUS.test(ds.value.status)) {
    add({ mark: "fail", label: `stack ${stack}`, detail: ds.value.status, next: "wait for the deployment to finish, or fix it and deploy again" });
  } else {
    const missing = Object.keys(OUTPUT_KEYS).filter((k) => !ds.value!.outputs[k]);
    if (missing.length) {
      stackGap = true;
      add({ mark: "fail", label: `stack ${stack}`, detail: `missing outputs: ${missing.join(", ")}`, next: `the stack is older than this CLI: upgrade it ${deployHint}` });
    } else {
      add({ mark: "ok", label: `stack ${stack}`, detail: ds.value.status });
      values = { provider: "lambda-microvm", region, namespace };
      for (const [o, k] of Object.entries(OUTPUT_KEYS)) values[k] = ds.value.outputs[o];
      const policy = ds.value.outputs.OperatorPolicyArn;
      operatorPolicy = policy;
      // Right after a deployment, say how to give the daily identity access; afterwards just name the policy.
      if (policy && deployed && !handoff) add({ mark: "warn", label: "operator policy", detail: policy, next: operatorGuidance(policy, region) });
      else if (policy) add({ mark: "ok", label: "operator policy", detail: policy });
    }
  }

  // 4. config file
  if (values) writeConfig(values, opts, loaded, ie, add, out);
  else add({ mark: "skip", label: "config file", detail: "needs the stack outputs" });

  // 4b. broker version: the deployed broker can serve this CLI
  const probe = values?.brokerOperatorUrl && ie.aws.brokerVersion ? await ie.aws.brokerVersion(values.brokerOperatorUrl, region) : undefined;
  if (probe && brokerVersionStep(probe, deployHint, add)) stackGap = true;

  // 4c. recipe declarations: the same operation as `pylot devbox recipe sync`; build and up need them
  if (values?.brokerOperatorUrl && ie.aws.recipeSync && probe && assessBrokerVersion(probe).level === "ok") {
    const label = "recipe declarations";
    if (opts.dryRun) add({ mark: "skip", label, detail: "dry run: pylot devbox recipe sync publishes them" });
    else {
      const r = await ie.aws.recipeSync(values.brokerOperatorUrl, region, loaded.config.recipesDir);
      if (r.ok) add({ mark: "ok", label, detail: r.value.unchanged ? `unchanged at revision ${r.value.revision}` : `revision ${r.value.revision}: +${r.value.added.length} -${r.value.removed.length} secret reference(s)` });
      else add({ mark: "warn", label, detail: `${r.code}: ${r.message.slice(0, 200)}`, next: `fix ${loaded.config.recipesDir}, then: pylot devbox recipe sync` });
    }
  }

  // 5. credentials (write secrets: deploy identity)
  if (opts.github || opts.githubToken || opts.githubTokenFile) await githubStep(opts, namespace, region, deployHint, ie, add, out);
  if (opts.claude || opts.claudeTokenFile) await claudeStep(opts, namespace, region, ie, add, out);
  if (opts.codex) await codexStep(opts, namespace, region, ie, add, out);

  // 6. secrets (names only; values are never printed)
  const secret = async (name: string, checkPlaceholder: boolean) => ({ name, r: await ie.aws.secret(region, `${namespace}/${name}`, checkPlaceholder) });
  const denied = (r: AwsResult<SecretState>) => !r.ok && r.code === "AccessDenied";
  const [keys, app, token, claude, codex] = await Promise.all([
    secret("broker/signing-keys", false),
    secret("github-app", true),
    secret("github-token", true),
    secret("harness/claude", false),
    secret("harness/codex", false),
  ]);
  const deniedNext = "check secrets with the deploy identity (the OperatorPolicy cannot read them, by design)";
  const tokenSet = token.r.ok && token.r.value === "set";
  for (const { name, r } of [keys, app]) {
    const label = `secret ${namespace}/${name}`;
    if (!r.ok) add({ mark: denied(r) ? "warn" : "fail", label, detail: `${r.code}: ${r.message}`, next: denied(r) ? deniedNext : undefined });
    else if (r.value === "missing") add({ mark: "fail", label, detail: "missing", next: `deploying the stack creates it (${deployHint})` });
    else if (r.value === "placeholder" && name === "github-app" && tokenSet) add({ mark: "skip", label, detail: `still ${SECRET_PLACEHOLDER}; using ${namespace}/github-token` });
    else if (r.value === "placeholder")
      add({
        mark: "fail",
        label,
        detail: `still ${SECRET_PLACEHOLDER}`,
        next: "with the deploy identity: `pylot devbox init --github` (GitHub App, recommended) or `pylot devbox init --github-token < token.txt`",
      });
    else add({ mark: "ok", label });
  }
  if (tokenSet) add({ mark: "ok", label: `secret ${namespace}/github-token` });
  else if (token.r.ok && token.r.value === "placeholder") add({ mark: "fail", label: `secret ${namespace}/github-token`, detail: "empty token", next: "`pylot devbox init --github-token --overwrite < token.txt`" });
  const harnesses = [claude, codex];
  const present = harnesses.filter((h) => h.r.ok && h.r.value === "set").map((h) => h.name.split("/")[1]);
  if (present.length) add({ mark: "ok", label: "harness credentials", detail: present.join(", ") });
  else if (harnesses.some((h) => denied(h.r))) add({ mark: "warn", label: "harness credentials", detail: "cannot check with this identity" });
  else
    add({
      mark: "fail",
      label: "harness credentials",
      detail: `neither ${namespace}/harness/claude nor ${namespace}/harness/codex exists`,
      next: `with the deploy identity: pylot devbox init --region ${region} --claude (Claude Code) and/or --codex (Codex)`,
    });
  // A region profile that lists its harnesses hides one whose login is now stored (up --region auto skips it).
  const profile = profilesOf(loaded).find((p) => (p.region ?? p.name) === region);
  for (const h of present) {
    if (profile?.harnesses && !(profile.harnesses as string[]).includes(h!)) {
      add({ mark: "warn", label: `region profile ${profile.name}`, detail: `harnesses lists ${profile.harnesses.join(", ")}, not ${h}`, next: `add ${h} to regions.${profile.name}.harnesses in ${configPath({ env: ie.env, home: ie.home })}, or remove the list` });
    }
  }

  // 7. GitHub App installation: only a devbox session can mint, so this is left to the first `up`.
  add({ mark: "skip", label: "GitHub App installation", detail: "checked on first `pylot devbox up` (needs a devbox session)" });

  // The operator handoff: last, so the platform credentials above were stored with the bootstrap identity first.
  if (boot) {
    if (opts.dryRun) add({ mark: "skip", label: "operator handoff", detail: "--dry-run: nothing created or deactivated" });
    else if (!values?.brokerOperatorUrl || !values.workloadSecretPrefix || !operatorPolicy) add({ mark: "fail", label: "operator handoff", detail: "needs the stack outputs (OperatorUrl, WorkloadSecretPrefix, OperatorPolicyArn)", next: `deploy or upgrade the stack first (${deployHint})` });
    else {
      const ctx: Handoff = { namespace, region, boot, policyArn: operatorPolicy, brokerUrl: values.brokerOperatorUrl, prefix: values.workloadSecretPrefix, recipesDir: loaded.config.recipesDir };
      const op = await operatorStep(ctx, ie, add);
      if (opts.retireBootstrapKey !== undefined) await retireStep(ctx, op, ie, add, checks);
      else if (op) add({ mark: "warn", label: `bootstrap key ${boot.accessKeyId}`, detail: "still active", next: `once every step passes: pylot devbox init --region ${region} --operator --retire-bootstrap-key ${boot.accessKeyId}` });
      if (op) add({ mark: "warn", label: "use the operator from now on", detail: `AWS profile ${operatorName(namespace)}`, next: `in every shell and MCP client that runs pylot: ${selectOperator(namespace)}; then \`pylot devbox init --region ${region}\` shows it as the AWS credentials` });
    }
  }

  // Guided: offer the missing steps, then run the checklist again with the accepted ones.
  if (isGuided(opts, ie)) {
    const offers: Offer[] = [];
    if (stackGap && bundled) offers.push("deploy");
    if (claude.r.ok && claude.r.value === "missing") offers.push("claude");
    if (codex.r.ok && codex.r.value === "missing") offers.push("codex");
    if (!tokenSet && app.r.ok && app.r.value !== "set") offers.push("github");
    const offeredBoot = offerable?.ok ? offerable.value : undefined;
    if (offeredBoot && (operatorPolicy || offers.includes("deploy"))) offers.push("operator");
    const chosen = offers.length ? await choose(offers, region, ie.onboard!, out, { boot: offeredBoot, operator: operatorName(namespace) }) : undefined;
    if (chosen) {
      out.write("\n");
      return runInit({ ...opts, ...chosen, guided: false }, loaded, ie, out);
    }
  }
  return finish(checks, out);
}

/** Interactive UIs and prompts: a terminal, and no --no-input. */
function prompts(opts: InitOptions, ob: OnboardEnv): boolean {
  return ob.interactive && opts.input !== false;
}

function isGuided(opts: InitOptions, ie: InitEnv): boolean {
  const stepFlags = opts.deploy || opts.claude || opts.claudeTokenFile || opts.codex || opts.github || opts.githubToken || opts.githubTokenFile || opts.operator || opts.retireBootstrapKey !== undefined;
  return opts.guided !== false && opts.input !== false && !opts.dryRun && !stepFlags && !!ie.onboard?.interactive;
}

/** Asks for each offered step in order; undefined when none is accepted. */
async function choose(offers: Offer[], region: string, ob: OnboardEnv, out: Output, handoff: { boot?: Bootstrap; operator: string }): Promise<Partial<InitOptions> | undefined> {
  const b = handoff.boot;
  const questions: Record<Offer, string> = {
    operator: b
      ? `Create the operator AWS profile ${handoff.operator} (IAM user ${handoff.operator} with the stack's OperatorPolicy), check it with its own key, then deactivate this bootstrap key ${b.accessKeyId} of ${b.arn} in account ${b.account}?`
      : "",
    deploy: `Deploy the ${BUNDLED_NAMESPACE} stack to ${region} with this AWS identity (bootstraps CDK there first if needed)?`,
    claude: "Store a Claude Code login (runs `claude setup-token`)?",
    codex: "Store a dedicated Codex login (device login in your browser, separate from your desktop login)?",
    github: "Create a GitHub App for devbox access to your repositories (opens your browser)?",
  };
  out.write("\nSet up what is missing now? Each step also has its own flag (see --help).\n");
  const chosen: Partial<InitOptions> = {};
  for (const o of offers) {
    // The App's secret comes with the stack.
    if ((o === "github" || o === "operator") && offers.includes("deploy") && !chosen.deploy) continue;
    if (!(await ob.ask(questions[o]))) continue;
    if (o === "operator") Object.assign(chosen, { operator: true, retireBootstrapKey: b!.accessKeyId });
    else chosen[o] = true;
  }
  return Object.keys(chosen).length ? chosen : undefined;
}

function operatorGuidance(policy: string, region: string): string {
  return `hand off to an operator: pylot devbox init --region ${region} --operator (it creates an IAM user with this policy and its own AWS profile). For a role or SSO, attach ${policy} yourself (aws iam attach-role-policy, or your permission set)`;
}

function quotaStep(r: AwsResult<{ value: number; unit: string } | undefined>, region: string, add: (c: Check) => void): void {
  const label = "MicroVM memory quota";
  if (!r.ok) {
    add(r.code === "AccessDenied" ? { mark: "skip", label, detail: "this identity cannot read it (servicequotas:GetServiceQuota)" } : { mark: "warn", label, detail: `${r.code}: ${r.message}` });
    return;
  }
  if (!r.value || r.value.unit !== "Gigabytes") {
    add({ mark: "skip", label, detail: r.value ? `${r.value.value} ${r.value.unit}` : "not reported" });
    return;
  }
  const gb = r.value.value;
  const fits = Math.floor(gb / 4);
  if (gb >= LOW_QUOTA_GB) {
    add({ mark: "ok", label, detail: `${gb} GB (about ${fits} 4 GB devboxes at once)` });
    return;
  }
  add({
    mark: "warn",
    label,
    detail: `${gb} GB: about ${fits} 4 GB devboxes at once, running or suspended`,
    next: `request more: aws service-quotas request-service-quota-increase --region ${region} --service-code ${QUOTA_SERVICE_CODE} --quota-code ${QUOTA_CODE} --desired-value 64 (if the console refuses, open a Service limit increase support case; see the quickstart)`,
  });
}

/** Deploys the assembly bundled with this CLI through a pinned aws-cdk. True when the deployment succeeded. */
async function deployStep(opts: InitOptions, stack: string, region: string, account: string, bundled: boolean, ie: InitEnv, add: (c: Check) => void, out: Output): Promise<boolean> {
  const label = `deploy stack ${stack}`;
  if (!bundled) {
    add({ mark: "fail", label, detail: `the bundled stack is for namespace ${BUNDLED_NAMESPACE}, stack ${BUNDLED_NAMESPACE}`, next: `deploy from a clone instead: cd packages/infra && npx cdk deploy -c namespace=${opts.namespace ?? "<ns>"}` });
    return false;
  }
  const ob = ie.onboard;
  if (!ob?.assemblyDir) {
    add({ mark: "fail", label, detail: "this CLI build has no bundled stack", next: "from a clone: node scripts/synth-assembly.mjs (after npm run build), or cd packages/infra && npx cdk deploy" });
    return false;
  }
  if (opts.dryRun) {
    add({ mark: "skip", label, detail: "--dry-run: nothing deployed" });
    return false;
  }
  const env = { AWS_REGION: region, AWS_DEFAULT_REGION: region, CDK_DEFAULT_REGION: region, CDK_DEFAULT_ACCOUNT: account };
  const toolkit = await ie.aws.describeStack(region, "CDKToolkit");
  if (!toolkit.ok) {
    add({ mark: "fail", label: "CDK bootstrap", detail: `${toolkit.code}: ${toolkit.message}`, next: "deploy with the deploy identity (needs CloudFormation, IAM and S3)" });
    return false;
  }
  // Missing, broken or older than the assembly needs: (re)bootstrapping is idempotent and backward compatible.
  const have = Number(toolkit.value?.outputs.BootstrapVersion ?? 0);
  const why = !toolkit.value ? "not bootstrapped" : !READY_STATUS.test(toolkit.value.status) ? `CDKToolkit is ${toolkit.value.status}` : have < ob.requiredBootstrapVersion ? `bootstrap version ${have} < ${ob.requiredBootstrapVersion}` : undefined;
  if (why) {
    out.write(`  bootstrapping CDK in ${account}/${region} (${why})\n`);
    const code = await ob.run("npx", cdkArgs("bootstrap", `aws://${account}/${region}`), env);
    if (code !== 0) {
      add({ mark: "fail", label: "CDK bootstrap", detail: code === 127 ? "npx not found (install Node.js 22+)" : `cdk bootstrap exited ${code}`, next: "fix the error above and run again" });
      return false;
    }
    add({ mark: "ok", label: "CDK bootstrap", detail: `${account}/${region}` });
  }
  out.write(`  deploying with aws-cdk ${CDK_CLI_VERSION}; the first deployment takes a few minutes\n`);
  const staged = ob.stageAssembly();
  let code: number;
  try {
    code = await ob.run("npx", cdkArgs("deploy", "--app", staged.dir, stack, "--require-approval", opts.yes ? "never" : "broadening"), env, dirname(staged.dir));
  } finally {
    staged.cleanup();
  }
  if (code !== 0) {
    const next = code === 127 ? "install Node.js 22+ (npx runs aws-cdk)" : !opts.yes && !prompts(opts, ob) ? "IAM changes need approval: run from a terminal, or add --yes" : "fix the error above and run again";
    add({ mark: "fail", label, detail: code === 127 ? "npx not found" : `cdk deploy exited ${code}`, next });
    return false;
  }
  add({ mark: "ok", label, detail: `bundled with this CLI, aws-cdk ${CDK_CLI_VERSION}` });
  return true;
}

/** Shared start of a credential step: readable with this identity, and not replaced by accident. */
async function credentialPrecheck(opts: InitOptions, region: string, name: string, label: string, ie: InitEnv, add: (c: Check) => void): Promise<{ replacing: boolean } | undefined> {
  const pre = await ie.aws.secret(region, name, false);
  if (!pre.ok) {
    const isDenied = pre.code === "AccessDenied";
    add({ mark: "fail", label, detail: `${pre.code}: ${pre.message}`, next: isDenied ? `${RERUN_AS_DEPLOY}: the OperatorPolicy cannot read or write secrets, by design` : undefined });
    return undefined;
  }
  if (pre.value === "set" && !opts.overwrite) {
    add({ mark: "fail", label, detail: "already set", next: `pass --overwrite to replace ${name}` });
    return undefined;
  }
  return { replacing: pre.value === "set" };
}

async function claudeStep(opts: InitOptions, namespace: string, region: string, ie: InitEnv, add: (c: Check) => void, out: Output): Promise<void> {
  const name = `${namespace}/harness/claude`;
  const label = `Claude Code login → ${name}`;
  const ob = ie.onboard;
  if (!ob) return add({ mark: "fail", label, detail: "not available in this environment" });
  if (opts.dryRun) return add({ mark: "skip", label, detail: "--dry-run: nothing stored" });
  if (!(await credentialPrecheck(opts, region, name, label, ie, add))) return;
  let raw: string;
  try {
    if (opts.claudeTokenFile) raw = ob.readFile(opts.claudeTokenFile);
    else if (prompts(opts, ob)) {
      out.write("  Running `claude setup-token`: approve in your browser, then copy the token it prints.\n");
      const code = await ob.run("claude", ["setup-token"]);
      if (code !== 0) {
        return add({ mark: "fail", label, detail: code === 127 ? "the claude CLI was not found" : `claude setup-token exited ${code}`, next: code === 127 ? "install Claude Code (npm i -g @anthropic-ai/claude-code), or pass --claude-token-file" : "run again" });
      }
      raw = await ob.readSecret("Paste the token (input hidden): ");
    } else raw = await ob.readSecret("");
  } catch (err) {
    return add({ mark: "fail", label, detail: `cannot read the token: ${(err as Error).message}` });
  }
  const token = raw.trim();
  const bad = claudeTokenError(token);
  if (bad) return add({ mark: "fail", label, detail: bad, next: "run `claude setup-token` and pass the token it prints (stdin, the hidden prompt or --claude-token-file)" });
  const stored = await ie.aws.putSecret(region, name, JSON.stringify({ claudeOauthToken: token }), true);
  if (!stored.ok) return add({ mark: "fail", label, detail: `${stored.code}: ${stored.message}`, next: stored.code === "AccessDenied" ? RERUN_AS_DEPLOY : undefined });
  add({ mark: "ok", label, detail: stored.value });
}

async function codexStep(opts: InitOptions, namespace: string, region: string, ie: InitEnv, add: (c: Check) => void, out: Output): Promise<void> {
  const name = `${namespace}/harness/codex`;
  const label = `Codex login → ${name}`;
  const ob = ie.onboard;
  if (!ob) return add({ mark: "fail", label, detail: "not available in this environment" });
  if (opts.dryRun) return add({ mark: "skip", label, detail: "--dry-run: nothing stored" });
  const pre = await credentialPrecheck(opts, region, name, label, ie, add);
  if (!pre) return;
  if (pre.replacing) {
    out.write(`  Replacing the Codex login in ${region}. Down every Codex devbox there first: a live box writes its refreshed copy of the old login back into ${name}.\n`);
    if (prompts(opts, ob) && !(await ob.ask("Replace it?"))) return add({ mark: "skip", label, detail: "kept the current login" });
  }
  out.write("  Starting a dedicated Codex device login (not your desktop login). Open the link it shows and enter the code.\n");
  const login = await ob.codexLogin();
  if (!login.ok) return add({ mark: "fail", label, detail: login.message });
  // Whatever happens below, the secret ends up the only copy (or the login is lost and a new device login is cheap).
  try {
    const bad = codexAuthError(login.authJson);
    if (bad) return add({ mark: "fail", label, detail: bad, next: "sign in with a ChatGPT account (not an API key) and run again" });
    // A fresh stream id ties the broker's single-writer custody to this new, independent login.
    const stored = await ie.aws.putSecret(region, name, JSON.stringify({ codexAuthJson: login.authJson, codexAuthStreamId: randomUUID() }), true);
    if (!stored.ok) return add({ mark: "fail", label, detail: `${stored.code}: ${stored.message}`, next: stored.code === "AccessDenied" ? RERUN_AS_DEPLOY : "run again" });
    add({ mark: "ok", label, detail: `${stored.value}; the broker keeps it refreshed from now on` });
  } catch (err) {
    add({ mark: "fail", label, detail: `storing failed: ${(err as Error).message.slice(0, 160)}`, next: "check the AWS credentials (they may have expired during the login) and run again" });
  } finally {
    login.dispose();
  }
}

/** True when the stack should be redeployed (incompatible or too old to say). */
function brokerVersionStep(probe: BrokerVersionProbe, deployHint: string, add: (c: Check) => void): boolean {
  const label = "broker version";
  const verdict = assessBrokerVersion(probe);
  if (verdict.level === "ok") {
    add({ mark: "ok", label, ...(verdict.detail ? { detail: verdict.detail } : {}) });
    return false;
  }
  if (verdict.level === "error") {
    add({ mark: "fail", label, detail: "incompatible", next: `${verdict.message} (${deployHint})` });
    return true;
  }
  const denied = probe.kind === "error" && probe.status === 403 && isIamDenied(403, probe.message);
  add({
    mark: "warn",
    label,
    detail: probe.kind === "error" ? probe.message.slice(0, 120) : "unknown",
    next: denied
      ? "this identity cannot call the operator URL. Right after a deployment, IAM changes take a few minutes to propagate; otherwise attach the stack's OperatorPolicy to it"
      : "check the operator URL and this identity; `pylot devbox up` checks again",
  });
  return false;
}

function writeConfig(
  values: Partial<Record<keyof CliConfig, string>>,
  opts: InitOptions,
  loaded: LoadedConfig,
  ie: InitEnv,
  add: (c: Check) => void,
  out: Output,
): void {
  const path = configPath({ env: ie.env, home: ie.home });
  const raw = ie.readFile(path);
  let existing: Record<string, unknown> = {};
  if (raw !== undefined) {
    try {
      const doc = parseYaml(raw) as unknown;
      if (doc && typeof doc === "object" && !Array.isArray(doc)) existing = doc as Record<string, unknown>;
    } catch {
      // Unparseable: the backup keeps it, and the new file replaces it.
    }
  }
  // Keep the operator's own keys (recipesDir, runtimeDir, …); stack-derived keys are replaced.
  const next = mergeConfig(existing, values);
  const text = "# Written by `pylot devbox init`. Identifiers only, no secrets.\n" + stringifyYaml(next);
  const unchanged = raw !== undefined && JSON.stringify(existing) === JSON.stringify(next);
  if (unchanged) {
    add({ mark: "ok", label: "config file", detail: `${path} (up to date)` });
    return;
  }
  if (opts.dryRun) {
    add({ mark: "skip", label: "config file", detail: `--dry-run: would write ${path}` });
    out.write(text.replace(/^/gm, "    ") + "\n");
    return;
  }
  let backup = "";
  if (raw !== undefined) {
    backup = `${path}.bak-${ie.now().toISOString().replace(/[:.]/g, "-")}`;
    ie.copyFile(path, backup);
  }
  ie.writeFile(path, text);
  add({ mark: "ok", label: "config file", detail: `${path}${backup ? ` (previous saved to ${backup})` : ""}` });
  const overridden = Object.keys(values).filter((k) => loaded.sources[k as keyof CliConfig] === "env");
  if (overridden.length) out.error(`note: environment variables still override ${overridden.join(", ")}\n`);
}

/**
 * The next config document (KTD11). A flat file for the same region (or with
 * none) stays flat; a flat file for another region becomes region profiles,
 * keeping the existing region as defaultRegion; a file with profiles gets the
 * region's profile added or updated. An existing profile is matched by its AWS region (its region
 * key, else its name), so a named profile is updated in place; a new one is named after the region.
 */
export function mergeConfig(existing: Record<string, unknown>, values: Record<string, string>): Record<string, unknown> {
  const regional = (src: Record<string, unknown>) => Object.fromEntries(REGIONAL_KEYS.filter((k) => src[k] != null).map((k) => [k, src[k]]));
  const shared = (src: Record<string, unknown>) => Object.fromEntries(Object.entries(src).filter(([k]) => !(REGIONAL_KEYS as readonly string[]).includes(k)));
  const region = values.region!;
  /** A profile body: its region key only when it differs from the name. */
  const body = (name: string, v: Record<string, unknown>) => {
    const { region: r, ...rest } = v;
    return r === undefined || r === name ? rest : { region: r, ...rest };
  };
  const hasProfiles = existing.regions != null && typeof existing.regions === "object" && !Array.isArray(existing.regions);
  if (!hasProfiles) {
    const old = existing.region;
    if (typeof old !== "string" || old === region) return { ...existing, ...values };
    return {
      ...shared(existing),
      ...shared(values),
      defaultRegion: old,
      regionOrder: [old, region],
      regions: { [old]: body(old, regional(existing)), [region]: body(region, regional(values)) },
    };
  }
  const regions = { ...(existing.regions as Record<string, Record<string, unknown> | null>) };
  // The profile that already serves this AWS region, whatever its name (a profile's region defaults to its name).
  const regionOf = (name: string) => {
    const r = regions[name]?.region;
    return typeof r === "string" ? r : name;
  };
  const name = regionOf(region) === region && region in regions ? region : (Object.keys(regions).find((n) => regionOf(n) === region) ?? region);
  regions[name] = { ...(regions[name] ?? {}), ...body(name, regional(values)) };
  const next: Record<string, unknown> = { ...existing, ...shared(values), regions };
  if (Array.isArray(existing.regionOrder) && !existing.regionOrder.includes(name)) next.regionOrder = [...existing.regionOrder, name];
  return next;
}

function finish(checks: Check[], out: Output): number {
  const next = checks.filter((c) => c.next && c.mark !== "ok");
  const failed = checks.some((c) => c.mark === "fail");
  if (next.length) {
    out.write("\nNext:\n");
    for (const c of next) out.write(`  - ${c.label}: ${c.next}\n`);
  }
  out.write(failed ? "\nnot ready\n" : "\nready: try `pylot devbox recipe ls`, then `pylot devbox build <recipe>`\n");
  if (!failed) {
    out.write(
      [
        "",
        "Capture defaults only. Run `pylot devbox capture` for effective settings, overrides, destinations, readers and retention.",
        "  - execution metadata (tool and skill names, ids, outcomes, timings) defaults to off. To send it to your own CloudWatch logs, run pylot devbox config set telemetry true",
        "  - private task context (requests, responses, skill descriptions) defaults to off. It requires metadata and would go to your own bucket, readable only with the optional context policy. With metadata enabled, run pylot devbox config set captureContext true",
        "  - usage counts for the Pylot maintainers default to off, and then nothing is sent to them. To see the current choice, run pylot devbox analytics status; to see what they would hold, pylot devbox analytics preview. Only a person at a terminal can turn them on, with pylot devbox analytics enable",
        "",
      ].join("\n"),
    );
  }
  return failed ? EXIT.FAILED : EXIT.DONE;
}

// ---- GitHub credential ---------------------------------------------------

async function githubStep(opts: InitOptions, namespace: string, region: string, deployHint: string, ie: InitEnv, add: (c: Check) => void, out: Output): Promise<void> {
  const app = !!opts.github;
  const name = `${namespace}/${app ? "github-app" : "github-token"}`;
  const label = app ? `GitHub App → ${name}` : `GitHub token → ${name}`;
  if (app && (opts.githubToken || opts.githubTokenFile)) {
    add({ mark: "fail", label, detail: "--github and --github-token are alternatives", next: "pick one" });
    return;
  }
  if (!ie.github) {
    add({ mark: "fail", label, detail: "GitHub setup is not available in this environment" });
    return;
  }
  if (opts.dryRun) {
    add({ mark: "skip", label, detail: "--dry-run: nothing created or stored" });
    return;
  }
  const gh = ie.github;
  out.write(`  (writes a secret with your current AWS identity: use the deploy identity; the OperatorPolicy cannot write secrets)\n`);

  // Check before creating anything on GitHub: readable (deploy identity), present, not overwritten by accident.
  const pre = await ie.aws.secret(region, name, true);
  if (!pre.ok) {
    const isDenied = pre.code === "AccessDenied";
    add({ mark: "fail", label, detail: `${pre.code}: ${pre.message}`, next: isDenied ? `${RERUN_AS_DEPLOY}: the OperatorPolicy cannot read or write secrets, by design` : undefined });
    return;
  }
  if (app && pre.value === "missing") {
    add({ mark: "fail", label, detail: "secret missing", next: `deploy the stack first (it creates ${name}), ${deployHint}` });
    return;
  }
  if (pre.value === "set" && !opts.overwrite) {
    add({ mark: "fail", label, detail: "already set", next: `pass --overwrite to replace ${name}` });
    return;
  }

  let value: string;
  let detail: string;
  let after: (() => Promise<void>) | undefined;
  if (app) {
    const created = await createAppFromManifest({ namespace, org: opts.githubOrg, appName: opts.githubAppName, log: (s) => out.write(`  ${s}`) }, gh);
    if (!created.ok) {
      add({ mark: "fail", label, detail: created.message, next: "run `pylot devbox init --github` again (or --github-token to try things out)" });
      return;
    }
    const a = created.value;
    value = JSON.stringify({ appId: String(a.id), privateKey: a.pem });
    detail = `${a.name} (id ${a.id}${a.owner ? `, owner ${a.owner}` : ""})`;
    after = async () => {
      const url = installUrl(a.slug, gh);
      const opened = await gh.openBrowser(url);
      out.write(`\n  Install the App on the repositories (or organization) your recipes use${opened ? " (opened in your browser)" : ""}:\n    ${url}\n\n`);
    };
    // If storing fails below, the key is lost: say how to recover without printing it.
    const stored = await store(ie, region, name, value, false);
    if (!stored.ok) {
      add({
        mark: "fail",
        label,
        detail: `App ${a.name} created, storing failed: ${stored.code}: ${stored.message}`,
        next: `on ${a.htmlUrl} generate a new private key, then put {"appId":"${a.id}","privateKey":"<pem>"} into ${name} with the deploy identity`,
      });
      return;
    }
  } else {
    let raw: string;
    try {
      raw = opts.githubTokenFile ? gh.readFile(opts.githubTokenFile) : await gh.readStdin();
    } catch (err) {
      add({ mark: "fail", label, detail: `cannot read the token: ${(err as Error).message}` });
      return;
    }
    const token = raw.trim();
    const fmt = checkTokenFormat(token);
    if (!fmt.ok) {
      add({ mark: "fail", label, detail: fmt.message, next: tokenGuidance() });
      return;
    }
    if (fmt.classic) add({ mark: "warn", label: "classic token (ghp_)", detail: "it reaches every repository you can; prefer a fine-grained token (github_pat_)", next: tokenGuidance() });
    let repos: string[] | undefined;
    if (opts.githubRepos !== undefined) {
      const p = parseRepos(opts.githubRepos);
      if (!p.ok) {
        add({ mark: "fail", label, detail: p.message });
        return;
      }
      repos = p.value;
    }
    detail = repos ? `repos: ${repos.join(", ")}` : "all repositories the token can reach";
    if (opts.verify !== false) {
      const v = await verifyToken(token, gh);
      if (!v.ok) {
        add({ mark: "fail", label, detail: v.message, next: `check the token, or pass --no-verify. ${tokenGuidance()}` });
        return;
      }
      detail = `user ${v.value.login}${v.value.expires ? `, expires ${v.value.expires}` : ""}; ${detail}`;
    }
    value = JSON.stringify({ token, ...(repos ? { repos } : {}) });
    const stored = await store(ie, region, name, value, true);
    if (!stored.ok) {
      add({ mark: "fail", label, detail: `${stored.code}: ${stored.message}`, next: stored.code === "AccessDenied" ? RERUN_AS_DEPLOY : undefined });
      return;
    }
    out.write("  The token never reaches the agent: the devbox runtime's credential proxy adds it to GitHub requests.\n");
  }
  add({ mark: "ok", label, detail });
  if (after) await after();
}

async function store(ie: InitEnv, region: string, name: string, value: string, create: boolean): Promise<AwsResult<"updated" | "created">> {
  return ie.aws.putSecret(region, name, value, create);
}

function tokenGuidance(): string {
  return `create a fine-grained token at ${TOKEN_URL}: Repository access = Only select repositories; permissions Contents read/write and Pull requests read/write (Metadata read is implied); a short expiry`;
}

// ---- operator handoff (bootstrap lifecycle) --------------------------------

/** The operator's IAM user and AWS profile: one per namespace, serving every region (IAM users are global). */
export const operatorName = (namespace: string) => `${namespace}-operator`;

/** The bundle and key the operator check writes a fresh random value to. The value is synthetic: no credential. */
export const OPERATOR_CHECK = { recipe: "pylot-operator-check", key: "PYLOT_OPERATOR_CHECK" } as const;

/** IAM changes (a new key, an attached policy, a deactivation) reach STS and Lambda within seconds to a minute. */
const PROPAGATION_ATTEMPTS = 12;
const PROPAGATION_DELAY_MS = 5000;

const BOOTSTRAP_HOWTO =
  "run the handoff with a temporary administrator: an IAM user with AdministratorAccess and one access key, selected for this command only (AWS_PROFILE=<bootstrap-profile>); see the quickstart";

/** How a shell selects the operator with no fallback to keys left in its environment. */
const selectOperator = (namespace: string) => `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=${operatorName(namespace)}`;

/** The identity a handoff starts from: an IAM user's long-term key, captured before anything changes. */
interface Bootstrap {
  account: string;
  arn: string;
  userName: string;
  accessKeyId: string;
}

interface Handoff {
  namespace: string;
  region: string;
  boot: Bootstrap;
  policyArn: string;
  brokerUrl: string;
  prefix: string;
  recipesDir: string;
}

/** The operator as checked: its own AWS calls and its IAM ARN. */
interface Operator {
  aws: InitAws;
  arn: string;
}

/**
 * Qualifies the identity this run signs with as a bootstrap administrator:
 * an active long-term access key of an IAM user in the aws partition, not
 * root, a session or the operator. Reads only. Code NotBootstrap: refused.
 */
async function bootstrapIdentity(id: { account: string; arn: string }, namespace: string, retireKey: string | undefined, ie: InitEnv): Promise<AwsResult<Bootstrap>> {
  const refuse = (message: string) => ({ ok: false, code: "NotBootstrap", message }) as const;
  const key = await ie.aws.credentialKey();
  if (!key.ok) return key;
  const m = /^arn:([\w-]+):iam::(\d{12}):(?:(root)|user\/(?:.*\/)?([\w+=,.@-]+))$/.exec(id.arn);
  if (key.value.temporary || /^arn:[\w-]+:sts::/.test(id.arn)) return refuse(`${id.arn} signs with a temporary session; the handoff deactivates an IAM user's long-term access key`);
  if (!m) return refuse(`${id.arn} is not an IAM user`);
  if (m[3]) return refuse(`${id.arn} is the account root user: never create root access keys`);
  if (m[1] !== "aws") return refuse(`${id.arn} is in partition ${m[1]}; the handoff supports the aws partition only`);
  const userName = m[4]!;
  if (userName === operatorName(namespace)) return refuse(`this is the operator itself (${id.arn}): it cannot hand off to itself`);
  if (retireKey !== undefined && retireKey !== key.value.accessKeyId) return refuse(`--retire-bootstrap-key ${retireKey} is not the access key this command runs with (${key.value.accessKeyId})`);
  const keys = await ie.aws.accessKeys(userName);
  if (!keys.ok) return keys;
  const mine = keys.value.find((k) => k.accessKeyId === key.value.accessKeyId);
  if (mine?.status !== "Active") return refuse(`access key ${key.value.accessKeyId} is not an active key of IAM user ${userName}`);
  return { ok: true, value: { account: id.account, arn: id.arn, userName, accessKeyId: key.value.accessKeyId } };
}

/**
 * Creates or reuses the operator: the IAM user (tagged, with the region's
 * OperatorPolicy) and its key in the AWS profile of the same name, then
 * checks it with that key alone. A profile or user init did not make is
 * never replaced or taken over; a key whose secret no profile holds is
 * reported, never duplicated or deleted. Undefined: not verified.
 */
async function operatorStep(ctx: Handoff, ie: InitEnv, add: (c: Check) => void): Promise<Operator | undefined> {
  const name = operatorName(ctx.namespace);
  const label = `AWS profile ${name}`;
  const userLabel = `operator user ${name}`;
  const paths = awsProfilePaths(ie.env, ie.home);
  const failed = (c: Omit<Check, "mark">) => (add({ mark: "fail", ...c }), undefined);

  // The local files first: nothing is created for a profile name that is already taken.
  const cfg = iniSection(ie.readFile(paths.config), `profile ${name}`);
  const foreign = Object.keys(cfg ?? {}).filter((k) => k !== "region" && k !== "output");
  if (foreign.length) return failed({ label, detail: `is also defined in ${paths.config} with ${foreign.join(", ")}; the SDKs would merge the two`, next: "rename or remove that profile, then run again" });
  const credsText = ie.readFile(paths.credentials);
  const section = iniSection(credsText, name);
  // A key creation that started and never reached the profile: IAM's key list can lag, so only this record proves it.
  const marker = keyMarkerPath(ie, name);
  const pending = ie.readFile(marker);
  /** A record left behind only makes the next run stop and ask: never a reason to fail this one. */
  const clearMarker = () => {
    try {
      ie.removeFile(marker);
    } catch {
      // the next run reports it
    }
  };

  const user = await ie.aws.iamUser(name);
  if (!user.ok) return failed({ label: userLabel, detail: `${user.code}: ${user.message}` });
  const tags = { [TAGS.managed]: "true", [`${DEFAULT_NAMESPACE}:namespace`]: ctx.namespace };
  if (user.value && Object.entries(tags).some(([k, v]) => user.value!.tags[k] !== v)) {
    return failed({ label: userLabel, detail: `exists without the ${Object.keys(tags).join(" and ")} tags (${ctx.namespace}): init did not create it`, next: "use another namespace, or remove or tag that user yourself" });
  }

  let key: { accessKeyId: string; secretAccessKey: string } | undefined;
  let how = "";
  if (section) {
    const id = section.aws_access_key_id;
    const secret = section.aws_secret_access_key;
    const extra = Object.keys(section).filter((k) => !["aws_access_key_id", "aws_secret_access_key", "region", "output"].includes(k));
    if (!id || !secret || extra.length) return failed({ label, detail: `${paths.credentials} already has [${name}], and not as one long-term key pair`, next: "rename or remove that profile (init never replaces it), then run again" });
    const keys = user.value ? await ie.aws.accessKeys(name) : ({ ok: true, value: [] } as const);
    if (!keys.ok) return failed({ label: userLabel, detail: `${keys.code}: ${keys.message}` });
    const k = keys.value.find((x) => x.accessKeyId === id);
    if (!k) return failed({ label, detail: `${paths.credentials} already has [${name}] with key ${id}, which is not an access key of IAM user ${name}`, next: "rename or remove that profile (init never replaces it), then run again" });
    if (k.status !== "Active") return failed({ label, detail: `its key ${id} is ${k.status}`, next: `reactivate it (aws iam update-access-key --user-name ${name} --access-key-id ${id} --status Active), or delete that key and the profile, then run again` });
    if (pending !== undefined) {
      // Finished except for clearing the record: it names the key this profile holds.
      if (markedKey(pending) !== id) return failed(pendingKey(name, marker, pending, keys.value));
      clearMarker();
    }
    key = { accessKeyId: id, secretAccessKey: secret };
    how = `reused from ${paths.credentials}`;
  }

  if (!section && pending !== undefined) {
    const keys = user.value ? await ie.aws.accessKeys(name) : undefined;
    return failed(pendingKey(name, marker, pending, keys?.ok ? keys.value : undefined));
  }

  let arn = user.value?.arn;
  if (!user.value) {
    const created = await ie.aws.createIamUser(name, tags);
    if (!created.ok) return failed({ label: userLabel, detail: `not created: ${created.code}: ${created.message}`, next: "run again" });
    arn = created.value.arn;
  }
  const attached = await ie.aws.attachUserPolicy(name, ctx.policyArn);
  if (!attached.ok) return failed({ label: userLabel, detail: `attaching ${ctx.policyArn}: ${attached.code}: ${attached.message}`, next: "run again" });

  if (!key) {
    const keys = await ie.aws.accessKeys(name);
    if (!keys.ok) return failed({ label: userLabel, detail: `${keys.code}: ${keys.message}` });
    if (keys.value.length) {
      const ids = keys.value.map((k) => k.accessKeyId);
      return failed({
        label,
        detail: `IAM user ${name} has access key ${ids.join(", ")}, but no AWS profile here holds its secret, and AWS cannot show it again`,
        next: `if no other machine uses it: ${ids.map((i) => `aws iam delete-access-key --user-name ${name} --access-key-id ${i}`).join("; ")}; then run again (init never deletes keys)`,
      });
    }
    // The record comes first and exclusively: no key is created unless it is written, and two runs cannot both create one.
    const record = { purpose: "pylot devbox init: operator access key creation", user: name, account: ctx.boot.account, startedAt: ie.now().toISOString() };
    let reserved: boolean;
    try {
      reserved = ie.reserveFile(marker, `${JSON.stringify(record)}\n`);
    } catch (err) {
      return failed({ label, detail: `cannot write ${marker} (${(err as NodeJS.ErrnoException).code ?? "error"}); no key created`, next: "make that directory writable, then run again" });
    }
    if (!reserved) return failed(pendingKey(name, marker, ie.readFile(marker) ?? "", keys.value));
    const created = await ie.aws.createAccessKey(name);
    if (!created.ok) {
      if (created.code === "Uncertain") {
        return failed({ label, detail: `the CreateAccessKey reply was lost (${created.message}); a key may have been created, and ${marker} records the attempt`, next: reconcileKeys(name, marker) });
      }
      clearMarker();
      return failed({ label, detail: `no key created: ${created.code}: ${created.message}`, next: "run again" });
    }
    const id = created.value.accessKeyId;
    // The key id (never its secret) goes into the record before the profile is written.
    try {
      ie.writeFile(marker, `${JSON.stringify({ ...record, accessKeyId: id })}\n`);
      // The file may have changed during the IAM calls (another tool writing a profile): append to what is there now.
      const fresh = ie.readFile(paths.credentials);
      if (iniSection(fresh, name)) {
        return failed({ label, detail: `created key ${id}, but ${paths.credentials} gained a [${name}] profile meanwhile; it was not replaced, and ${marker} records the key`, next: reconcileKeys(name, marker) });
      }
      ie.writeFile(paths.credentials, appendCredentialsProfile(fresh, name, created.value));
    } catch (err) {
      return failed({
        label,
        detail: `created key ${id}, but writing ${paths.credentials} or ${marker} failed (${(err as NodeJS.ErrnoException).code ?? "error"}); its secret is kept nowhere`,
        next: reconcileKeys(name, marker),
      });
    }
    clearMarker();
    key = created.value;
    how = `created in ${paths.credentials}`;
  }
  add({ mark: "ok", label, detail: how });

  const op: Operator = { aws: ie.awsWith(key), arn: arn! };
  const checked = await checkOperator(op, ctx, ie);
  if (!checked.ok) return failed({ label: "operator check", detail: checked.message, next: checked.next });
  add({ mark: "ok", label: "operator check", detail: `${op.arn}: broker, recipe sync, workload secret set and list; direct Secrets Manager reads denied` });
  return op;
}

/** The nonsecret record of an operator key creation in progress: beside the config file, never holding a secret. */
function keyMarkerPath(ie: InitEnv, name: string): string {
  return join(dirname(configPath({ env: ie.env, home: ie.home })), `pending-key.${name}.json`);
}

/** The key id a record names, once the creation returned one; undefined for an attempt with a lost reply, or a record that does not parse. */
function markedKey(text: string): string | undefined {
  try {
    const id = (JSON.parse(text) as { accessKeyId?: unknown }).accessKeyId;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

const reconcileKeys = (name: string, marker: string) =>
  `list the user's keys once IAM shows them (aws iam list-access-keys --user-name ${name}), delete each one no AWS profile holds (aws iam delete-access-key --user-name ${name} --access-key-id <id>; AWS cannot show its secret again), then delete ${marker} and run again. Init never deletes keys, and creates none while that file exists`;

/** A recorded creation whose outcome is unknown: stop, whatever IAM lists now. */
function pendingKey(name: string, marker: string, text: string, keys: readonly { accessKeyId: string }[] | undefined): Omit<Check, "mark"> {
  const id = markedKey(text);
  const listed = keys === undefined ? "" : keys.length ? `; IAM lists ${keys.map((k) => k.accessKeyId).join(", ")}` : "; IAM lists no key yet, which can lag";
  return {
    label: `AWS profile ${name}`,
    detail: `an earlier run started creating an access key for IAM user ${name} and did not record its outcome (${marker})${id ? `: key ${id} was created, and no AWS profile here holds it` : ""}${listed}`,
    next: reconcileKeys(name, marker),
  };
}

type Verdict = { ok: true } | { ok: false; message: string; next?: string };

/** Retries a check while IAM changes propagate. */
async function propagated<T>(attempt: () => Promise<T>, pending: (r: T) => boolean, ie: InitEnv): Promise<T> {
  let r = await attempt();
  for (let i = 1; i < PROPAGATION_ATTEMPTS && pending(r); i++) {
    await ie.sleep(PROPAGATION_DELAY_MS);
    r = await attempt();
  }
  return r;
}

/** The operator's identity and its operator URL, with its own key. */
async function operatorReachable(op: Operator, ctx: Pick<Handoff, "region" | "brokerUrl"> & { account?: string }, ie: InitEnv, wait: boolean): Promise<Verdict> {
  const id = await propagated(() => op.aws.callerIdentity(ctx.region), (r) => wait && !r.ok && r.code === "InvalidClientTokenId", ie);
  if (!id.ok) return { ok: false, message: `identity: ${id.code}: ${id.message}`, next: "a new key takes a moment to work: run again in a minute" };
  if (id.value.arn !== op.arn || (ctx.account !== undefined && id.value.account !== ctx.account)) {
    return { ok: false, message: `identity: the operator key signs as ${id.value.arn} (account ${id.value.account}), not ${op.arn}${ctx.account ? ` (account ${ctx.account})` : ""}` };
  }
  if (!op.aws.brokerVersion) return { ok: false, message: "operator URL: this environment cannot call it" };
  const probe = await propagated(() => op.aws.brokerVersion!(ctx.brokerUrl, ctx.region), (p) => wait && p.kind === "error" && p.status === 403, ie);
  const verdict = assessBrokerVersion(probe);
  if (verdict.level !== "ok") {
    return { ok: false, message: `operator URL: ${probe.kind === "error" ? probe.message.slice(0, 160) : verdict.message}`, next: "an attached policy can take a few minutes to apply: run again; otherwise check the stack's OperatorPolicy" };
  }
  return { ok: true };
}

/** Everything the operator needs, and nothing it must not have, with its own key alone. */
async function checkOperator(op: Operator, ctx: Handoff, ie: InitEnv): Promise<Verdict> {
  const reach = await operatorReachable(op, { ...ctx, account: ctx.boot.account }, ie, true);
  if (!reach.ok) return reach;
  if (!op.aws.recipeSync) return { ok: false, message: "recipe sync: this environment cannot run it" };
  const sync = await op.aws.recipeSync(ctx.brokerUrl, ctx.region, ctx.recipesDir);
  if (!sync.ok) return { ok: false, message: `recipe sync: ${sync.code}: ${sync.message.slice(0, 200)}`, next: `fix ${ctx.recipesDir} (an empty directory is fine), then run again` };

  const req = { ...OPERATOR_CHECK, operationId: randomUUID(), value: `synthetic operator check ${randomUUID()}` };
  const w = await op.aws.workloadSecretCheck(ctx.brokerUrl, ctx.region, req);
  const what = `${OPERATOR_CHECK.recipe}/${OPERATOR_CHECK.key}`;
  if (!w.ok) return { ok: false, message: `workload secret set or list (${what}): ${w.message}`, next: "run again" };
  if (w.value.set.state !== "committed") return { ok: false, message: `workload secret set (${what}): ${w.value.set.state}`, next: "run again (a new check value is a new operation)" };
  if (!w.value.listed || compareFingerprints(w.value.set.fingerprint, w.value.listed) !== "equal") return { ok: false, message: `workload secret list (${what}): does not show the fingerprint the set returned`, next: "run again" };

  // Metadata and value are separate permissions (the broker and build roles may read values without describing), so each is proven denied on its own.
  for (const name of [`${ctx.namespace}/broker/signing-keys`, `${ctx.prefix}${OPERATOR_CHECK.recipe}`]) {
    const reads = [
      ["metadata", () => op.aws.directRead(ctx.region, name, "metadata")],
      ["value", () => op.aws.directRead(ctx.region, name, "value")],
    ] as const;
    for (const [what, read] of reads) {
      const r = await read();
      if (r.ok) return { ok: false, message: `the operator can read the ${what} of ${name} directly`, next: "the operator must have no Secrets Manager access: remove every other policy from the operator user, and redeploy the stack" };
      // Only an explicit denial proves anything (a bare 403 does not); the reply's text is not shown.
      if (r.code !== "AccessDenied") return { ok: false, message: `direct ${what} read of ${name}: ${r.code} (expected AccessDenied)`, next: "run again" };
    }
  }
  return { ok: true };
}

/**
 * Deactivates the captured bootstrap key, only when every step so far
 * passed, then proves it: a fresh request signed with it is rejected, and
 * the operator still works. Anything short of that proof is reported as
 * not retired.
 */
async function retireStep(ctx: Handoff, op: Operator | undefined, ie: InitEnv, add: (c: Check) => void, checks: Check[]): Promise<void> {
  const { boot } = ctx;
  const label = `bootstrap key ${boot.accessKeyId}`;
  const again = "fix that, then run the same command again";
  if (!op || checks.some((c) => c.mark === "fail")) return add({ mark: "fail", label, detail: "still active: not deactivated, because an earlier step failed", next: again });
  // The calls below must still sign with the captured key, or the rejection proves nothing.
  const now = await ie.aws.credentialKey();
  if (!now.ok || now.value.accessKeyId !== boot.accessKeyId) return add({ mark: "fail", label, detail: "still active: this command's AWS credentials changed during the run", next: "run again" });
  const d = await ie.aws.deactivateAccessKey(boot.userName, boot.accessKeyId);
  const unknown = !d.ok && (d.code === "NetworkError" || /^HTTP5/.test(d.code));
  if (!d.ok && !unknown) return add({ mark: "fail", label, detail: `not deactivated: ${d.code}: ${d.message}`, next: `${again}, or deactivate it in the IAM console (user ${boot.userName})` });
  const probe = await propagated(() => ie.aws.callerIdentity(ctx.region), (r) => r.ok || r.code !== "InvalidClientTokenId", ie);
  if (probe.ok || probe.code !== "InvalidClientTokenId") {
    return add({ mark: "fail", label, detail: `deactivation requested, but AWS still accepts the key${unknown ? ` (the request's outcome is unknown: ${d.ok ? "" : d.code})` : ""}`, next: "run the same command again to check; until AWS rejects it, treat the key as active" });
  }
  const after = await operatorReachable(op, { ...ctx, account: boot.account }, ie, false);
  if (!after.ok) return add({ mark: "fail", label, detail: `inactive, but the operator failed afterwards: ${after.message}`, next: `with a fresh temporary administrator: pylot devbox init --region ${ctx.region} --operator` });
  add({ mark: "ok", label, detail: "inactive: AWS rejects it, and the operator still works" });
}

/** A handoff run again with its own bootstrap key, which AWS now rejects: checks the operator and stops. */
async function retiredReconcile(keyId: string, namespace: string, region: string, loaded: LoadedConfig, ie: InitEnv, add: (c: Check) => void, out: Output, checks: Check[]): Promise<number> {
  add({ mark: "ok", label: `bootstrap key ${keyId}`, detail: "AWS rejects it (inactive or deleted)" });
  const name = operatorName(namespace);
  const paths = awsProfilePaths(ie.env, ie.home);
  const section = iniSection(ie.readFile(paths.credentials), name);
  const brokerUrl = profilesOf(loaded).find((p) => (p.region ?? p.name) === region)?.brokerOperatorUrl;
  if (!section?.aws_access_key_id || !section.aws_secret_access_key || !brokerUrl) {
    add({ mark: "fail", label: "operator check", detail: !brokerUrl ? `no operator URL for ${region} in the config file` : `no [${name}] key pair in ${paths.credentials}`, next: `with a fresh temporary administrator: pylot devbox init --region ${region} --operator` });
    return finish(checks, out);
  }
  const aws = ie.awsWith({ accessKeyId: section.aws_access_key_id, secretAccessKey: section.aws_secret_access_key });
  const id = await aws.callerIdentity(region);
  const arn = id.ok && new RegExp(`^arn:aws:iam::\\d{12}:user/(?:.*/)?${name.replace(/[.+]/g, "\\$&")}$`).test(id.value.arn) ? id.value.arn : undefined;
  const r = arn ? await operatorReachable({ aws, arn }, { region, brokerUrl }, ie, false) : ({ ok: false, message: id.ok ? `the profile signs as ${id.value.arn}, not IAM user ${name}` : `identity: ${id.code}: ${id.message}` } as const);
  if (!r.ok) add({ mark: "fail", label: "operator check", detail: r.message, next: `with a fresh temporary administrator: pylot devbox init --region ${region} --operator` });
  else {
    add({ mark: "ok", label: "operator check", detail: `${arn}: broker reachable` });
    add({ mark: "warn", label: "use the operator from now on", detail: `AWS profile ${name}`, next: `in every shell and MCP client that runs pylot: ${selectOperator(namespace)}` });
  }
  return finish(checks, out);
}

// ---- command -------------------------------------------------------------

export function registerInit(parent: Command, deps: { out: Output; config: LoadedConfig; initEnv?: () => Promise<InitEnv> }): Command {
  return parent
    .command("init")
    .description(
      "set up a region: check AWS, deploy the bundled stack, store the model and GitHub credentials and write the config file; re-run it to see what is left. On a terminal with no step flags it offers each missing step. --region <region> (default: config, else AWS_REGION) adds or updates that region's profile when the file already holds another region",
    )
    .option("--namespace <ns>", `infra namespace (default: config, else ${DEFAULT_NAMESPACE})`)
    .option("--stack <name>", "CloudFormation stack name (default: the namespace)")
    .option("--dry-run", "print the config instead of writing it")
    .option("--github", "create a GitHub App in the browser (manifest flow) and store it; deploy identity")
    .option("--github-org <org>", "with --github: create the App under this organization")
    .option("--github-app-name <name>", "with --github: App name (default pylot-devboxes-<namespace>-<random>)")
    .option("--github-token", "store a fine-grained personal access token read from stdin; deploy identity")
    .option("--github-token-file <path>", "like --github-token, reading the token from a file")
    .option("--github-repos <list>", "with a token: allowlist owner/repo,owner/repo")
    .option("--no-verify", "with a token: skip checking it against GitHub")
    .option("--deploy", "deploy or upgrade the stack bundled with this CLI (aws-cdk through npx; bootstraps CDK in the region if needed); deploy identity")
    .option("--yes", "with --deploy: approve IAM changes without asking")
    .option("--claude", "store a Claude Code login: runs `claude setup-token`, then asks for the token (read from stdin when not a terminal); deploy identity")
    .option("--claude-token-file <path>", "like --claude, reading the token from a file")
    .option("--codex", "store a dedicated Codex login made with a device login in your browser (never your desktop login); deploy identity")
    .option("--overwrite", "replace a credential that is already set")
    .option("--operator", "create or reuse the operator: IAM user <namespace>-operator with the stack's OperatorPolicy, its key in the AWS profile of the same name; then check it with that key alone. Run with a temporary administrator IAM user's key")
    .option("--retire-bootstrap-key <access-key-id>", "implies --operator: once the operator check and every other step passed, deactivate this access key (the one this command runs with) and prove AWS rejects it")
    .option("--no-input", "never prompt (the default when not on a terminal)")
    .action(async (opts: InitOptions, cmd: Command) => {
      // --region is the global option (KTD11): here it names the AWS region to initialise.
      const region = cmd.optsWithGlobals<{ region?: string }>().region;
      if (region === "auto") {
        deps.out.error("error: init needs an AWS region, not auto\n");
        throw new CommanderError(EXIT.USAGE, "pylot.init", "init: --region auto");
      }
      const ie = await (deps.initEnv ?? nodeInitEnv)();
      const code = await runInit({ ...opts, ...(region ? { region } : {}) }, deps.config, ie, deps.out);
      if (code !== EXIT.DONE) throw new CommanderError(code, "pylot.init", "init: not ready");
    });
}

// ---- real AWS ------------------------------------------------------------

export async function nodeInitEnv(): Promise<InitEnv> {
  const creds = await defaultCredentials();
  return {
    aws: httpInitAws(creds),
    env: process.env,
    home: homedir(),
    readFile(path) {
      try {
        return readFileSync(path, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw err;
      }
    },
    writeFile: writePrivateFile,
    reserveFile(path, data) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(path, data, { mode: 0o600, flag: "wx" });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
    },
    removeFile: (path) => rmSync(path, { force: true }),
    copyFile: (from, to) => copyFileSync(from, to),
    now: () => new Date(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    awsWith: (key) => literalInitAws(key),
    github: nodeGithubEnv(),
    onboard: nodeOnboardEnv(),
  };
}

/**
 * Writes through a private temporary file and a rename: the file ends up
 * mode 0600 even when it existed with another mode, and is never left half
 * written. A symlinked file is written at its target.
 */
export function writePrivateFile(path: string, data: string): void {
  let target = path;
  try {
    target = realpathSync(path);
  } catch {
    // not there yet
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** InitAws signed with exactly this key pair: no environment variable, profile or SSO cache is read, and no session token is added. */
export function literalInitAws(key: { accessKeyId: string; secretAccessKey: string }, fetchImpl: typeof fetch = fetch): InitAws {
  const fixed = { accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey };
  return httpInitAws(async () => ({ ...fixed }), fetchImpl);
}

interface HttpCall {
  service: string;
  region: string;
  host: string;
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string>;
  body?: string;
}
type HttpResponse = { status: number; text: string };

/** The codes AWS answers a request signed with an unknown, inactive or deleted key with. */
const REJECTED_KEY = new Set(["InvalidClientTokenId", "UnrecognizedClientException"]);

/**
 * The AWS error codes init shows or decides on. A reply's code is shown only
 * when it is one of these: a code is reply text like any other, and a reply
 * can quote the request (a secret write's value) or carry a new key's secret.
 * Any other code becomes HTTP<status>.
 */
const KNOWN_AWS_CODES = new Set([
  ...REJECTED_KEY,
  "AccessDenied",
  "ExpiredToken",
  "ExpiredTokenException",
  "SignatureDoesNotMatch",
  "RequestExpired",
  "IncompleteSignature",
  "Throttling",
  "ThrottlingException",
  "ServiceUnavailable",
  "InternalFailure",
  "InternalServiceError",
  "InternalServiceErrorException",
  "ServiceFailure",
  "ValidationError",
  "ValidationException",
  "InvalidParameterException",
  "InvalidRequestException",
  "InvalidInput",
  "InvalidAction",
  "UnknownOperation",
  "UnknownOperationException",
  "ResourceNotFoundException",
  "ResourceExistsException",
  "LimitExceeded",
  "LimitExceededException",
  "NoSuchEntity",
  "EntityAlreadyExists",
  "ConcurrentModification",
  "NoSuchResourceException",
  "DecryptionFailure",
  "EncryptionFailure",
]);

/** Credential provider error names worth naming; any other name, and every provider message, is not shown. */
const KNOWN_CREDENTIAL_ERRORS = new Set(["CredentialsProviderError", "TokenProviderError", "ProviderError"]);
const credentialsError = (err: unknown) => {
  const name = (err as { name?: unknown } | undefined)?.name;
  return { code: "CredentialsError", message: `the AWS credentials could not be loaded${typeof name === "string" && KNOWN_CREDENTIAL_ERRORS.has(name) ? ` (${name})` : ""}` };
};

/** An AWS error body's own code and message (query XML or JSON), unclassified: internal to awsError and awsDenialProof. */
function awsReply(text: string): { code?: string; message?: string } {
  const xml = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text)?.[1];
  const code = xml("Code");
  if (code) return { code, message: xml("Message") };
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    return { code: String(j.__type ?? j.code ?? j.Code ?? "").split("#").pop() || undefined, message: String(j.message ?? j.Message ?? "") };
  } catch {
    return {};
  }
}

/** The reply codes that prove a permission denial: an explicit refusal by AWS authorization. */
export const PERMISSION_DENIED_CODES: ReadonlySet<string> = new Set(["AccessDenied", "AccessDeniedException"]);

/**
 * For a negative permission proof (this identity must NOT be able to do something). denied: the reply's own code
 * is one of PERMISSION_DENIED_CODES. Any other reply proves nothing, a 403 included (a signature mismatch, a proxy
 * or firewall page, no code at all). code: a known AWS code (the one awsError shows), else HTTP<status>; never reply text.
 * Unlike awsError, it never turns a bare 403 into AccessDenied.
 */
export function awsDenialProof(status: number, text: string): { denied: boolean; code: string } {
  const { code } = awsReply(text);
  if (code !== undefined && PERMISSION_DENIED_CODES.has(code)) return { denied: true, code: "AccessDenied" };
  return { denied: false, code: code !== undefined && KNOWN_AWS_CODES.has(code) ? code : `HTTP${status}` };
}

/**
 * Classifies AWS error bodies (query XML or JSON) into a code for diagnostics and flow: any 403 reads as
 * AccessDenied here (but for a rejected key). A negative permission proof uses awsDenialProof instead.
 */
export function awsError(status: number, text: string): { code: string; message: string } {
  let { code } = awsReply(text);
  const { message } = awsReply(text);
  // A rejected key is not a permission: the retirement proof and the selection hint depend on telling them apart.
  if (code !== undefined && REJECTED_KEY.has(code)) return { code, message: (message || text).replace(/\s+/g, " ").slice(0, 200) };
  if (isAccessDeniedCode(code, status)) code = "AccessDenied";
  else if (code === undefined || !KNOWN_AWS_CODES.has(code)) code = `HTTP${status}`;
  return { code, message: (message || text).replace(/\s+/g, " ").slice(0, 200) };
}

export function httpInitAws(credentials: CredentialProvider, fetchImpl: typeof fetch = fetch): InitAws {
  /** neterr: the request did not complete, in fixed words (code CredentialsError: it was never signed). */
  async function call(c: HttpCall): Promise<HttpResponse | { neterr: string; code?: string }> {
    const signer = new SignatureV4({ service: c.service, region: c.region, credentials, sha256: Sha256 });
    let signed: Awaited<ReturnType<SignatureV4["sign"]>>;
    try {
      signed = await signer.sign({
        method: c.method,
        protocol: "https:",
        hostname: c.host,
        path: c.path,
        headers: { host: c.host, ...(c.headers ?? {}) },
        ...(c.body !== undefined ? { body: c.body } : {}),
      });
    } catch (err) {
      const e = credentialsError(err);
      return { neterr: e.message, code: e.code };
    }
    const headers = { ...(signed.headers as Record<string, string>) };
    delete headers.host;
    try {
      const res = await fetchImpl(`https://${c.host}${c.path}`, { method: c.method, headers, ...(c.body !== undefined ? { body: c.body } : {}) });
      return { status: res.status, text: await res.text() };
    } catch (err) {
      // Only a known transport code is shown: an error's own code and message are arbitrary text.
      const cause = (err as { cause?: { code?: unknown } }).cause?.code;
      return { neterr: typeof cause === "string" && TRANSPORT_CODES.has(cause) ? cause : "the request failed in transit" };
    }
  }
  const form = (service: string, region: string, host: string, params: Record<string, string>) =>
    call({
      service,
      region,
      host,
      method: "POST",
      path: "/",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
      body: new URLSearchParams(params).toString(),
    });
  const query = (service: string, region: string, params: Record<string, string>) => form(service, region, `${service}.${region}.amazonaws.com`, params);
  /** IAM is global: one endpoint, signed for us-east-1 (the aws partition). */
  const iam = (action: string, params: Record<string, string>) => form("iam", "us-east-1", "iam.amazonaws.com", { Action: action, Version: "2010-05-08", ...params });
  const done = (action: string, r: Reply) => ("neterr" in r || r.status !== 200 ? iamFail(action, r) : ({ ok: true, value: true } as const));
  const secretsJson = (region: string, target: string, body: object) =>
    call({
      service: "secretsmanager",
      region,
      host: `secretsmanager.${region}.amazonaws.com`,
      method: "POST",
      path: "/",
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `secretsmanager.${target}` },
      body: JSON.stringify(body),
    });
  type Reply = HttpResponse | { neterr: string; code?: string };
  const fail = (r: Reply) => ({ ok: false, ...("neterr" in r ? { code: r.code ?? "NetworkError", message: r.neterr } : awsError(r.status, r.text)) }) as const;
  /** A failed IAM call: the known code and the status, never the reply's text (CreateAccessKey's can carry a new secret). */
  const iamFail = (action: string, r: Reply) => ({ ok: false, ...("neterr" in r ? { code: r.code ?? "NetworkError", message: r.neterr } : { code: awsError(r.status, r.text).code, message: `IAM ${action} failed (HTTP ${r.status})` }) }) as const;
  /** A failed secret write: the reply can quote the request, which carries the value, so only its code is kept. */
  const writeFail = (r: Reply) =>
    ({ ok: false, ...("neterr" in r ? { code: r.code ?? "NetworkError", message: r.neterr } : { code: awsError(r.status, r.text).code, message: `Secrets Manager refused the write (HTTP ${r.status})` }) }) as const;
  const tag = (text: string, t: string) => new RegExp(`<${t}>([^<]*)</${t}>`).exec(text)?.[1];

  return {
    async callerIdentity(region) {
      const r = await query("sts", region, { Action: "GetCallerIdentity", Version: "2011-06-15" });
      if ("neterr" in r || r.status !== 200) return fail(r);
      return { ok: true, value: { account: tag(r.text, "Account") ?? "?", arn: tag(r.text, "Arn") ?? "?" } };
    },
    async microvms(region) {
      const r = await call({ service: "lambda", region, host: `lambda.${region}.amazonaws.com`, method: "GET", path: "/2025-09-09/microvms" });
      if ("neterr" in r) return fail(r);
      if (r.status === 200) return { ok: true, value: true };
      const e = awsError(r.status, r.text);
      // An unknown route means the region does not offer the API.
      if (r.status === 404 || /UnknownOperation|InvalidAction/.test(e.code)) return { ok: false, code: "NotAvailable", message: e.message || `HTTP ${r.status}` };
      return { ok: false, ...e };
    },
    async describeStack(region, stack) {
      const r = await query("cloudformation", region, { Action: "DescribeStacks", Version: "2010-05-15", StackName: stack });
      if ("neterr" in r) return fail(r);
      if (r.status !== 200) {
        const e = awsError(r.status, r.text);
        if (e.code === "ValidationError" && /does not exist/.test(e.message)) return { ok: true, value: undefined };
        return { ok: false, ...e };
      }
      const outputs: Record<string, string> = {};
      for (const m of r.text.matchAll(/<OutputKey>([^<]*)<\/OutputKey>\s*<OutputValue>([^<]*)<\/OutputValue>/g)) outputs[m[1]!] = decodeXml(m[2]!);
      // Output elements may come in either order.
      for (const m of r.text.matchAll(/<OutputValue>([^<]*)<\/OutputValue>\s*<OutputKey>([^<]*)<\/OutputKey>/g)) outputs[m[2]!] = decodeXml(m[1]!);
      return { ok: true, value: { status: tag(r.text, "StackStatus") ?? "UNKNOWN", outputs } };
    },
    async secret(region, name, checkPlaceholder) {
      const d = await secretsJson(region, "DescribeSecret", { SecretId: name });
      if ("neterr" in d) return fail(d);
      if (d.status !== 200) {
        const e = awsError(d.status, d.text);
        return e.code === "ResourceNotFoundException" ? { ok: true, value: "missing" } : { ok: false, ...e };
      }
      if (!checkPlaceholder) return { ok: true, value: "set" };
      const g = await secretsJson(region, "GetSecretValue", { SecretId: name });
      if ("neterr" in g || g.status !== 200) return fail(g);
      let value: string | undefined;
      try {
        value = (JSON.parse(g.text) as { SecretString?: string }).SecretString;
      } catch {
        value = undefined;
      }
      return { ok: true, value: isPlaceholder(value) ? "placeholder" : "set" };
    },
    async directRead(region, name, what) {
      const target = what === "metadata" ? "DescribeSecret" : "GetSecretValue";
      const r = await secretsJson(region, target, { SecretId: name });
      if ("neterr" in r) return fail(r);
      if (r.status === 200) return { ok: true, value: "readable" };
      const proof = awsDenialProof(r.status, r.text);
      return { ok: false, code: proof.denied ? "AccessDenied" : proof.code, message: `Secrets Manager ${target} (HTTP ${r.status})` };
    },
    async putSecret(region, name, value, create) {
      // The SDKs fill ClientRequestToken in; the raw API rejects CreateSecret without one (live, 2026-10-22).
      const p = await secretsJson(region, "PutSecretValue", { SecretId: name, SecretString: value, ClientRequestToken: randomUUID() });
      if ("neterr" in p) return writeFail(p);
      if (p.status === 200) return { ok: true, value: "updated" };
      const e = writeFail(p);
      if (!(create && e.code === "ResourceNotFoundException")) return e;
      const c = await secretsJson(region, "CreateSecret", { Name: name, SecretString: value, ClientRequestToken: randomUUID() });
      if ("neterr" in c || c.status !== 200) return writeFail(c);
      return { ok: true, value: "created" };
    },
    async quota(region) {
      const r = await call({
        service: "servicequotas",
        region,
        host: `servicequotas.${region}.amazonaws.com`,
        method: "POST",
        path: "/",
        headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "ServiceQuotasV20190624.GetServiceQuota" },
        body: JSON.stringify({ ServiceCode: QUOTA_SERVICE_CODE, QuotaCode: QUOTA_CODE }),
      });
      if ("neterr" in r) return fail(r);
      if (r.status !== 200) {
        const e = awsError(r.status, r.text);
        return e.code === "NoSuchResourceException" ? { ok: true, value: undefined } : { ok: false, ...e };
      }
      let q: { Value?: unknown; Unit?: unknown } | undefined;
      try {
        q = (JSON.parse(r.text) as { Quota?: typeof q }).Quota;
      } catch {
        q = undefined;
      }
      return typeof q?.Value === "number" ? { ok: true, value: { value: q.Value, unit: String(q.Unit ?? "") } } : { ok: true, value: undefined };
    },
    async brokerVersion(url, region) {
      return sigv4BrokerClient({ url, region, credentials, fetch: fetchImpl }).version!();
    },
    async credentialKey() {
      try {
        const c = await credentials();
        return { ok: true, value: { accessKeyId: c.accessKeyId, temporary: !!c.sessionToken || c.accessKeyId.startsWith("ASIA") } };
      } catch (err) {
        return { ok: false, ...credentialsError(err) };
      }
    },
    async iamUser(name) {
      const r = await iam("GetUser", { UserName: name });
      if ("neterr" in r) return iamFail("GetUser", r);
      if (r.status !== 200) return awsError(r.status, r.text).code === "NoSuchEntity" ? { ok: true, value: undefined } : iamFail("GetUser", r);
      const tags: Record<string, string> = {};
      // IAM lists a member's Value before its Key; read each one whatever its order, and only from the user's Tags.
      for (const m of (/<Tags>([\s\S]*?)<\/Tags>/.exec(r.text)?.[1] ?? "").matchAll(/<member>([\s\S]*?)<\/member>/g)) {
        const k = tag(m[1]!, "Key");
        const v = tag(m[1]!, "Value");
        if (k !== undefined && v !== undefined) tags[decodeXml(k)] = decodeXml(v);
      }
      return { ok: true, value: { arn: decodeXml(tag(r.text, "Arn") ?? ""), tags } };
    },
    async createIamUser(name, tags) {
      const params: Record<string, string> = { UserName: name };
      Object.entries(tags).forEach(([k, v], i) => {
        params[`Tags.member.${i + 1}.Key`] = k;
        params[`Tags.member.${i + 1}.Value`] = v;
      });
      const r = await iam("CreateUser", params);
      if ("neterr" in r || r.status !== 200) return iamFail("CreateUser", r);
      return { ok: true, value: { arn: decodeXml(tag(r.text, "Arn") ?? "") } };
    },
    async attachUserPolicy(userName, policyArn) {
      return done("AttachUserPolicy", await iam("AttachUserPolicy", { UserName: userName, PolicyArn: policyArn }));
    },
    async accessKeys(userName) {
      const r = await iam("ListAccessKeys", { UserName: userName });
      if ("neterr" in r || r.status !== 200) return iamFail("ListAccessKeys", r);
      const keys = [...r.text.matchAll(/<member>([\s\S]*?)<\/member>/g)].map((m) => ({ accessKeyId: tag(m[1]!, "AccessKeyId") ?? "", status: tag(m[1]!, "Status") ?? "" }));
      return { ok: true, value: keys.filter((k) => k.accessKeyId) };
    },
    async createAccessKey(userName) {
      // The reply is the only copy of the secret: read here, never quoted, and a lost one is "Uncertain".
      const r = await iam("CreateAccessKey", { UserName: userName });
      if ("neterr" in r) return r.code ? iamFail("CreateAccessKey", r) : { ok: false, code: "Uncertain", message: r.neterr };
      if (r.status >= 500) return { ok: false, code: "Uncertain", message: `HTTP ${r.status}` };
      if (r.status !== 200) return iamFail("CreateAccessKey", r);
      const accessKeyId = tag(r.text, "AccessKeyId");
      const secretAccessKey = tag(r.text, "SecretAccessKey");
      if (!accessKeyId || !secretAccessKey) return { ok: false, code: "Uncertain", message: "the reply held no readable key" };
      return { ok: true, value: { accessKeyId: decodeXml(accessKeyId), secretAccessKey: decodeXml(secretAccessKey) } };
    },
    async deactivateAccessKey(userName, accessKeyId) {
      return done("UpdateAccessKey", await iam("UpdateAccessKey", { UserName: userName, AccessKeyId: accessKeyId, Status: "Inactive" }));
    },
    async workloadSecretCheck(url, region, req) {
      const broker = sigv4BrokerClient({ url, region, credentials, fetch: fetchImpl });
      let set: WorkloadSecretSetResponse;
      try {
        set = await setWorkloadSecret(broker, req);
      } catch (err) {
        // The shared set's errors are in fixed words; nothing else is quoted, since the request carries the value.
        return { ok: false, code: err instanceof SecretSetRefused ? "Refused" : err instanceof SecretSetUnsettled ? "Unsettled" : "Error", message: err instanceof UserError ? err.message : "the set failed" };
      }
      try {
        const inv = await secretInventory({ broker, regions: [], now: () => new Date() }, { recipe: req.recipe, key: req.key });
        const row = inv.rows.find((r) => r.recipe === req.recipe && r.key === req.key);
        return { ok: true, value: { set, listed: row?.fingerprint } };
      } catch (err) {
        return { ok: false, code: err instanceof BrokerError ? (err.code ?? `HTTP ${err.status}`) : "Error", message: `list: ${(err as Error).message.slice(0, 200)}` };
      }
    },
    async recipeSync(url, region, recipesDir) {
      try {
        return { ok: true, value: await syncRecipes(sigv4BrokerClient({ url, region, credentials, fetch: fetchImpl }), fsRecipeStore(recipesDir), {}) };
      } catch (err) {
        return { ok: false, code: err instanceof BrokerError ? (err.code ?? `HTTP ${err.status}`) : err instanceof RecipeError || /does not exist/.test((err as Error).message) ? "RecipesUnreadable" : "Error", message: (err as Error).message };
      }
    },
  };
}

/** True when the secret is empty or any of its fields still holds the placeholder. */
export function isPlaceholder(secretString: string | undefined): boolean {
  if (!secretString || secretString === SECRET_PLACEHOLDER) return true;
  try {
    const v = JSON.parse(secretString) as unknown;
    if (v && typeof v === "object") return Object.values(v).some((x) => x === SECRET_PLACEHOLDER || x === "");
  } catch {
    // a non-JSON secret that is not the placeholder
  }
  return false;
}

function decodeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
