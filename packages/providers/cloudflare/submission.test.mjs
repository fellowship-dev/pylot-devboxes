import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { CloudflareProvider } from "./provider.mjs";

const hooks = registerHooks({
  resolve(name, context, next) {
    return name === "cloudflare:workers"
      ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject {}" }
      : next(name, context);
  },
});
const { default: worker, PonyDevbox } = await import("./worker.mjs").finally(() => hooks.deregister());

const id = crypto.randomUUID(), requestId = crypto.randomUUID(), access = "a".repeat(64);
const origin = "https://worker.example";
const prompt = "private task text";

function fixture(runtime) {
  const entries = new Map([["record", {
    record: { id, expiresAt: new Date(Date.now() + 60000).toISOString() },
    recipe: { kind: "runtime", profile: "claude" }, access: { runtime: "fixture" },
  }]]);
  const storage = { get: key => entries.get(key), put: (key, value) => entries.set(key, value),
    transaction: fn => fn(storage) };
  const ledger = [];
  const env = {
    DEVBOX_ACCESS: access,
    REGISTRY: { getByName: () => ({ usage(action) { ledger.push(action); return true; } }) },
    PONY: { getByName() {
      const box = new PonyDevbox();
      box.ctx = { storage, container: { running: true, getTcpPort: () => ({ fetch: runtime }) } };
      box.env = env;
      return box;
    } },
  };
  return { entries, ledger, send: (url, init) => worker.fetch(new Request(url, init), env) };
}

test("replay after a lost client acknowledgement recovers one turn across object reactivation", async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  let attempts = 0;
  const { entries, ledger, send } = fixture(async req => {
    attempts++;
    started.resolve(await req.json());
    await finish.promise;
    return Response.json({ turnId: "one" });
  });
  t.mock.method(globalThis, "fetch", send);
  const submit = text => new CloudflareProvider({ origin, access }).submit(id, requestId, text);
  const lost = submit(prompt);
  assert.deepEqual(await Promise.race([started.promise, lost]), { prompt });
  await assert.rejects(submit(prompt), /unconfirmed/i);
  finish.resolve();
  // The next call uses a fresh client. Only the request that made the turn is told so.
  assert.deepEqual(await lost, { turnId: "one", created: true });
  assert.deepEqual(await submit(prompt), { turnId: "one", created: false });
  await assert.rejects(submit("different"), /different/i);
  assert.equal(attempts, 1);
  assert.deepEqual(ledger, ["begin", "accepted"]);
  assert.equal(JSON.stringify([...entries]).includes(prompt), false);
});

test("a missing runtime acknowledgement never dispatches a second turn", async t => {
  let attempts = 0;
  const { send } = fixture(async () => { attempts++; throw new Error("disconnected"); });
  t.mock.method(globalThis, "fetch", send);
  const provider = new CloudflareProvider({ origin, access });
  await assert.rejects(provider.submit(id, requestId, prompt));
  await assert.rejects(provider.submit(id, requestId, prompt), /unconfirmed/i);
  assert.equal(attempts, 1);
});

test("an older Worker cannot silently process a keyed prompt as an ordinary submission", async t => {
  const paths = [];
  t.mock.method(globalThis, "fetch", async url => {
    paths.push(new URL(url).pathname);
    return new Response(null, { status: 404 });
  });
  const provider = new CloudflareProvider({ origin, access });
  await assert.rejects(provider.submit(id, requestId, prompt), /upgrade/i);
  assert.deepEqual(paths, ["/__devbox/submit"]);
});

test("cancel forwards the turn ID and the reason, and requires the operator", async () => {
  const paths = [], bodies = [];
  const { send } = fixture(async req => {
    paths.push(new URL(req.url).pathname);
    bodies.push(await req.text());
    return Response.json({ turnId: "one", status: "aborted" });
  });
  const abort = (key, body) => send(origin + "/v1/turns/one/abort", {
    method: "POST", headers: { "x-devbox-id": id, "x-devbox-access": key }, body,
  });
  assert.equal((await abort("wrong")).status, 404);
  assert.deepEqual(await (await abort(access)).json(), { turnId: "one", status: "aborted" });
  const reason = JSON.stringify({ reason: "superseded" });
  assert.equal((await abort(access, reason)).status, 200);
  assert.deepEqual([paths, bodies], [["/v1/turns/one/abort", "/v1/turns/one/abort"], ["", reason]]);
});
