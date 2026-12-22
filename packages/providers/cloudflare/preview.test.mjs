import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { CloudflareProvider, protectForward } from "./provider.mjs";
import { parseConfig, defaultConfig } from "./recipes.mjs";

const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "cloudflare:workers") return next(name, context);
    return { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx){this.ctx=ctx} }" };
  },
});
const { default: worker, PonyDevbox, runtimeBoot } = await import("./worker.mjs").finally(() => hooks.deregister());
const recipe = { ...defaultConfig.recipes["runtime-probe"], browser: "chromium", previewPort: 3000 };
const access = "a".repeat(64);
const origin = "https://worker.invalid";

function fixture(id, app) {
  const data = { record: { id, expiresAt: new Date(Date.now() + 60000).toISOString() },
    access: { runtime: "runtime-only" }, recipe };
  const box = new PonyDevbox({
    blockConcurrencyWhile: fn => fn(),
    storage: { getAlarm: async () => null, get: async () => data },
    container: { running: true, getTcpPort(port) {
      assert.equal(port, recipe.previewPort);
      return { fetch(req) {
        for (const key of ["x-devbox-access", "x-devbox-id", "x-devbox-preview", "x-devbox-app-port", "x-bake-access"])
          assert.equal(req.headers.has(key), false);
        assert.notEqual(req.headers.get("authorization"), "Bearer runtime-only");
        return app(req);
      } };
    } },
  }, {});
  return { DEVBOX_ACCESS: access, REGISTRY: { getByName: () => ({}) },
    PONY: { getByName(key) { assert.equal(key, id); return box; } } };
}

async function endpoint(id) {
  const provider = new CloudflareProvider({ access, origin });
  provider.get = async () => ({ id, state: "ready", port: 8080, previewPort: 3000 });
  await assert.rejects(provider.endpointForPort(id, 4000));
  assert.equal((await provider.runtimeEndpoint(id)).headers["x-devbox-app-port"], undefined);
  return provider.endpointForPort(id, 3000);
}

test("runtime recipe declares one app port distinct from control, Chromium opt-in only", () => {
  const validate = app => parseConfig({ recipes: { app } });
  validate(recipe);
  for (const previewPort of [22, 8080, 65536, "3000", 3100.5]) assert.throws(() => validate({ ...recipe, previewPort }));
  assert.throws(() => validate({ ...defaultConfig.recipes.pony, previewPort: 3000 }));
  assert.throws(() => validate({ ...recipe, browser: "other" }));
  assert.doesNotMatch(runtimeBoot(), /chromium/);
  assert.match(runtimeBoot(undefined, undefined, "fixture", recipe.browser), /chromium fontconfig fonts-liberation fonts-noto-core fonts-noto-cjk/);
});

test("Worker verifies access and declared port, excludes internal paths and preserves application login", async () => {
  const id = crypto.randomUUID();
  const { headers } = await endpoint(id);
  const env = fixture(id, req => new Response(req.headers.get("authorization")));
  const send = (path, extra) => worker.fetch(new Request(origin + path, { headers: { ...headers, ...extra } }), env);
  for (const extra of [{ "x-devbox-access": "wrong" }, { "x-devbox-app-port": "8080" },
    { "x-devbox-app-port": "3001" }, { "x-devbox-preview": "0" }]) assert.equal((await send("/", extra)).status, 404);
  for (const path of ["/__broker/" + id + "/v1/credentials/harness", "/__devbox/status"])
    assert.equal((await send(path, { authorization: "app" })).status, 404);
  assert.equal(await (await send("/", { authorization: "app" })).text(), "app");
});

test("two isolated Chromium logins see their own forwarded app and actual Latin and CJK glyphs",
  { skip: !process.env.PYLOT_BROWSER_TEST, timeout: 60000 }, async t => {
    const { chromium } = await import("/tmp/browser/node_modules/playwright/index.mjs");
    const { startForward } = await import("../../cli/src/forward.ts");
    const browser = await chromium.launch({ executablePath: "/usr/bin/chromium" });
    t.after(() => browser.close());
    async function login(name) {
      const id = crypto.randomUUID();
      const cookie = "session=" + crypto.randomUUID();
      const env = fixture(id, async req => {
        if (req.method === "POST") {
          const form = new URLSearchParams(await req.text());
          if (form.get("user") !== name || form.get("password") !== "fixture-" + name) return new Response(null, { status: 401 });
          return new Response(null, { status: 303, headers: {
            location: "/", "set-cookie": cookie + "; HttpOnly; SameSite=Strict; Path=/",
          } });
        }
        const loggedIn = req.headers.get("cookie") === cookie;
        return new Response(loggedIn ? '<p style="font-family:Liberation Sans,Noto Sans CJK SC">Árbol 你好 ' + name + '</p>'
          : '<form method="post"><input name="user"><input name="password" type="password"><button>Sign in</button></form>', { headers: { "content-type": "text/html; charset=utf-8" } });
      });
      const server = createServer(async (req, res) => {
        const response = await worker.fetch(new Request(origin + req.url, {
          method: req.method, headers: req.headers, body: req.method === "POST" ? await text(req) : undefined,
        }), env);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => server.close());
      const ep = await endpoint(id);
      const handle = await startForward({ endpoint: async () => ({ ...ep, baseUrl: "http://127.0.0.1:" + server.address().port }) });
      protectForward(handle, true);
      t.after(() => handle.close());
      const blocked = await fetch(handle.url, { headers: { origin: "https://unrelated.invalid" } });
      assert.equal(blocked.status, 404);
      const page = await browser.newPage();
      await page.goto(handle.url);
      await page.fill('[name="user"]', name);
      await page.fill('[name="password"]', "fixture-" + name);
      await page.getByRole("button").click();
      await page.waitForSelector("p");
      return { name, page };
    }
    const sessions = await Promise.all(["Alice", "Bob"].map(login));
    for (const { name, page } of sessions) {
      await page.reload();
      assert.equal(await page.locator("p").textContent(), "Árbol 你好 " + name);
      const session = await page.context().newCDPSession(page);
      await session.send("DOM.enable");
      await session.send("CSS.enable");
      const { root } = await session.send("DOM.getDocument");
      const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector: "p" });
      const { fonts } = await session.send("CSS.getPlatformFontsForNode", { nodeId });
      assert.ok(fonts.some(f => f.familyName === "Liberation Sans" && f.glyphCount > 0), JSON.stringify(fonts));
      assert.ok(fonts.some(f => f.familyName.startsWith("Noto Sans CJK") && f.glyphCount === 2), JSON.stringify(fonts));
      console.log(name, fonts);
    }
  });
