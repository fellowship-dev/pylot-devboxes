import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { OPEN_SEO_REVISION, replay } from "./openseo-replay.js";

const file = "src/client/features/reports/format.ts";
const testFile = "src/client/features/reports/format.test.mjs";
const test = `import assert from "node:assert/strict";
import { test } from "node:test";
import { reportKind } from "./format.ts";

test("show URL and API in capitals", () => {
  assert.equal(reportKind({ skill: "seo-url-api" }).label, "SEO URL API");
});
`;
const testPatch = `diff --git a/${testFile} b/${testFile}
new file mode 100644
--- /dev/null
+++ b/${testFile}
@@ -0,0 +1,${test.trimEnd().split("\n").length} @@
${test.trimEnd().split("\n").map(line => "+" + line).join("\n")}
`;

const prompt = `In the disposable OpenSEO checkout at ${OPEN_SEO_REVISION}, fix the failing ${testFile}.
Only edit ${file}. Insert api immediately after ai and url after serp in ACRONYMS,
matching the existing formatting and alphabetical order. Run node --test ${testFile}.
No other edits, commits, installs, network or credentials. Finish within two minutes.`;

// Run in the guest. Verify the reviewed blobs before importing the formatter.
// Return a fixed label only, never model output or guest-supplied code.
const verify = `
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const prepare = process.argv[1] === "prepare";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();
assert.equal(git("rev-parse", "HEAD"), "${OPEN_SEO_REVISION}");
assert.match(git("config", "--get", "remote.origin.url"), /^https:\\/\\/github\\.com\\/every-app\\/open-seo(?:\\.git)?$/);
assert.ok(process.version.startsWith("v24."));
const path = "${testFile}";
const source = "${file}";
const test = ${JSON.stringify(test)};
assert.equal(git("status", "--porcelain", "--untracked-files=all"), prepare ? "" : " M " + source + "\\n?? " + path);
assert.ok(lstatSync(source).isFile());
assert.equal(git("hash-object", "--no-filters", source), prepare ?
  "b5c5506a57e8fb535ea6da35539d5644956a53ad" : "d54a3addb6a75f936d14611f13750126e4bf41a1");
if (prepare) writeFileSync(path, test, { flag: "wx" });
assert.ok(lstatSync(path).isFile());
assert.equal(readFileSync(path, "utf8"), test);
const { reportKind } = await import("./" + source);
const label = reportKind({skill:"seo-url-api"}).label;
const tests = spawnSync(process.execPath, ["--test", "--test-reporter=tap", path,
  "scripts/celld/runtime/crawl-gateway.test.mjs"], { encoding: "utf8", timeout: 30000 });
assert.equal(tests.status, prepare ? 1 : 0);
assert.match(tests.stdout, /^# tests 5$/m);
assert.match(tests.stdout, prepare ? /^# pass 4$/m : /^# pass 5$/m);
if (prepare) assert.match(tests.stdout, /^not ok [0-9]+ - show URL and API in capitals$/m);
console.log(label);
`;

type Run = (args: string[], timeout: number, signal?: AbortSignal) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
const cli = fileURLToPath(new URL("../cloudflare/cli.mjs", import.meta.url));
/** `held` is the PYLOT_ANALYTICS of Counts.around: if usage counts were on when this command began, it sends them once, at its end. */
const companion = (held: string): Run => (args, timeout, signal) => new Promise(resolve => {
  // Its own checks in the box are not anyone's command.
  const env = { ...process.env, PYLOT_ANALYTICS: args[0] === "exec" ? "off" : held };
  execFile(process.execPath, [cli, "devbox", ...args], { timeout, signal, env, maxBuffer: 2 ** 20 },
    (error, stdout, stderr) => resolve({ ok: !error, stdout: stdout.trim(), stderr }));
});

export const liveTrialHolding = (held: string) => runLiveTrial(companion(held));

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export async function runLiveTrial(run: Run = companion("off")) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const deadline = Date.now() + 360_000;
  const call = (args: string[], timeout: number) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || controller.signal.aborted) throw new Error("Live trial interrupted or timed out.");
    return run(args, Math.min(remaining, timeout), controller.signal);
  };
  let boxId = "";
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    // The client waits up to 180 s for a slot, and then at least 60 s for the boot.
    const started = await call(["up", "claude-openseo", "--wait"], 250_000);
    boxId = started.stderr.match(/^Starting (\S+)$/m)?.[1] ?? started.stdout;
    if (!started.ok || !uuid.test(boxId) || boxId !== started.stdout)
      throw new Error("Live trial couldn't start. Check your Cloudflare profile and claude-openseo recipe.");
    const status = await call(["status", boxId, "--json"], 15_000);
    const box = status.ok ? JSON.parse(status.stdout) : null;
    if (box?.id !== boxId || box.state !== "ready" || box.recipe !== "claude-openseo" || box.profile !== "claude")
      throw new Error("Live trial requires the configured Claude recipe.");
    const check = async (phase: string, label: string) => {
      const result = await call(["exec", boxId, "--", "node", "--input-type=module", "-e", verify, phase], 55_000);
      if (!result.ok || result.stdout !== label) throw new Error("Live trial could not verify the " + phase + " step.");
    };
    await check("prepare", "SEO url api");
    const request = ["submit-once", boxId, randomUUID(), prompt];
    let submitted = await call(request, 20_000);
    if (!submitted.ok) submitted = await call(request, 20_000);
    const turnId = submitted.stdout;
    if (!submitted.ok || !uuid.test(turnId)) throw new Error("Live trial submission failed.");
    if (!(await call(["wait", boxId, turnId], 180_000)).ok) throw new Error("Live trial agent did not finish.");
    await check("repair", "SEO URL API");
    return { mode: "live", boxId, turnId, before: "SEO url api", after: "SEO URL API",
      verified: true, passed: 5, patch: replay().patch + testPatch };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Live trial ")) throw err;
    throw new Error("Live trial failed. Check your Cloudflare setup.");
  } finally {
    try {
      if (uuid.test(boxId)) {
        const down = await run(["down", boxId], 45_000);
        if (!down.ok || down.stdout !== boxId + " terminated")
          throw new Error("Live trial cleanup unconfirmed. Run node " + JSON.stringify(cli) + " devbox down " + boxId +
            " (or, with the Cloudflare launcher on PATH, pylot devbox --provider cloudflare down " + boxId + ")");
      }
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
}
