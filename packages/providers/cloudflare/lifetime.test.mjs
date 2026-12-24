import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx){this.ctx=ctx} }" };
  },
});
const { PonyDevbox } = await import("./worker.mjs").finally(() => hooks.deregister());

test("recreating a Durable Object retains the original container through its remaining lease only", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const deadline = Date.now() + 600000;
  let survivesUntil, init;
  const container = {
    running: true,
    async setInactivityTimeout(ms) { survivesUntil = Date.now() + ms; },
  };
  const ctx = {
    container, storage: { getAlarm: async () => deadline },
    blockConcurrencyWhile(fn) { init = fn(); return init; },
  };
  for (const elapsed of [120000, 310000]) {
    t.mock.timers.tick(elapsed);
    survivesUntil = undefined;
    new PonyDevbox(ctx, {});
    await init;
    assert.equal(survivesUntil, deadline);
  }
  container.running = false;
  survivesUntil = undefined;
  new PonyDevbox(ctx, {});
  await init;
  assert.equal(survivesUntil, undefined);
});

test("status counts down a bounded lease and never reports time on a stopped box", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 });
  const record = { createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 720000).toISOString() };
  const { default: worker } = await import("./worker.mjs");
  const id = "3ae4bd02-88b8-445e-9559-d4e9b0f33d7b";
  const row = { ...record, id };
  const env = {
    DEVBOX_ACCESS: "a".repeat(64),
    REGISTRY: { getByName: () => ({
      list: ({ active } = {}) => active && row.stoppedAt ? [] : [row],
      get: wanted => wanted === id ? row : undefined, byIds: ids => ids.includes(id) ? [row] : [],
    }) },
    PONY: { getByName: () => ({ status: () => ({ ...row, state: "ready" }) }) },
  };
  const read = async query => {
    const response = await worker.fetch(new Request("https://worker.test/__devbox/status?" + query,
      { headers: { "x-devbox-access": env.DEVBOX_ACCESS } }), env);
    assert.equal(response.status, 200);
    return response.json();
  };
  t.mock.timers.tick(90000);
  assert.equal((await read("id=" + id)).devbox.remainingSeconds, 630);
  t.mock.timers.tick(10000);
  assert.equal((await read("")).devboxes[0].remainingSeconds, 620);
  row.stoppedAt = new Date().toISOString();
  assert.equal((await read("all=1")).devboxes[0].remainingSeconds, 0);
});
