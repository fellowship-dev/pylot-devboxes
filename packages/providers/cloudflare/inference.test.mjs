import assert from "node:assert/strict";
import test from "node:test";
import { CloudflareProvider } from "./provider.mjs";
import { handleInference, validInference } from "./inference.mjs";

const policy = { model: "claude-example", maxRequests: 3, maxOutputTokens: 12 };
function fixture() {
  const data = {
    record: { id: "one", expiresAt: new Date(Date.now() + 60_000).toISOString() },
    recipe: { profile: "claude", inference: policy }, access: { llm: "box-only", broker: "session" },
  };
  const entries = new Map([["record", data], ["inferenceUsage", { account: "test", requests: 0, output: 0 }]]);
  const storage = {
    transaction: fn => fn({ get: key => entries.get(key), put: (key, value) => entries.set(key, value) }),
  };
  const calls = [];
  const env = { PYLOT_USAGE_ACCOUNT: "test", PYLOT_ANTHROPIC_API_KEY: "provider-secret" };
  const call = (body = {}, token = "box-only", path = "/v1/messages", send) => {
    const req = new Request("https://worker.example/__broker/one/v1/llm/anthropic" + path, {
      method: "POST", headers: { authorization: "Bearer " + token, "x-api-key": "untrusted", "x-extra": "private" },
      body: JSON.stringify({ model: policy.model, messages: [], ...body }),
    });
    return handleInference(req, data, env, storage, send ?? ((url, init) => {
      calls.push(new Request(url, init));
      return new Response("data: hello\n\n", { headers: { "content-type": "text/event-stream", "set-cookie": "hidden" } });
    }));
  };
  return { call, calls, data, entries, env };
}

test("broker grants one model and fixed Messages endpoints, streams without relaying credentials", async () => {
  const { call, calls } = fixture();
  const result = await call({ max_tokens: 6, stream: true }, undefined, "/v1/messages?beta=true");
  assert.equal(result.status, 200);
  assert.equal(await result.text(), "data: hello\n\n");
  assert.equal(result.headers.get("content-type"), "text/event-stream");
  assert.equal(result.headers.has("set-cookie"), false);
  assert.equal(calls[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].headers.get("x-api-key"), "provider-secret");
  assert.equal(calls[0].headers.has("authorization"), false);
  assert.equal(calls[0].headers.has("x-extra"), false);
  assert.equal((await call({}, undefined, "/v1/messages/count_tokens")).status, 200);
  assert.equal((await call({ max_tokens: 7 })).status, 429);
  assert.equal((await call({ max_tokens: 6 })).status, 200);
  assert.equal((await call({}, undefined, "/v1/messages/count_tokens")).status, 429);
  assert.equal(calls.length, 3);
});

test("broker denies out-of-scope, stopped, rotated and expired grants before fetch", async () => {
  const { call, calls, data, entries, env } = fixture();
  const body = { max_tokens: 1 };
  for (const token of ["session", "other"]) assert.equal((await call(body, token)).ok, false);
  assert.equal((await call(body, undefined, "/v1/files")).ok, false);
  assert.equal((await call({ ...body, model: "other" })).ok, false);
  assert.equal((await call({ max_tokens: -1 })).ok, false);
  assert.equal((await call({ ...body, tools: [{ type: "web_search_20250305", name: "web_search" }] })).ok, false);
  assert.equal((await call({ ...body, mcp_servers: [] })).ok, false);
  assert.equal((await call({ ...body, messages: [{ role: "user", content: [
    { type: "document", source: { type: "file", file_id: "private" } },
  ] }] })).ok, false);
  entries.set("record", { ...data, access: { llm: "new" } });
  assert.equal((await call(body)).ok, false);
  entries.set("record", { ...data, access: undefined });
  assert.equal((await call(body)).ok, false);
  entries.set("record", data);
  data.record.expiresAt = new Date(0).toISOString();
  assert.equal((await call(body)).ok, false);
  assert.deepEqual(calls, []);
  assert.equal(validInference({ ...policy, maxRequests: 0 }), false);
  assert.equal(validInference({ ...policy, model: "*" }), false);
  assert.equal(validInference({ ...policy, apiKey: env.PYLOT_ANTHROPIC_API_KEY }), false);
});

test("ambiguous upstream failure consumes the reservation and hides provider diagnostics", async () => {
  const { call } = fixture();
  const res = await call({ max_tokens: 12 }, undefined, undefined, () => { throw Error("provider-secret"); });
  assert.equal(res.status, 502);
  assert.doesNotMatch(await res.text(), /provider-secret/);
  assert.equal((await call({ max_tokens: 1 })).status, 429);
});

test("missing, invalid or misattributed accounting never recreates the allowance", async () => {
  const { call, calls, entries, env } = fixture();
  const valid = entries.get("inferenceUsage");
  for (const row of [undefined, null, {}, { ...valid, output: -1 }, { ...valid, requests: 1.5 },
    { ...valid, requests: 4 }, { ...valid, account: "other" }]) {
    entries.set("inferenceUsage", row);
    assert.equal((await call({ max_tokens: 1 })).status, 503);
    assert.equal(entries.get("inferenceUsage"), row);
  }
  entries.set("inferenceUsage", valid);
  delete env.PYLOT_USAGE_ACCOUNT;
  assert.equal((await call({ max_tokens: 1 })).status, 503);
  assert.equal(calls.length, 0);
});

async function loadWorker() {
  const { registerHooks } = await import("node:module");
  const hooks = registerHooks({ resolve(name, context, next) {
    return name === "cloudflare:workers" ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" }
      : next(name, context);
  } });
  return import("./worker.mjs").finally(() => hooks.deregister());
}

test("a scoped recipe cannot receive the native credential, even on a mixed Worker", async () => {
  const { PonyDevbox, default: worker } = await loadWorker();
  const { parseConfig, defaultConfig } = await import("./recipes.mjs");
  const recipe = { ...defaultConfig.recipes["claude-pony"], inference: policy };
  const id = "3ae4bd02-88b8-445e-9559-d4e9b0f33d7b";
  const row = { id, recipe: "edit", expiresAt: new Date(Date.now()+600000).toISOString() };
  const box = new PonyDevbox();
  const entries = new Map();
  let boot, claims = 0;
  box.ctx = {
    blockConcurrencyWhile: fn => fn(),
    storage: { get: k => entries.get(k), put: (k,v) => entries.set(k,v), setAlarm() {}, transaction(fn) { return fn(this); } },
    container: { running: true, start(opts) { boot = opts.env; }, setInactivityTimeout() {} },
  };
  const env = box.env = {
    DEVBOX_ACCESS: "a".repeat(64), CLAUDE_DEVBOX_OAUTH: "sk-ant-oat01-native",
    PYLOT_CONFIG: { recipes: { edit: recipe } }, PYLOT_USAGE_ACCOUNT: "test",
    REGISTRY: { getByName: () => ({ claim() { claims++; return { row }; } }) },
    PONY: { getByName: () => box },
  };
  const up = () => worker.fetch(new Request("https://worker.example/__devbox/up", {
    method: "POST", headers: { "x-devbox-access": env.DEVBOX_ACCESS }, body: JSON.stringify({ id, recipe: "edit" }),
  }), env);
  assert.equal((await up()).status, 412);
  assert.equal(claims, 0);
  env.PYLOT_RUNTIME_SHA256 = "a".repeat(64);
  assert.equal((await up()).status, 412);
  assert.equal(claims, 0);
  env.PYLOT_ANTHROPIC_API_KEY = "private-key-example";
  assert.equal((await up()).status, 202);
  const payload = JSON.parse(boot.DEVBOX_BOOT_PAYLOAD);
  assert.equal(payload.harnessAccess, "proxy");
  assert.equal(payload.model, policy.model);
  assert.equal(payload.env.PYLOT_INFERENCE_MODEL, policy.model);
  assert.equal(payload.llmToken, entries.get("record").access.llm);
  assert.notEqual(payload.llmToken, payload.sessionToken);
  assert.doesNotMatch(JSON.stringify(boot), /private-key-example|sk-ant-oat/);
  const call = (path, token) => worker.fetch(new Request("https://worker.example/__broker/" + id + "/v1/" + path,
    { method: "POST", headers: { authorization: "Bearer " + token }, body: "{}" }), env);
  assert.equal((await call("credentials/harness", payload.sessionToken)).status, 404);
  assert.equal((await call("llm/anthropic/v1/messages", payload.sessionToken)).status, 404);
  assert.equal((await call("llm/anthropic/v1/messages", payload.llmToken)).status, 400);
  const revoke = key => worker.fetch(new Request("https://worker.example/__devbox/revoke-inference", {
    method: "POST", headers: { "x-devbox-access": key }, body: JSON.stringify({ id }),
  }), env);
  assert.equal((await revoke("wrong")).status, 404);
  assert.equal((await revoke(env.DEVBOX_ACCESS)).status, 200);
  assert.equal((await revoke(env.DEVBOX_ACCESS)).status, 200);
  assert.equal((await call("llm/anthropic/v1/messages", payload.llmToken)).status, 404);
  assert.equal((await call("credentials/env", payload.sessionToken)).status, 200);
  assert.equal(box.ctx.container.running, true);
  for (const change of [{ profile: "fixture" }, { inference: null }, { inference: { ...policy, maxRequests: 0 } }]) {
    assert.throws(() => parseConfig({ recipes: { edit: { ...recipe, ...change } } }));
  }
});

test("two grants keep independent reservations across revoke, expiry, shutdown and replacement", async t => {
  const { PonyDevbox, default: worker } = await loadWorker();
  const { defaultConfig } = await import("./recipes.mjs");
  const recipe = { ...defaultConfig.recipes["claude-pony"], inference: policy };
  const origin = "https://worker.example", access = "a".repeat(64);
  const registry = { stop() {}, usage() {} };
  const boxes = new Map();
  const env = {
    DEVBOX_ACCESS: access, PYLOT_USAGE_ACCOUNT: "test", PYLOT_ANTHROPIC_API_KEY: "operator-marker",
    PYLOT_RUNTIME_SHA256: "a".repeat(64),
    REGISTRY: { getByName: () => registry }, PONY: { getByName: id => boxes.get(id) },
  };
  const create = async () => {
    const id = crypto.randomUUID(), entries = new Map(), box = new PonyDevbox();
    let token;
    box.env = env;
    box.ctx = {
      blockConcurrencyWhile: fn => fn(),
      storage: {
        get: key => structuredClone(entries.get(key)), put: (k, v) => entries.set(k, structuredClone(v)),
        delete: k => entries.delete(k), setAlarm() {}, deleteAlarm() {}, transaction(fn) { return fn(this); },
      },
      container: {
        running: true, start(opts) { token = JSON.parse(opts.env.DEVBOX_BOOT_PAYLOAD).llmToken; },
        setInactivityTimeout() {}, destroy() { this.running = false; },
      },
    };
    boxes.set(id, box);
    await box.start({ id, recipe: "edit", expiresAt: new Date(Date.now() + 60000).toISOString() }, recipe, origin);
    const ask = (bearer = token) => worker.fetch(new Request(origin + "/__broker/" + id + "/v1/llm/anthropic/v1/messages", {
      method: "POST", headers: { authorization: "Bearer " + bearer },
      body: JSON.stringify({ model: policy.model, messages: [], max_tokens: 3 }),
    }), env);
    return { id, token, entries, ask, box };
  };
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  let sends = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.startsWith(origin)) return worker.fetch(new Request(url, init), env);
    assert.equal(url, "https://api.anthropic.com/v1/messages");
    if (++sends === 1) {
      entered.resolve();
      await finish.promise;
    }
    return Response.json({ ok: true });
  });
  const provider = new CloudflareProvider({ origin, access });
  const a = await create(), b = await create();
  const read = box => provider.inferenceReceipt(box.id);
  assert.equal((await b.ask(a.token)).status, 404);
  const pending = a.ask();
  await entered.promise;
  await provider.revokeInference(a.id);
  assert.equal((await a.ask()).status, 404);
  assert.equal((await b.ask()).status, 200);
  finish.resolve();
  assert.equal((await pending).status, 200);
  const receipt = await read(a);
  assert.deepEqual(receipt, { id: a.id, account: "test", state: "revoked", model: policy.model,
    expiresAt: a.entries.get("record").record.expiresAt, requestsReserved: 1, maxRequests: 3,
    outputTokensReserved: 3, maxOutputTokens: 12 });
  assert.equal((await b.ask()).status, 200);
  assert.equal((await read(b)).requestsReserved, 2);
  b.entries.get("record").record.expiresAt = new Date(0).toISOString();
  assert.equal((await b.ask()).status, 404);
  assert.equal((await read(b)).state, "expired");
  await b.box.alarm();
  assert.equal((await read(b)).state, "stopped");
  assert.equal((await read(b)).outputTokensReserved, 6);
  const successor = await create();
  assert.equal((await successor.ask(b.token)).status, 404);
  assert.equal((await read(successor)).requestsReserved, 0);
  assert.equal((await successor.ask()).status, 200);
  assert.equal(sends, 4);
  env.PYLOT_USAGE_ACCOUNT = "different";
  await assert.rejects(read(successor), /No matching grant/);
  assert.equal((await successor.ask()).status, 503);
  assert.equal(sends, 4);
});
