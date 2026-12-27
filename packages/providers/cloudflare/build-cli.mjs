import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { validAccount } from "./usage.mjs";

const commands = {
  build: { refresh: { type: "boolean" }, check: { type: "boolean" }, wait: { type: "boolean" } },
  builds: {},
  promote: {},
  rollback: {},
  up: { build: { type: "string" }, label: { type: "string" }, wait: { type: "boolean" },
    "no-wait-for-slot": { type: "boolean" }, "down-on-failure": { type: "boolean" } },
};

export function checkLabel(label) {
  if (label === undefined || validAccount(label)) return;
  throw new Error("Invalid --label. Use 1 to 160 letters, digits and _ . : @ + -, starting with a letter, digit or _");
}

export function parseBuildCommand(command, args) {
  if (!Object.hasOwn(commands, command)) return;
  const { values, positionals, tokens } = parseArgs({ args, options: commands[command], allowPositionals: true, tokens: true });
  const names = tokens.filter(token => token.kind === "option").map(token => token.name);
  const selection = command === "promote" || command === "rollback";
  if (new Set(names).size !== names.length || positionals.length !== (selection ? 2 : 1) ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(positionals[0]) || (values.check && (values.wait || values.refresh)) ||
      (values["down-on-failure"] && !values.wait)) {
    throw new Error("Invalid " + command + " arguments. Run pylot-cloudflare devbox --help");
  }
  checkLabel(values.label);
  return { command, recipe: positionals[0], buildId: selection ? positionals[1] : values.build,
    refresh: values.refresh, check: values.check, wait: values.wait, label: values.label,
    noWaitForSlot: values["no-wait-for-slot"], downOnFailure: values["down-on-failure"] };
}

const failures = new Set(["failed", "quarantined"]);
const terminal = new Set(["verified", "active", ...failures]);

export async function runBuildCommand(provider, { command, recipe, buildId, check, refresh, wait }, pause = sleep) {
  if (command === "builds") return provider.builds(recipe);
  if (command !== "build") return provider.selectBuild(command, recipe, buildId);

  // Submit exactly once. The request ID remains usable for manual reconciliation
  // even if the Worker accepted the operation but the transport lost its reply.
  const requestId = check ? undefined : randomUUID();
  if (requestId) console.error("Build request " + requestId);
  const response = await provider.build({ recipe, check, refresh, requestId });
  if (!wait) return response;
  let { build } = response;
  const id = build.buildId;
  const deadline = Date.now() + 3_600_000;
  while (!terminal.has(build.state)) {
    if (Date.now() >= deadline) throw new Error("Build " + id + " still pending. Inspect builds " + recipe);
    await pause(3000);
    const { builds } = await provider.builds(recipe);
    build = builds.find(row => row.buildId === id);
    if (!build) throw new Error("Build " + id + " missing from inventory. Reconcile before retrying.");
  }
  return { build };
}

export function failedBuild(result) {
  return failures.has(result.build?.state);
}

// This deliberately uses real, pinned consumers. The registry cannot certify
// that either provider-side snapshot still exists just by reading metadata.
export async function verifyReleases(provider, recipe, pause = sleep) {
  const { builds } = await provider.builds(recipe);
  const selected = builds.filter(row => row.active || row.previous);
  if (selected.filter(row => row.active).length !== 1) throw new Error("No active build");
  const results = [];
  for (const { buildId, active } of selected) {
    const id = randomUUID();
    const result = { buildId, active, boxId: id, ready: false, cleanup: false };
    results.push(result);
    console.error("Verifying " + buildId + " on " + id);
    try {
      await provider.create({ devboxId: id, recipe, buildId });
      const deadline = Date.now() + 180000;
      while (Date.now() < deadline) {
        const box = await provider.get(id);
        if (box?.id !== id || box.buildId !== buildId || box.recipe !== recipe || box.profile !== "fixture") break;
        if (box.state === "ready") { result.ready = true; break; }
        if (box.state !== "booting") break;
        await pause(1500);
      }
    } catch { /* A lost acknowledgement still requires cleanup by the preallocated ID. */ }
    finally {
      try { result.cleanup = (await provider.terminate(id)).verified === true; }
      catch { /* Leave the exact ID visible for reconciliation. */ }
    }
    if (!result.cleanup) break;
  }
  const after = (await provider.builds(recipe)).builds.filter(row => row.active || row.previous);
  const stable = after.length === selected.length && selected.every(row => after.some(next =>
    next.buildId === row.buildId && next.active === row.active && next.generation === row.generation));
  return { results, verified: stable && results.length === selected.length && results.every(row => row.ready && row.cleanup) };
}

// The fixture owns shutdown, readiness, Chromium and cleanup in one exec.
export function execRequest(argv, box, now = Date.now()) {
  if (box.profile !== "fixture" || argv.length !== 3 || argv[0] !== "bash" ||
      argv[1] !== "/opt/fixture/hook.sh" || argv[2] !== "restart-walk")
    return { argv, timeoutSeconds: 60 };
  const seconds = Math.floor((Date.parse(box.expiresAt) - now) / 1000);
  if (!(seconds >= 300)) throw new Error("Restart verification needs five minutes left on the fixture lease");
  return { argv, timeoutSeconds: 300 };
}
