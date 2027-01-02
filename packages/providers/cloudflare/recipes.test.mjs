import assert from "node:assert/strict";
import test from "node:test";
import { defaultConfig, parseConfig, recipeBindings, recipeInstance, recipeLease, workerConfig } from "./recipes.mjs";
import { operatorAccess } from "./operators.mjs";

test("all Claude recipes share one profile; demo and fixture retain their own boundaries", () => {
  const extra = { ...defaultConfig.recipes["claude-pony"] };
  const config = parseConfig({ ...defaultConfig, recipes: { ...defaultConfig.recipes, extra } });
  assert.equal(config.recipes.pony.profile, "none");
  assert.equal(config.recipes["runtime-probe"].profile, "fixture");
  assert.equal(config.recipes.extra.profile, config.recipes["claude-pony"].profile);
});

test("a recipe cannot select raw Worker bindings or provide executable source coordinates", () => {
  const valid = defaultConfig.recipes["claude-pony"];
  for (const overrides of [{ profile: "DEVBOX_ACCESS" }, { repo: "org/repo;uname" }, { ref: "main" }, { kind: "pony" }]) {
    assert.throws(() => parseConfig({ recipes: { test: { ...valid, ...overrides } } }), /Invalid Cloudflare recipe/);
  }
  assert.throws(() => parseConfig({ ...defaultConfig, maxConcurrent: 1000 }), /limits/);
});

test("a longer build lease changes only the selected recipe and stays bounded", () => {
  const build = { ...defaultConfig.recipes["runtime-probe"], leaseSeconds: 2100 };
  const config = parseConfig({ ...defaultConfig, recipes: { ...defaultConfig.recipes, build } });
  assert.equal(recipeLease(config, "build"), 2100);
  assert.equal(recipeLease(config, "runtime-probe"), 720);
  for (const leaseSeconds of [null, 119, 3601, 720.5]) {
    assert.throws(() => parseConfig({ recipes: { build: { ...build, leaseSeconds } } }), /Invalid Cloudflare recipe/);
  }
});

test("build memory applies to the selected recipe only", () => {
  const build = { ...defaultConfig.recipes["runtime-probe"], instanceType: "standard-4" };
  const config = parseConfig({ ...defaultConfig, recipes: { ...defaultConfig.recipes, build } });
  assert.equal(recipeInstance(config.recipes.build), "standard-4");
  assert.equal(recipeInstance(config.recipes["runtime-probe"]), "standard-1");
  assert.throws(() => parseConfig({ recipes: { build: { ...build, instanceType: "custom" } } }), /Invalid Cloudflare recipe/);
});

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { usageExport, exportTurn } from "../../core/dist/usage-export.js";
import { database, registryStorage } from "./test-worker.mjs";
import { ABORT_PHASES, TURN_ABORT_REASONS } from "../../core/dist/telemetry.js";
import { UsageLedger, abortPhases, abortReasons, normalizeTurn, validWindow } from "./usage.mjs";

const since = "2026-12-01T00:00:00.000Z";
const until = "2026-12-02T00:00:00.000Z";
const record = { id: "12345678-1234-4321-8123-123456789abc", recipe: "claude-pony", expiresAt: until };
const raw = { devboxId: record.id, recipe: record.recipe, harness: "claude", turnId: "T1",
  startedAt: since, finishedAt: since, durationMs: 0, status: "done", outputTokens: 0 };

test("Cloudflare scope and wire fields match core, no untrusted identity or content", () => {
  assert.equal(validWindow({ account: "a", since, until }), true);
  assert.equal(validWindow({ account: "a", since: until, until }), false);
  assert.deepEqual(normalizeTurn(record, raw), exportTurn(raw));
  const failed = { ...raw, status: "failed", costUsd: 0, errorClass: "timeout" };
  assert.deepEqual(normalizeTurn(record, failed), exportTurn(failed));
  assert.deepEqual([abortReasons, abortPhases], [TURN_ABORT_REASONS, ABORT_PHASES]);
  const aborted = { ...raw, status: "aborted", errorClass: "aborted" }; // From a runtime older than the two fields.
  for (const turn of [aborted, { ...aborted, abortReason: "superseded", abortPhase: "queued" }]) {
    assert.deepEqual(normalizeTurn(record, turn), exportTurn(turn));
  }
  for (const extra of [{devboxId: "other"}, {recipe: "other"}, {prompt: "private"}, {nativeSessionId: "private"},
    {turnId: "-bad"}, {errorClass: "private"}, {abortReason: "private"}, {abortPhase: "private"}, {model: "private text"}, {costUsd: -1}, {inputTokens: 0.3}]) {
    assert.equal(normalizeTurn(record, { ...raw, ...extra }), null);
  }
});

test("durable read after teardown, lost ack, early report, quarantine and interrupted prompt", () => {
  const sql = database();
  const ledger = new UsageLedger(sql, "preview", since);
  ledger.begin(record, "one", since);
  const turn = normalizeTurn(record, raw);
  assert.deepEqual(ledger.report(turn), { stored: true });
  ledger.accepted("one", turn.turnId);
  assert.deepEqual(ledger.report(turn), { stored: true, duplicate: true });
  ledger.begin(record, "rejected", since);
  ledger.rejected("rejected");
  ledger.stop(record.id, until);
  assert.throws(() => new UsageLedger(sql, "other", until), /account changed/);
  const after = new UsageLedger(sql, "preview", until);
  const read = () => usageExport.parse(after.read({ since, until }, until));
  after.report({ ...turn, turnId: "next", finishedAt: until });
  assert.equal(read().complete, true);
  assert.deepEqual(read().turns, [turn]);
  assert.deepEqual(read(), read());
  assert.deepEqual(after.report({ ...turn, outputTokens: 1 }), { conflict: true });
  assert.deepEqual(read().turns, []);
  assert.equal(read().gaps[0].reason, "conflict");
  after.begin(record, "two", since);
  after.accepted("two", "T2");
  after.begin(record, "three", since);
  after.stop(record.id, until);
  assert.deepEqual(read().gaps.slice(1).map(g => g.reason), ["interrupted", "interrupted"]);
  assert.equal(read().complete, false);
  const previous = after.read({ since: "2026-11-01T00:00:00.000Z", until: since }, until);
  assert.deepEqual(previous.gaps, [{devboxId: null, turnId: null, reason: "unsupported"}]);
});

async function loadWorker() {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "cloudflare:workers") return next(specifier, context);
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" };
    },
  });
  return import("./worker.mjs").finally(() => hooks.deregister());
}

test("a missing account cannot silently disable an activated registry", async () => {
  const { DevboxRegistry, PonyDevbox } = await loadWorker();
  const sql = database();
  const registry = account => {
    const instance = new DevboxRegistry();
    instance.ctx = { storage: { sql, transactionSync: fn => fn() } };
    instance.env = { PYLOT_USAGE_ACCOUNT: account };
    return instance;
  };
  assert.equal(registry().usage("begin", record, "before"), false);
  const active = registry("preview");
  assert.equal(active.usage("begin", record, "one"), true);
  active.env.PYLOT_USAGE_ACCOUNT = "other";
  assert.throws(() => active.usage("begin", record, "two"), /account changed/);
  for (const alias of [undefined, "", "invalid value", "other"]) {
    const unavailable = registry(alias);
    const box = new PonyDevbox();
    box.env = { REGISTRY: { getByName: () => unavailable }, PYLOT_USAGE_ACCOUNT: alias };
    let forwarded = false;
    box.ctx = {
      storage: { get: async () => ({
        record: { ...record, expiresAt: new Date(Date.now() + 60000).toISOString() },
        recipe: { kind: "runtime", profile: "claude" }, access: { runtime: "test" },
      }) },
      container: { running: true, getTcpPort: () => { forwarded = true; } },
    };
    const res = await box.fetch(new Request("https://worker.example/v1/prompt", { method: "POST" }));
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Usage registry unavailable/);
    assert.equal(forwarded, false);
  }
  assert.equal(registry("preview").usage("begin", record, "after"), true);
});

test("stop retries after access removal and closes pending turns exactly once", async () => {
  const { PonyDevbox } = await loadWorker();
  const db = new UsageLedger(database(), "preview", since);
  db.begin({ ...record, expiresAt: "2026-12-03T00:00:00.000Z" }, "one", since);
  const box = new PonyDevbox();
  const values = new Map([["record", { record, recipe: { profile: "claude" }, access: {} }]]);
  box.ctx = { container: { running: false }, storage: values };
  values.put = values.set;
  let attempts = 0;
  const inventory = {
    stop: async () => {},
    usage(action, id) {
      assert.equal(action, "stop");
      if (++attempts === 1) throw new Error("interrupted");
      db.stop(id, until);
    },
  };
  box.env = { REGISTRY: { getByName: () => inventory }, PYLOT_USAGE_ACCOUNT: "preview" };
  await assert.rejects(box.stopInstance(), /interrupted/);
  assert.equal(values.get("record").access, undefined);
  await box.stopInstance();
  await box.stopInstance();
  assert.deepEqual(db.read({ since, until }, until).gaps, [{ devboxId: record.id, turnId: null, reason: "interrupted" }]);
});

test("broker credentials are devbox scoped and the operator reads only the configured account", async () => {
  const { default: worker, PonyDevbox } = await loadWorker();
  const env = { PYLOT_USAGE_ACCOUNT: "preview", DEVBOX_ACCESS: "operator" };
  const ledger = new UsageLedger(database(), "preview", since);
  const registry = { usage: (action, arg) => ledger[action](arg, until) };
  env.REGISTRY = { getByName: () => registry };
  const box = new PonyDevbox();
  box.env = env;
  const data = { record, recipe: { profile: "claude" }, access: { broker: "session" } };
  const path = "/__broker/" + record.id + "/v1/telemetry/turn";
  const post = (token, body) => box.broker(new Request("https://worker.example" + path, {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body),
  }), path, data);
  assert.equal((await post("other", raw)).status, 404);
  assert.equal((await post("session", { ...raw, devboxId: "other" })).status, 400);
  assert.equal((await post("session", raw)).status, 200);
  const get = (access, account) => worker.fetch(new Request("https://worker.example/__devbox/usage?" +
    new URLSearchParams({ account, since, until }), { headers: { "x-devbox-access": access } }), env);
  assert.equal((await get("session", "preview")).status, 404);
  assert.equal((await get("operator", "other")).status, 404);
  const aborted = { ...raw, turnId: "T2", status: "aborted", errorClass: "aborted", abortReason: "superseded", abortPhase: "running" };
  assert.equal((await post("session", aborted)).status, 200);
  assert.deepEqual(usageExport.parse(await (await get("operator", "preview")).json()).turns, [raw, aborted].map(turn => exportTurn(turn)));
});

test("private runtime uses a pinned archive and rejects malformed configuration", async () => {
  const { runtimeBoot, PonyDevbox } = await loadWorker();
  assert.match(runtimeBoot(), /pylot-cli@2\.8\.0/);
  // An init reaps what the runtime does not.
  assert.match(runtimeBoot(), /\n.*apt-get install .* tini\n/);
  assert.match(runtimeBoot(), /\nexec tini -- node main\.js$/);
  assert.throws(() => runtimeBoot("not-a-checksum"));
  const script = runtimeBoot("a".repeat(64));
  assert.match(script, /checksum mismatch/);
  assert.ok(script.indexOf("checksum mismatch") < script.indexOf("tar xzf /opt/pylot/runtime.tgz"));
  const node = script.split("node -e '")[1].split("'")[0];
  const { runInNewContext } = await import("node:vm");
  const { createRequire } = await import("node:module");
  const mock = { process: { env: { DEVBOX_BOOT_PAYLOAD: "{}", PYLOT_RUNTIME_SHA256: "a".repeat(64) } },
    fetch: async () => ({ ok:true, arrayBuffer: async () => new ArrayBuffer(2) }),
    require: createRequire(import.meta.url), Buffer, AbortSignal };
  await assert.rejects(runInNewContext(node, mock), /checksum mismatch/);
  assert.match(script, /\/opt\/pylot\/runtime\.tgz/);
  const box = new PonyDevbox();
  box.env = { PYLOT_RUNTIME_SHA256: "a".repeat(64) };
  const path = "/__broker/" + record.id + "/v1/runtime-package";
  const req = new Request("https://worker.example" + path, {method:"POST"});
  assert.equal((await box.broker(req, path, {record,access:{broker:"session"}})).status,404);
});

test("only the pinned public probe can host the isolated fixture", () => {
  const probe = defaultConfig.recipes["runtime-probe"];
  const bake = { application: "trial", namespace: "sandbox", revision: "f".repeat(40),
    image: "registry.cloudflare.com/" + "a".repeat(32) + "/fixture@sha256:" + "b".repeat(64) };
  const parse = override => parseConfig({ recipes: { rails: { ...probe, bake, ...override } } });
  assert.deepEqual(parse({}).recipes.rails.bake, bake);
  for (const invalid of [{ repo: "other/repo" }, { profile: "claude" }, { bake: null },
    { bake: { ...bake, image: "latest" } }, { bake: { ...bake, revision: "main" } }]) {
    assert.throws(() => parse(invalid), /Invalid Cloudflare recipe/);
  }
});

test("operator-only Worker path captures once, verifies two restores and launches with fresh runtime auth", async () => {
  const { default: worker, DevboxRegistry, PonyDevbox } = await loadWorker();
  const launches = [];
  const objects = new Map();
  const registry = new DevboxRegistry();
  const recipe = { ...defaultConfig.recipes["runtime-probe"], bake: {
    application: "trial", namespace: "sandbox", revision: "f".repeat(40),
    image: "registry.cloudflare.com/" + "a".repeat(32) + "/fixture@sha256:" + "b".repeat(64) } };
  const env = { PYLOT_CONFIG: { recipes: { rails: recipe } }, PYLOT_USAGE_ACCOUNT: "trial",
    DEVBOX_ACCESS: "a".repeat(64), BAKE_ACCESS: "b".repeat(64), PYLOT_RUNTIME_SHA256: "c".repeat(64),
    REGISTRY: { getByName: () => registry }, PONY: { getByName(id) {
      if (!objects.has(id)) objects.set(id, bind(new PonyDevbox()));
      return objects.get(id);
    } } };
  function bind(obj) {
    const data = new Map();
    obj.env = env;
    obj.ctx = { blockConcurrencyWhile: fn => fn(), storage: {
      get: async k => structuredClone(data.get(k)), put: async (k,v) => data.set(k, structuredClone(v)),
      setAlarm() {}, deleteAlarm() {}, delete: async k => data.delete(k), transaction(fn) { return fn(this); },
    }, container: { running: false, start(opts) { this.running = true; launches.push(opts); },
      destroy() { this.running = false; }, setInactivityTimeout() {},
      getTcpPort: () => ({ fetch: async () => new Response("ok") }),
      snapshotContainer: async () => ({ id: "never-public" }),
    } };
    return obj;
  }
  bind(registry).ctx.storage = registryStorage();
  async function post(path, body, operator = false) {
    const headers = { "x-devbox-access": env.DEVBOX_ACCESS };
    if (operator) headers["x-bake-access"] = env.BAKE_ACCESS;
    const res = await worker.fetch(new Request("https://trial.example/__devbox/" + path, {
      method: "POST", headers, body: JSON.stringify({ recipe: "rails", ...body }),
    }), env);
    const raw = await res.text();
    assert.doesNotMatch(raw, /never-public/);
    return { status: res.status, ...raw && JSON.parse(raw) };
  }
  const requestId = crypto.randomUUID();
  assert.equal((await post("build", { requestId })).status, 404);
  const { build } = await post("build", { requestId }, true);
  const buildId = build.buildId;
  assert.equal((await post("up", { id: crypto.randomUUID(), buildId })).status, 409);
  for (let i = 0; i < 7; i++) await registry.alarm();
  assert.equal(launches.length, 3);
  assert.equal(launches[0].image, recipe.bake.image);
  for (const opts of launches) assert.deepEqual(Object.keys(opts.env), ["HOME", "PATH"]);
  assert.equal((await post("promote", { buildId }, true)).build.active, true);
  for (let i = 0; i < 2; i++) {
    const id = crypto.randomUUID();
    assert.equal((await post("up", { id })).buildId, buildId);
    assert.equal((await post("up", { id })).buildId, buildId);
    await registry.observed(id, i ? "failed" : "ready");
    assert.equal((await post("down", { id })).running, false);
    assert.equal((await post("up", { id, buildId: crypto.randomUUID() })).status, 409);
  }
  const res = await worker.fetch(new Request("https://trial.example/__devbox/lifecycle?recipe=rails",
    { headers: { "x-devbox-access": env.DEVBOX_ACCESS } }), env);
  const { attempts } = await res.json();
  assert.deepEqual(attempts.map(row => row.status), ["failed", "ready"]);
  assert.ok(attempts.every(row => row.cleanup && row.costUsd === null && row.buildId === buildId));
  assert.equal(launches.length, 5);
  for (const opts of launches.slice(1)) {
    assert.equal("image" in opts, false);
    assert.equal(opts.containerSnapshot.id, "never-public");
  }
  assert.notEqual(launches[3].env.RUNTIME_API_TOKEN, launches[4].env.RUNTIME_API_TOKEN);
  assert.match(JSON.parse(launches[3].env.DEVBOX_BOOT_PAYLOAD).readyRun, /fixture/);
});

const fixtureBake = { application: "trial", namespace: "sandbox", revision: "f".repeat(40),
  image: "registry.cloudflare.com/" + "a".repeat(32) + "/fixture@sha256:" + "b".repeat(64) };

const privateRecipe = {
  repo: "example-org/private-site", ref: "e".repeat(40), kind: "runtime", profile: "fixture",
  secrets: { DEPLOY_TOKEN: "RECIPE_SITE_DEPLOY" }, githubApp: true, rootSetup: "apt-get install -y -qq python3",
};

test("recipe credentials name only RECIPE_ Worker secrets and stay off app-only and baked recipes", () => {
  const parsed = parseConfig({ recipes: { site: privateRecipe } }).recipes.site;
  assert.deepEqual(recipeBindings(parsed), ["RECIPE_SITE_DEPLOY", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]);
  assert.deepEqual(recipeBindings(defaultConfig.recipes["claude-pony"]), []);
  const probe = defaultConfig.recipes["runtime-probe"];
  const bake = fixtureBake;
  for (const invalid of [
    { secrets: { TOKEN: "DEVBOX_ACCESS" } }, { secrets: { TOKEN: "CLAUDE_DEVBOX_OAUTH" } },
    { secrets: { TOKEN: "GITHUB_APP_PRIVATE_KEY" } },
    { secrets: { "BAD-NAME": "RECIPE_X" } }, { secrets: {} }, { secrets: ["RECIPE_X"] },
    { githubApp: "yes" }, { githubApp: false }, { githubToken: "RECIPE_SITE_GITHUB" }, { rootSetup: "" }, { rootSetup: "x".repeat(16385) },
    { kind: "pony", profile: "none" },
  ]) {
    assert.throws(() => parseConfig({ recipes: { site: { ...privateRecipe, ...invalid } } }), /Invalid Cloudflare recipe/);
  }
  assert.throws(() => parseConfig({ recipes: { rails: { ...probe, bake, githubApp: true } } }), /Invalid Cloudflare recipe/);
});

const { generateKeyPairSync, createVerify } = await import("node:crypto");
const appKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = appKeys.privateKey.export({ type: "pkcs1", format: "pem" });
const pkcs8 = appKeys.privateKey.export({ type: "pkcs8", format: "pem" });

function verifiesJwt(authorization) {
  const [head, body, signature] = authorization.replace(/^Bearer /, "").split(".");
  const claims = JSON.parse(Buffer.from(body, "base64url"));
  const valid = createVerify("RSA-SHA256").update(head + "." + body).verify(appKeys.publicKey, Buffer.from(signature, "base64url"));
  return valid && claims.iss === "12345" && claims.exp - claims.iat <= 600;
}

// A GitHub stand-in that checks the App JWT and records each token request.
function mockGitHub(t, { mintStatus = 201 } = {}) {
  const calls = [];
  let issued = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    // The Workers runtime refuses redirect "error" (live failure, 2026-12-20).
    assert.equal(init.redirect, "manual");
    calls.push({ url, init });
    if (url.endsWith("/repos/example-org/private-site/installation")) {
      assert.ok(verifiesJwt(init.headers.authorization));
      return Response.json({ id: 77 });
    }
    if (url.endsWith("/app/installations/77/access_tokens")) {
      assert.ok(verifiesJwt(init.headers.authorization));
      if (mintStatus !== 201) return new Response("{}", { status: mintStatus });
      issued++;
      return Response.json({ token: "installation-" + issued, expires_at: new Date(Date.now() + 3600000).toISOString() }, { status: 201 });
    }
    throw new Error("unexpected GitHub call " + url);
  });
  return calls;
}

function privateBox(PonyDevbox, env) {
  const box = new PonyDevbox();
  const values = new Map();
  box.env = env;
  box.ctx = { storage: { get: async k => values.get(k), put: async (k, v) => values.set(k, v), delete: async k => values.delete(k) } };
  const data = { record: { ...record, recipe: "site" }, recipe: privateRecipe, access: { broker: "session" } };
  const call = async (route, body, token = "session", recipeData = data) => {
    const path = "/__broker/" + record.id + route;
    return box.broker(new Request("https://worker.example" + path, {
      method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body ?? {}),
    }), path, recipeData);
  };
  return { box, data, call, values };
}

const appEnv = key => ({ RECIPE_SITE_DEPLOY: "deploy-value", RECIPE_OTHER: "other-value", DEVBOX_ACCESS: "operator-value",
  GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: key });

test("the broker mints one repository-scoped App token per devbox and serves secrets only to its session", async t => {
  const { PonyDevbox } = await loadWorker();
  const calls = mockGitHub(t);
  const { call, data, values, box } = privateBox(PonyDevbox, appEnv(pkcs1));
  assert.deepEqual((await (await call("/v1/credentials/env")).json()).env, { DEPLOY_TOKEN: "deploy-value" });
  const git = await (await call("/v1/credentials/git", { repo: privateRecipe.repo })).json();
  assert.equal(git.token, "installation-1");
  assert.deepEqual(git.repos, [privateRecipe.repo]);
  const mint = calls.find(c => c.url.endsWith("/access_tokens"));
  assert.deepEqual(JSON.parse(mint.init.body), { repositories: ["private-site"],
    permissions: { contents: "write", pull_requests: "write", metadata: "read" } });
  assert.equal((await (await call("/v1/credentials/git", { repo: privateRecipe.repo.toUpperCase() })).json()).token, "installation-1");
  assert.equal(calls.length, 2, "the cached token is reused");
  for (const [route, body, token] of [
    ["/v1/credentials/git", { repo: "example-org/other" }], ["/v1/credentials/env", {}, "other"],
    ["/v1/credentials/git", { repo: privateRecipe.repo }, "other"],
    ["/v1/github/pulls", { repo: "example-org/other", head: "work", title: "T" }],
  ]) assert.equal((await call(route, body, token)).status, 404);
  assert.equal((await call("/v1/github/pulls", { repo: privateRecipe.repo, head: "../main", title: "T" })).status, 400);
  assert.equal((await call("/v1/github/pulls", { repo: privateRecipe.repo, head: "work", title: "T", draft: "yes" })).status, 400);
  const publicData = { ...data, recipe: defaultConfig.recipes["runtime-probe"] };
  assert.equal((await call("/v1/credentials/git", { repo: publicData.recipe.repo }, "session", publicData)).status, 404);
  assert.equal(calls.length, 2);
  box.ctx.container = { running: false };
  box.env.REGISTRY = { getByName: () => ({ stop: async () => {} }) };
  values.set("record", { record: data.record, recipe: data.recipe });
  await box.stopInstance();
  assert.equal(values.has("githubToken"), false, "stop discards the minted token");
});

test("App keys in PKCS#8 form also sign, and a refused mint reports the GitHub status without a token", async t => {
  const { PonyDevbox } = await loadWorker();
  mockGitHub(t, { mintStatus: 403 });
  const { call } = privateBox(PonyDevbox, appEnv(pkcs8));
  const res = await call("/v1/credentials/git", { repo: privateRecipe.repo });
  assert.equal(res.status, 502);
  assert.match(await res.text(), /HTTP 403/);
});

test("a recipe with an absent secret is refused before any container starts, naming bindings only", async () => {
  const { default: worker } = await loadWorker();
  let claimed = false;
  const env = { DEVBOX_ACCESS: "a".repeat(64), RECIPE_SITE_DEPLOY: "deploy-value", GITHUB_APP_ID: "12345",
    PYLOT_CONFIG: { recipes: { site: privateRecipe } },
    REGISTRY: { getByName: () => ({ claim: async () => { claimed = true; return { conflict: "unexpected" }; } }) },
    PONY: { getByName: () => ({}) } };
  const res = await worker.fetch(new Request("https://worker.example/__devbox/up", { method: "POST",
    headers: { "x-devbox-access": env.DEVBOX_ACCESS },
    body: JSON.stringify({ id: record.id, recipe: "site" }) }), env);
  assert.equal(res.status, 412);
  const text = await res.text();
  assert.match(text, /GITHUB_APP_PRIVATE_KEY/);
  assert.doesNotMatch(text, /deploy-value|RECIPE_SITE_DEPLOY|GITHUB_APP_ID/);
  assert.equal(claimed, false);
});

test("root setup runs before the runtime installs and only when declared", async () => {
  const { runtimeBoot } = await loadWorker();
  const script = runtimeBoot(undefined, privateRecipe.rootSetup);
  assert.ok(script.indexOf(privateRecipe.rootSetup) > script.indexOf("apt-get update"));
  assert.ok(script.indexOf(privateRecipe.rootSetup) > script.indexOf('wait "$agent_install"'));
  assert.ok(script.indexOf(privateRecipe.rootSetup) < script.indexOf("npm pack"));
  assert.doesNotMatch(runtimeBoot(), /python3/);
});

test("a box downloads the runtime package alone, and an agent CLI only when it takes prompts", async () => {
  const { runtimeBoot } = await loadWorker();
  const installs = profile => runtimeBoot(undefined, undefined, profile).match(/npm install .*/g);
  assert.match(installs("claude")[0], /@anthropic-ai\/claude-code@[\d.]+ & /);
  assert.match(installs("codex")[0], /@openai\/codex@[\d.]+ & /);
  assert.equal(installs("fixture"), null);
  // The runtime refuses to boot without an executable claude on PATH.
  assert.match(runtimeBoot(undefined, undefined, "fixture"), /> (\/opt\/pylot\/node_modules\/\.bin\/claude)\nchmod 755 \1\n/);
  // tar keeps the archive's modes, and the devbox user reads the credential helper.
  assert.match(runtimeBoot(), /\ntar xzf [^\n]*\nchmod -R a\+rX \/opt\/pylot\/node_modules\/pylot-cli\n/);
  for (const profile of ["claude", "codex", "fixture"]) assert.doesNotMatch(runtimeBoot(undefined, undefined, profile), /npm install[^\n]*pylot-cli/);
});

test("pull requests default to the repository's branch and return an existing open one", async t => {
  const { openPull } = await loadWorker();
  const calls = [];
  const replies = [
    Response.json({ default_branch: "develop" }),
    new Response("{}", { status: 422 }),
    Response.json([{ number: 7, html_url: "https://github.com/example-org/private-site/pull/7" }]),
  ];
  t.mock.method(globalThis, "fetch", async (url, init) => { calls.push({ url, init }); return replies.shift(); });
  const res = await openPull(privateRecipe, { repo: privateRecipe.repo, head: "work", title: "Change" }, "installation-1");
  assert.deepEqual(await res.json(), { number: 7, url: "https://github.com/example-org/private-site/pull/7", existing: true });
  assert.equal(JSON.parse(calls[1].init.body).base, "develop");
  assert.equal(calls[1].init.headers.authorization, "Bearer installation-1");
  assert.match(calls[2].url, /head=example-org%3Awork/);
});

test("recipes can share a template and override its fields", () => {
  const templates = { site: { kind: "runtime", profile: "claude", githubApp: true, leaseSeconds: 3600, rootSetup: "apt-get install -y -qq python3" } };
  const { recipes } = parseConfig({ templates, recipes: {
    a: { template: "site", repo: "example-org/a", ref: "a".repeat(40) },
    b: { template: "site", repo: "example-org/b", ref: "b".repeat(40), leaseSeconds: 900, secrets: { T: "RECIPE_B" } },
  } });
  assert.deepEqual(recipes.a, { ...templates.site, repo: "example-org/a", ref: "a".repeat(40) });
  assert.equal(recipes.b.leaseSeconds, 900);
  assert.deepEqual(recipeBindings(recipes.b), ["RECIPE_B", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY"]);
  assert.equal("template" in recipes.a, false);
  for (const bad of [{ template: "missing" }, { template: "site", secrets: { T: "DEVBOX_ACCESS" } }]) {
    assert.throws(() => parseConfig({ templates, recipes: { c: { repo: "example-org/c", ref: "c".repeat(40), ...bad } } }), /Invalid Cloudflare recipe/);
  }
  assert.throws(() => parseConfig({ templates: { site: { template: "site" } }, recipes: { a: { template: "site" } } }), /Invalid PYLOT_CONFIG/);
});

test("a recipe map continues in numbered variables that add recipes and templates only", () => {
  const site = { template: "site", repo: "example-org/a", ref: "a".repeat(40) };
  const templates = { site: { kind: "runtime", profile: "claude" } };
  const first = { maxConcurrent: 2, templates, recipes: { a: site } };
  // Text or JSON bindings, in number order, and a later part may use an earlier template.
  const { recipes, maxConcurrent } = workerConfig({ PYLOT_CONFIG: JSON.stringify(first),
    PYLOT_CONFIG_3: { recipes: { c: { template: "own", ref: "c".repeat(40) } } },
    PYLOT_CONFIG_2: JSON.stringify({ recipes: { b: site }, templates: { own: { ...templates.site, repo: "example-org/c" } } }) });
  assert.deepEqual(Object.keys(recipes), ["a", "b", "c"]);
  assert.equal(recipes.c.repo, "example-org/c");
  assert.equal(maxConcurrent, 2);
  // Without PYLOT_CONFIG the parts extend the defaults, which stay as they were.
  const names = Object.keys(defaultConfig.recipes);
  assert.deepEqual(Object.keys(workerConfig({ PYLOT_CONFIG_2: { templates, recipes: { a: site } } }).recipes), [...names, "a"]);
  assert.deepEqual(Object.keys(defaultConfig.recipes), names);
  assert.deepEqual(workerConfig({}), parseConfig(defaultConfig));
  assert.deepEqual(workerConfig({ PYLOT_CONFIG: first, PYLOT_CONFIG_10: "{", PYLOT_CONFIGURATION: "{" }), parseConfig(first));
  for (const [part, error] of [[{ recipes: { a: site } }, /PYLOT_CONFIG_2 repeats a/], [{ templates }, /repeats site/],
    [{ maxConcurrent: 16 }, /recipes and templates only/], [{ recipes: [] }, /recipes and templates only/],
    [[], /Invalid PYLOT_CONFIG_2/], ["{", /JSON/], [{ recipes: { b: { ...site, ref: "main" } } }, /Invalid Cloudflare recipe: b/]]) {
    assert.throws(() => workerConfig({ PYLOT_CONFIG: first, PYLOT_CONFIG_2: part }), error);
  }
  const proto = '{"recipes":{"__proto__":' + JSON.stringify(site) + "}}";
  for (const part of [proto, "{}"]) assert.throws(() => workerConfig({ PYLOT_CONFIG: first, PYLOT_CONFIG_2: part }), /Invalid/);
  // A broken main map is refused, not filled in from the parts.
  for (const main of ["null", "[]", { recipe: { a: site } }]) {
    assert.throws(() => workerConfig({ PYLOT_CONFIG: main, PYLOT_CONFIG_2: { templates, recipes: { b: site } } }), /Invalid PYLOT_CONFIG/);
  }
  assert.throws(() => workerConfig({ PYLOT_CONFIG: JSON.stringify(JSON.stringify(first)) }), /Invalid PYLOT_CONFIG/);
});

test("each named operator token opens the control API and is revoked alone", async () => {
  const { default: worker } = await loadWorker();
  const laptop = "a".repeat(64), station = "b".repeat(64);
  const env = {
    PYLOT_CONFIG: { recipes: { plain: defaultConfig.recipes["runtime-probe"] } },
    DEVBOX_ACCESS: "operator", DEVBOX_ACCESS_LAPTOP: laptop, DEVBOX_ACCESS_WORKSTATION: station,
    DEVBOX_ACCESS_WEAK: "short", REGISTRY: { getByName: () => ({}) }, PONY: { getByName() {} },
  };
  const list = (access, path = "recipes", headers = {}) => worker.fetch(new Request("https://worker.example/__devbox/" + path, {
    headers: { "x-devbox-access": access, ...headers },
  }), env);
  for (const access of ["operator", laptop, station]) assert.equal((await list(access)).status, 200);
  for (const access of ["short", "wrong", ""]) assert.equal((await list(access)).status, 404);
  delete env.DEVBOX_ACCESS_WORKSTATION;
  assert.equal((await list(station)).status, 404);
  assert.equal((await list(laptop)).status, 200);
  env.BAKE_ACCESS = laptop;
  assert.equal((await list(laptop, "builds?recipe=plain", { "x-bake-access": laptop })).status, 404);

  assert.equal(operatorAccess({ DEVBOX_ACCESS_WORKSTATION: station, BAKE_ACCESS: laptop }), station);
  assert.equal(operatorAccess({ DEVBOX_ACCESS: "operator" }), "operator");
  for (const bindings of [{}, { BAKE_ACCESS: laptop }, { DEVBOX_ACCESS: "operator", DEVBOX_ACCESS_LAPTOP: laptop }])
    assert.throws(() => operatorAccess(bindings), /exactly one DEVBOX_ACCESS/);
  assert.throws(() => operatorAccess({ DEVBOX_ACCESS_LAPTOP: "short" }), /64-character hex/);
});

test("the Worker reports the version of the package it ships in", async () => {
  const { default: worker } = await loadWorker();
  const env = { DEVBOX_ACCESS: "operator", REGISTRY: { getByName: () => ({}) } };
  const answer = await worker.fetch(new Request("https://worker.example/__devbox/recipes", { headers: { "x-devbox-access": "operator" } }), env);
  const { pylotPublish } = JSON.parse(readFileSync(new URL("../../cli/package.json", import.meta.url), "utf8"));
  assert.equal((await answer.json()).version, pylotPublish.version, "set RELEASE_VERSION in worker.mjs to the release version");
});

test("Codex refuses allocation without a pinned runtime, usage account and dedicated custody", async () => {
  const { default: worker } = await loadWorker();
  let calls = 0;
  const env = {
    PYLOT_CONFIG: { recipes: { code: { ...defaultConfig.recipes["claude-pony"], profile: "codex" } } },
    DEVBOX_ACCESS: "operator", REGISTRY: { getByName: () => ({ claim() { calls++; } }) }, PONY: { getByName() {} },
  };
  const up = () => worker.fetch(new Request("https://worker.example/__devbox/up", {
    method: "POST", headers: { "x-devbox-access": "operator" }, body: JSON.stringify({ id: record.id, recipe: "code" }),
  }), env);
  assert.equal((await up()).status, 412);
  env.PYLOT_RUNTIME_SHA256 = "a".repeat(64);
  assert.equal((await up()).status, 412);
  env.PYLOT_USAGE_ACCOUNT = "preview";
  assert.equal((await up()).status, 412);
  env.CODEX_CUSTODY = { ready() { throw new Error("private details"); } };
  const refusal = await up();
  assert.equal(refusal.status, 412);
  assert.doesNotMatch(await refusal.text(), /private details/);
  assert.equal(calls, 0);
});

test("Codex boot, native login, auth persistence and telemetry stay bound to one guest", async () => {
  const { PonyDevbox } = await loadWorker();
  const { NativeAuth } = await import("../../runtime/dist/native-auth.js");
  const { BrokerClient } = await import("../../runtime/dist/broker-client.js");
  const { PresignedStore } = await import("../../runtime/dist/store.js");
  const recipe = { ...defaultConfig.recipes["claude-pony"], profile: "codex" };
  const row = { ...record, recipe: "code", expiresAt: new Date(Date.now() + 600000).toISOString() };
  const ledger = new UsageLedger(database(), "preview", since);
  const box = new PonyDevbox();
  let boot, seedCalls = 0;
  const values = new Map();
  const storage = { get: key => values.get(key), put: (key, value) => values.set(key, value), setAlarm() {} };
  box.ctx = { blockConcurrencyWhile: fn => fn(), storage, container: {
    running: true, start(options) { boot = options; }, setInactivityTimeout() {},
  } };
  const seed = JSON.stringify({ auth_mode: "chatgpt", tokens: {
    id_token: "example", access_token: "example", refresh_token: "example", account_id: "synthetic",
  } });
  box.env = {
    PYLOT_RUNTIME_SHA256: "a".repeat(64), PYLOT_USAGE_ACCOUNT: "preview",
    REGISTRY: { getByName: () => ({ usage: (action, arg) => ledger[action](arg) }) },
    CODEX_CUSTODY: {
      takeSeed(scope) {
        assert.equal(scope.devboxId, row.id);
        assert.equal(scope.ref, recipe.ref);
        if (seedCalls++) throw new Error("already claimed");
        return { devboxId: row.id, codexAuthStreamId: "stream", codexAuthJson: seed };
      },
      signAuthPut(scope) {
        return { devboxId: scope.devboxId, url: "https://store.example/auth", expiresAt: row.expiresAt };
      },
    },
  };
  await box.start(row, recipe, "https://worker.example");
  assert.match(boot.entrypoint[2], /@openai\/codex@/);
  assert.doesNotMatch(JSON.stringify(boot), /refresh_token|claude-code/);
  const payload = JSON.parse(boot.env.DEVBOX_BOOT_PAYLOAD);
  assert.equal(payload.harness, "codex");
  const broker = new BrokerClient({ ...payload, fetch: (url, init) => box.fetch(new Request(url, init)) });
  const snapshots = [];
  const store = new PresignedStore(broker, async (url, init) => {
    assert.equal(url, "https://store.example/auth");
    snapshots.push(JSON.parse(Buffer.from(init.body).toString()));
    return new Response();
  });
  let file;
  const auth = new NativeAuth({ broker, store, home: "/home/devbox", devboxId: row.id, fs: {
    exists: () => false, writeFile: (_, data) => { file = data; }, readFile: () => file,
  } });
  await auth.prepare();
  await auth.prepare();
  await auth.persist();
  assert.deepEqual(snapshots.map(s => s.recoverable), [true, false, true]);
  assert.equal(seedCalls, 1);
  await assert.rejects(broker.harnessCredentials(), /503/);
  await assert.rejects(broker.persistUrl({ object: "auth", op: "get", devboxId: "other" }), /404/);
  await assert.rejects(broker.persistUrl({ object: "state", op: "put" }), /404/);
  const { buildTurnRecord } = await import("../../runtime/dist/telemetry.js");
  const telemetry = buildTurnRecord({
    id: "T1", status: "done", startedAt: since, finishedAt: since,
    events: [{ type: "usage", inputTokens: 25, outputTokens: 3 }],
  }, payload);
  assert.equal(telemetry.usageBasis, "delta-v1");
  await assert.rejects(broker.reportTurn({ ...telemetry, harness: "claude" }), /400/);
  await assert.rejects(broker.reportTurn({ ...telemetry, usageBasis: "cumulative" }), /400/);
  await assert.rejects(broker.reportTurn({ ...telemetry, usageBasis: undefined }), /400/);
  assert.equal(normalizeTurn(record, { ...raw, usageBasis: "delta-v1" }), null);
  const budget = { maxTurns: 2, stopAtCents: 10 };
  ledger.begin(row, "submission", since);
  ledger.accepted("submission", telemetry.turnId);
  assert.match(ledger.refusal(row.id, budget), /final receipt/);
  await broker.reportDurableTurn(telemetry);
  await broker.reportDurableTurn(telemetry);
  const { turns } = usageExport.parse(ledger.read({ account: "preview", since, until }, until));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].harness, "codex");
  assert.equal(turns[0].inputTokens, 25);
  assert.equal(turns[0].outputTokens, 3);
  assert.equal(turns[0].costUsd, null);
  assert.match(ledger.refusal(row.id, budget), /unknown/);
});

test("a submitted guest turn finishes offline and a fresh client continues the same session", async () => {
  const { PonyDevbox } = await loadWorker();
  const { TurnQueue } = await import("../../runtime/dist/turns.js");
  const { httpRuntimeClient } = await import("../../cli/dist/runtime-client.js");
  const resume = [], progress = [];
  const offline = Promise.withResolvers();
  let clock = 1000;
  const queue = new TurnQueue({
    env: () => ({}), now: () => new Date(clock),
    harness: { async *runTurn({ sessionId, prompt }) {
      resume.push(sessionId);
      await offline.promise;
      progress.push({ prompt, at: clock });
      yield { type: "session", sessionId: "same-session" };
      yield { type: "done", exitCode: 0 };
    } },
  });
  const box = new PonyDevbox();
  const receipts = [];
  box.env = { REGISTRY: { getByName: () => ({ usage(action, ...args) {
    if (action === "accepted") receipts.push(args[1]);
    return true;
  } }) } };
  const data = {
    record: { ...record, expiresAt: new Date(Date.now() + 60000).toISOString() },
    recipe: { kind: "runtime", profile: "codex" }, access: { runtime: "control" },
  };
  box.ctx = { storage: { get: () => data }, container: {
    running: true, getTcpPort: () => ({ async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/v1/prompt") {
        const turn = queue.enqueue({ ...await req.json(), cwd: "/fixture" });
        return Response.json({ turnId: turn.id });
      }
      if (path === "/v1/turns") return Response.json(queue.list());
      return Response.json(queue.get(path.split("/").at(-1)));
    } }),
  } };
  const connect = () => httpRuntimeClient({ baseUrl: "https://worker.example", headers: {} },
    (url, init) => box.fetch({ ...init, url, headers: new Headers(init.headers) }));
  const { turnId } = await connect().prompt({ prompt: "edit" });
  assert.equal(queue.get(turnId).status, "running");
  clock = 2000;
  offline.resolve();
  await queue.idle();
  clock = 3000;
  const fresh = connect();
  assert.deepEqual(progress, [{ prompt: "edit", at: 2000 }]);
  assert.deepEqual(receipts, [turnId]);
  assert.equal((await fresh.turns()).length, 1);
  assert.equal((await fresh.turn(turnId)).finishedAt, new Date(2000).toISOString());
  await fresh.prompt({ prompt: "test" });
  await queue.idle();
  assert.deepEqual(resume, [undefined, "same-session"]);
});

test("readiness and runtime delivery follow scoped binding changes until lease expiry", async () => {
  const { default: worker, PonyDevbox } = await loadWorker();
  const { BrokerClient } = await import("../../runtime/dist/broker-client.js");
  const origin = "https://worker.example";
  const recipes = {
    site: privateRecipe,
    other: { ...defaultConfig.recipes["runtime-probe"], secrets: { DEPLOY_TOKEN: "RECIPE_OTHER" } },
    plain: defaultConfig.recipes["runtime-probe"],
  };
  const boxes = new Map();
  const env = {
    DEVBOX_ACCESS: "operator", RECIPE_SITE_DEPLOY: "first", RECIPE_OTHER: "second",
    GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: "synthetic-key",
    PYLOT_CONFIG: { recipes }, PONY: { getByName: id => boxes.get(id) },
    REGISTRY: { getByName: () => ({}) },
  };
  const inspect = (query, headers = {}) => worker.fetch(new Request(origin + "/__devbox/recipes" + query, {
    headers: { "x-devbox-access": env.DEVBOX_ACCESS, ...headers },
  }), env);
  const check = async present => {
    const res = await inspect("?secrets=site");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { recipe: "site", bindings: {
      RECIPE_SITE_DEPLOY: present, GITHUB_APP_ID: true, GITHUB_APP_PRIVATE_KEY: true,
    } });
  };
  await check(true);
  assert.deepEqual(await (await inspect("?secrets=plain")).json(), { recipe: "plain", bindings: {} });
  assert.deepEqual((await (await inspect("")).json()).recipes.site, { kind: "runtime", port: 8080, profile: "fixture", leaseSeconds: 720 });
  for (const query of ["?secrets=unknown", "?secrets=site&secrets=other", "?secrets=constructor"])
    assert.equal((await inspect(query)).status, 404);
  for (const headers of [{ "x-devbox-access": "wrong" }, { "x-devbox-id": record.id }])
    assert.equal((await inspect("?secrets=site", headers)).status, 404);

  const client = (id, sessionToken) => new BrokerClient({
    brokerUrl: origin + "/__broker/" + id, sessionToken,
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  function runtime(id, recipe, broker) {
    const box = new PonyDevbox();
    const row = { id, recipe, expiresAt: new Date(Date.now() + 60000).toISOString() };
    const state = { record: row, access: { broker }, recipe: recipes[recipe] };
    box.env = env;
    box.ctx = { storage: { get: () => state }, container: { running: true } };
    boxes.set(id, box);
    return { row, broker: client(id, broker) };
  }
  const site = runtime(record.id, "site", "site-session");
  const other = runtime(crypto.randomUUID(), "other", "other-session");
  assert.deepEqual(await site.broker.env(), { DEPLOY_TOKEN: "first" });
  assert.deepEqual(await other.broker.env(), { DEPLOY_TOKEN: "second" });
  await assert.rejects(client(other.row.id, "site-session").env(), /404/);
  env.RECIPE_SITE_DEPLOY = "rotated";
  await check(true);
  assert.deepEqual(await site.broker.env(), { DEPLOY_TOKEN: "rotated" });
  delete env.RECIPE_SITE_DEPLOY;
  await check(false);
  assert.deepEqual(await site.broker.env(), {});
  assert.deepEqual(await other.broker.env(), { DEPLOY_TOKEN: "second" });
  other.row.expiresAt = new Date(Date.now() - 1).toISOString();
  await assert.rejects(other.broker.env(), /404/);
});

test("model budgets serialize prompts, reject uncertain prices and count each receipt once", async () => {
  const { DevboxRegistry, PonyDevbox } = await loadWorker();
  const turnBudget = { maxTurns: 3, stopAtCents: 10 };
  const recipe = { ...defaultConfig.recipes["claude-pony"], turnBudget };
  parseConfig({ recipes: { agent: recipe } });
  for (const change of [{ maxTurns: 0 }, { stopAtCents: 0.5 }, { typo: 1 }]) {
    assert.throws(() => parseConfig({ recipes: { agent: { ...recipe, turnBudget: { ...turnBudget, ...change } } } }));
  }
  const registry = new DevboxRegistry();
  registry.ctx = { storage: { sql: database(), transactionSync: fn => fn() } };
  const begin = id => registry.usage("begin", record, id, turnBudget);
  registry.env = {};
  assert.throws(() => begin("before"), /usage account/);
  registry.env.PYLOT_USAGE_ACCOUNT = "preview";
  assert.equal(begin("first"), true);
  assert.match(begin("race").refusal, /final receipt/);
  registry.usage("rejected", "first");
  assert.equal(begin("retry"), true);
  registry.usage("accepted", "retry", "T1");
  const first = normalizeTurn(record, { ...raw, costUsd: 0.06 });
  registry.usage("report", first);
  registry.usage("report", first);
  assert.match(registry.usage("begin", record, "limit", { ...turnBudget, maxTurns: 1 }).refusal, /turn limit/);
  assert.equal(begin("second"), true);
  registry.usage("accepted", "second", "T2");
  registry.usage("report", { ...first, turnId: "T2", costUsd: 0.04 });
  assert.match(begin("third").refusal, /threshold/);
  const box = new PonyDevbox();
  box.env = { REGISTRY: { getByName: () => registry } };
  let forwarded = false;
  box.ctx = {
    storage: { get: async () => ({
      record: { ...record, expiresAt: new Date(Date.now() + 60000).toISOString() },
      recipe, access: { runtime: "test" },
    }) },
    container: { running: true, getTcpPort: () => { forwarded = true; } },
  };
  const res = await box.fetch(new Request("https://worker.example/v1/prompt", { method: "POST" }));
  assert.equal(res.status, 409);
  assert.equal(forwarded, false);
  const other = { ...record, id: "other" };
  assert.equal(registry.usage("begin", other, "next", turnBudget), true);
  registry.usage("accepted", "next", "T1");
  registry.usage("report", { ...first, devboxId: other.id, costUsd: null });
  assert.match(registry.usage("begin", other, "last", turnBudget).refusal, /unknown/);
});

test("Cloudflare skill metadata stays private, durable and counted once after retry", async () => {
  const { DevboxRegistry, PonyDevbox, default: worker } = await loadWorker();
  const { skillExport } = await import("./skills.mjs");
  const registry = new DevboxRegistry();
  const sql = database();
  registry.ctx = { storage: { sql, transactionSync: fn => fn() } };
  const env = {
    DEVBOX_ACCESS: "operator",
    PYLOT_RUNTIME_SHA256: "a".repeat(64),
    PYLOT_SKILL_TELEMETRY_SINCE: since,
    REGISTRY: { getByName: () => registry },
  };
  registry.env = env;
  const box = new PonyDevbox();
  box.env = env;
  const origin = "https://worker.example";
  const brokerPath = "/__broker/" + record.id + "/v1/telemetry/skills";
  const data = { record, recipe: { profile: "claude" }, access: { broker: "box" } };
  const base = {
    telemetry: "trace", v: 2, devboxId: record.id, recipe: record.recipe, turnId: "T1",
    harness: "claude", region: "cloudflare", namespace: "pylot-cloudflare", ts: since,
    nativeSessionId: "session", prompt: "private-prompt", toolInput: "private-tool-input",
  };
  const good = { ...base, event: "skill.load", eventId: "T1:1", agentId: "root",
    skill: "fixture", outcome: "loaded", evidence: "file_read", counted: true, contextCapture: false };
  const failed = { ...good, eventId: "T1:2", skill: "missing", outcome: "failed", counted: false };
  const end = { ...base, event: "trace.end", eventId: "T1:3", status: "done", durationMs: 1,
    toolCalls: 2, toolErrors: 1, llmCalls: 1, skillLoads: 1, skillCounted: 1, emitted: 4,
    dropped: 0, rejected: 0, writeFailures: 0, capped: false,
    capture: { metadata: true, context: false, debug: false } };
  const report = (events, token = "box") => box.broker(new Request(origin + brokerPath, {
    method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ events }),
  }), brokerPath, data);
  delete env.PYLOT_SKILL_TELEMETRY_SINCE;
  assert.equal((await report([good, failed, end])).status, 404);
  assert.equal(registry.skillLedger, undefined);
  env.PYLOT_SKILL_TELEMETRY_SINCE = since;
  assert.equal((await report([good, failed, end], "different-box")).status, 404);
  assert.equal((await report([good, { ...failed, counted: true }, end])).status, 400);
  assert.equal((await report([good, failed, end])).status, 200);
  assert.equal((await report([good, failed, end])).status, 200);
  assert.equal((await report([{ ...good, skill: "conflict" }, failed, end])).status, 409);
  const read = async (query, token = "operator") => worker.fetch(new Request(origin + "/__devbox/skills?" + new URLSearchParams(query), {
    headers: { "x-devbox-access": token },
  }), env);
  const query = { from: since, to: until, limit: 1, allowPartial: true };
  assert.equal((await read(query, "different-operator")).status, 404);
  const exported = await skillExport(async q => (await read(q)).json(), query);
  assert.equal(exported.records.length, 3);
  assert.equal(exported.records.filter(row => row.counted).length, 1);
  assert.equal(exported.records.find(row => row.counted).skill, "fixture");
  assert.equal(exported.coverage.turns.withSummary, 1);
  assert.doesNotMatch(JSON.stringify(exported), /private-prompt|private-tool-input/);
  delete env.PYLOT_SKILL_TELEMETRY_SINCE;
  assert.equal((await report([good, failed, end])).status, 404);
  assert.equal((await read(query)).status, 404);
  assert.equal([...sql.exec("SELECT id FROM skill_records")].length, 3);
});

test("interrupted gaps retain only a known Cloudflare stop reason across upgrades", () => {
  for (const endReason of ["operator_stop", "lease_expired", "container_exited", "start_failed", "private", undefined]) {
    const sql = database();
    sql.exec("CREATE TABLE usage_pending (request TEXT PRIMARY KEY, box TEXT, turn TEXT, submitted TEXT, expires TEXT, stopped TEXT)");
    const ledger = new UsageLedger(sql, "preview", since);
    ledger.begin(record, "req", since);
    ledger.accepted("req", "T1");
    const read = () => new UsageLedger(sql, "preview", since).read({ since, until }, until);
    const gap = { devboxId: record.id, turnId: "T1", reason: "interrupted" };
    assert.deepEqual(read().gaps, [gap]); // elapsed lease alone is not an observation
    ledger.stop(record.id, until, endReason);
    ledger.stop(record.id, until, "container_exited");
    if (endReason && endReason !== "private") gap.endReason = endReason;
    assert.deepEqual(usageExport.parse(read()).gaps, [gap]);
    for (const extra of [{ endReason: "private" }, { reason: "missing", endReason: "operator_stop" },
      { devboxId: null, endReason: "operator_stop" }]) {
      assert.equal(usageExport.safeParse({ ...read(), gaps: [{ ...gap, ...extra }] }).success, false);
    }
    assert.equal(usageExport.safeParse({ ...read(), provider: "aws", gaps: [{ ...gap, endReason: "operator_stop" }] }).success, false);
  }
});
