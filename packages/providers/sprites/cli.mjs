import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { forkSize, lifecycle, measurements, runStartup, sizeFork, startupPolicy } from "./startup.mjs";

const actions = ["guest-pair", "guest-submit", "guest-turn", "build", "up", "status", "exec", "prompt", "checkpoint", "suspend", "resume", "usage", "down", "lifecycle", "builds", "promote", "rollback"];
const slug = value => typeof value === "string" && /^[a-z][a-z0-9-]{0,29}$/.test(value);
const read = path => JSON.parse(readFileSync(path, "utf8"));

function check(ok, message) {
  if (!ok) throw new Error(message);
}

function fly(argv, stream = false) {
  check(process.env.FLY_CONFIG_DIR?.trim(), "Set FLY_CONFIG_DIR to the isolated Fly CLI profile");
  const { FLY_API_TOKEN, FLY_ACCESS_TOKEN, SPRITE_TOKEN, ...env } = process.env;
  const result = spawnSync("flyctl", ["sprites", ...argv], {
    env,
    maxBuffer: 5 * 1024 * 1024, // guest result (up to 4 MiB) plus receipt metadata
    timeout: stream || argv[0] === "exec" ? 1_250_000 : 240_000,
    stdio: stream ? "inherit" : ["ignore", "pipe", "inherit"],
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status || 1;
    throw new Error("Fly failed: " + argv[0]);
  }
  return result.stdout;
}

function profile() {
  check(process.env.PYLOT_SPRITES_CONFIG, "Set PYLOT_SPRITES_CONFIG to a trial profile");
  const file = resolve(process.env.PYLOT_SPRITES_CONFIG);
  const cfg = read(file);
  const { org, prefix, image, slots, cents, budgetCents, cpu, ram } = cfg;
  check(slug(org) && slug(prefix) && typeof image === "string" &&
    /^[a-z0-9./_-]+:[a-zA-Z0-9_.-]+$/.test(image) && !image.endsWith(":latest") &&
    [slots, cents, budgetCents, cpu, ram].every(n => Number.isSafeInteger(n) && n > 0) &&
    slots * cents <= budgetCents, "Invalid recipe or budget");
  return { ...cfg, file };
}

function trialPolicy(cfg, create) {
  const { file, org, prefix, image, cpu, ram, cents, slots, budgetCents } = cfg;
  const path = file + ".policy";
  const policy = JSON.stringify({ org, prefix, image, cpu, ram, cents, slots, budgetCents,
    guestClaude: cfg.guestClaude === true || undefined, month: new Date().toISOString().slice(0, 7), startup: startupPolicy(cfg) });
  if (create && !existsSync(path)) writeFileSync(path, policy, { flag: "wx", mode: 0o600 });
  check(readFileSync(path, "utf8") === policy, "Trial settings or billing month changed");
}

function spending(org, name) {
  return JSON.parse(fly(["spend-limit", "-o", org, "-s", name, "--json"])).spend_limit;
}

function verify(limit, cents) {
  check(limit?.amount_cents === cents && limit.reached === false, "Spend limit missing, changed or reached");
}

function inventory(org) {
  const result = JSON.parse(fly(["list", "-o", org, "--json"]));
  check(result.org.name === org && Array.isArray(result.sprites), "Unexpected inventory");
  return result.sprites;
}

function owned(cfg, slot) {
  const data = read(cfg.file + ".slot-" + slot);
  check(data.org === cfg.org && slug(data.name) && data.name.startsWith(cfg.prefix + "-" + slot + "-")
    && data.id, "Invalid ownership record");
  const match = inventory(cfg.org).find(s => s.name === data.name && s.organization === cfg.org && s.id === data.id);
  check(match, "Sprite absent or identity changed");
  return match;
}

function allocate(cfg, slot, args, attempt, selection) {
  const { org, prefix, cpu, ram, image, file, cents } = cfg;
  const record = file + ".slot-" + slot;
  check(!existsSync(record), "Slot reserved. Reconcile before retry.");
  const name = prefix + "-" + slot + "-" + randomUUID().slice(0, 8);
  check(slug(name) && !inventory(org).some(s => s.name === name), "Invalid or occupied name");
  const parent = slot === "0" ? null : owned(cfg, "0");
  if (parent) verify(spending(org, parent.name), cents);
  const version = selection ? selection(cfg, parent.id, "up", args, attempt) : args[0];
  if (attempt && parent) attempt.buildId = parent.id + ":" + version;
  const command = slot === "0"
    ? ["create", "-o", org, name, "--image", image, "--max-cpus", String(cpu), "--max-ram-gb", String(ram),
       "--idle-timeout", "30s", "--no-start", "--skip-console"]
    : ["fork", "-o", org, parent.name, "--checkpoint", version, "--name", name];

  // Reservations survive down, interruptions and lost replies. Never retry a create automatically.
  const save = (data, flag) => writeFileSync(record, JSON.stringify({ org, name, buildId: attempt?.buildId,
    guestClaude: (slot !== "0" && cfg.guestClaude === true) || undefined, ...data }), { flag, mode: 0o600 });
  save({}, "wx");
  try {
    fly(command);
  } finally {
    const made = inventory(org).find(s => s.organization === org && s.name === name);
    if (made?.id) {
      if (attempt) attempt.boxId = made.id;
      save({ id: made.id }, "w");
      fly(["spend-limit", "set", "-o", org, name, (cents / 100).toFixed(2)]);
    }
  }
}

function guestSlot(cfg, slot) {
  check(/^[1-9][0-9]*$/.test(slot) && Number(slot) < cfg.slots &&
    cfg.guestClaude === true && read(cfg.file + ".slot-" + slot).guestClaude === true,
    "Enable guestClaude on a non-template fork");
}

function remoteExec(target, command, stream = true) {
  return fly(["exec", ...target, "--no-port-forward", "--timeout", "20m", "--", ...command], stream);
}

async function run() {
  const [action, slot, ...args] = process.argv.slice(2);
  check(actions.includes(action), "Expected one of " + actions.join(", "));
  const cfg = profile();
  if (action === "lifecycle") {
    if (slot !== undefined && (slot !== "--meter" || args.length !== 1))
      throw new Error("Expected lifecycle [--meter READINGS.jsonl]");
    const path = cfg.file + ".lifecycle.jsonl";
    if (slot === "--meter") {
      const { reconcile } = await import("./meter.mjs");
      const rows = reconcile(cfg, readFileSync(path, "utf8"), readFileSync(args[0], "utf8"));
      for (const row of rows) console.log(JSON.stringify(row));
    } else if (existsSync(path)) process.stdout.write(readFileSync(path));
    return;
  }
  if (action === "usage" && slot?.startsWith("--")) {
    const { exportUsage } = await import("./usage.mjs");
    return console.log(JSON.stringify(exportUsage(cfg, [slot, ...args])));
  }
  if (action === "guest-pair") {
    const { guestPair } = await import("./guest-pair.mjs");
    const report = guestPair(cfg, slot, args, worker => {
      trialPolicy(cfg, false);
      guestSlot(cfg, worker);
      const box = owned(cfg, worker);
      verify(spending(cfg.org, box.name), cfg.cents);
      return { box, exec: command => remoteExec(["-o", cfg.org, "-s", box.name], command, false) };
    });
    console.log(JSON.stringify(report));
    if (report.workers.some(w => ["failed", "unconfirmed"].includes(w.status))) process.exitCode ||= 1;
    return;
  }
  const { slots } = cfg;
  check(/^(0|[1-9][0-9]*)$/.test(slot) && Number(slot) < slots, "Slot outside budget");
  if (action.startsWith("guest-")) guestSlot(cfg, slot);
  if (action === "checkpoint" && slot !== "0" &&
      (cfg.guestClaude === true || read(cfg.file + ".slot-" + slot).guestClaude === true))
    throw new Error("Guest login forks cannot be checkpointed");
  const creating = action === "build" || action === "up";
  if (!["down", "usage", "status", "suspend"].includes(action)) trialPolicy(cfg, action === "build");
  const selecting = ["builds", "promote", "rollback"].includes(action);
  const selection = cfg.startup && (selecting || action === "up") && (await import("./selection.mjs")).selection;
  if (selecting) {
    check(selection && slot === "0", "Selection requires template slot 0 and a startup profile");
    const parent = owned(cfg, slot);
    verify(spending(cfg.org, parent.name), cfg.cents);
    return console.log(JSON.stringify(selection(cfg, parent.id, action, args)));
  }
  const size = action === "up" ? forkSize(cfg, args) : undefined;
  const staged = cfg.startup && (action === "up" || action === "resume");
  if (creating) {
    check(action === "up" ? slot !== "0" && (/^v[0-9]+$/.test(args[0]) || (selection && args[0] === "active"))
      : slot === "0" && !args.length, "Use build 0 or up SLOT vN [--size CPUxGiB]");
  }
  const record = ["down", "suspend", "resume"].includes(action) && read(cfg.file + ".slot-" + slot);
  const execute = attempt => {
    const measure = attempt ? measurements(attempt.durationsMs) : (_, run) => run();
    if (creating) measure("fork", () => allocate(cfg, slot, args, attempt, selection));
    if (attempt && record) {
      attempt.boxId = record.id ?? null;
      attempt.buildId = record.buildId ?? null;
    }
    return operate(cfg, slot, action, args, { size, staged, attempt, measure });
  };
  return size || staged || record.buildId ? lifecycle(cfg, slot, action, execute) : execute();
}

function operate(cfg, slot, action, args, { size, staged, attempt, measure }) {
  const { org, cents } = cfg;
  const creating = action === "build" || action === "up";
  const box = owned(cfg, slot);
  if (attempt) check(box.id === attempt.boxId, "Fork identity changed");
  const target = ["-o", org, "-s", box.name];
  if (action === "down") {
    check(args.length === 1 && args[0] === box.id, "Confirm down with the full owned ID");
    measure("destroy", () => fly(["destroy", "-o", org, box.name, "--yes"]));
    check(!inventory(org).some(s => s.id === box.id || s.name === box.name), "Termination unconfirmed");
    return;
  }
  if (action === "usage") return console.log(fly(["usage", ...target, "--json"]));
  if (action === "suspend") {
    measure("suspend", () => fly(["suspend", ...target], true));
    check(owned(cfg, slot).status === "suspended", "Memory suspension unconfirmed");
    return;
  }
  const limit = spending(org, box.name);
  if ((creating && !size && !staged) || action === "status") {
    console.log(JSON.stringify({ name: box.name, id: box.id, status: box.status, limit }));
  }
  if (action === "status") return;
  verify(limit, cents);
  if (action === "prompt") {
    return import("./prompt.mjs").then(({ prompt }) => {
      const response = prompt(cfg, box, slot, args);
      console.log(JSON.stringify(response));
      if (response.turn.status !== "done") process.exitCode = 1;
    });
  }
  if (action === "checkpoint") return fly(["checkpoint", "create", ...target], true);
  const exec = (command, stream = true) => remoteExec(target, command, stream);
  if (action.startsWith("guest-")) {
    return import("./guest.mjs").then(({ guestTurn }) => {
      const receipt = guestTurn(box, action, args, command => exec(command, false));
      console.log(JSON.stringify(receipt));
      if (receipt.status === "failed") process.exitCode = 1;
    });
  }
  if (action === "resume") measure("resume", () => fly(["start", ...target], !staged));
  const hook = cfg.hooks?.[action];
  if (hook) check(Array.isArray(hook) && hook.length && hook.every(s => typeof s === "string"), "Expected hook argv");
  if (size || staged) {
    const current = () => {
      const latest = owned(cfg, slot);
      check(latest.id === box.id, "Fork identity changed");
      verify(spending(org, latest.name), cents);
      return latest;
    };
    const capture = command => exec(command, false);
    const guest = size && sizeFork({ size, box, target, fly, current, exec: capture, measure });
    attempt.resources = guest ?? null;
    const reused = staged ? runStartup(cfg.startup, action, capture, measure) : undefined;
    if (!staged && hook) measure("up", () => capture(hook));
    attempt.reused = reused;
    const latest = current();
    console.log(JSON.stringify({ name: box.name, id: box.id, status: latest.status, limit,
      guest, reused, durationsMs: attempt.durationsMs }));
    return;
  }
  if (action === "exec") {
    check(args[0] === "--" && args.length > 1, "Use exec SLOT -- command");
    return exec(args.slice(1));
  }
  if (hook) exec(hook);
}

try {
  await run();
} catch (e) {
  console.error(e.message);
  process.exitCode ||= 1;
}
