import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { execRequest, verifyReleases, failedBuild, parseBuildCommand, runBuildCommand } from "./build-cli.mjs";
import { CloudflareProvider } from "./provider.mjs";

const origin = "https://worker.example.org";
const access = "a".repeat(64);
const bakeAccess = "b".repeat(64);
const recipe = "integration-fixture";
const buildId = randomUUID();
const candidate = { recipe, buildId, fingerprint: "c".repeat(64), state: "building", active: false };
const active = { ...candidate, state: "active", active: true };

function mockControl(t, replies) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, body, headers, redirect } = init;
    assert.ok(url.startsWith(origin + "/__devbox/"));
    assert.equal(redirect, "error");
    assert.equal(headers["x-devbox-access"], access);
    calls.push({ path: url.slice(origin.length), method, payload: body && JSON.parse(body), operator: headers["x-bake-access"] });
    const reply = replies.shift();
    assert.ok(reply, "unexpected control request");
    return reply instanceof Response ? reply : Response.json(reply);
  });
  const provider = new CloudflareProvider({ origin, access, bakeAccess });
  const run = (command, ...args) => runBuildCommand(provider, parseBuildCommand(command, args), async () => {});
  return { calls, provider, run };
}

test("check-only can return needed without submitting a build", async t => {
  const { calls, run } = mockControl(t, [{ build: null, needed: true }]);
  assert.deepEqual(await run("build", recipe, "--check"), { build: null, needed: true });
  assert.deepEqual(calls, [{ path: "/__devbox/build", method: "POST", payload: { recipe, check: true }, operator: bakeAccess }]);
});

test("wait follows one request ID and the requested candidate through concurrent completions", async t => {
  const { calls, run } = mockControl(t, [
    { build: candidate },
    { builds: [{ ...active, buildId: randomUUID() }, candidate] },
    { builds: [{ ...candidate, state: "verified", containerSnapshot: "private" }] },
  ]);
  const result = await run("build", recipe, "--wait");
  assert.equal(result.build.buildId, buildId);
  assert.equal(result.build.state, "verified");
  assert.ok(!JSON.stringify(result).includes("private"));
  assert.equal(failedBuild(result), false);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].payload.requestId, /^[a-f0-9-]{36}$/);
  assert.ok(calls.every(c => c.operator === bakeAccess));
  for (const entry of calls.slice(1)) {
    assert.equal(entry.path, "/__devbox/builds?recipe=" + recipe);
    assert.equal(entry.method, "GET");
    assert.equal(entry.payload, undefined);
  }
});

test("wait preserves terminal failures and never substitutes another build", async t => {
  const { run } = mockControl(t, [
    { build: candidate }, { builds: [{ ...candidate, state: "quarantined" }] },
    { build: { ...candidate, state: "failed" } },
    { build: candidate }, { builds: [{ ...active, buildId: randomUUID() }] },
    { builds: [{ ...active, recipe: "other" }] },
  ]);
  assert.ok(failedBuild(await run("build", recipe, "--wait")));
  assert.ok(failedBuild(await run("build", recipe, "--wait")));
  await assert.rejects(run("build", recipe, "--wait"), /missing from inventory/);
  await assert.rejects(run("builds", recipe), /identity/);
});

test("require a distinct operator binding and avoid reflecting Worker error bodies", async t => {
  const { calls, run } = mockControl(t, [
    Response.json({ error: bakeAccess }, { status: 409 }),
    { build: { ...candidate, fingerprint: access } },
  ]);
  for (const binding of [undefined, "", access, "short"]) {
    const provider = new CloudflareProvider({ origin, access, bakeAccess: binding });
    await assert.rejects(provider.builds(recipe), /separate/);
    await assert.rejects(provider.build({ recipe }), /separate/);
    await assert.rejects(provider.selectBuild("promote", recipe, buildId), /separate/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(run("rollback", recipe, buildId), { message: "Cloudflare build control returned HTTP 409" });
  await assert.rejects(run("build", recipe), { message: "Invalid Cloudflare build response" });
});

test("promote and rollback must select the named build and confirm activation", async t => {
  const { calls, run } = mockControl(t, [
    { build: active }, { build: active }, { build: candidate }, { build: { ...active, buildId: randomUUID() } },
  ]);
  for (const command of ["promote", "rollback"]) {
    assert.equal((await run(command, recipe, buildId)).build.active, true);
    assert.deepEqual(calls.at(-1), {
      method: "POST", path: "/__devbox/" + command, payload: { recipe, buildId }, operator: bakeAccess,
    });
  }
  await assert.rejects(run("promote", recipe, buildId), /confirm selection/);
  await assert.rejects(run("rollback", recipe, buildId), /identity/);
});

test("up keeps ordinary requests unprivileged and rejects ignored pins", async t => {
  const id = randomUUID();
  const { provider, calls } = mockControl(t, [
    { id, running: true }, { id, running: true, buildId }, { id, running: true },
  ]);
  await provider.create({ devboxId: id, recipe });
  const parsed = parseBuildCommand("up", [recipe, "--wait", "--build", buildId]);
  assert.equal(parsed.wait, true);
  await provider.create({ devboxId: id, ...parsed });
  assert.deepEqual(calls.map(c => c.payload), [{ id, recipe }, { id, recipe, buildId }]);
  assert.ok(calls.every(c => c.operator === undefined));
  await assert.rejects(provider.create({ devboxId: id, recipe, buildId }), /did not confirm/);
});

test("a label is checked before anything is sent and travels with the start", async t => {
  const id = randomUUID(), longest = "a".repeat(160);
  const { provider, calls } = mockControl(t, [{ id, running: true, label: "run-42" }]);
  await provider.create({ devboxId: id, ...parseBuildCommand("up", [recipe, "--label", "run-42"]) });
  assert.deepEqual(calls[0].payload, { id, recipe, label: "run-42" });
  assert.equal(parseBuildCommand("up", [recipe, "--label", longest]).label, longest);
  for (const label of ["", "two words", "-x", "quote\"", "line\nbreak", longest + "a"]) {
    assert.throws(() => parseBuildCommand("up", [recipe, "--label=" + label]), /Invalid --label/);
  }
});

test("unsupported arguments and raw snapshot handles never reach the Worker", async t => {
  const { calls, provider, run } = mockControl(t, []);
  for (const args of [
    ["build", recipe, "--wait", "--check"], ["builds", recipe, "--wait"], ["build", recipe, "--snapshot", "handle"],
    ["promote", recipe], ["rollback", recipe, buildId, "extra"], ["up", recipe, "--build", buildId, "--build", buildId],
  ]) assert.throws(() => parseBuildCommand(args[0], args.slice(1)));
  await assert.rejects(run("promote", recipe, "handle"), /Invalid build/);
  await assert.rejects(provider.create({ devboxId: randomUUID(), recipe, buildId: "handle" }), /Invalid build/);
  assert.equal(calls.length, 0);
});

test("retain operator reconciliation and cleanup evidence without snapshot handles", async t => {
  const receipt = { ...active, previous: false, pinned: true, cleanupCandidate: false, generation: 2,
    validation: true, cleanedAt: 1234, requestId: randomUUID(), phases: { builder: 1, verified: 1234 },
    provider: "cloudflare", costUsd: null, meterComplete: false };
  const { run } = mockControl(t, [
    { builds: [{ ...receipt, handle: { id: "private" }, scope: "private" }] },
    { builds: [{ ...receipt, phases: { builder: { handle: "private" } } }] },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(await run("builds", recipe))), { builds: [receipt] });
  await assert.rejects(run("builds", recipe), /Invalid Cloudflare build receipt/);
});

test("manual refresh is explicit and never combines with check", async t => {
  const { calls, run } = mockControl(t, [{ build: candidate }]);
  await run("build", recipe, "--refresh");
  assert.equal(calls[0].payload.refresh, true);
  assert.throws(() => parseBuildCommand("build", [recipe, "--refresh", "--check"]));
});

test("verify exercises both provider handles, cleans lost starts and detects pointer races", async () => {
  for (const fault of ["none", "lost", "rollback", "cleanup"]) {
    const stopped = [];
    let current;
    let generation = 1;
    const previous = { ...candidate, buildId: randomUUID(), previous: true };
    const receipt = await verifyReleases({
      builds: () => ({ builds: [active, previous].map(row => ({ ...row, generation })) }),
      create: ({ buildId }) => {
        current = buildId;
        if (fault === "lost" && current === active.buildId) throw new Error("lost");
      },
      get: id => ({ id, buildId: current, recipe, profile: "fixture", state: "ready" }),
      terminate: id => {
        stopped.push(id);
        if (fault === "rollback") generation++;
        return { verified: fault !== "cleanup" };
      },
    }, recipe);
    assert.equal(receipt.verified, fault === "none");
    assert.equal(new Set(stopped).size, fault === "cleanup" ? 1 : 2);
  }
});

test("a start refused for absent recipe secrets names them instead of the Claude binding", async t => {
  const { provider } = mockControl(t, [
    Response.json({ error: "Missing recipe secrets: RECIPE_SITE_DEPLOY" }, { status: 412 }),
    Response.json({ error: "CLAUDE_DEVBOX_OAUTH is required" }, { status: 412 }),
  ]);
  await assert.rejects(provider.create({ devboxId: randomUUID(), recipe: "site" }), /lacks secrets this recipe names\. Missing recipe secrets: RECIPE_SITE_DEPLOY/);
  await assert.rejects(provider.create({ devboxId: randomUUID(), recipe: "site" }), /CLAUDE_DEVBOX_OAUTH/);
});

test("reserve the full restart walk and teardown window only on fixture consumers", () => {
  const argv = ["bash", "/opt/fixture/hook.sh", "restart-walk"];
  const box = { profile: "fixture", expiresAt: new Date(300000).toISOString() };
  assert.deepEqual(execRequest(argv, box, 0), { argv, timeoutSeconds: 300 });
  assert.throws(() => execRequest(argv, box, 1), /five minutes/);
  assert.equal(execRequest(argv, { ...box, profile: "claude" }, 0).timeoutSeconds, 60);
  assert.equal(execRequest(["true"], box, 0).timeoutSeconds, 60);
});
