import { appendFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";

export function startupPolicy({ startup, hooks, recipe, account, namespace }) {
  if (startup === undefined) return undefined;
  const phases = ["checkout", "inspect", "dependencies", "database", "start", "wake", "verify", "login", "browser"];
  if (!/^[0-9a-f]{64}$/.test(startup?.fingerprint) || hooks?.up || hooks?.resume ||
      !phases.every(key => Array.isArray(startup[key]) && startup[key].length &&
        startup[key].every(part => typeof part === "string" && part.length)))
    throw new Error("Expected startup fingerprint and phase argv instead of up/resume hooks");
  return createHash("sha256").update(JSON.stringify({ recipe, account, namespace, startup, hooks })).digest("hex");
}

export function forkSize(cfg, args) {
  if (args.length === 1) return;
  const [cpu, ram] = (args[2] ?? "").split("x").map(Number);
  if (args.length !== 3 || args[1] !== "--size" ||
      !["1x2", "2x4", "4x8", "8x16", "1x8"].includes(args[2]) || cpu > cfg.cpu || ram > cfg.ram)
    throw new Error("Expected --size CPUxGiB within the template limits");
  return { cpu, ram };
}

export function sizeFork({ size, box, target, fly, current, exec, measure }) {
  const { cpu, ram } = size;
  measure("size", () => {
    if (box.status !== "cold") throw new Error("Only a cold fork can be sized");
    fly(["config", "update", ...target, "--max-cpus", String(cpu), "--max-ram-gb", String(ram)]);
    const { resources } = JSON.parse(fly(["config", ...target, "--json"]));
    if (resources?.max_cpus !== cpu || resources.max_ram_gb !== ram || current().status !== "cold")
      throw new Error("Cold configuration not confirmed");
  });
  return measure("guest", () => {
    const result = exec(["sh", "-ec", 'nproc; awk \'/^MemTotal:/{print $2}\' /proc/meminfo']);
    const [actual, memoryKiB, extra] = result.trim().split(/\s+/).map(Number);
    const ratio = memoryKiB / (ram * 1048576);
    if (extra !== undefined || actual !== cpu || !(ratio > 0.9 && ratio < 1.05))
      throw new Error("Guest resources do not match requested size");
    return { cpu, memoryKiB };
  });
}

export function runStartup(startup, action, exec, measure) {
  const phase = name => measure(name, () => exec(startup[name]));
  let reused;
  if (action === "up") {
    phase("checkout");
    const observed = phase("inspect").trim();
    if (observed !== "drift" && !/^[a-f0-9]{64}$/.test(observed)) throw new Error("Invalid inspect result");
    reused = observed === startup.fingerprint;
    if (!reused) {
      phase("dependencies");
      phase("database");
      measure("recheck", () => {
        if (exec(startup.inspect).trim() !== startup.fingerprint)
          throw new Error("Prepared workspace still differs from requested inputs");
      });
    }
    phase("start");
  } else {
    phase("wake");
  }
  for (const step of ["verify", "login", "browser"]) phase(step);
  return reused;
}

export function measurements(timings) {
  return (phase, run) => {
    const start = performance.now();
    try {
      return run();
    } catch (error) {
      throw new Error(phase + ": " + error.message);
    } finally {
      timings[phase] = Math.round(performance.now() - start);
    }
  };
}

// This ledger belongs to one private operator profile and survives teardown.
// Wall time includes control requests. No task content or provider handles.
export function lifecycle(cfg, slot, operation, run) {
  const t0 = performance.now();
  const attempt = {
    provider: "sprites", account: cfg.account ?? null, namespace: cfg.namespace ?? null,
    recipe: cfg.recipe ?? null, attemptId: randomUUID(), operation, slot,
    buildId: null, boxId: null, startedAt: new Date().toISOString(), durationsMs: {},
    resources: null, costUsd: null, costSource: null, meterComplete: null, cleanup: null,
  };
  try {
    const result = run(attempt);
    attempt.status = "done";
    if (operation === "down") attempt.cleanup = true;
    return result;
  } catch (e) {
    attempt.status = "failed";
    throw e;
  } finally {
    attempt.finishedAt = new Date().toISOString();
    attempt.durationMs = Math.round(performance.now() - t0);
    appendFileSync(cfg.file + ".lifecycle.jsonl", JSON.stringify(attempt) + "\n", { mode: 0o600 });
  }
}
