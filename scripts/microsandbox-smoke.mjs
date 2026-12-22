import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createMicrosandboxClient, createProvider, SANDBOX_PREFIX } from "@pylot-devboxes/provider-microsandbox";

const version = JSON.parse(readFileSync("node_modules/microsandbox/package.json")).version;
assert.equal(version, "0.7.8");
const devboxId = randomUUID();
const name = SANDBOX_PREFIX + devboxId;
const imageRef = "pylot-devboxes/smoke:trial";
const client = createMicrosandboxClient();
const home = mkdtempSync(join(tmpdir(), "pylot-smoke-"));
const provider = await createProvider({ client, stateDir: join(home, ".pylot-devboxes"),
  command: ["/usr/local/bin/node", "/trial/microsandbox-guest.mjs"] });
await client.loadImage(process.argv[2], imageRef);
const source = createHash("sha256").update(readFileSync("packages/providers/cloudflare/build-cli.mjs")).digest("hex");

async function waitForGuest({ baseUrl, headers }) {
  assert.equal(new URL(baseUrl).hostname, "127.0.0.1");
  for (let i = 0; i < 90; i++) {
    const response = await fetch(baseUrl, { headers, redirect: "error", signal: AbortSignal.timeout(2000) })
      .catch(() => undefined);
    if (response) {
      assert.equal(response.status, 200);
      const receipt = await response.json();
      assert.equal(receipt.id, devboxId);
      assert.equal(receipt.source, source);
      assert.equal(receipt.exit, 0);
      assert.ok(receipt.tests > 0);
      assert.equal(receipt.passed, receipt.tests);
      return receipt;
    }
    await sleep(1000);
  }
  throw new Error("Guest did not return a test receipt");
}

const lifetime = 60;
let receipt, stoppedAfterSeconds;
try {
  const started = Date.now();
  await provider.create({
    devboxId, recipe: { name: "smoke", maxLifetimeSeconds: lifetime }, imageRef, harness: "claude",
    maxLifetimeSeconds: lifetime, idleSuspendSeconds: 0,
    resources: { vcpu: 1, memoryMiB: 1024 }, bootPayload: JSON.stringify({ devboxId }),
  });
  receipt = await waitForGuest(await provider.endpoint(devboxId));
  assert.equal((await client.get(name))?.status, "running");
  assert.match(receipt.processMarker, /^[a-f0-9-]{36}$/);
  await provider.suspend(devboxId);
  assert.equal((await client.get(name))?.status, "paused");
  await provider.resume(devboxId);
  assert.deepEqual(await waitForGuest(await provider.endpoint(devboxId)), receipt);
  assert.equal((await client.get(name))?.status, "running");
  console.log("Same process confirmed after resident pause and resume");

  await provider.suspend(devboxId);
  assert.equal((await client.get(name))?.status, "paused");
  const deadline = started + (lifetime + 25) * 1000;
  while (Date.now() < deadline && (await client.get(name))?.status === "paused") await sleep(1000);
  stoppedAfterSeconds = (Date.now() - started) / 1000;
  assert.ok(stoppedAfterSeconds >= lifetime, "VM exited before the lifetime cap");
  assert.equal((await client.get(name))?.status, "stopped");
  assert.equal((await provider.get(devboxId))?.state, "terminating");
  await assert.rejects(provider.endpoint(devboxId), { name: "DevboxNotFoundError" });
  const down = spawnSync(process.execPath, ["packages/cli/dist/bin.js", "devbox", "down", devboxId], {
    env: { ...process.env, HOME: home, PYLOT_DEVBOXES_PROVIDER: "microsandbox" },
    stdio: "inherit", timeout: 60_000,
  });
  assert.equal(down.status, 0, "CLI down failed");
  assert.equal(await client.get(name), undefined, "CLI down left a stopped VM");
} catch (error) {
  // Inspect the disposable guest before terminate removes its logs. Keep
  // diagnostics restricted to host errors, never the boot environment.
  const logs = spawnSync("node_modules/.bin/msb", ["logs", name, "--source", "system", "--tail", "80"], {
    timeout: 10_000, encoding: "utf8",
  });
  for (const line of (logs.stdout + "\n" + logs.stderr).split("\n")) {
    if (/panic|abort|kvm|krun|failed|error|denied|unsupported|warning/i.test(line) &&
        !/token|secret|auth|payload|env|bearer/i.test(line)) console.error(line.slice(0, 400));
  }
  throw error;
} finally {
  if (await client.get(name)) await provider.terminate(devboxId);
  assert.equal(await client.get(name), undefined, "VM still present after terminate");
}
assert.equal((await provider.get(devboxId))?.state, "terminated");
console.log(JSON.stringify({ status: "verified", version, revision: process.env.GITHUB_SHA, receipt, sameProcessAfterWake: true, stoppedAfterSeconds, cliDown: true, terminated: true }));
