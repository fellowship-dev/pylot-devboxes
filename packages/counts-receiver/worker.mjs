// Receives Pylot's opt-in daily counts. It reads no IP address and no header
// beyond the ones named here, logs nothing, and answers with fixed text only.
import { hasExactly, idOf, isHex, sha256, validDay } from "./payload.mjs";
import { gate, whileOpen } from "./gate.mjs";
import { COHORTS, LABELS, deleteId, deletions, maintain, purge, readout, setLabel, settle, storeDay } from "./store.mjs";

export { Gate } from "./gate.mjs";

const MAX_BODY = 1024;
const HOLDS = ["restore", "migration"];
const REASONS = { 400: "invalid", 401: "unauthorized", 404: "not found", 405: "method not allowed", 409: "conflict", 410: "deleted", 413: "too many deletions", 429: "limited", 503: "unavailable" };
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const answer = status => status === 204
  ? new Response(null, { status, headers: HEADERS })
  : Response.json({ error: REASONS[status] }, { status, headers: HEADERS });
const json = value => Response.json(value, { headers: HEADERS });

/** The parsed JSON body, or undefined when it is not JSON within the size limit. */
async function readBody(request) {
  if (request.headers.get("content-type") !== "application/json" || !request.body) return undefined;
  if (Number(request.headers.get("content-length")) > MAX_BODY) return undefined;
  const bytes = new Uint8Array(MAX_BODY);
  let size = 0;
  for await (const chunk of request.body) {
    if (size + chunk.length > MAX_BODY) return undefined; // leaving the loop cancels the rest
    bytes.set(chunk, size);
    size += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  } catch {
    return undefined;
  }
}

/** Compares digests, which have one size, so timing says nothing about the token or its length. */
async function hasToken(request, token) {
  const given = request.headers.get("authorization");
  if (!token || !given) return false;
  return crypto.subtle.timingSafeEqual(await sha256(given), await sha256("Bearer " + token));
}

// The limiter's keys are a route and a random identifier, never an address.
const within = async (limiter, key) => (await limiter.limit({ key })).success;

// Reports carry no identity of their own, so a cookie or login is a mistake.
const anonymous = request => !request.headers.has("authorization") && !request.headers.has("cookie");

async function day(request, env) {
  if (!anonymous(request)) return 400;
  if (!await within(env.LIMIT_ROUTE, "day")) return 429;
  const body = await readBody(request);
  if (!validDay(body)) return 400;
  if (!await within(env.LIMIT_ID, body.id)) return 429;
  // One look is enough here, and it keeps a client's wait short: the write is one
  // D1 transaction, and a restore starts later than any of those can still run.
  if (!(await gate(env)).open) return 503;
  return { stored: 204, deleted: 410, limited: 429 }[await storeDay(env, body)];
}

async function remove(request, env) {
  if (!anonymous(request)) return 400;
  if (!await within(env.LIMIT_ROUTE, "delete")) return 429;
  const body = await readBody(request);
  if (!hasExactly(body, ["secret"]) || !isHex(body.secret, 64)) return 400;
  const id = await idOf(body.secret);
  return whileOpen(env, async () => ({ deleted: 204, limited: 429 })[await deleteId(env, id)]);
}

async function label(request, env) {
  const body = await readBody(request);
  if (!hasExactly(body, ["id", "label"]) || !isHex(body.id, 32) || !COHORTS.includes(body.label)) return 400;
  await setLabel(env, body.id, body.label);
  return 204;
}

async function purgeLabel(request, env) {
  const body = await readBody(request);
  if (!hasExactly(body, ["label"]) || !LABELS.includes(body.label)) return 400;
  return json(await purge(env, body.label));
}

async function read(request, env, query) {
  const cohorts = query.getAll("cohort");
  if (query.size !== 1 || cohorts.length !== 1 || ![...COHORTS, "all"].includes(cohorts[0])) return 400;
  return whileOpen(env, async () => json(await readout(env, cohorts[0])));
}

/**
 * `{}` reads the gate and `{"open"}` opens or closes it. `{"hold"}` closes it for
 * one restore or migration, and answers with the generation in `changes`. From
 * then on only that generation is heard: `copy` keeps the deletion records in the
 * gate's object, and with "complete" says that the wait for earlier work is over.
 * It answers 413 when there are more of them than the object keeps. `release` ends
 * the hold of a restore that never had a complete copy, and leaves the gate closed.
 * `sending` says that a restore is about to be sent and needs the complete copy,
 * `ready` that the work in the database is confirmed, and after that `open`.
 */
async function setGate(request, env) {
  const body = await readBody(request);
  if (hasExactly(body, [])) return json(await gate(env));
  const valid = hasExactly(body, ["open"]) && typeof body.open === "boolean"
    || hasExactly(body, ["hold"]) && HOLDS.includes(body.hold)
    || Number.isSafeInteger(body?.generation) && (
      hasExactly(body, ["open", "generation"]) && body.open === true
      || ["copy", "sending", "ready", "release"].some(key => hasExactly(body, [key, "generation"]) && body[key] === true)
      || hasExactly(body, ["copy", "generation"]) && body.copy === "complete"
      || hasExactly(body, ["hold", "generation"]) && HOLDS.includes(body.hold));
  if (!valid) return 400;
  if (body.copy) return copyDeletions(env, body.generation, body.copy === "complete");
  const state = await gate(env, body);
  return state ? json(state) : 409;
}

/** One look at every deletion record, sent to the gate's object part by part. Only once it has them all does its state say so. */
async function copyDeletions(env, generation, complete) {
  const look = await gate(env, { look: true, complete, generation });
  if (!look) return 409;
  for await (const records of deletions(env)) {
    const kept = await gate(env, { records, generation });
    if (!kept) return 409;
    if (kept.full) return 413;
  }
  // The object's own clock said when the look began. What counts is that, not when it ended.
  const state = await gate(env, { looked: true, generation, ...(complete ? { complete: look.began } : {}) });
  return state ? json(state) : 409;
}

/** A page of the deletion records that the restore holding the gate kept, for the operator who finishes it. `after` begins the next page. */
async function copyOf(request, env) {
  const body = await readBody(request);
  if (!Number.isSafeInteger(body?.generation) || !hasExactly(body, ["generation"]) && !(hasExactly(body, ["generation", "after"]) && isHex(body.after, 32))) return 400;
  const page = await gate(env, { read: true, ...body });
  return page ? json(page) : 409;
}

const ROUTES = {
  "/v1/day": { method: "POST", run: day },
  "/v1/delete": { method: "POST", run: remove },
  "/v1/readout": { method: "GET", run: read, token: "READOUT_TOKEN" },
  "/v1/admin/gate": { method: "POST", run: setGate, token: "ADMIN_TOKEN" },
  "/v1/admin/gate/copy": { method: "POST", run: copyOf, token: "ADMIN_TOKEN" },
  "/v1/admin/label": { method: "POST", run: label, token: "ADMIN_TOKEN" },
  "/v1/admin/purge": { method: "POST", run: purgeLabel, token: "ADMIN_TOKEN" },
  "/v1/admin/reapply-deletions": { method: "POST", run: async (_, env) => json(await settle(env)), token: "ADMIN_TOKEN" },
};

async function route(request, env) {
  const url = new URL(request.url);
  if (!Object.hasOwn(ROUTES, url.pathname)) return 404;
  const { method, run, token } = ROUTES[url.pathname];
  if (request.method !== method) return 405;
  if (token && !await hasToken(request, env[token])) return 401;
  if (run !== read && request.url.includes("?")) return 400;
  return run(request, env, url.searchParams);
}

export default {
  async fetch(request, env) {
    try {
      const result = await route(request, env);
      return typeof result === "number" ? answer(result) : result;
    } catch {
      // An uncaught error would reach Cloudflare's own exception reports.
      return answer(503);
    }
  },
  scheduled: (_, env) => maintain(env),
};
