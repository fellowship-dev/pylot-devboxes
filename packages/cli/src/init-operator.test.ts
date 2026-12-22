import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sha256 } from "@aws-crypto/sha256-js";
import { fromIni } from "@aws-sdk/credential-providers";
import { SignatureV4 } from "@smithy/signature-v4";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { appendCredentialsProfile, awsProfilePaths, iniSection } from "./aws-profiles.js";
import { loadConfig } from "./config.js";
import { awsDenialProof, awsError, httpInitAws, literalInitAws, nodeInitEnv, runInit, writePrivateFile, type InitEnv, type InitOptions } from "./init.js";
import type { GithubEnv } from "./github-setup.js";
import type { OnboardEnv } from "./onboard.js";

/**
 * The operator handoff (bootstrap lifecycle) against a synthetic AWS account:
 * STS, IAM, Secrets Manager, CloudFormation and the broker's operator URL,
 * reached through the real signed HTTPS adapters. The account checks each
 * request's SigV4 signature against the secret of the key it names, so a
 * request passes only when it was signed with that exact key.
 */

const ACCOUNT = "111122223333";
const ADMIN = { id: "AKIABOOTSTRAPADMIN01", secret: "bootstrap-secret-SENTINEL-never-print" };
const ADMIN_ARN = `arn:aws:iam::${ACCOUNT}:user/setup-admin`;
const OPERATOR = "pylot-devboxes-operator";
const OPERATOR_ARN = `arn:aws:iam::${ACCOUNT}:user/${OPERATOR}`;
const POLICY = `arn:aws:iam::${ACCOUNT}:policy/pylot-devboxes-operator-us-east-1`;
const OP_URL = "https://op123.lambda-url.us-east-1.on.aws/";
const PREFIX = "pylot-devboxes/workloads/recipes/";
const HOME = "/home/u";
const CREDS = "/private/aws/credentials";
const CONFIG = "/private/aws/config";
const FEATURES = ["version", "native-direct", "workload-secrets", "workload-secret-declarations", "workload-secret-management"];

interface Key {
  id: string;
  secret: string;
  status: "Active" | "Inactive";
  user: string;
}
interface User {
  arn: string;
  tags: Record<string, string>;
  policies: Set<string>;
  admin: boolean;
}

interface Faults {
  /** STS rejections of a newly created key before it works (IAM propagation). */
  newKeyDelay?: number;
  /** Operator URL 403s after the policy is attached (IAM propagation). */
  policyDelay?: number;
  /** The operator URL never accepts the operator. */
  operatorBrokerDenied?: boolean;
  /** CreateAccessKey creates the key, then the reply is lost. */
  loseCreateKeyReply?: boolean | "once";
  /** The first ListAccessKeys of a user after a CreateAccessKey for it shows no key (IAM's eventual consistency). */
  staleListAfterCreate?: boolean;
  /** UpdateAccessKey applies, then the reply is lost. */
  loseDeactivateReply?: boolean;
  /** UpdateAccessKey is refused. */
  denyDeactivate?: boolean;
  /** Requests with a deactivated key still pass this many times. */
  deactivateLag?: number;
  /** The operator can read Secrets Manager directly (a broken policy). */
  operatorReadsSecrets?: boolean;
  /** The operator may GetSecretValue but not DescribeSecret (the shape the stack gives its broker and build roles). */
  operatorGetsSecretValues?: boolean;
  /** The operator's direct Secrets Manager reads answer with this instead of a denial. */
  operatorSecretReply?: { status: number; code: string; body?: string };
  /** Runs while CreateAccessKey is in flight, before its reply (another writer, for example). */
  duringCreateKey?: () => void;
  /** Every Secrets Manager write fails with an error that quotes the request. */
  echoSecretWrites?: boolean;
  /** Every Secrets Manager write fails with this error, built from the value it was sent. */
  secretWriteError?: (value: string) => { code: string; message: string };
  /** This IAM action fails with this reply (CreateAccessKey: after creating the key, built from its secret). */
  iamError?: { action: string; status: number; reply: (secret: string) => { code: string; message: string } };
  /** GetUser's tag members list Key before Value (IAM itself answers Value first). */
  tagKeyFirst?: boolean;
}

function awsAccount(faults: Faults = {}, bootstrapArn = ADMIN_ARN) {
  const users = new Map<string, User>([[bootstrapArn.split("/").pop()!, { arn: bootstrapArn, tags: {}, policies: new Set(), admin: true }]]);
  const keys: Key[] = [{ ...ADMIN, status: "Active", user: bootstrapArn.split("/").pop()! }];
  const log: string[] = [];
  const secrets = new Map<string, string>([
    ["pylot-devboxes/broker/signing-keys", "{}"],
    ["pylot-devboxes/github-app", JSON.stringify({ appId: "1", privateKey: "pem" })],
    ["pylot-devboxes/harness/claude", "{}"],
    ["pylot-devboxes/harness/codex", "{}"],
  ]);
  const bundles = new Map<string, Record<string, string>>();
  let revision = 0;
  let keySeq = 0;
  let newKeyRejections = faults.newKeyDelay ?? 0;
  let policyRejections = faults.policyDelay ?? 0;
  let lag = faults.deactivateLag ?? 0;
  let staleList: string | undefined;

  const xml = (action: string, inner: string) => ({ status: 200, body: `<${action}Response><${action}Result>${inner}</${action}Result></${action}Response>` });
  const xmlError = (status: number, code: string, message: string) => ({ status, body: `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>` });
  const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
  const fingerprint = (v: string) => ({ algorithm: "hmac-sha256", domain: "0123456789abcdef", digest: createHmac("sha256", "installation-key").update(v).digest("hex") });

  async function verify(url: URL, init: RequestInit, key: Key, scope: { region: string; service: string }): Promise<boolean> {
    const h = init.headers as Record<string, string>;
    const auth = h.authorization!;
    const signed = /SignedHeaders=([^,]+)/.exec(auth)![1]!.split(";");
    const headers: Record<string, string> = {};
    for (const n of signed) headers[n] = n === "host" ? url.host : h[n]!;
    const d = h["x-amz-date"]!;
    const signingDate = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
    const signer = new SignatureV4({ service: scope.service, region: scope.region, credentials: { accessKeyId: key.id, secretAccessKey: key.secret }, sha256: Sha256 });
    const query = Object.fromEntries(url.searchParams);
    const again = await signer.sign(
      { method: init.method!, protocol: "https:", hostname: url.hostname, path: url.pathname, headers, ...(Object.keys(query).length ? { query } : {}), ...(init.body !== undefined ? { body: init.body } : {}) },
      { signingDate },
    );
    return (again.headers as Record<string, string>).authorization === auth;
  }

  function route(url: URL, init: RequestInit, key: Key, user: User, name: string, scope: { region: string; service: string }): { status: number; body: string } {
    const body = typeof init.body === "string" ? init.body : "";
    const isOperator = user.arn === OPERATOR_ARN;
    if (url.hostname.startsWith("sts.")) return xml("GetCallerIdentity", `<Arn>${user.arn}</Arn><UserId>AIDA${name.length}</UserId><Account>${ACCOUNT}</Account>`);
    if (url.hostname === "iam.amazonaws.com") {
      expect(scope.region).toBe("us-east-1");
      const p = new URLSearchParams(body);
      const action = p.get("Action")!;
      log.push(`${name} iam ${action}${p.get("UserName") ? ` ${p.get("UserName")}` : ""}`);
      if (!user.admin) return xmlError(403, "AccessDenied", `User: ${user.arn} is not authorized to perform: iam:${action}`);
      const target = p.get("UserName")!;
      const u = users.get(target);
      if (faults.iamError?.action === action) {
        let secret = "";
        if (action === "CreateAccessKey") {
          const k: Key = { id: `AKIAOPERATOR${String(++keySeq).padStart(8, "0")}`, secret: `OPERATORSECRET${keySeq}SENTINEL`, status: "Active", user: target };
          keys.push(k);
          secret = k.secret;
        }
        const e = faults.iamError.reply(secret);
        return xmlError(faults.iamError.status, e.code, e.message);
      }
      if (action === "GetUser") {
        if (!u) return xmlError(404, "NoSuchEntity", `The user with name ${target} cannot be found.`);
        // As IAM answers: indented, escaped, each member's Value before its Key.
        const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        const tags = Object.entries(u.tags)
          .map(([k, v]) => [`<Key>${esc(k)}</Key>`, `<Value>${esc(v)}</Value>`])
          .map(([k, v]) => `\n        <member>\n          ${faults.tagKeyFirst ? k : v}\n          ${faults.tagKeyFirst ? v : k}\n        </member>`)
          .join("");
        return xml("GetUser", `<User><Path>/</Path><UserName>${target}</UserName><Arn>${u.arn}</Arn><Tags>${tags}\n      </Tags></User>`);
      }
      if (action === "CreateUser") {
        if (u) return xmlError(409, "EntityAlreadyExists", `User with name ${target} already exists.`);
        const tags: Record<string, string> = {};
        for (let i = 1; p.has(`Tags.member.${i}.Key`); i++) tags[p.get(`Tags.member.${i}.Key`)!] = p.get(`Tags.member.${i}.Value`)!;
        users.set(target, { arn: `arn:aws:iam::${ACCOUNT}:user/${target}`, tags, policies: new Set(), admin: false });
        return xml("CreateUser", `<User><UserName>${target}</UserName><Arn>arn:aws:iam::${ACCOUNT}:user/${target}</Arn></User>`);
      }
      if (!u) return xmlError(404, "NoSuchEntity", `The user with name ${target} cannot be found.`);
      if (action === "AttachUserPolicy") {
        u.policies.add(p.get("PolicyArn")!);
        return xml("AttachUserPolicy", "");
      }
      if (action === "ListAccessKeys") {
        if (staleList === target) {
          staleList = undefined;
          return xml("ListAccessKeys", "<AccessKeyMetadata></AccessKeyMetadata><IsTruncated>false</IsTruncated>");
        }
        const mine = keys.filter((k) => k.user === target).map((k) => `<member><UserName>${target}</UserName><AccessKeyId>${k.id}</AccessKeyId><Status>${k.status}</Status></member>`);
        return xml("ListAccessKeys", `<AccessKeyMetadata>${mine.join("")}</AccessKeyMetadata><IsTruncated>false</IsTruncated>`);
      }
      if (action === "CreateAccessKey") {
        if (keys.filter((k) => k.user === target).length >= 2) return xmlError(409, "LimitExceeded", "Cannot exceed quota for AccessKeysPerUser: 2");
        const k: Key = { id: `AKIAOPERATOR${String(++keySeq).padStart(8, "0")}`, secret: `operator-secret-${keySeq}-SENTINEL`, status: "Active", user: target };
        keys.push(k);
        faults.duringCreateKey?.();
        if (faults.staleListAfterCreate) staleList = target;
        if (faults.loseCreateKeyReply) {
          if (faults.loseCreateKeyReply === "once") faults.loseCreateKeyReply = false;
          return { status: 500, body: "" };
        }
        return xml("CreateAccessKey", `<AccessKey><UserName>${target}</UserName><AccessKeyId>${k.id}</AccessKeyId><Status>Active</Status><SecretAccessKey>${k.secret}</SecretAccessKey></AccessKey>`);
      }
      if (action === "UpdateAccessKey") {
        if (faults.denyDeactivate) return xmlError(403, "AccessDenied", "not authorized to perform: iam:UpdateAccessKey");
        const k = keys.find((x) => x.id === p.get("AccessKeyId") && x.user === target);
        if (!k) return xmlError(404, "NoSuchEntity", "The Access Key with id x cannot be found.");
        k.status = p.get("Status") as Key["status"];
        if (faults.loseDeactivateReply) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
        return xml("UpdateAccessKey", "");
      }
      return xmlError(400, "InvalidAction", action);
    }
    if (url.hostname.startsWith("secretsmanager.")) {
      const target = (init.headers as Record<string, string>)["x-amz-target"]!.split(".")[1]!;
      const req = JSON.parse(body) as { SecretId?: string; Name?: string; SecretString?: string };
      const id = (req.SecretId ?? req.Name)!;
      log.push(`${name} secretsmanager ${target} ${id}`);
      if (isOperator && faults.operatorSecretReply) {
        const r = faults.operatorSecretReply;
        return r.body !== undefined ? { status: r.status, body: r.body } : json(r.status, { __type: r.code, message: "SENTINEL reply text" });
      }
      const getsValue = faults.operatorGetsSecretValues && target === "GetSecretValue";
      if (isOperator && !faults.operatorReadsSecrets && !getsValue) return json(400, { __type: "AccessDeniedException", message: `User: ${user.arn} is not authorized to perform: secretsmanager:${target} on resource: ${id}` });
      if (faults.secretWriteError && (target === "PutSecretValue" || target === "CreateSecret")) {
        const e = faults.secretWriteError(req.SecretString!);
        return json(400, { __type: e.code, message: e.message });
      }
      if (faults.echoSecretWrites && (target === "PutSecretValue" || target === "CreateSecret")) {
        return json(400, { __type: `ValidationException ${req.SecretString}`, message: `Invalid request: ${body}` });
      }
      const value = id.startsWith(PREFIX) ? (bundles.has(id.slice(PREFIX.length)) ? JSON.stringify(bundles.get(id.slice(PREFIX.length))) : undefined) : secrets.get(id);
      if (target === "DescribeSecret") return value === undefined ? json(400, { __type: "ResourceNotFoundException", message: "not found" }) : json(200, { Name: id });
      if (target === "GetSecretValue") return value === undefined ? json(400, { __type: "ResourceNotFoundException", message: "not found" }) : json(200, { SecretString: value });
      if (target === "PutSecretValue") {
        if (value === undefined) return json(400, { __type: "ResourceNotFoundException", message: "not found" });
        secrets.set(id, req.SecretString!);
        return json(200, { Name: id });
      }
      if (target === "CreateSecret") {
        secrets.set(id, req.SecretString!);
        return json(200, { Name: id });
      }
    }
    if (url.hostname.startsWith("cloudformation.")) {
      const outputs = { OperatorUrl: OP_URL, DevboxUrl: "https://dev.lambda-url.us-east-1.on.aws/", BucketName: "bucket-1", ExecutionRoleArn: "arn:aws:iam::1:role/e", BuildRoleArn: "arn:aws:iam::1:role/b", WorkloadSecretPrefix: PREFIX, OperatorPolicyArn: POLICY };
      const members = Object.entries(outputs).map(([k, v]) => `<member><OutputKey>${k}</OutputKey><OutputValue>${v}</OutputValue></member>`).join("");
      return xml("DescribeStacks", `<Stacks><member><StackStatus>UPDATE_COMPLETE</StackStatus><Outputs>${members}</Outputs></member></Stacks>`);
    }
    if (url.hostname.startsWith("lambda.")) return json(200, { microvms: [] });
    if (url.hostname.startsWith("servicequotas.")) return json(200, { Quota: { Value: 1024, Unit: "Gigabytes" } });
    if (url.hostname === new URL(OP_URL).hostname) {
      const path = url.pathname;
      log.push(`${name} broker ${path}`);
      if (isOperator) {
        if (faults.operatorBrokerDenied || !user.policies.has(POLICY)) return json(403, { Message: "Forbidden" });
        if (policyRejections > 0) return (policyRejections--, json(403, { Message: "Forbidden" }));
      }
      if (path === "/v1/version") return json(200, { apiVersion: 3, features: FEATURES, minClientApi: 1 });
      const req = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      if (path === "/v1/workload-secrets/declarations") return json(200, { revision, recipes: {} });
      if (path === "/v1/workload-secrets/declarations/sync") {
        if (req.expectedRevision !== revision) return json(409, { error: { code: "declarations_conflict", message: "moved" } });
        revision++;
        return json(200, { revision, previousRevision: revision - 1, unchanged: false, added: [], removed: [], recipesAdded: Object.keys(req.recipes as object), recipesRemoved: [] });
      }
      if (path === "/v1/workload-secrets/set") {
        const { recipe, key, value, operationId } = req as { recipe: string; key: string; value: string; operationId: string };
        const b = bundles.get(recipe) ?? {};
        const created = !bundles.has(recipe);
        b[key] = value;
        bundles.set(recipe, b);
        return json(200, { state: "committed", operationId, recipe, key, secretId: `${PREFIX}${recipe}`, versionId: operationId, created, changed: true, fingerprint: fingerprint(value) });
      }
      if (path === "/v1/workload-secrets/list") {
        const { recipe, key } = req as { recipe?: string; key?: string };
        const rows = [...bundles.entries()]
          .filter(([r]) => !recipe || r === recipe)
          .flatMap(([r, b]) => Object.entries(b).filter(([k]) => !key || k === key).map(([k, v]) => ({ recipe: r, key: k, secretId: `${PREFIX}${r}`, fingerprint: fingerprint(v), versionId: "v", createdAt: null, changedAt: null, firstObservedAt: null, index: "current", stored: "present", declared: "undeclared" })));
        return json(200, {
          comparison: { algorithm: "hmac-sha256", domain: "0123456789abcdef" },
          coverage: { bundles: recipe ? "requested" : "registered", declarations: "registered", assignments: "complete", artifacts: "complete", deliveries: "complete" },
          declarations: { revision },
          bundles: [],
          rows,
          assignments: [],
          artifacts: [],
          deliveries: [],
        });
      }
      return json(404, { error: { code: "not_found", message: path } });
    }
    return { status: 404, body: `no route for ${url.hostname}` };
  }

  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const auth = (init.headers as Record<string, string>).authorization ?? "";
    const m = /Credential=([^/]+)\/\d{8}\/([^/]+)\/([^/]+)\//.exec(auth);
    const isSts = url.hostname.startsWith("sts.");
    const invalid = () =>
      isSts || url.hostname === "iam.amazonaws.com"
        ? xmlError(403, "InvalidClientTokenId", "The security token included in the request is invalid.")
        : url.hostname.includes("lambda-url")
          ? json(403, { Message: "The security token included in the request is invalid." })
          : json(400, { __type: "UnrecognizedClientException", message: "The security token included in the request is invalid." });
    const respond = async () => {
      if (!m) return invalid();
      const key = keys.find((k) => k.id === m[1]);
      if (!key) return invalid();
      const scope = { region: m[2]!, service: m[3]! };
      const name = key.user;
      if (key.status !== "Active") {
        if (lag > 0) lag--;
        else {
          log.push(`${name}(${key.id}) rejected ${url.hostname}`);
          return invalid();
        }
      }
      if (!(await verify(url, init, key, scope))) return { status: 403, body: "<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>" };
      if (key.user === OPERATOR && isSts && newKeyRejections > 0) {
        newKeyRejections--;
        return invalid();
      }
      if (isSts) log.push(`${name}(${key.id}) sts`);
      return route(url, init, key, users.get(key.user)!, name, scope);
    };
    const r = await respond();
    return new Response(r.body, { status: r.status });
  }) as unknown as typeof fetch;

  return { fetch: fetchImpl, users, keys, log, bundles, secrets };
}

/** A temporary recipes directory: one recipe without secrets. */
const recipesDir = mkdtempSync(join(tmpdir(), "pylot-handoff-recipes-"));
writeFileSync(join(recipesDir, "web.yaml"), "name: web\nrepos:\n  - repo: acme/web\n");
afterAll(() => rmSync(recipesDir, { recursive: true, force: true }));

function handoffHarness(o: { account: ReturnType<typeof awsAccount>; files?: Record<string, string>; env?: Record<string, string>; credentials?: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>; onboard?: OnboardEnv; github?: GithubEnv; reserveFails?: boolean }) {
  const files: Record<string, string> = { ...o.files };
  const written: string[] = [];
  let stdout = "";
  let stderr = "";
  const env = { AWS_SHARED_CREDENTIALS_FILE: CREDS, AWS_CONFIG_FILE: CONFIG, PYLOT_DEVBOXES_RECIPES: recipesDir, ...o.env };
  const slept: number[] = [];
  const ie: InitEnv = {
    aws: httpInitAws(o.credentials ?? (async () => ({ accessKeyId: ADMIN.id, secretAccessKey: ADMIN.secret })), o.account.fetch),
    awsWith: (c) => literalInitAws(c, o.account.fetch),
    env,
    home: HOME,
    readFile: (p) => files[p],
    writeFile: (p, d) => {
      written.push(p);
      files[p] = d;
    },
    reserveFile: (p, d) => {
      if (o.reserveFails) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      if (p in files) return false;
      written.push(p);
      files[p] = d;
      return true;
    },
    removeFile: (p) => void delete files[p],
    copyFile: (a, b) => void (files[b] = files[a]!),
    now: () => new Date("2026-11-23T12:00:00.000Z"),
    sleep: async (ms) => void slept.push(ms),
    ...(o.onboard ? { onboard: o.onboard } : {}),
    ...(o.github ? { github: o.github } : {}),
  };
  const out = { write: (s: string) => void (stdout += s), error: (s: string) => void (stderr += s), color: false };
  const loaded = loadConfig({ env, home: HOME, cwd: "/work", readFile: (p) => files[p] });
  return {
    ie,
    out,
    files,
    written,
    slept,
    run: (opts: InitOptions) => runInit({ region: "us-east-1", input: false, ...opts }, loadConfig({ env, home: HOME, cwd: "/work", readFile: (p) => files[p] }), ie, out),
    loaded,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

const operatorKeys = (a: ReturnType<typeof awsAccount>) => a.keys.filter((k) => k.user === OPERATOR);
const adminKey = (a: ReturnType<typeof awsAccount>) => a.keys.find((k) => k.id === ADMIN.id)!;
const SENTINEL = /SENTINEL/;
/** The nonsecret record of a key creation in progress, beside the config file. */
const MARKER = "/home/u/.config/pylot-devboxes/pending-key.pylot-devboxes-operator.json";

afterEach(() => vi.unstubAllEnvs());

describe("operator handoff (AE5)", () => {
  it("creates the operator once, verifies it with its own key, retires the exact bootstrap key, and the operator alone works afterwards", async () => {
    // A shell whose environment still carries the administrator: the operator check must not fall back to it.
    for (const [k, v] of Object.entries({ AWS_ACCESS_KEY_ID: ADMIN.id, AWS_SECRET_ACCESS_KEY: ADMIN.secret, AWS_PROFILE: "setup-admin" })) vi.stubEnv(k, v);
    const account = awsAccount({ newKeyDelay: 2, policyDelay: 2 });
    const existing = "[default]\naws_access_key_id = AKIAOTHERPROFILE0001\naws_secret_access_key = other\n# keep me\n";
    const h = handoffHarness({ account, files: { [CREDS]: existing }, env: { AWS_ACCESS_KEY_ID: ADMIN.id, AWS_SECRET_ACCESS_KEY: ADMIN.secret } });
    const code = await h.run({ operator: true, retireBootstrapKey: ADMIN.id });
    expect(h.stdout).not.toMatch(SENTINEL);
    expect(h.stderr).not.toMatch(SENTINEL);
    expect(code).toBe(0);

    // One user, tagged, with the region's OperatorPolicy, and one key: written to the designated profile only.
    expect(account.users.get(OPERATOR)).toMatchObject({ tags: { "pylot-devboxes:managed": "true", "pylot-devboxes:namespace": "pylot-devboxes" }, policies: new Set([POLICY]) });
    expect(operatorKeys(account)).toHaveLength(1);
    const op = operatorKeys(account)[0]!;
    expect(h.files[CREDS]!.startsWith(existing)).toBe(true);
    expect(iniSection(h.files[CREDS], OPERATOR)).toEqual({ aws_access_key_id: op.id, aws_secret_access_key: op.secret });
    expect(iniSection(h.files[CREDS], "default")).toEqual({ aws_access_key_id: "AKIAOTHERPROFILE0001", aws_secret_access_key: "other" });
    // No other file holds the operator's or the administrator's secret.
    for (const [p, d] of Object.entries(h.files)) if (p !== CREDS) expect(d, p).not.toMatch(SENTINEL);

    // Verified as the operator, then the bootstrap key went inactive, then a fresh request with it failed while the operator still worked.
    const i = (s: string) => account.log.findIndex((l) => l.includes(s));
    const lastIndex = (s: string) => account.log.findLastIndex((l) => l.includes(s));
    expect(account.log).toContain(`${OPERATOR} broker /v1/workload-secrets/declarations/sync`);
    expect(account.log).toContain(`${OPERATOR} broker /v1/workload-secrets/set`);
    expect(account.log).toContain(`${OPERATOR} broker /v1/workload-secrets/list`);
    expect(account.log).toContain(`${OPERATOR} secretsmanager DescribeSecret pylot-devboxes/broker/signing-keys`);
    expect(i("iam UpdateAccessKey setup-admin")).toBeGreaterThan(i(`${OPERATOR} broker /v1/workload-secrets/list`));
    expect(adminKey(account).status).toBe("Inactive");
    expect(lastIndex(`setup-admin(${ADMIN.id}) rejected sts.`)).toBeGreaterThan(i("iam UpdateAccessKey"));
    expect(lastIndex(`${OPERATOR}(${op.id}) sts`)).toBeGreaterThan(lastIndex(`setup-admin(${ADMIN.id}) rejected`));
    expect(account.log.filter((l) => l.includes("iam CreateAccessKey"))).toHaveLength(1);
    // The synthetic check value is the only workload value, in its own check bundle.
    expect([...account.bundles.keys()]).toEqual(["pylot-operator-check"]);

    expect(h.stdout).toContain(`✓ bootstrap identity  ${ADMIN_ARN} (account ${ACCOUNT}), access key ${ADMIN.id}`);
    expect(h.stdout).toContain(`✓ AWS profile ${OPERATOR}  created in ${CREDS}`);
    expect(h.stdout).toMatch(new RegExp(`✓ operator check  ${OPERATOR_ARN}: .*recipe sync.*set and list.*direct Secrets Manager reads denied`));
    expect(h.stdout).toContain(`✓ bootstrap key ${ADMIN.id}  inactive: AWS rejects it, and the operator still works`);
    expect(h.stdout).toContain(`unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=${OPERATOR}`);

    // The next ordinary command, through the SDK's own profile resolution of the written file, is the operator.
    const dir = mkdtempSync(join(tmpdir(), "pylot-handoff-aws-"));
    try {
      writeFileSync(join(dir, "credentials"), h.files[CREDS]!);
      const viaProfile = fromIni({ profile: OPERATOR, filepath: join(dir, "credentials"), configFilepath: join(dir, "config"), ignoreCache: true });
      const next = handoffHarness({ account, files: h.files, credentials: viaProfile });
      expect(await next.run({})).toBe(0);
      expect(next.stdout).toContain(`✓ AWS credentials  ${OPERATOR_ARN} (account ${ACCOUNT})`);
      expect(next.stdout).not.toMatch(/bootstrap key|operator check/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The retired administrator, still set in a shell, is refused with selection guidance, never used.
    const stale = handoffHarness({ account, files: h.files, env: { AWS_ACCESS_KEY_ID: ADMIN.id } });
    expect(await stale.run({})).toBe(1);
    expect(stale.stdout).toMatch(/✗ AWS credentials  InvalidClientTokenId/);
    expect(stale.stdout).toContain(`unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN`);
  });

  it("an operator check that fails keeps the bootstrap key active and reports the handoff incomplete; a rerun reuses the same key", async () => {
    const account = awsAccount({ operatorBrokerDenied: true });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(adminKey(account).status).toBe("Active");
    expect(account.log.some((l) => l.includes("UpdateAccessKey"))).toBe(false);
    expect(h.stdout).toMatch(/✗ operator check  operator URL: .*403/);
    expect(h.stdout).toMatch(/✗ bootstrap key AKIABOOTSTRAPADMIN01  still active: not deactivated, because an earlier step failed/);
    expect(h.stdout).not.toMatch(SENTINEL);

    // Fixed: the same profile and key are reused, never a second key.
    const fixed = awsAccount();
    fixed.users.set(OPERATOR, account.users.get(OPERATOR)!);
    fixed.keys.push(...operatorKeys(account));
    const again = handoffHarness({ account: fixed, files: h.files });
    expect(await again.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(fixed.log.some((l) => l.includes("CreateAccessKey") || l.includes("CreateUser"))).toBe(false);
    expect(again.stdout).toContain(`✓ AWS profile ${OPERATOR}  reused`);
    expect(adminKey(fixed).status).toBe("Inactive");
  });

  it("operator only (no retirement), then a later run retires: no second user or key", async () => {
    const account = awsAccount();
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true })).toBe(0);
    expect(adminKey(account).status).toBe("Active");
    expect(h.stdout).toMatch(new RegExp(`! bootstrap key ${ADMIN.id}  still active`));
    expect(h.stdout).toContain(`--retire-bootstrap-key ${ADMIN.id}`);
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(account.log.filter((l) => l.includes("CreateUser") || l.includes("CreateAccessKey"))).toHaveLength(2);
    expect(operatorKeys(account)).toHaveLength(1);
    expect(adminKey(account).status).toBe("Inactive");
  });

  it("a lost CreateAccessKey reply is reported as unknown, and the rerun refuses to mint a duplicate", async () => {
    const account = awsAccount({ loseCreateKeyReply: "once" });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toMatch(/✗ AWS profile pylot-devboxes-operator  .*may have been created/);
    expect(h.files[CREDS]).toBeUndefined();
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(operatorKeys(account)).toHaveLength(1);
    expect(h.stdout).toMatch(/did not record its outcome \(.*\); IAM lists AKIAOPERATOR00000001/);
    expect(h.stdout).toContain("aws iam delete-access-key --user-name pylot-devboxes-operator --access-key-id <id>");
    expect(adminKey(account).status).toBe("Active");

    // Reconciled by hand (the key deleted, then the record): the next run creates one key and finishes.
    account.keys.splice(account.keys.findIndex((k) => k.user === OPERATOR), 1);
    delete h.files[MARKER];
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(operatorKeys(account)).toHaveLength(1);
    expect(h.files[MARKER]).toBeUndefined();
  });

  it("the creation record is written exclusively before CreateAccessKey, holds no secret, and is cleared only by a finished creation", async () => {
    // It cannot be written: nothing is created.
    const blocked = awsAccount();
    const b = handoffHarness({ account: blocked, reserveFails: true });
    expect(await b.run({ operator: true })).toBe(1);
    expect(b.stdout).toMatch(/✗ AWS profile pylot-devboxes-operator  cannot write .*pending-key\.pylot-devboxes-operator\.json \(EACCES\); no key created/);
    expect(blocked.log.filter((l) => l.includes("CreateAccessKey"))).toEqual([]);

    // Another run holds it (or an earlier one left it), even with nothing listed in IAM: nothing is created.
    for (const text of ['{"purpose":"pylot devbox init: operator access key creation","user":"pylot-devboxes-operator"}\n', "not json"]) {
      const held = awsAccount();
      const h = handoffHarness({ account: held, files: { [MARKER]: text } });
      expect(await h.run({ operator: true })).toBe(1);
      expect(h.stdout).toMatch(/did not record its outcome/);
      expect(held.log.filter((l) => l.includes("CreateAccessKey") || l.includes("CreateUser"))).toEqual([]);
      expect(h.files[MARKER]).toBe(text);
    }

    // A concurrent run takes the record between this run's read and its reservation: nothing is created here.
    const raced = awsAccount();
    const c = handoffHarness({ account: raced });
    c.ie.reserveFile = () => false;
    expect(await c.run({ operator: true })).toBe(1);
    expect(c.stdout).toMatch(/did not record its outcome/);
    expect(raced.log.filter((l) => l.includes("CreateAccessKey"))).toEqual([]);

    // A definite refusal created nothing: the record goes.
    const refused = awsAccount({ iamError: { action: "CreateAccessKey", status: 409, reply: () => ({ code: "LimitExceeded", message: "x" }) } });
    refused.keys.length = 1; // the fault would add a key; this refusal must not
    const r = handoffHarness({ account: refused });
    expect(await r.run({ operator: true })).toBe(1);
    expect(r.files[MARKER]).toBeUndefined();

    // A finished creation records only the key id before the profile, then clears the record.
    const ok = awsAccount();
    const seen: string[] = [];
    const h = handoffHarness({ account: ok });
    const write = h.ie.writeFile;
    h.ie.writeFile = (p, d) => (p === MARKER && seen.push(d), write(p, d));
    expect(await h.run({ operator: true })).toBe(0);
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]!)).toEqual({ purpose: "pylot devbox init: operator access key creation", user: OPERATOR, account: ACCOUNT, startedAt: "2026-11-23T12:00:00.000Z", accessKeyId: operatorKeys(ok)[0]!.id });
    expect(seen[0]).not.toMatch(/SENTINEL|secret/i);
    expect(h.files[MARKER]).toBeUndefined();
  });

  it("a record left after the profile was written (it names that profile's key) is cleared on the next run; any other record stops it", async () => {
    const account = awsAccount();
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true })).toBe(0);
    const id = operatorKeys(account)[0]!.id;
    h.files[MARKER] = JSON.stringify({ purpose: "pylot devbox init: operator access key creation", user: OPERATOR, account: ACCOUNT, startedAt: "x", accessKeyId: id });
    expect(await h.run({ operator: true })).toBe(0);
    expect(h.files[MARKER]).toBeUndefined();
    h.files[MARKER] = JSON.stringify({ purpose: "pylot devbox init: operator access key creation", user: OPERATOR, account: ACCOUNT, startedAt: "x" });
    expect(await h.run({ operator: true })).toBe(1);
    expect(h.stdout).toMatch(/did not record its outcome/);
    expect(operatorKeys(account)).toHaveLength(1);
  });

  it("a lost CreateAccessKey reply followed by a stale empty key listing never mints a second key (U5-5)", async () => {
    const account = awsAccount({ loseCreateKeyReply: "once", staleListAfterCreate: true });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    // The immediate rerun sees an empty listing once.
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(account.log.filter((l) => l.includes("iam CreateAccessKey"))).toHaveLength(1);
    expect(operatorKeys(account)).toHaveLength(1);
    expect(h.files[CREDS]).toBeUndefined();
    expect(adminKey(account).status).toBe("Active");
    expect(h.stdout).toMatch(new RegExp(`✗ AWS profile pylot-devboxes-operator  an earlier run started creating an access key for IAM user pylot-devboxes-operator and did not record its outcome \\(${MARKER.replace(/[.]/g, "\\.")}\\)`));
    expect(h.stdout).toContain(`delete ${MARKER}`);
    // The marker holds no secret.
    expect(h.files[MARKER]).toBeDefined();
    expect(h.files[MARKER]).not.toMatch(/SENTINEL|secret-/);
  });

  it("an uncertain deactivation is settled by a fresh request, and a rerun with the rejected key reconciles from the operator", async () => {
    const account = awsAccount({ loseDeactivateReply: true, deactivateLag: 1 });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(adminKey(account).status).toBe("Inactive");
    expect(h.stdout).toContain(`✓ bootstrap key ${ADMIN.id}  inactive: AWS rejects it, and the operator still works`);

    // Running the same command again: the key it runs with is rejected; that, and a working operator, are the proof.
    const rerun = handoffHarness({ account, files: h.files });
    expect(await rerun.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(rerun.stdout).toContain(`✓ bootstrap key ${ADMIN.id}  AWS rejects it (inactive or deleted)`);
    expect(rerun.stdout).toContain(`✓ operator check  ${OPERATOR_ARN}`);
    expect(operatorKeys(account)).toHaveLength(1);
  });

  it("a deactivation AWS refuses, or one AWS keeps accepting, is never reported as retired", async () => {
    const refused = awsAccount({ denyDeactivate: true });
    const h = handoffHarness({ account: refused });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toMatch(/✗ bootstrap key AKIABOOTSTRAPADMIN01  not deactivated: AccessDenied/);

    const lagging = awsAccount({ deactivateLag: 1000 });
    const l = handoffHarness({ account: lagging });
    expect(await l.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(l.stdout).toMatch(/✗ bootstrap key AKIABOOTSTRAPADMIN01  deactivation requested, but AWS still accepts the key/);
    expect(l.stdout).not.toMatch(/✓ bootstrap key/);
  });

  it("refuses root, temporary sessions, other partitions' and the operator's own identity before any effect", async () => {
    const cases: Array<[string, string, string | undefined, RegExp]> = [
      [`arn:aws:iam::${ACCOUNT}:root`, ADMIN.id, undefined, /the account root user/],
      [`arn:aws:sts::${ACCOUNT}:assumed-role/Admin/me`, "ASIATEMPORARY0000001", "token", /a temporary session/],
      [ADMIN_ARN, "ASIATEMPORARY0000001", "token", /a temporary session/],
      [OPERATOR_ARN, ADMIN.id, undefined, /this is the operator itself/],
      [`arn:aws-cn:iam::${ACCOUNT}:user/setup-admin`, ADMIN.id, undefined, /partition aws-cn/],
    ];
    for (const [arn, id, sessionToken, why] of cases) {
      const account = awsAccount({}, arn.includes(":user/") ? arn : ADMIN_ARN);
      // STS answers with the case's principal.
      const fetchAs = (async (input: string, init: RequestInit) =>
        input.startsWith("https://sts.")
          ? new Response(`<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn><Account>${ACCOUNT}</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`, { status: 200 })
          : account.fetch(input, init)) as unknown as typeof fetch;
      const runs: string[][] = [];
      const onboard = { interactive: false, run: async (_c: string, a: string[]) => (runs.push(a), 0), assemblyDir: "/pkg/assembly", requiredBootstrapVersion: 6, stageAssembly: () => ({ dir: "/tmp/a", cleanup: () => undefined }) } as unknown as OnboardEnv;
      const h = handoffHarness({ account, onboard });
      h.ie.aws = httpInitAws(async () => ({ accessKeyId: id, secretAccessKey: ADMIN.secret, ...(sessionToken ? { sessionToken } : {}) }), fetchAs);
      expect(await h.run({ operator: true, retireBootstrapKey: id, deploy: true, claudeTokenFile: "/tmp/token" }), arn).toBe(1);
      expect(h.stdout, arn).toMatch(new RegExp(`✗ bootstrap identity  .*${why.source}`));
      expect(runs, arn).toEqual([]);
      expect(account.log.filter((l) => /iam (Create|Attach|Update)|PutSecretValue|CreateSecret/.test(l)), arn).toEqual([]);
      expect(h.written, arn).toEqual([]);
    }
  });

  it("refuses a retirement key that is not the key this command runs with, before any effect", async () => {
    const account = awsAccount();
    const h = handoffHarness({ account });
    expect(await h.run({ retireBootstrapKey: "AKIASOMEOTHERKEY0001" })).toBe(1);
    expect(h.stdout).toMatch(/✗ bootstrap identity  --retire-bootstrap-key AKIASOMEOTHERKEY0001 is not the access key this command runs with \(AKIABOOTSTRAPADMIN01\)/);
    expect(account.log.filter((l) => / iam /.test(l) && !/ListAccessKeys|GetUser/.test(l))).toEqual([]);
    expect(h.written).toEqual([]);
  });

  it("never replaces or reuses a profile that is not the operator's, and keeps every other byte of the AWS files", async () => {
    const theirs = `[${OPERATOR}]\naws_access_key_id = AKIASOMEONEELSES0001\naws_secret_access_key = theirs\n`;
    const account = awsAccount();
    const h = handoffHarness({ account, files: { [CREDS]: theirs } });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.files[CREDS]).toBe(theirs);
    expect(h.stdout).toMatch(/✗ AWS profile pylot-devboxes-operator  .*AKIASOMEONEELSES0001, which is not an access key of IAM user pylot-devboxes-operator/);
    expect(operatorKeys(account)).toEqual([]);

    const cfg = `[profile ${OPERATOR}]\nrole_arn = arn:aws:iam::1:role/x\nsource_profile = default\n`;
    const c = handoffHarness({ account: awsAccount(), files: { [CONFIG]: cfg } });
    expect(await c.run({ operator: true })).toBe(1);
    expect(c.stdout).toMatch(/✗ AWS profile pylot-devboxes-operator  .*is also defined in \/private\/aws\/config with role_arn, source_profile/);
    expect(c.files[CREDS]).toBeUndefined();
    expect(c.files[CONFIG]).toBe(cfg);
  });

  it("an IAM user of that name that init did not create is not taken over, whichever order IAM lists each tag's Key and Value in", async () => {
    const untagged: Record<string, string>[] = [
      {},
      { "pylot-devboxes:managed": "true" },
      { "pylot-devboxes:managed": "true", "pylot-devboxes:namespace": "other" },
      { "pylot-devboxes:managed": "false", "pylot-devboxes:namespace": "pylot-devboxes" },
      { "pylot-devboxes:managed": "true&amp;", "pylot-devboxes:namespace": "pylot-devboxes" },
    ];
    for (const tagKeyFirst of [false, true]) {
      for (const tags of untagged) {
        const account = awsAccount({ tagKeyFirst });
        account.users.set(OPERATOR, { arn: OPERATOR_ARN, tags, policies: new Set(), admin: false });
        const h = handoffHarness({ account });
        expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id }), JSON.stringify(tags)).toBe(1);
        expect(h.stdout).toMatch(/✗ operator user pylot-devboxes-operator  exists without the pylot-devboxes:managed and pylot-devboxes:namespace tags/);
        expect(account.users.get(OPERATOR)!.policies.size).toBe(0);
        expect(account.log.filter((l) => /iam (Create|Attach|Update)/.test(l))).toEqual([]);
        expect(adminKey(account).status).toBe("Active");
      }
    }
  });

  it("a rerun under a fresh administrator key reuses the operator init created, whichever order IAM lists each tag's Key and Value in", async () => {
    for (const tagKeyFirst of [false, true]) {
      const first = awsAccount({ tagKeyFirst });
      const h = handoffHarness({ account: first });
      expect(await h.run({ operator: true })).toBe(0);
      const op = operatorKeys(first)[0]!;

      // Another temporary administrator; the operator user, its key and its profile are already there.
      const fresh = awsAccount({ tagKeyFirst });
      fresh.users.set(OPERATOR, first.users.get(OPERATOR)!);
      fresh.keys.push(op);
      const again = handoffHarness({ account: fresh, files: h.files });
      expect(await again.run({ operator: true, retireBootstrapKey: ADMIN.id }), `tagKeyFirst=${tagKeyFirst}`).toBe(0);
      expect(again.stdout).not.toMatch(/exists without/);
      expect(again.stdout).toContain(`✓ AWS profile ${OPERATOR}  reused`);
      expect(fresh.log.filter((l) => /iam (CreateUser|CreateAccessKey)/.test(l))).toEqual([]);
      expect(operatorKeys(fresh)).toEqual([op]);
      expect(adminKey(fresh).status).toBe("Inactive");
    }
  });

  it("a recipe sync that fails is an incomplete handoff: the bootstrap key stays active", async () => {
    const account = awsAccount();
    const h = handoffHarness({ account, env: { PYLOT_DEVBOXES_RECIPES: join(recipesDir, "missing") } });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toMatch(/✗ operator check  recipe sync: RecipesUnreadable/);
    expect(adminKey(account).status).toBe("Active");
  });

  it("a working operator with another step failing (no harness login stored yet) keeps the bootstrap key active", async () => {
    const account = awsAccount();
    account.secrets.delete("pylot-devboxes/harness/claude");
    account.secrets.delete("pylot-devboxes/harness/codex");
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toContain(`✓ operator check  ${OPERATOR_ARN}`);
    expect(h.stdout).toMatch(/✗ harness credentials/);
    expect(h.stdout).toMatch(/✗ bootstrap key AKIABOOTSTRAPADMIN01  still active: not deactivated, because an earlier step failed/);
    expect(adminKey(account).status).toBe("Active");
  });

  it("a policy that lets the operator read Secrets Manager fails the check", async () => {
    const account = awsAccount({ operatorReadsSecrets: true });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toMatch(/✗ operator check  the operator can read the metadata of pylot-devboxes\/broker\/signing-keys directly/);
    expect(adminKey(account).status).toBe("Active");
  });

  it("an operator that can GetSecretValue without DescribeSecret fails the check: value and metadata denials are proven separately", async () => {
    const account = awsAccount({ operatorGetsSecretValues: true });
    const h = handoffHarness({ account });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(h.stdout).toMatch(/✗ operator check  the operator can read the value of pylot-devboxes\/broker\/signing-keys directly/);
    expect(account.log).toContain(`${OPERATOR} secretsmanager GetSecretValue pylot-devboxes/broker/signing-keys`);
    expect(h.stdout + h.stderr).not.toContain('"current"');
    expect(adminKey(account).status).toBe("Active");
  });

  it("a direct read that answers with a server error or throttling, not a denial, fails the check without quoting the reply", async () => {
    for (const reply of [{ status: 500, code: "InternalServiceError" }, { status: 400, code: "ThrottlingException" }]) {
      const account = awsAccount({ operatorSecretReply: reply });
      const h = handoffHarness({ account });
      expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id }), reply.code).toBe(1);
      expect(h.stdout).toMatch(new RegExp(`✗ operator check  direct (metadata|value) read of pylot-devboxes/broker/signing-keys: ${reply.code} \\(expected AccessDenied\\)`));
      expect(h.stdout + h.stderr).not.toMatch(/SENTINEL/);
      expect(adminKey(account).status).toBe("Active");
    }
  });

  it("a shell still on the retired bootstrap profile (no key in the environment) gets the operator selection, not the generic hint", async () => {
    const account = awsAccount();
    adminKey(account).status = "Inactive";
    const h = handoffHarness({ account, env: { AWS_PROFILE: "pylot-bootstrap" } });
    expect(await h.run({})).toBe(1);
    expect(h.stdout).toMatch(/✗ AWS credentials  InvalidClientTokenId/);
    expect(h.stdout).toContain(`AWS rejects the key of AWS profile pylot-bootstrap, for example a retired bootstrap key. Select the operator explicitly: unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=${OPERATOR}`);
    const noProfile = handoffHarness({ account });
    expect(await noProfile.run({})).toBe(1);
    expect(noProfile.stdout).toContain(`AWS rejects the key of AWS profile default, for example a retired bootstrap key. Select the operator explicitly: unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=${OPERATOR}`);
  });

  it("a 403 that is not an explicit denial (a signature mismatch, a proxy page) proves nothing: the bootstrap key stays active (U5-7)", async () => {
    for (const reply of [
      { status: 403, code: "SignatureDoesNotMatch" },
      { status: 403, code: "", body: "<html><body>Forbidden by proxy SENTINEL</body></html>" },
      { status: 403, code: "SomethingElseSENTINEL" },
    ]) {
      const account = awsAccount({ operatorSecretReply: reply });
      const h = handoffHarness({ account });
      expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id }), reply.code).toBe(1);
      expect(h.stdout).toMatch(/✗ operator check  direct metadata read of pylot-devboxes\/broker\/signing-keys: (SignatureDoesNotMatch|HTTP403) \(expected AccessDenied\)/);
      expect(h.stdout + h.stderr).not.toMatch(/SENTINEL/);
      expect(adminKey(account).status).toBe("Active");
    }
    // Both explicit denial codes count, in either reply shape.
    for (const code of ["AccessDeniedException", "AccessDenied"]) {
      const account = awsAccount({ operatorSecretReply: { status: 400, code } });
      const h = handoffHarness({ account });
      expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id }), code).toBe(0);
    }
  });

  it("a profile another writer adds while the key is created is kept; one that claims the operator's name stops the handoff (U5-6)", async () => {
    const other = "\n[other]\naws_access_key_id = AKIAOTHERWRITER00001\naws_secret_access_key = other-secret\n";
    const start = "[default]\naws_access_key_id = AKIADEFAULTPROFILE01\naws_secret_access_key = d\n";
    let h!: ReturnType<typeof handoffHarness>;
    const account = awsAccount({ duringCreateKey: () => void (h.files[CREDS] = h.files[CREDS]! + other) });
    h = handoffHarness({ account, files: { [CREDS]: start } });
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(0);
    expect(h.files[CREDS]!.startsWith(start + other)).toBe(true);
    expect(iniSection(h.files[CREDS], "other")).toEqual({ aws_access_key_id: "AKIAOTHERWRITER00001", aws_secret_access_key: "other-secret" });
    expect(iniSection(h.files[CREDS], OPERATOR)?.aws_access_key_id).toBe(operatorKeys(account)[0]!.id);

    // The other writer takes the operator's profile name: nothing of it is replaced, the record keeps the new key id.
    const theirs = `\n[${OPERATOR}]\naws_access_key_id = AKIATHEIRS0000000001\naws_secret_access_key = theirs\n`;
    let c!: ReturnType<typeof handoffHarness>;
    const claimed = awsAccount({ duringCreateKey: () => void (c.files[CREDS] = c.files[CREDS]! + theirs) });
    c = handoffHarness({ account: claimed, files: { [CREDS]: start } });
    expect(await c.run({ operator: true, retireBootstrapKey: ADMIN.id })).toBe(1);
    expect(c.files[CREDS]).toBe(start + theirs);
    const created = operatorKeys(claimed)[0]!.id;
    expect(JSON.parse(c.files[MARKER]!).accessKeyId).toBe(created);
    expect(c.stdout).toMatch(new RegExp(`✗ AWS profile ${OPERATOR}  created key ${created}, but ${CREDS.replace(/[/]/g, "\\/")} gained a \\[${OPERATOR}\\] profile meanwhile`));
    expect(adminKey(claimed).status).toBe("Active");
    expect(c.stdout + c.stderr).not.toMatch(/SENTINEL/);
  });

  it("ordinary runs and other steps never touch IAM or disable a key", async () => {
    const account = awsAccount();
    const h = handoffHarness({ account });
    expect(await h.run({})).toBe(0);
    expect(await h.run({ region: "us-east-1", dryRun: true })).toBe(0);
    expect(account.log.filter((l) => / iam /.test(l))).toEqual([]);
    expect(adminKey(account).status).toBe("Active");
    // --dry-run with the handoff qualifies the identity and changes nothing.
    expect(await h.run({ operator: true, retireBootstrapKey: ADMIN.id, dryRun: true })).toBe(0);
    expect(account.log.filter((l) => /iam (Create|Attach|Update)/.test(l))).toEqual([]);
    expect(h.stdout).toContain("– operator handoff  --dry-run: nothing created or deactivated");
  });

  it("guided setup offers the handoff naming the exact key, and does it on yes", async () => {
    const asked: string[] = [];
    const onboard = { interactive: true, ask: async (q: string) => (asked.push(q), q.startsWith("Create the operator")) } as unknown as OnboardEnv;
    const account = awsAccount();
    const h = handoffHarness({ account, onboard });
    expect(await runInit({ region: "us-east-1" }, h.loaded, h.ie, h.out)).toBe(0);
    expect(asked).toEqual([
      `Create the operator AWS profile ${OPERATOR} (IAM user ${OPERATOR} with the stack's OperatorPolicy), check it with its own key, then deactivate this bootstrap key ${ADMIN.id} of ${ADMIN_ARN} in account ${ACCOUNT}?`,
    ]);
    expect(adminKey(account).status).toBe("Inactive");
    // Declined: nothing happens.
    const no = awsAccount();
    const d = handoffHarness({ account: no, onboard: { interactive: true, ask: async () => false } as unknown as OnboardEnv });
    expect(await runInit({ region: "us-east-1" }, d.loaded, d.ie, d.out)).toBe(0);
    expect(no.log.filter((l) => /iam (Create|Attach|Update)/.test(l))).toEqual([]);
  });

  it("init's secret writes never echo the value when the service quotes the request", async () => {
    const account = awsAccount({ echoSecretWrites: true });
    const token = "sk-ant-oat01-" + "SENTINEL".repeat(12);
    const onboard = { interactive: false, readFile: () => token, readSecret: async () => token } as unknown as OnboardEnv;
    const h = handoffHarness({ account, onboard });
    expect(await h.run({ claudeTokenFile: "/private/token", overwrite: true })).toBe(1);
    expect(h.stdout).toMatch(/✗ Claude Code login → pylot-devboxes\/harness\/claude  HTTP400: Secrets Manager refused the write \(HTTP 400\)/);
    expect(h.stdout + h.stderr).not.toMatch(SENTINEL);
  });
});

describe("errors at secret-bearing boundaries (codes that are valid identifiers)", () => {
  // Each sentinel is a valid identifier: a charset check alone would print it.
  const PAT = `ghp_SENTINEL${"A1b2".repeat(8)}`;
  const githubEnv = { readFile: () => PAT, readStdin: async () => PAT } as unknown as GithubEnv;
  const leaks = (h: { stdout: string; stderr: string }) => /SENTINEL/.test(h.stdout + h.stderr);

  it("a secret write refused with the value (or a plain alphabetic part of it) as its error code or message prints neither", async () => {
    for (const reply of [
      (v: string) => ({ code: (JSON.parse(v) as { token: string }).token, message: "x" }),
      (v: string) => ({ code: (JSON.parse(v) as { token: string }).token.replace(/[^A-Za-z]/g, ""), message: "x" }),
      (v: string) => ({ code: "ValidationException", message: (JSON.parse(v) as { token: string }).token }),
    ]) {
      const account = awsAccount({ secretWriteError: reply });
      const h = handoffHarness({ account, github: githubEnv });
      expect(await h.run({ githubTokenFile: "/private/token", verify: false })).toBe(1);
      expect(h.stdout).toMatch(/✗ GitHub token → pylot-devboxes\/github-token  (HTTP400|ValidationException): Secrets Manager refused the write \(HTTP 400\)/);
      expect(leaks(h)).toBe(false);
    }
  });

  it("an IAM error that carries the new operator secret, as code or message, prints neither; the step is still named", async () => {
    for (const [status, reply] of [
      [400, (s: string) => ({ code: s, message: "x" })],
      [400, (s: string) => ({ code: "LimitExceeded", message: `quota; secret ${s}` })],
      [403, (s: string) => ({ code: s.replace(/[^A-Za-z]/g, ""), message: s })],
    ] as const) {
      const account = awsAccount({ iamError: { action: "CreateAccessKey", status, reply } });
      const h = handoffHarness({ account });
      expect(await h.run({ operator: true })).toBe(1);
      expect(h.stdout).toMatch(/✗ AWS profile pylot-devboxes-operator  no key created: (HTTP40\d|LimitExceeded|AccessDenied): IAM CreateAccessKey failed \(HTTP 40\d\)/);
      expect(leaks(h)).toBe(false);
    }
    // Other IAM steps keep their names and AWS's known codes.
    const attach = awsAccount({ iamError: { action: "AttachUserPolicy", status: 400, reply: () => ({ code: "SENTINELcode", message: "SENTINEL message" }) } });
    const a = handoffHarness({ account: attach });
    expect(await a.run({ operator: true })).toBe(1);
    expect(a.stdout).toMatch(/✗ operator user pylot-devboxes-operator  attaching .*: HTTP400: IAM AttachUserPolicy failed \(HTTP 400\)/);
    expect(leaks(a)).toBe(false);
  });

  it("credential resolution and transport errors print fixed words, never the provider's or transport's text", async () => {
    // The provider fails on the first use: before any request.
    const failing = handoffHarness({ account: awsAccount(), credentials: async () => Promise.reject(Object.assign(new Error("credential_process printed SENTINELsecretvalue"), { name: "CredentialsProviderError" })) });
    expect(await failing.run({ operator: true })).toBe(1);
    expect(failing.stdout).toMatch(/✗ AWS credentials  CredentialsError: the AWS credentials could not be loaded \(CredentialsProviderError\)/);
    expect(leaks(failing)).toBe(false);

    // The provider works for the identity request, then fails when the bootstrap key is captured.
    let n = 0;
    const later = handoffHarness({ account: awsAccount(), credentials: async () => (n++ === 0 ? { accessKeyId: ADMIN.id, secretAccessKey: ADMIN.secret } : Promise.reject(new Error("SENTINELsecretvalue"))) });
    expect(await later.run({ operator: true })).toBe(1);
    expect(later.stdout).toMatch(/✗ bootstrap identity  CredentialsError: the AWS credentials could not be loaded/);
    expect(leaks(later)).toBe(false);

    // A transport error's code and message are shown only when they are a known transport code.
    for (const err of [Object.assign(new TypeError("fetch failed"), { cause: { code: "SENTINELcode" } }), new TypeError("SENTINEL in the message")]) {
      const account = awsAccount();
      const h = handoffHarness({ account });
      h.ie.aws = httpInitAws(async () => ({ accessKeyId: ADMIN.id, secretAccessKey: ADMIN.secret }), (async () => Promise.reject(err)) as unknown as typeof fetch);
      expect(await h.run({ operator: true })).toBe(1);
      expect(h.stdout).toContain("✗ AWS credentials  NetworkError: the request failed in transit");
      expect(leaks(h)).toBe(false);
    }
  });

  it("awsDenialProof: only an explicit denial code proves a denial; awsError keeps its general 403 reading", () => {
    expect(awsDenialProof(400, '{"__type":"AccessDeniedException","message":"no"}')).toEqual({ denied: true, code: "AccessDenied" });
    expect(awsDenialProof(403, "<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>")).toEqual({ denied: true, code: "AccessDenied" });
    expect(awsDenialProof(403, '{"__type":"SignatureDoesNotMatch"}')).toEqual({ denied: false, code: "SignatureDoesNotMatch" });
    expect(awsDenialProof(403, "<html>Forbidden</html>")).toEqual({ denied: false, code: "HTTP403" });
    expect(awsDenialProof(403, '{"__type":"AccessDeniedSENTINEL"}')).toEqual({ denied: false, code: "HTTP403" });
    expect(awsDenialProof(403, '{"__type":"InvalidClientTokenId"}')).toEqual({ denied: false, code: "InvalidClientTokenId" });
    expect(awsError(403, "<html>Forbidden</html>").code).toBe("AccessDenied");
  });

  it("GetUser reads each tag whichever order its Key and Value come in, decoded, and only from the user's Tags", async () => {
    const creds = async () => ({ accessKeyId: ADMIN.id, secretAccessKey: ADMIN.secret });
    const tags = { "pylot-devboxes:managed": "true", "pylot-devboxes:namespace": "pylot-devboxes", "team <a&b>": "x > y & z" };
    for (const tagKeyFirst of [false, true]) {
      const account = awsAccount({ tagKeyFirst });
      account.users.set(OPERATOR, { arn: OPERATOR_ARN, tags, policies: new Set(), admin: false });
      expect(await httpInitAws(creds, account.fetch).iamUser(OPERATOR), `tagKeyFirst=${tagKeyFirst}`).toEqual({ ok: true, value: { arn: OPERATOR_ARN, tags } });
    }
    // Members outside the user's Tags are not its tags.
    const outside = `<GetUserResponse><GetUserResult><User><Arn>${OPERATOR_ARN}</Arn><Tags>\n</Tags></User><Other><member><Value>true</Value><Key>pylot-devboxes:managed</Key></member></Other></GetUserResult></GetUserResponse>`;
    const stray = httpInitAws(creds, (async () => new Response(outside, { status: 200 })) as unknown as typeof fetch);
    expect(await stray.iamUser(OPERATOR)).toEqual({ ok: true, value: { arn: OPERATOR_ARN, tags: {} } });
  });

  it("a rejected key keeps its own code, distinct from a denial (the retirement proof depends on it)", async () => {
    const aws = httpInitAws(async () => ({ accessKeyId: "AKIAUNKNOWNKEY000001", secretAccessKey: "x" }), awsAccount().fetch);
    expect(await aws.callerIdentity("us-east-1")).toMatchObject({ ok: false, code: "InvalidClientTokenId" });
    expect(await aws.secret("us-east-1", "pylot-devboxes/github-app", false)).toMatchObject({ ok: false, code: "UnrecognizedClientException" });
    const denied = httpInitAws(async () => ({ accessKeyId: ADMIN.id, secretAccessKey: ADMIN.secret }), (async () => new Response('{"Message":"Forbidden"}', { status: 403 })) as unknown as typeof fetch);
    expect(await denied.callerIdentity("us-east-1")).toMatchObject({ ok: false, code: "AccessDenied" });
  });
});

describe("AWS profile files", () => {
  it("reads sections as the SDK does and appends without touching other bytes", () => {
    const text = "[default]\nregion = x ; note\n[profile a]\ns3 =\n  max_concurrent_requests = 2\nkey = v\n# c\n[a]\naws_access_key_id = A\n";
    expect(iniSection(text, "profile a")).toEqual({ "s3.max_concurrent_requests": "2", key: "v" });
    expect(iniSection(text, "a")).toEqual({ aws_access_key_id: "A" });
    expect(iniSection(text, "b")).toBeUndefined();
    const next = appendCredentialsProfile("[x]\nk = v", "op", { accessKeyId: "AKIA1", secretAccessKey: "s" });
    expect(next).toBe("[x]\nk = v\n\n[op]\naws_access_key_id = AKIA1\naws_secret_access_key = s\n");
    expect(awsProfilePaths({}, "/h")).toEqual({ credentials: "/h/.aws/credentials", config: "/h/.aws/config" });
    expect(awsProfilePaths({ AWS_SHARED_CREDENTIALS_FILE: "~/c", AWS_CONFIG_FILE: "/etc/c" }, "/h")).toEqual({ credentials: "/h/c", config: "/etc/c" });
  });

  it("reserves a record file exclusively, mode 0600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pylot-reserve-"));
    try {
      const env = await nodeInitEnv();
      const p = join(dir, "cfg", "pending-key.x.json");
      expect(env.reserveFile(p, "a")).toBe(true);
      expect(statSync(p).mode & 0o777).toBe(0o600);
      expect(env.reserveFile(p, "b")).toBe(false);
      expect(env.readFile(p)).toBe("a");
      env.removeFile(p);
      env.removeFile(p);
      expect(env.readFile(p)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes private files with mode 0600, an existing readable file included", () => {
    const dir = mkdtempSync(join(tmpdir(), "pylot-private-"));
    try {
      const p = join(dir, "aws", "credentials");
      writePrivateFile(p, "a");
      expect(statSync(p).mode & 0o777).toBe(0o600);
      writeFileSync(p, "old", { mode: 0o644 });
      writePrivateFile(p, "new");
      expect(statSync(p).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
