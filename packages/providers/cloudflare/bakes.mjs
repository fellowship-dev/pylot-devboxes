import { recipeInstance, recipeLease } from "./recipes.mjs";
import { guestCommand } from "./guest.mjs";
import { BoxTable } from "./boxes.mjs";
import { validAccount } from "./usage.mjs";

const DAY = 86400000;
const busy = row => !row.cleanedAt;
const key = row => "snapshot:" + row.buildId;
const child = (env, row, role) => env.PONY.getByName("bake:" + row.buildId + ":" + role);
export const reserved = rows => rows.filter(busy).length * 2;
export const occupied = (boxes, now) => boxes.filter(box => !box.stoppedAt && Date.parse(box.expiresAt) > now).length;

export async function inputs(env, config, recipe) {
  const spec = Object.hasOwn(config.recipes, recipe) && config.recipes[recipe];
  const account = env.PYLOT_USAGE_ACCOUNT;
  if (!spec?.bake || !validAccount(account) || !/^[a-f0-9]{64}$/.test(env.PYLOT_RUNTIME_SHA256)) return;
  const { application, namespace, image, revision } = spec.bake;
  const scope = JSON.stringify([account, namespace, application, recipe]);
  const instance = recipeInstance(spec);
  // The OCI digest covers the fixture files, lockfiles, seed and guest hooks.
  const bytes = new TextEncoder().encode(JSON.stringify([1, scope, image, revision, instance, "x86_64",
    guestCommand("builder", revision), env.PYLOT_RUNTIME_SHA256, spec.repo, spec.ref, recipeLease(config, recipe)]));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return { scope, recipe, image, revision, instance, runtime: env.PYLOT_RUNTIME_SHA256,
    fingerprint: Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("") };
}

function view(row, pointer, boxes, now) {
  const active = pointer.active === row.buildId;
  const previous = pointer.previous === row.buildId;
  const pinned = boxes.some(box => box.buildId === row.buildId && !box.stoppedAt && Date.parse(box.expiresAt) > now);
  const { recipe, buildId, fingerprint, createdAt, updatedAt, expiresAt, cleanedAt, validation, failure, phases, requestId } = row;
  return { recipe, buildId, fingerprint, createdAt, updatedAt, expiresAt, cleanedAt, validation, failure, phases, requestId,
    state: active ? "active" : row.state, active, previous, pinned, generation: pointer.generation,
    cleanupCandidate: !active && !previous && !pinned && !busy(row) && row.state !== "quarantined",
    provider: "cloudflare", costUsd: null, meterComplete: false };
}

const available = (row, input, now) => row?.state === "verified" && row.scope === input.scope &&
  row.runtime === input.runtime && row.image === input.image && row.revision === input.revision && row.instance === input.instance && row.expiresAt > now;

// The registry is a single writer. Retain all trial receipts and stop accepting
// work at capacity rather than evicting a reference or retrying a lost capture.
export async function operation(storage, action, payload, input, config) {
  // The box rows are only read here. The table is ready before the transaction.
  const table = BoxTable.open(storage);
  return storage.transaction(async txn => {
    const now = Date.now();
    const book = await txn.get("bakes") ?? [];
    const rows = book.filter(row => row.scope === input.scope);
    const pointerKey = "pointer:" + input.scope;
    const pointer = await txn.get(pointerKey) ?? { generation: 0 };
    const running = table.list({ active: true });
    const show = row => view(row, pointer, running, now);
    const find = id => rows.find(row => row.buildId === id);
    const active = find(pointer.active);
    if (action === "lifecycle") {
      const [account, namespace, application] = JSON.parse(input.scope);
      const attempts = table.byBuilds(rows.map(row => row.buildId)).filter(box => box.recipe === input.recipe).map(box => ({
        provider: "cloudflare", account, namespace, application, recipe: box.recipe, buildId: box.buildId,
        boxId: box.id, attemptId: box.id, startedAt: box.createdAt, finishedAt: box.stoppedAt ?? null,
        status: box.failedAt ? "failed" : box.readyAt ? "ready" : box.stoppedAt ? "unobserved" : "pending",
        durationsMs: { observedReady: box.readyAt ? Date.parse(box.readyAt) - Date.parse(box.createdAt) : null },
        resources: null, cleanup: !!box.stoppedAt, costUsd: null, costSource: null, meterComplete: false,
      }));
      return { attempts };
    }
    if (action === "builds") return { builds: rows.map(show) };
    if (action === "build") {
      const fresh = available(active, input, now) && active.fingerprint === input.fingerprint &&
        active.expiresAt > now + 3 * DAY && await txn.get(key(active));
      if (payload.check) return { needed: !fresh, build: active ? show(active) : null };
      const prior = rows.find(row => row.requestId === payload.requestId);
      if (prior) return prior.fingerprint === input.fingerprint ? { build: show(prior) } : { error: "Request inputs changed" };
      const join = rows.find(row => row.fingerprint === input.fingerprint &&
        (busy(row) || row.state === "quarantined" ||
          (!payload.refresh && row.generation === pointer.generation && available(row, input, now) && row.expiresAt > now + 3 * DAY)));
      if (join && (busy(join) || join.state === "quarantined" || await txn.get(key(join)))) return { build: show(join) };
      if (fresh && !payload.refresh) return { build: show(active) };
      if (book.length >= 32 || reserved(book) + occupied(running, now) + 2 > config.maxConcurrent) {
        return { error: "Trial inventory or concurrency limit reached" };
      }
      const row = { ...input, buildId: crypto.randomUUID(), requestId: payload.requestId, state: "builder",
        generation: pointer.generation, expected: pointer.active, createdAt: now, updatedAt: now,
        deadline: now + recipeLease(config, input.recipe) * 1000, phases: { builder: now } };
      await txn.put("bakes", [row, ...book]);
      await txn.setAlarm(now + 100);
      return { build: show(row) };
    }
    if (!["promote", "rollback"].includes(action)) return { error: "Invalid action" };
    const target = find(payload.buildId);
    if (!available(target, input, now) || !await txn.get(key(target))) return { error: "Verified compatible build required" };
    if (action === "rollback" ? target.buildId !== pointer.previous :
      target.generation !== pointer.generation || target.expected !== pointer.active || target.fingerprint !== input.fingerprint) {
      return { error: "Stale build or pointer" };
    }
    pointer.previous = pointer.active;
    pointer.active = target.buildId;
    pointer.generation++;
    await txn.put(pointerKey, pointer);
    return { build: show(target) };
  });
}

// `get` reads a stored key synchronously, so a caller can run this inside
// `transactionSync`.
export function resolveBuild(get, input, requested, previous, now) {
  if (!input) return requested !== undefined || previous?.buildId ? { conflict: "Baking unavailable" } : {};
  const id = previous?.buildId ?? requested ?? get("pointer:" + input.scope)?.active;
  const row = (get("bakes") ?? []).find(item => item.buildId === id);
  if ((previous && (previous.buildId !== id || previous.fingerprint !== row?.fingerprint)) || (requested !== undefined && requested !== id) ||
      !available(row, input, now) || !get(key(row))) return { conflict: "Verified compatible build unavailable" };
  return { binding: { buildId: id, fingerprint: row.fingerprint, revision: row.revision } };
}

async function transition(storage, row, state, fields = {}, handle) {
  await storage.transaction(async txn => {
    const rows = await txn.get("bakes");
    const current = rows.find(item => item.buildId === row.buildId);
    if (current.state !== row.state || !busy(current)) throw new Error("Stale transition");
    const now = Date.now();
    if (handle) await txn.put(key(row), handle);
    Object.assign(current, fields, { state, updatedAt: now });
    current.phases[state] = now;
    await txn.put("bakes", rows);
  });
}

async function step(storage, env, row, config) {
  const box = role => child(env, row, role);
  const change = (...args) => transition(storage, row, ...args);
  const stage = row.state;
  if (["quarantined", "failed", "passed"].includes(stage)) {
    for (const role of ["builder", "a", "b"]) if (!await box(role).stop()) return;
    const state = stage === "passed" ? "verified" : stage;
    return change(state, { cleanedAt: Date.now(), validation: state === "verified" });
  }
  if (stage === "capturing") return change("quarantined", { failure: "capture-unconfirmed" });
  if (config && (await inputs(env, config, row.recipe))?.fingerprint !== row.fingerprint) {
    return change("failed", { failure: "configuration" });
  }
  if (Date.now() >= row.deadline) return change("failed", { failure: "lease" });
  try {
    if (stage === "captured") {
      if (await box("builder").stop()) await change("a");
      return;
    }
    if (stage === "restore") {
      if (await box("a").probeBake(true)) await change("passed");
      return;
    }
    const handle = stage === "builder" ? undefined : await storage.get(key(row));
    if (stage !== "builder" && !handle) throw new Error("Missing handle");
    if (!await box(stage).prepareBake(row, handle)) return;
    if (stage !== "builder") return change(stage === "a" ? "b" : "restore");
  } catch {
    return change("failed", { failure: stage });
  }
  // Any interruption from this commit through handle persistence is ambiguous.
  // A redelivered alarm must never repeat snapshotContainer.
  await change("capturing");
  const handle = await box("builder").captureBake(row.buildId);
  if (!handle?.id) throw new Error("Unconfirmed capture");
  await transition(storage, { ...row, state: "capturing" }, "captured", { expiresAt: Date.now() + 30 * DAY }, handle);
}

export async function tick(storage, env, config) {
  const jobs = (await storage.get("bakes") ?? []).filter(busy);
  if (!jobs.length) return;
  await storage.setAlarm(Date.now() + 5000);
  for (const job of jobs) {
    try { await step(storage, env, job, config); } catch { /* Retry cleanup or reconcile persisted capture intent. */ }
  }
}
