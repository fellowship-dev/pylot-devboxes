import { handleInference, inferenceReceipt } from "./inference.mjs";
import { DurableObject } from "cloudflare:workers";
import { recipeBindings, recipeInstance, recipeLease, workerConfig } from "./recipes.mjs";
import { SkillLedger, SKILL_BODY_LIMIT, skillRecords, validSkillPage, skillCaptureEnabled } from "./skills.mjs";
import { boundedText, SNAPSHOT_LIMIT, turnSnapshot, uuidPattern as UUID, endReasons, UsageLedger, normalizeTurn, validAccount, validTurnId, validWindow } from "./usage.mjs";

import { BoxLedger } from "./boxes.mjs";
import { inputs, operation, reserved, resolveBuild, tick } from "./bakes.mjs";
import { guestCommand } from "./guest.mjs";
import { operatorTokens } from "./operators.mjs";
import { github, mintRepoToken } from "./github-app.mjs";

function ponyBoot(recipe) {
  return [
  "set -eu",
  "mkdir -p /tmp/pony /etc/ssl/certs",
  "node -e \"require('node:fs').writeFileSync('/etc/ssl/certs/ca-certificates.crt', require('node:tls').rootCertificates.join('\\n') + '\\n')\"",
  "cd /tmp/pony",
  "node -e \"const fs=require('node:fs'); fetch('https://codeload.github.com/" + recipe.repo + "/tar.gz/" + recipe.ref + "').then(async r=>{if(!r.ok) throw Error('Source HTTP '+r.status); fs.writeFileSync('source.tgz', Buffer.from(await r.arrayBuffer()));})\"",
  "tar xzf source.tgz --strip-components=1",
  "npm install --no-save --no-audit --no-fund wrangler@4.172.1",
  "exec sh docker/start.sh",
].join("\n");
}
// The release this Worker ships in. recipes.test.mjs compares it with packages/cli/package.json.
const RELEASE_VERSION = "2.26.0";
const PYLOT_VERSION = "2.8.0";
const CLAUDE_VERSION = "2.1.296";
const RUNTIME_CHECK = { port: 8080, check: "/v1/status", source: "pylot-cli@" + PYLOT_VERSION };
async function stagePrivateRuntime() {
  const { brokerUrl, sessionToken } = JSON.parse(process.env.DEVBOX_BOOT_PAYLOAD);
  const response = await fetch(brokerUrl + "/v1/runtime-package", {
    method: "POST", headers: { authorization: "Bearer " + sessionToken },
    redirect: "error", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error("Runtime package unavailable");
  const bytes = Buffer.from(await response.arrayBuffer());
  if (require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== process.env.PYLOT_RUNTIME_SHA256) {
    throw new Error("Runtime package checksum mismatch");
  }
  require("node:fs").writeFileSync("/opt/pylot/runtime.tgz", bytes, {flag:"wx", mode:0o600});
}

// The part of the boot script that was running when it exited. Once the
// runtime has started, it reports its own failing stage instead.
const BOOT_STAGES = ["system-packages", "root-setup", "runtime-install"];
const reportBootExit = "node -e \"const p=JSON.parse(process.env.DEVBOX_BOOT_PAYLOAD); " +
  "fetch(p.brokerUrl+'/v1/boot-exit',{method:'POST',headers:{authorization:'Bearer '+p.sessionToken}," +
  "body:JSON.stringify({stage:process.argv[1]}),redirect:'error',signal:AbortSignal.timeout(5000)}).catch(()=>{})\" \"$boot_stage\" || true";

export function runtimeBoot(digest, rootSetup, profile, browser) {
  if (digest !== undefined && !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid runtime digest");
  if (rootSetup !== undefined && typeof rootSetup !== "string") throw new Error("Invalid root setup");
  const agent = { codex: "@openai/codex@0.162.1", fixture: undefined }; // A fixture box takes no prompts.
  const agentPackage = Object.hasOwn(agent, profile) ? agent[profile] : "@anthropic-ai/claude-code@" + CLAUDE_VERSION;
  return [
  "set -eu",
  "boot_stage=system-packages",
  "report_boot_exit() { " + reportBootExit + "; }",
  "trap report_boot_exit EXIT",
  "command -v useradd >/dev/null",
  "id devbox >/dev/null 2>&1 || useradd --create-home devbox",
  "mkdir -p /opt/pylot/node_modules/.bin",
  // The agent's CLI is the largest download, so it starts before the system
  // packages. Every download has a limit: one that hangs would hold the box
  // until its lease ends.
  ...(agentPackage ? ["timeout 300 npm install --prefix /opt/pylot --no-audit --no-fund " + agentPackage + " & agent_install=$!"] : [
    // The runtime refuses to boot unless its harness's CLI is on PATH.
    "printf '%s\\n' '#!/bin/sh' 'echo \"This recipe has no model login, so no agent CLI is installed.\" >&2; exit 1' > /opt/pylot/node_modules/.bin/claude",
    "chmod 755 /opt/pylot/node_modules/.bin/claude",
  ]),
  // Two lines: "set -e" does not see a failure on the left of "&&".
  "timeout 300 apt-get update -qq",
  "timeout 300 apt-get install -y -qq --no-install-recommends git ca-certificates tini",
  ...(browser === "chromium" ? [
    "timeout 300 apt-get install -y -qq --no-install-recommends chromium fontconfig fonts-liberation fonts-noto-core fonts-noto-cjk",
  ] : []),
  ...(agentPackage ? ["boot_stage=runtime-install", "wait \"$agent_install\""] : []),
  // Operator-declared system packages and tools, run as root before the
  // runtime starts. It is trusted operator code: the container environment
  // holds this devbox's broker session, so pin every installer it fetches.
  ...(rootSetup ? ["boot_stage=root-setup", "(\n" + rootSetup + "\n)"] : []),
  "boot_stage=runtime-install",
  // The package carries everything the guest runtime imports. Its other
  // dependencies serve the operator's commands and are not installed here.
  ...(digest ? ["node -e '(" + stagePrivateRuntime.toString() + ")()'"] : [
    "cd /opt/pylot",
    "package=$(timeout 300 npm pack --silent pylot-cli@" + PYLOT_VERSION + ")",
    "mv \"$package\" runtime.tgz",
  ]),
  "mkdir -p /opt/pylot/node_modules/pylot-cli",
  "tar xzf /opt/pylot/runtime.tgz --no-same-owner --strip-components=1 -C /opt/pylot/node_modules/pylot-cli",
  // The devbox user runs the git credential helper from here. npm made every
  // file readable; tar keeps the modes the archive was packed with.
  "chmod -R a+rX /opt/pylot/node_modules/pylot-cli",
  "cd /opt/pylot/node_modules/pylot-cli/node_modules/@pylot-devboxes/runtime/dist",
  "node -e \"const fs=require('node:fs'); const pkg=JSON.parse(fs.readFileSync('../../../../package.json')); fs.writeFileSync('build-info.json',JSON.stringify({version:pkg.version}));\"",
  // The first process of a box inherits every process whose parent has ended.
  // Node would leave them as zombies when they end too.
  "exec tini -- node main.js",
].join("\n");

}

const CONTROL = "/__devbox/";
const BROKER = "/__broker/";
const TOKEN_BINDING = "CLAUDE_DEVBOX_OAUTH";
const FIXTURE_TOKEN = "cloudflare-control-path-fixture";
const TURN = /^\/v1\/turns\/[a-z0-9_-]+(?:\/(?:events|abort))?$/i;
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (octet) => octet.toString(16).padStart(2, "0")).join("");
const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const missing = () => new Response(null, { status: 404 });
function claudeCredential(env) {
  // Terminal selection can insert display line wraps when copying a setup token.
  const value = env[TOKEN_BINDING]?.replace(/\s+/g, "");
  return /^sk-ant-oat[0-9]+-[A-Za-z0-9_-]+$/.test(value ?? "") ? value : undefined;
}

function secretValue(env, binding) {
  const value = env[binding];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Declared recipe secrets that are missing from the Worker, by binding name only. */
export function missingBindings(env, recipe) {
  return recipeBindings(recipe).filter(binding => !secretValue(env, binding));
}

function recipeEnv(env, recipe) {
  return Object.fromEntries(Object.entries(recipe.secrets ?? {})
    .map(([name, binding]) => [name, secretValue(env, binding)])
    .filter(([, value]) => value !== undefined));
}

// GitHub credentials serve only the recipe's own repository.
const ownRepository = (recipe, body) => recipe.githubApp === true && typeof body?.repo === "string" &&
  body.repo.toLowerCase() === recipe.repo.toLowerCase();
// Reuse a minted installation token until five minutes before it expires.
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

// Same validation and behavior as the AWS broker's POST /v1/github/pulls
// (packages/broker/src/handler.ts and github-app.ts openPullRequest), which
// runs on Node with an App token; the Worker cannot load that module.
const BRANCH = /^(?!refs\/)(?![-/])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!.*\.lock$)(?!.*@\{)[A-Za-z0-9._/@+-]{1,200}$/;
const MAX_TITLE = 256;
const MAX_BODY = 65536;
const pullError = (code, message, status) => json({ error: { code, message } }, status);

export async function openPull(recipe, body, token) {
  if (typeof body.head !== "string" || !BRANCH.test(body.head)) return pullError("bad_request", "head must be a branch name (no refs/, no ..)", 400);
  if (body.base !== undefined && (typeof body.base !== "string" || !BRANCH.test(body.base))) return pullError("bad_request", "base must be a branch name (no refs/, no ..)", 400);
  if (typeof body.title !== "string" || !body.title.trim() || body.title.length > MAX_TITLE) return pullError("bad_request", "title is required (at most " + MAX_TITLE + " characters)", 400);
  if (body.body !== undefined && (typeof body.body !== "string" || body.body.length > MAX_BODY)) return pullError("bad_request", "body must be a string (at most " + MAX_BODY + " characters)", 400);
  if (body.draft !== undefined && typeof body.draft !== "boolean") return pullError("bad_request", "draft must be a boolean", 400);
  const repoCall = (method, path, payload) => github(token, method, "/repos/" + recipe.repo + path, payload);
  let base = body.base;
  if (!base) {
    const repo = await repoCall("GET", "");
    base = repo.ok ? (await repo.json()).default_branch : undefined;
    if (typeof base !== "string") return pullError("upstream", "default branch lookup failed (HTTP " + repo.status + ")", 502);
  }
  const created = await repoCall("POST", "/pulls", { title: body.title, head: body.head, base,
    ...(body.body !== undefined ? { body: body.body } : {}), ...(body.draft ? { draft: true } : {}) });
  if (created.ok) {
    const pr = await created.json();
    return json({ number: pr.number, url: pr.html_url });
  }
  if (created.status === 422) {
    const owner = recipe.repo.split("/")[0];
    const open = await repoCall("GET", "/pulls?" + new URLSearchParams({ head: owner + ":" + body.head, state: "open" }));
    const [pr] = open.ok ? await open.json() : [];
    if (pr) return json({ number: pr.number, url: pr.html_url, existing: true });
  }
  return pullError("upstream", "GitHub refused the pull request (HTTP " + created.status + ")", 502);
}

function inventory(env) {
  return env.REGISTRY.getByName("inventory");
}

function recipeView(recipe) {
  return { kind: recipe.kind, port: recipe.kind === "pony" ? 8787 : 8080, profile: recipe.profile,
    ...(recipe.previewPort ? { previewPort: recipe.previewPort } : {}),
    ...(recipe.browser ? { browser: recipe.browser } : {}) };
}

const agentProfile = profile => profile === "claude" || profile === "codex";

// An operator-owned service has exclusive custody of the refresh chain. No
// static seed, presign credentials or user-selected storage path in a recipe.
function codexScope(env, record, recipe) {
  return { account: env.PYLOT_USAGE_ACCOUNT, devboxId: record.id, recipe: record.recipe,
    repo: recipe.repo, ref: recipe.ref, expiresAt: record.expiresAt };
}

async function codexBroker(env, { record, recipe }, request, pathname) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || !validAccount(env.PYLOT_USAGE_ACCOUNT)) return missing();
  const scope = codexScope(env, record, recipe);
  const base = BROKER + record.id + "/v1/";
  try {
    if (pathname === base + "credentials/harness" && !Object.keys(body).length) {
      const seed = await env.CODEX_CUSTODY.takeSeed(scope);
      if (seed?.devboxId === record.id && validAccount(seed.codexAuthStreamId) &&
          typeof seed.codexAuthJson === "string" && seed.codexAuthJson.length) {
        return json({ codexAuthStreamId: seed.codexAuthStreamId, codexAuthJson: seed.codexAuthJson });
      }
    } else if (pathname === base + "persist" && body.op === "put" && body.object === "auth" && Object.keys(body).length === 2) {
      const grant = await env.CODEX_CUSTODY.signAuthPut(scope);
      const url = new URL(grant.url);
      if (grant.devboxId === record.id && url.protocol === "https:" && !url.username && !url.password &&
          Date.parse(grant.expiresAt) > Date.now() && Date.parse(grant.expiresAt) <= Date.parse(record.expiresAt)) {
        return json({ url: grant.url, expiresAt: grant.expiresAt });
      }
    } else return missing();
  } catch { /* Custody errors can contain private material. */ }
  return json({ error: "Dedicated Codex custody unavailable" }, 503);
}

function allowedRuntimeRoute(profile, method, path, preview) {
  if (preview) return method === "GET" && path === RUNTIME_CHECK.check;
  if (method === "GET") return path === RUNTIME_CHECK.check || path === "/v1/turns" || TURN.test(path);
  if (method !== "POST") return false;
  if (path === "/v1/exec" || (TURN.test(path) && path.endsWith("/abort"))) return true;
  return agentProfile(profile) && path === "/v1/prompt";
}

function bootPayload(record, recipe, access, origin, captureSkills) {
  return JSON.stringify({
    devboxId: record.id, recipe: record.recipe, harness: recipe.profile === "codex" ? "codex" : "claude", harnessAccess: recipe.inference ? "proxy" : "direct",
    ...(recipe.inference ? { model: recipe.inference.model, env: { PYLOT_INFERENCE_MODEL: recipe.inference.model } } : {}),
    github: "helper", repos: [{ repo: recipe.repo, ref: recipe.ref, clone: { depth: 1 } }],
    brokerUrl: origin + BROKER + record.id, sessionToken: access.broker, llmToken: access.llm ?? token(),
    setupHook: "", startHook: "", readyRun: "git rev-parse --verify HEAD", services: [],
    ...(recipe.bake ? {
      startRun: "bash /opt/fixture/hook.sh start && bash /opt/fixture/hook.sh walk",
      readyRun: "test $(cat /opt/revision) = " + record.revision + " && bash /opt/fixture/hook.sh ready",
    } : {}),
    capture: captureSkills
      ? { v: 1, metadata: true, context: false, namespace: "pylot-cloudflare", region: "cloudflare" }
      : { metadata: false, context: false },
    ...(captureSkills ? { skillTelemetry: true } : {}),
  });
}

export class DevboxRegistry extends DurableObject {
  // Call this before a storage transaction, not inside one: if that one rolled
  // back, it would take the tables with it and leave this ledger behind.
  boxes() {
    const { storage } = this.ctx;
    return this.boxLedger ??= storage.transactionSync(() =>
      new BoxLedger(storage.sql, () => storage.kv.get("boxes") ?? []));
  }

  skills(action, value) {
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const ledger = this.skillLedger ??= new SkillLedger(this.ctx.storage.sql, this.env.PYLOT_SKILL_TELEMETRY_SINCE);
      return action === "report" ? ledger.report(value, now) : ledger.page(value, now);
    });
  }

  usage(action, ...args) {
    const account = this.env.PYLOT_USAGE_ACCOUNT;
    const now = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      if (!validAccount(account)) {
        // An unconfigured preview can operate only until its first activation.
        if (account === undefined && !args[2] && (action === "begin" || action === "stop") && !UsageLedger.source(sql)) return false;
        throw new Error("Missing usage account");
      }
      const ledger = this.ledger ??= new UsageLedger(sql, account, now);
      if (ledger.account !== account) throw new Error("Usage account changed for this deployment");
      if (action === "begin") {
        if (args[2]) {
          const refusal = ledger.refusal(args[0].id, args[2]);
          if (refusal) return { refusal };
        }
        ledger.begin(args[0], args[1], now);
        return true;
      }
      if (action === "rejected") return ledger.rejected(args[0]);
      if (action === "accepted") return ledger.accepted(args[0], args[1]);
      if (action === "report") return ledger.report(args[0]);
      if (action === "stop") return ledger.stop(args[0], now, args[1]);
      if (action === "read") return ledger.read(args[0], now);
      throw new Error("Unknown usage operation");
    });
  }

  async bake(action, payload) {
    const options = workerConfig(this.env);
    const input = await inputs(this.env, options, payload.recipe);
    if (!input) return { error: "Recipe requires an isolated bake configuration" };
    return operation(this.ctx.storage, this.boxes(), action, payload, input, options);
  }

  async alarm() { await tick(this.ctx.storage, this.env, workerConfig(this.env)); }

  async claim(id, recipe, limit, leaseSeconds, requested, caller) {
    const options = workerConfig(this.env);
    const input = await inputs(this.env, options, recipe);
    if (options.recipes[recipe]?.bake && !input) return { conflict: "Incomplete bake configuration" };
    const boxes = this.boxes();
    return this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const previous = boxes.find(id);
      if (previous && previous.recipe !== recipe) return { conflict: "ID belongs to another recipe" };
      const { binding, conflict } = await resolveBuild(txn, input, requested, previous, now);
      if (conflict) return { conflict };
      const handle = binding && await txn.get("snapshot:" + binding.buildId);
      if (previous) return { row: previous, handle };
      if (boxes.live(now).length + reserved(await txn.get("bakes") ?? []) >= limit) {
        return { conflict: "The configured concurrent devbox limit has been reached" };
      }
      const row = { id, recipe, ...caller, ...binding, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + leaseSeconds * 1000).toISOString() };
      boxes.save(row);
      boxes.prune(now);
      return { row, handle };
    });
  }

  async observed(id, state) {
    const row = this.boxes().find(id);
    if (!row || row.stoppedAt || row.readyAt || row.failedAt) return;
    row[state === "ready" ? "readyAt" : "failedAt"] = new Date().toISOString();
    this.boxes().save(row);
  }

  // The first stop sets the time and the reason. Later stops change neither.
  // `failure` is the boot stage of a container that exited before it was ready.
  async stop(id, reason, failure, snapshot) {
    const row = this.boxes().find(id);
    if (!row || row.stoppedAt) return;
    row.stoppedAt = new Date().toISOString();
    if (endReasons.includes(reason)) row.endReason = reason;
    if (failure && !row.readyAt) row.failure = failure;
    const boxes = this.boxes();
    this.ctx.storage.transactionSync(() => {
      boxes.save(row);
      if (snapshot) boxes.saveTurns(id, snapshot, Date.now());
    });
  }

  async stoppedTurns(id) {
    return this.boxes().stoppedTurns(id, Date.now());
  }

  async find(id) { return this.boxes().find(id); }

  async list(options) { return this.boxes().list(options); }
}

// The registry row holds the observed times and the end reason. The record a
// box keeps from its start has none of them.
function withLifecycle(box, row = {}) {
  return { ...box, ...Object.fromEntries(["readyAt", "failedAt", "stoppedAt", "endReason", "failure"]
    .filter((key) => row[key] !== undefined).map((key) => [key, row[key]])) };
}

function withRemainingLease(box) {
  const remainingSeconds = box.stoppedAt || box.state === "terminated" ? 0
    : Math.max(0, Math.floor((Date.parse(box.expiresAt) - Date.now()) / 1000));
  return { ...box, remainingSeconds };
}

// The class name stays stable across the preview migration. Every id now
// gets its own object and its own Cloudflare Container.
export class PonyDevbox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Cloudflare scopes the inactivity timeout to the object instance.
    // The persisted alarm bounds both bake jobs and ordinary devboxes.
    if (ctx?.container?.running) {
      void ctx.blockConcurrencyWhile(async () => {
        const deadline = await ctx.storage.getAlarm();
        if (deadline > Date.now() && ctx.container.running) {
          await ctx.container.setInactivityTimeout(Math.max(1, deadline - Date.now()));
        }
      });
    }
  }

  async prepareBake(row, handle) {
    const box = this.ctx.container;
    const role = row.state;
    if (Date.now() >= row.deadline || await this.ctx.storage.get("stopped")) throw new Error("Expired build");
    if (!await this.ctx.storage.get("job")) {
      await this.ctx.storage.setAlarm(row.deadline);
      await this.ctx.storage.put("job", { buildId: row.buildId, role });
      box.start({
        ...(handle ? { containerSnapshot: handle } : { image: row.image }),
        instance: row.instance, enableInternet: role === "builder",
        entrypoint: ["/bin/bash", "-ec", guestCommand(role, row.revision)],
        env: { HOME: "/root", PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" },
      });
      await box.setInactivityTimeout(Math.max(1, row.deadline - Date.now()));
    }
    return this.probeBake(false);
  }

  async probeBake(restore) {
    const box = this.ctx.container;
    if (!box.running) throw new Error("Fixture exited");
    const response = await box.getTcpPort(8081).fetch("http://container/" + (restore ? "restore" : "ready"), {
      method: restore ? "POST" : "GET", signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    if (response?.status === 500) throw new Error("Fixture verification failed");
    return response?.status === 200;
  }

  async captureBake(buildId) {
    const job = await this.ctx.storage.get("job");
    if (job?.role !== "builder" || job.buildId !== buildId || await this.ctx.storage.get("intent")) {
      throw new Error("Invalid capture");
    }
    await this.ctx.storage.put("intent", true);
    return this.ctx.container.snapshotContainer({ name: "pylot-" + buildId });
  }

  async start(record, recipe, origin, handle) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const prior = await this.ctx.storage.get("record");
      if (await this.ctx.storage.get("stopped")) return { running: false, ...record };
      if (prior) return { running: this.ctx.container.running, ...prior.record };
      if (record.stoppedAt || Date.now() >= Date.parse(record.expiresAt)) return { running: false, ...record };
      const box = this.ctx.container;
      if (!!recipe.bake !== !!handle) return { running: false, ...record };
      const access = recipe.kind === "runtime" ? { runtime: token(), broker: token(), ...(recipe.inference ? { llm: token() } : {}) } : undefined;
      if (recipe.inference) {
        await this.ctx.storage.put("inferenceUsage", { account: this.env.PYLOT_USAGE_ACCOUNT, requests: 0, output: 0 });
      }
      await this.ctx.storage.put("record", { record, recipe, access });
      await this.ctx.storage.setAlarm(Date.parse(record.expiresAt));
      try {
        box.start({
          ...(handle ? { containerSnapshot: handle } : { image: "cloudflare/debian-trixie" }),
          instance: recipeInstance(recipe),
          entrypoint: ["/bin/sh", "-c", access ? runtimeBoot(this.env.PYLOT_RUNTIME_SHA256, recipe.rootSetup, recipe.profile, recipe.browser) : ponyBoot(recipe)],
          enableInternet: true,
          env: {
            HOME: "/root",
            PATH: "/opt/pylot/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            ...(access ? {
              ...(validAccount(this.env.PYLOT_USAGE_ACCOUNT) ? { DEVBOX_DURABLE_USAGE: "1" } : {}),
              ...(this.env.PYLOT_RUNTIME_SHA256 ? { PYLOT_RUNTIME_SHA256: this.env.PYLOT_RUNTIME_SHA256 } : {}),
              RUNTIME_API_TOKEN: access.runtime,
              DEVBOX_BOOT_PAYLOAD: bootPayload(record, recipe, access, origin,
                agentProfile(recipe.profile) && skillCaptureEnabled(this.env)),
            } : {
              PUBLIC_URL: origin,
              PONY_DATA: "/tmp/pony-data",
              INN_KEY: token(),
              OWNER_TOKEN: token(),
              INN_NAME: "Pylot Cloudflare Demo",
              INN_ABOUT: "An isolated Prancing Pony on a Pylot Cloudflare devbox.",
              OPEN_DOOR: "true",
              SOCKETS: "false",
              WRANGLER_SEND_METRICS: "false",
            }),
          },
        });
        await box.setInactivityTimeout(Math.max(1, Date.parse(record.expiresAt) - Date.now()));
      } catch {
        try {
          await inventory(this.env).observed(record.id, "failed");
        } finally {
          await this.stopInstance("start_failed");
        }
        return { running: false, ...record };
      }
      return { running: box.running, ...record };
    });
  }

  async status(row) {
    const data = await this.ctx.storage.get("record");
    if (!data) return { ...row, state: row.stoppedAt || Date.now() >= Date.parse(row.expiresAt) ? "terminated" : "booting" };
    const { recipe, access, record } = data;
    const result = { ...record, ...recipeView(recipe) };
    if (!this.ctx.container.running) {
      await this.stop("container_exited");
      return { ...result, state: "terminated" };
    }
    if (Date.now() >= Date.parse(record.expiresAt)) return { ...result, state: "terminating" };
    let state = "booting";
    let runtimePhase;
    try {
      const port = recipeView(recipe).port;
      const path = access ? RUNTIME_CHECK.check : "/api/info";
      const response = await this.ctx.container.getTcpPort(port).fetch("http://container" + path, {
        signal: AbortSignal.timeout(3000),
        headers: access ? { authorization: "Bearer " + access.runtime } : {},
      });
      if (response.ok) {
        const body = await response.json();
        if (!access && typeof body.manifest === "string") state = "ready";
        if (access && typeof body.phase === "string") {
          runtimePhase = body.phase;
          if (body.phase === "failed") {
            if (!row.readyAt && !row.failedAt) await inventory(this.env).observed(record.id, "failed");
            return { ...result, state: "failed", runtimePhase, failure: body.failure?.stage };
          }
          if (body.phase === "ready" && body.app === "verified" && body.devboxId === record.id) state = "ready";
        }
      }
    } catch {
      // The instance may still be installing its pinned dependencies.
    }
    if (state === "ready" && !row.readyAt && !row.failedAt) await inventory(this.env).observed(record.id, state);
    return { ...result, state, ...(runtimePhase ? { runtimePhase } : {}) };
  }

  async broker(request, pathname, data) {
    const { record, recipe, access } = data;
    if (recipe?.inference && pathname.startsWith(BROKER + record.id + "/v1/llm/anthropic/")) {
      return handleInference(request, data, this.env, this.ctx.storage);
    }
    if (!access || request.method !== "POST" || request.headers.get("authorization") !== "Bearer " + access.broker) return missing();
    if (pathname === BROKER + record.id + "/v1/runtime-package" && this.env.PYLOT_RUNTIME_SHA256) {
      return new Response((await import("./runtime.tgz")).default, {
        headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
      });
    }
    if (pathname === BROKER + record.id + "/v1/boot-exit") {
      const stage = (await request.json().catch(() => null))?.stage;
      if (!BOOT_STAGES.includes(stage)) return json({ error: "Invalid boot stage" }, 400);
      await this.ctx.storage.put("bootExit", stage);
      return json({ stage });
    }
    if (pathname === BROKER + record.id + "/v1/telemetry/turn" && agentProfile(recipe.profile) && validAccount(this.env.PYLOT_USAGE_ACCOUNT)) {
      const body = await request.json().catch(() => null);
      const turn = normalizeTurn(record, body, recipe.profile);
      if (!turn) return json({ error: "Invalid turn" }, 400);
      const result = await inventory(this.env).usage("report", turn);
      return json(result, result.conflict ? 409 : 200);
    }
    if (pathname === BROKER + record.id + "/v1/telemetry/skills" &&
        agentProfile(recipe.profile) && skillCaptureEnabled(this.env)) {
      if (Number(request.headers.get("content-length")) > SKILL_BODY_LIMIT) return json({ error: "Skill report too large" }, 413);
      let body;
      try {
        const text = await boundedText(request, SKILL_BODY_LIMIT);
        if (text === undefined) return json({ error: "Skill report too large" }, 413);
        body = JSON.parse(text);
      } catch {
        return json({ error: "Invalid skill report" }, 400);
      }
      const records = skillRecords(record, recipe.profile, body);
      if (!records) return json({ error: "Invalid skill report" }, 400);
      const result = await inventory(this.env).skills("report", records);
      return json(result, result.conflict ? 409 : 200);
    }
    const prefix = BROKER + record.id + "/v1/credentials/";
    if (pathname === prefix + "env") return json({ env: recipeEnv(this.env, recipe) });
    const pulls = pathname === BROKER + record.id + "/v1/github/pulls";
    if (pathname === prefix + "git" || pulls) {
      const body = await request.json().catch(() => null);
      if (!ownRepository(recipe, body)) return missing();
      let minted;
      try {
        minted = await this.repoToken(recipe);
      } catch (error) {
        return json({ error: { code: "github_app", message: error.message } }, 502);
      }
      if (pulls) return openPull(recipe, body, minted.token);
      return json({ username: "x-access-token", token: minted.token, expiresAt: minted.expiresAt, repos: [recipe.repo] });
    }
    if (recipe.profile === "codex") {
      return codexBroker(this.env, data, request, pathname);
    }
    if (recipe.inference || pathname !== prefix + "harness") return missing();
    const credential = recipe.profile === "fixture" ? FIXTURE_TOKEN : claudeCredential(this.env);
    return credential ? json({ claudeOauthToken: credential }) : missing();
  }

  async repoToken(recipe) {
    const cached = await this.ctx.storage.get("githubToken");
    if (cached && Date.parse(cached.expiresAt) - TOKEN_MARGIN_MS > Date.now()) return cached;
    const minted = await mintRepoToken(this.env, recipe.repo);
    await this.ctx.storage.put("githubToken", minted);
    return minted;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const data = await this.ctx.storage.get("record");
    if (!data || !this.ctx.container.running || Date.now() >= Date.parse(data.record.expiresAt)) return missing();
    if (url.pathname.startsWith(BROKER)) return this.broker(request, url.pathname, data);
    const { recipe, access } = data;
    const preview = request.headers.get("x-devbox-preview") === "1";
    const appPort = request.headers.get("x-devbox-app-port");
    const app = appPort !== null;
    if (app && (!access || !preview || !recipe.previewPort || appPort !== String(recipe.previewPort))) return missing();
    if (!app && access && !allowedRuntimeRoute(recipe.profile, request.method, url.pathname, preview)) return missing();
    try {
      url.protocol = "http:";
      url.host = "container";
      const headers = new Headers(request.headers);
      for (const key of ["x-devbox-access", "x-devbox-id", "x-devbox-preview", "x-devbox-app-port", "x-bake-access"]) headers.delete(key);
      headers.set("x-forwarded-proto", "https");
      if (access && !app) headers.set("authorization", "Bearer " + access.runtime);
      const isPrompt = !app && access && request.method === "POST" && url.pathname === "/v1/prompt";
      const requestId = isPrompt ? crypto.randomUUID() : null;
      let tracked = false;
      if (isPrompt) {
        try {
          tracked = await inventory(this.env).usage("begin", data.record, requestId, recipe.turnBudget);
          if (tracked?.refusal) return json({ error: tracked.refusal }, 409);
          if (recipe.turnBudget && tracked !== true) return json({ error: "Model budget unavailable" }, 503);
        } catch {
          return json({ error: "Usage registry unavailable. Check the deployment account." }, 503);
        }
      }
      const response = await this.ctx.container.getTcpPort(app ? recipe.previewPort : recipeView(recipe).port).fetch(new Request(url, {
        method: request.method, headers, body: request.body, duplex: "half", redirect: "manual",
      }));
      if (tracked) {
        // If linking the acknowledgement fails, keep the provisional gap.
        // A successful prompt must not look retryable to the caller.
        try {
          if (response.ok) {
            const receipt = await response.clone().json();
            if (receipt?.turnId) await inventory(this.env).usage("accepted", requestId, receipt.turnId);
          } else if (response.status >= 400 && response.status < 500) {
            await inventory(this.env).usage("rejected", requestId);
          }
        } catch {
          // A pending receipt with no turn ID remains visible in the export.
        }
      }
      return response;
    } catch {
      return new Response("Devbox service is starting", { status: 503 });
    }
  }

  async submit(requestId, prompt) {
    const data = await this.ctx.storage.get("record");
    if (!data?.access || !agentProfile(data.recipe.profile) || !this.ctx.container.running ||
        Date.now() >= Date.parse(data.record.expiresAt)) return missing();
    const key = "submit:" + requestId;
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prompt));
    const digest = Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
    const prior = await this.ctx.storage.transaction(async tx => {
      const existing = await tx.get(key);
      if (!existing) await tx.put(key, { digest });
      return existing;
    });
    if (prior) {
      if (prior.digest !== digest) return json({ error: "Request ID already used for a different prompt" }, 409);
      if (prior.turnId) return json({ turnId: prior.turnId });
      return json({ error: "Submission unconfirmed. Inspect turns before taking further action." }, 409);
    }
    // Reserve before contacting the runtime. Never repeat an ambiguous dispatch.
    const response = await this.fetch({
      url: "https://container/v1/prompt", method: "POST",
      headers: new Headers({ "content-type": "application/json" }), body: JSON.stringify({ prompt }),
    });
    if (!response.ok) return response;
    const { turnId } = await response.json();
    if (!validTurnId(turnId)) return json({ error: "Invalid turn receipt" }, 502);
    await this.ctx.storage.put(key, { digest, turnId });
    return json({ turnId, created: true }); // Only here: a repeated request gets the turn without it.
  }

  async inferenceReceipt(id) {
    return inferenceReceipt(this.ctx.storage, id, this.env.PYLOT_USAGE_ACCOUNT);
  }

  async revokeInference(id) {
    return this.ctx.storage.transaction(async txn => {
      const data = await txn.get("record");
      if (data?.record.id !== id || !data.recipe.inference || !data.access) return false;
      if (data.access.llm) {
        delete data.access.llm;
        await txn.put("record", data);
      }
      return true;
    });
  }

  // The first cause is kept once the container is gone, so a repeated stop
  // or a later alarm reports it too. A box stopped by an earlier Worker keeps none. A container that is
  // already gone was not ended by this call: it exited by itself, or the
  // lease ended it.
  async endCause(reason) {
    const first = await this.ctx.storage.get("endReason");
    const data = await this.ctx.storage.get("record");
    if (first || !reason || !data || await this.ctx.storage.get("stopped")) return first;
    const cause = this.ctx.container.running || reason === "start_failed" ? reason
      : Date.now() >= Date.parse(data.record.expiresAt) ? "lease_expired" : "container_exited";
    return cause;
  }

  // Only a live runtime can supply a final list. A failed read (including
  // a runtime without this route) must never prevent shutdown.
  async captureTurns(data) {
    if (!data?.access?.runtime || !this.ctx.container.running) return;
    try {
      const response = await this.ctx.container.getTcpPort(RUNTIME_CHECK.port).fetch("http://container/v1/turn-snapshot", {
        headers: { authorization: "Bearer " + data.access.runtime }, redirect: "manual", signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) return;
      const text = await boundedText(response, SNAPSHOT_LIMIT);
      if (text) return turnSnapshot(data.record.id, JSON.parse(text));
    } catch {
      return;
    }
  }

  async stopInstance(reason) {
    const cause = await this.endCause(reason);
    const data = await this.ctx.storage.get("record");
    const snapshot = cause === "operator_stop" || cause === "lease_expired" ? await this.captureTurns(data) : undefined;
    if (this.ctx.container.running) {
      await this.ctx.container.destroy("Pylot devbox stopped");
      // A late observation of an already-dead box also displays lease_expired
      // in status. Only a lease alarm that stopped a live box proves it.
      if (cause === "lease_expired") await this.ctx.storage.put("leaseStopObserved", true);
    }
    if (cause) await this.ctx.storage.put("endReason", cause);
    await this.ctx.storage.put("stopped", true);
    await this.ctx.storage.delete("githubToken");
    if (data) {
      await this.ctx.storage.put("record", { record: data.record, recipe: data.recipe });
      await inventory(this.env).stop(data.record.id, cause,
        cause === "container_exited" ? await this.ctx.storage.get("bootExit") : undefined, snapshot);
      if (agentProfile(data.recipe.profile)) {
        const observed = cause !== "lease_expired" || await this.ctx.storage.get("leaseStopObserved");
        await inventory(this.env).usage("stop", data.record.id, observed ? cause : undefined);
      }
    }
  }

  async stop(reason) {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.stopInstance(reason);
      await this.ctx.storage.deleteAlarm();
      return !this.ctx.container.running;
    });
  }

  async alarm() { await this.stop("lease_expired"); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.has("x-devbox-preview") &&
        (url.pathname.startsWith(BROKER) || url.pathname.startsWith(CONTROL))) return missing();
    if (url.pathname.startsWith(BROKER)) {
      const id = url.pathname.slice(BROKER.length).split("/")[0];
      if (!UUID.test(id) || !request.headers.get("authorization")) return missing();
      return env.PONY.getByName(id).fetch(request);
    }
    const access = request.headers.get("x-devbox-access");
    const operators = operatorTokens(env);
    if (!access || !operators.has(access)) return missing();
    const id = request.headers.get("x-devbox-id") ?? "";
    const registry = inventory(env);
    if (url.pathname.startsWith(CONTROL)) {
      if (id) return missing();
      const action = url.pathname.slice(CONTROL.length);
      if (action === "lifecycle" && request.method === "GET") {
        const recipe = url.searchParams.get("recipe");
        const options = workerConfig(env);
        const input = await inputs(env, options, recipe);
        if (!input) return missing();
        return json(await registry.bake("lifecycle", { recipe }));
      }
      if (["build", "builds", "promote", "rollback"].includes(action)) {
        if (!/^[a-f0-9]{64}$/.test(env.BAKE_ACCESS) || operators.has(env.BAKE_ACCESS) ||
            request.headers.get("x-bake-access") !== env.BAKE_ACCESS ||
            request.method !== (action === "builds" ? "GET" : "POST")) return missing();
        const body = action === "builds" ? Object.fromEntries(url.searchParams) : await request.json().catch(() => null);
        if (typeof body?.recipe !== "string" ||
            (action === "build" && body.check !== true && !UUID.test(body.requestId)) ||
            (["promote", "rollback"].includes(action) && !UUID.test(body.buildId))) return json({ error: "Invalid build request" }, 400);
        const result = await registry.bake(action, { recipe: body.recipe, buildId: body.buildId,
          requestId: body.requestId, refresh: body.refresh === true, check: body.check === true });
        return json(result, result.error ? 409 : 200);
      }
      if (action === "skills" && request.method === "GET" && skillCaptureEnabled(env)) {
        const query = Object.fromEntries(url.searchParams);
        if (!validSkillPage(query)) return json({ error: "Invalid skill export window" }, 400);
        return json(await registry.skills("read", query));
      }
      if (url.pathname === CONTROL + "usage" && request.method === "GET") {
        const query = Object.fromEntries(url.searchParams);
        if (!validWindow(query)) return json({ error: "Invalid usage window" }, 400);
        if (query.account !== env.PYLOT_USAGE_ACCOUNT) return missing();
        return json(await registry.usage("read", query));
      }
      if (url.pathname === CONTROL + "recipes" && request.method === "GET") {
        const options = workerConfig(env);
        const { recipes } = options;
        if (url.searchParams.has("secrets")) {
          const names = url.searchParams.getAll("secrets");
          if (names.length !== 1 || !Object.hasOwn(recipes, names[0])) return missing();
          const recipe = names[0];
          const bindings = Object.fromEntries(recipeBindings(recipes[recipe])
            .map(name => [name, secretValue(env, name) !== undefined]));
          return json({ recipe, bindings });
        }
        return json({ version: RELEASE_VERSION, recipes: Object.fromEntries(Object.entries(recipes)
          .map(([name, spec]) => [name, { ...recipeView(spec), leaseSeconds: recipeLease(options, name) }])) });
      }
      if (url.pathname === CONTROL + "status" && request.method === "GET") {
        const wanted = url.searchParams.get("id");
        const observe = async (row) => {
          const box = await env.PONY.getByName(row.id).status(row);
          // The observation may have just recorded a time or the end.
          return withRemainingLease(withLifecycle(box, row.stoppedAt ? row : await registry.find(row.id)));
        };
        if (wanted) {
          const row = await registry.find(wanted);
          return row ? json({ devbox: await observe(row) }) : missing();
        }
        const included = await registry.list({ open: url.searchParams.get("all") !== "1" });
        return json({ devboxes: await Promise.all(included.map((row) => row.stoppedAt
          ? withRemainingLease({ ...row, state: "terminated" })
          : observe(row))) });
      }
      if (request.method !== "POST") return missing();
      const payload = await request.json().catch(() => null);
      if (typeof payload?.id !== "string" || !UUID.test(payload.id)) return json({ error: "invalid devbox ID" }, 400);
      if (url.pathname === CONTROL + "stopped-turns") {
        const snapshot = await registry.stoppedTurns(payload.id);
        return snapshot ? json(snapshot) : missing();
      }
      const stub = env.PONY.getByName(payload.id);
      // A dedicated route makes keyed submissions fail closed on older Workers.
      if (url.pathname === CONTROL + "submit") {
        if (typeof payload.requestId !== "string" || !UUID.test(payload.requestId) ||
            typeof payload.prompt !== "string" || !payload.prompt.trim()) {
          return json({ error: "Expected a UUID v4 request ID and prompt" }, 400);
        }
        return stub.submit(payload.requestId, payload.prompt);
      }
      if (url.pathname === CONTROL + "inference-receipt") {
        const receipt = await stub.inferenceReceipt(payload.id);
        return receipt ? json(receipt) : missing();
      }
      if (url.pathname === CONTROL + "revoke-inference") {
        return await stub.revokeInference(payload.id) ? json({ id: payload.id, revoked: true }) : missing();
      }
      if (url.pathname === CONTROL + "down") {
        if (!await registry.find(payload.id)) return missing();
        const stopped = await stub.stop("operator_stop");
        if (stopped) await registry.stop(payload.id, "operator_stop");
        return json({ id: payload.id, running: !stopped });
      }
      if (url.pathname !== CONTROL + "up") return missing();
      const options = workerConfig(env);
      if (!Object.hasOwn(options.recipes, payload.recipe)) return json({ error: "unknown recipe" }, 400);
      if (payload.label !== undefined && !validAccount(payload.label)) return json({ error: "Invalid label" }, 400);
      const recipe = options.recipes[payload.recipe];
      if (recipe.turnBudget && !validAccount(env.PYLOT_USAGE_ACCOUNT)) {
        return json({ error: "Model budgets require durable usage" }, 412);
      }
      if (recipe.inference && (!validAccount(env.PYLOT_USAGE_ACCOUNT) || !/^[a-f0-9]{64}$/.test(env.PYLOT_RUNTIME_SHA256 ?? ""))) {
        return json({ error: "Scoped inference requires durable usage and a pinned proxy-capable runtime" }, 412);
      }
      if (recipe.profile === "claude" && !recipe.inference && !claudeCredential(env)) {
        return json({ error: "CLAUDE_DEVBOX_OAUTH is required" }, 412);
      }
      if (recipe.profile === "codex") {
        if (!validAccount(env.PYLOT_USAGE_ACCOUNT) || !/^[a-f0-9]{64}$/.test(env.PYLOT_RUNTIME_SHA256 ?? "")) {
          return json({ error: "Codex requires durable usage and a pinned native-auth runtime" }, 412);
        }
        let ready = false;
        try {
          ready = await env.CODEX_CUSTODY.ready(codexScope(env, { id: payload.id, recipe: payload.recipe }, recipe));
        } catch { /* No provisioning details on the operator wire. */ }
        if (ready !== true) return json({ error: "Dedicated Codex custody unavailable" }, 412);
      }
      const absent = missingBindings(env, recipe);
      if (absent.length) return json({ error: "Missing recipe secrets: " + absent.join(", ") }, 412);
      if (payload.buildId !== undefined && !UUID.test(payload.buildId)) return json({ error: "Invalid build ID" }, 400);
      const { row, conflict, handle } = await registry.claim(payload.id, payload.recipe, options.maxConcurrent,
        recipeLease(options, payload.recipe), payload.buildId,
        { operator: operators.get(access), ...(payload.label === undefined ? {} : { label: payload.label }) });
      if (conflict) return json({ error: conflict }, 409);
      const result = await stub.start(row, recipe, url.origin, handle);
      return json(result, result.running ? 202 : 409);
    }
    if (!UUID.test(id)) return missing();
    return env.PONY.getByName(id).fetch(request);
  },
};
