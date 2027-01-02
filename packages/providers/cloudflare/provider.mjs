import { setTimeout as sleep } from "node:timers/promises";
import { boundedText, SNAPSHOT_LIMIT, turnSnapshot, uuidPattern, validUsageGap, validAccount, validTurnId, validWindow } from "./usage.mjs";

function publicBuild(row, recipe, expectedId) {
  if (!row || row.recipe !== recipe || !uuidPattern.test(row.buildId) || (expectedId && row.buildId !== expectedId) ||
      typeof row.state !== "string" || !/^[a-z][a-z_-]{0,31}$/.test(row.state)) {
    throw new Error("Unexpected Cloudflare build identity or state");
  }
  // Only the public control fields cross the operator CLI output boundary.
  const { buildId, state, fingerprint, active, createdAt, updatedAt, expiresAt } = row;
  if (typeof active !== "boolean" || (fingerprint != null && !/^[a-f0-9]{64}$/.test(fingerprint)) ||
      [createdAt, updatedAt, expiresAt].some(value => value != null &&
        !(Number.isSafeInteger(value) || (typeof value === "string" && Number.isFinite(Date.parse(value)))))) {
    throw new Error("Invalid Cloudflare build metadata");
  }
  const { previous, pinned, cleanupCandidate, generation, validation, failure, cleanedAt, requestId,
    phases, provider, costUsd, meterComplete } = row;
  const phaseEntries = Object.entries(phases ?? {});
  if ([previous, pinned, cleanupCandidate, validation, meterComplete].some(v => v != null && typeof v !== "boolean") ||
      [generation, cleanedAt].some(v => v != null && (!Number.isSafeInteger(v) || v < 0)) ||
      (costUsd != null && (!Number.isFinite(costUsd) || costUsd < 0)) ||
      (failure != null && !/^[a-z-]{1,32}$/.test(failure)) ||
      (requestId != null && !uuidPattern.test(requestId)) ||
      (provider != null && provider !== "cloudflare") ||
      phaseEntries.some(([k, v]) => !/^[a-z-]{1,32}$/.test(k) || !Number.isSafeInteger(v))) {
    throw new Error("Invalid Cloudflare build receipt");
  }
  return { buildId, recipe, state, fingerprint, active, createdAt, updatedAt, expiresAt,
    previous, pinned, cleanupCandidate, generation, validation, failure, cleanedAt, requestId,
    phases: phases && Object.fromEntries(phaseEntries), provider, costUsd, meterComplete };
}

export const CAPABILITIES = Object.freeze({
  arch: "x86_64",
  explicitStop: true,
  suspendResume: false,
  maxLifetimeSeconds: 12 * 60,
});

// How long a command waits for a booting devbox unless the caller sets a limit.
export const DEFAULT_WAIT_SECONDS = 180;
const POLL_MS = 1500;
// A slot is asked for less often than a boot. Whoever wins one late still gets this long to boot.
const SLOT_POLL_MS = 5000, SLOT_NOTICE_MS = 60_000, LATE_BOOT_SECONDS = 60;
// The Worker's exact words when every slot is taken. It has written nothing then.
const LIMIT = "The configured concurrent devbox limit has been reached";

// Sends a request that is safe to repeat up to `tries` times while the
// connection fails, and for a read also while the answer is a 5xx. The last 5xx
// is returned as it is. Any other answer or error ends it. The error names only
// the code: a cause can hold addresses.
export async function overConnection(send, { tries = 3, read = false, pause = sleep, peer = "the Worker" } = {}) {
  for (;;) {
    try {
      const answer = await send();
      if (!read || answer.status < 500 || --tries <= 0) return answer;
      await pause(POLL_MS);
    } catch (error) {
      const code = error?.name === "TimeoutError" ? "TIMEOUT" : /^[A-Z][A-Z0-9_]{2,63}$/.exec(error?.cause?.code)?.[0];
      if (!code) throw error;
      if (--tries > 0) await pause(POLL_MS);
      else throw Object.assign(new Error("The connection to " + peer + " failed (" + code + "). This is not an answer from " + peer + "."), { connection: true });
    }
  }
}

// These routes exist on every Worker, so a 404 from one of them is about the
// operator token or the origin.
const ALWAYS_SERVED = new Set(["status", "status?all=1", "recipes", "up"]);

// Says which devbox is not ready, in which state, why, and whether it still
// runs. `booting` means the caller knows the box was never ready before this.
function notReady(id, box, { booting, waited, stopHint }) {
  if (!box) return "No Cloudflare devbox matches " + id;
  const name = "The Cloudflare devbox " + id;
  // The guest reports both labels, so print them only in the expected form.
  const label = (kind, value) => /^[a-z][a-z-]{0,31}$/.test(value ?? "") ? " (" + kind + ": " + value + ")" : "";
  const stage = label("stage", box.failure);
  if (box.state === "terminating") return name + " is terminating: its lease has ended.";
  if (box.state === "terminated") {
    const during = !box.readyAt && (booting || stage);
    const cause = box.endReason === "container_exited" && during ? ": its container exited during boot" + stage
      : box.endReason ? " (" + box.endReason + ")" : during ? ": it stopped during boot" : "";
    return name + " is terminated" + cause + ". It is no longer running.";
  }
  const problem = box.state === "failed" ? " failed to boot" + stage
    : box.state === "booting" ? " is not ready: still booting " + waited + label("runtime phase", box.runtimePhase)
    : " is not ready: " + box.state;
  return name + problem + ". It is still running until its lease ends at " + box.expiresAt + "." +
    (stopHint ? " Stop it with: pylot-cloudflare devbox down " + id : "");
}

export class CloudflareProvider {
  name = "cloudflare";
  capabilities = CAPABILITIES;
  #origin;
  #access;
  #bakeAccess;
  #bindingsFile;
  #waitSeconds;
  #pause;

  constructor({ origin, access, bakeAccess, bindingsFile, waitSeconds = DEFAULT_WAIT_SECONDS, pause = sleep }) {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.port || url.pathname !== "/" ||
        url.search || url.hash || url.username || url.password ||
        !url.hostname.includes(".")) {
      throw new Error("Expected the HTTPS origin of the Worker");
    }
    if (!/^[a-f0-9]{64}$/.test(access)) throw new Error("Invalid Cloudflare access binding");
    this.#origin = url.origin;
    this.#access = access;
    this.#bakeAccess = bakeAccess;
    this.#bindingsFile = bindingsFile;
    this.#waitSeconds = waitSeconds;
    this.#pause = pause;
  }

  async #control(route, payload, { allowMissing = false, operator = false, repeatable = !payload } = {}) {
    if (operator && (!/^[a-f0-9]{64}$/.test(this.#bakeAccess) || this.#bakeAccess === this.#access)) {
      throw new Error("Set PYLOT_CLOUDFLARE_BAKE_ACCESS to a separate 64-hex operator binding");
    }
    let response;
    try {
      // A lost POST may have been carried out, so only a read or a request the
      // caller marks as repeatable is sent again.
      response = await overConnection(async () => {
        const answer = await fetch(this.#origin + "/__devbox/" + route, {
          method: payload ? "POST" : "GET",
          headers: {
            "content-type": "application/json",
            "user-agent": "Pylot-Cloudflare/0.1 (Node.js)",
            "x-devbox-access": this.#access,
            ...(operator ? { "x-bake-access": this.#bakeAccess } : {}),
          },
          body: payload ? JSON.stringify(payload) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
        });
        // Read here, so that a connection lost after the headers counts as lost.
        const text = route === "stopped-turns" ? await boundedText(answer, SNAPSHOT_LIMIT) : await answer.text();
        if (text === undefined) throw new Error("Turn snapshot too large");
        return { ok: answer.ok, status: answer.status, json: async () => JSON.parse(text) };
      }, { tries: repeatable ? 3 : 1, read: !payload, pause: this.#pause });
    } catch (error) {
      throw Object.assign(new Error((error.connection ? error.message : "The Cloudflare control request failed.") +
        (payload ? " Inspect the devbox before retrying." : "")), { connection: error.connection });
    }
    if (operator) {
      if (!response.ok) throw new Error("Cloudflare build control returned HTTP " + response.status);
      const result = await response.json().catch(() => null);
      if (!result || JSON.stringify(result).includes(this.#bakeAccess) || JSON.stringify(result).includes(this.#access)) {
        throw new Error("Invalid Cloudflare build response");
      }
      return result;
    }
    if (response.status === 404 && allowMissing) return undefined;
    if (response.status === 404 && ALWAYS_SERVED.has(route)) {
      throw Object.assign(new Error("The Worker did not accept this operator token, or the origin is wrong. Check the origin in the profile, and that the token in " +
        (this.#bindingsFile ?? "the bindings file") + " is bound on the Worker."), { refused: true, stage: "auth" });
    }
    const action = route.split("?", 1)[0];
    if (action === "stopped-turns" || action === "usage" || action === "status") {
      if (!response.ok) throw new Error("Cloudflare " + action + " returned HTTP " + response.status);
      const result = await response.json().catch(() => null);
      if (!result || typeof result !== "object") throw new Error("Invalid Cloudflare response");
      return result;
    }
    if (response.status === 409) {
      const { error } = await response.json().catch(() => ({}));
      if (route === "up" && error === LIMIT) throw Object.assign(new Error(LIMIT + ". No devbox was started."), { refused: true, full: true, stage: "quota" });
      throw new Error(error ?? "Cloudflare rejected the start. Inspect the devbox with ls --all.");
    }
    if (response.status === 412) {
      const { error } = (await response.json().catch(() => null)) ?? {};
      const setup = message => Object.assign(new Error(message), { stage: "setup" });
      if (error === "CLAUDE_DEVBOX_OAUTH is required")
        throw setup("The Cloudflare Worker needs a valid Claude Code setup token binding (CLAUDE_DEVBOX_OAUTH).");
      if (typeof error === "string" && error.startsWith("Missing recipe secrets: "))
        throw setup("The Cloudflare Worker lacks secrets this recipe names. " + error);
      if (["Model budgets require durable usage", "Codex requires durable usage and a pinned native-auth runtime",
        "Scoped inference requires durable usage and a pinned proxy-capable runtime",
        "Dedicated Codex custody unavailable"].includes(error)) throw setup(error);
      throw setup("The Cloudflare Worker rejected the recipe prerequisites");
    }
    if (!response.ok) throw new Error("Cloudflare " + route + " returned HTTP " + response.status);
    return response.json();
  }

  async build({ recipe, check = false, refresh, requestId }) {
    const result = await this.#control("build", { recipe, check, refresh, requestId }, { operator: true });
    const needed = typeof result.needed === "boolean" ? result.needed : undefined;
    if (check && result.build === null && needed === true) return { build: null, needed };
    return { build: publicBuild(result.build, recipe), needed };
  }

  async builds(recipe) {
    const result = await this.#control("builds?" + new URLSearchParams({ recipe }), undefined, { operator: true });
    if (!Array.isArray(result.builds)) throw new Error("Invalid Cloudflare build list");
    return { builds: result.builds.map(row => publicBuild(row, recipe)) };
  }

  async selectBuild(action, recipe, buildId) {
    if (!["promote", "rollback"].includes(action) || !uuidPattern.test(buildId)) throw new Error("Invalid build selection");
    const result = await this.#control(action, { recipe, buildId }, { operator: true });
    const build = publicBuild(result.build, recipe, buildId);
    if (!build.active || build.state !== "active") throw new Error("Cloudflare did not confirm selection");
    return { build };
  }

  async create({ devboxId, recipe, buildId, label }) {
    if (buildId !== undefined && !uuidPattern.test(buildId)) throw new Error("Invalid build ID");
    // Repeatable because the caller chose the ID: the Worker keeps one row and
    // one container per ID, and never starts one that has stopped.
    const response = await this.#control("up", { id: devboxId, recipe, buildId, label }, { repeatable: true });
    if (response.id !== devboxId || !response.running || (buildId && response.buildId !== buildId)) {
      throw new Error("Cloudflare did not confirm the requested devbox start");
    }
    return response;
  }

  // Repeats a start while every slot is taken, up to the wait limit. The ID
  // stays the same: the Worker looks for it before it counts slots, so a start
  // whose answer was lost is found again. Any other refusal ends it at once.
  // `bootSeconds` is what is left for the boot.
  async createInFreeSlot(request, { say, signal }) {
    const begun = Date.now(), limit = this.#waitSeconds;
    for (let told; ;) {
      try {
        const box = await this.create(request);
        const left = limit - (told === undefined ? 0 : (Date.now() - begun) / 1000);
        return { box, bootSeconds: Math.max(left, Math.min(limit, LATE_BOOT_SECONDS)) };
      } catch (error) {
        if (!error.full) throw error;
      }
      const waited = Math.round((Date.now() - begun) / 1000);
      if (waited >= limit) {
        throw Object.assign(new Error("No devbox slot became free in " + limit + " seconds. No devbox was started, so there is nothing to stop. Try again when a slot is free."), { refused: true, stage: "quota" });
      }
      if (told === undefined && !signal.aborted) {
        told = Date.now();
        say("Every devbox slot is taken. Waiting up to " + limit + " seconds for a free one.");
        const boxes = await this.list().catch(() => []);
        const next = Math.min(...boxes.map(box => box.remainingSeconds).filter(seconds => seconds > 0));
        if (Number.isFinite(next)) say("The next lease ends in " + next + " seconds.");
      } else if (Date.now() - told >= SLOT_NOTICE_MS) {
        told = Date.now();
        say("Still waiting for a free devbox slot after " + waited + " of " + limit + " seconds.");
      }
      const left = begun + limit * 1000 - Date.now();
      await this.#pause(Math.max(0, Math.min(SLOT_POLL_MS, left)), undefined, { signal }).catch(() => {}); // An abort ends the pause.
      if (signal.aborted) {
        throw Object.assign(new Error("Interrupted while waiting for a free devbox slot. No devbox was started."), { refused: true, stage: null });
      }
    }
  }

  skillPage(query) {
    return this.#control("skills?" + new URLSearchParams(query));
  }

  async usage({ account, since, until }) {
    if (!validWindow({ account, since, until })) throw new Error("Expected an account alias and increasing ISO dates");
    const result = await this.#control("usage?" + new URLSearchParams({ account, since, until }));
    if (result.schema !== "pylot.usage.v1" || result.provider !== "cloudflare" || result.account !== account ||
        result.namespace !== "pylot-cloudflare" || result.region !== "global" || result.since !== since || result.until !== until) {
      throw new Error("Unexpected Cloudflare usage scope");
    }
    if (!Array.isArray(result.gaps) || !result.gaps.every(validUsageGap)) throw new Error("Invalid Cloudflare usage gaps");
    return result;
  }

  async lifecycle(recipe) {
    const { attempts } = await this.#control("lifecycle?" + new URLSearchParams({ recipe }));
    if (!Array.isArray(attempts) || attempts.some(row => row.provider !== "cloudflare" ||
        row.recipe !== recipe || !uuidPattern.test(row.boxId) || !uuidPattern.test(row.buildId))) {
      throw new Error("Unexpected Cloudflare lifecycle receipt");
    }
    return attempts;
  }

  async recipes() {
    return (await this.#control("recipes")).recipes;
  }

  // The release of the Worker, or undefined from one older than this field.
  async version() {
    const { version } = await this.#control("recipes");
    return /^\d+\.\d+\.\d+[\w.+-]{0,40}$/.test(version) ? version : undefined;
  }

  async recipeSecrets(recipe) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(recipe)) throw new Error("Expected a recipe name");
    const result = await this.#control("recipes?" + new URLSearchParams({ secrets: recipe }))
      .catch(error => {
        if (error.connection) throw error;
        return null; // Never echo an upstream error body for binding checks.
      });
    // Older Workers ignore query parameters and return the entire catalog.
    const bindings = result?.bindings;
    if (result?.recipe !== recipe || !bindings || typeof bindings !== "object" || Array.isArray(bindings) ||
        !Object.entries(bindings).every(([name, present]) =>
          /^(?:RECIPE_[A-Z0-9_]{1,96}|GITHUB_APP_ID|GITHUB_APP_PRIVATE_KEY)$/.test(name) && typeof present === "boolean"))
      throw new Error("Expected binding readiness from a matching Cloudflare Worker");
    return { recipe, bindings, ready: Object.values(bindings).every(Boolean) };
  }

  async list({ all = false } = {}) {
    return (await this.#control("status" + (all ? "?all=1" : ""))).devboxes;
  }

  async get(id) {
    const result = await this.#control("status?id=" + encodeURIComponent(id), undefined, { allowMissing: true });
    // The Worker also answers 404 to a token it does not know. A listing fails then.
    if (!result) await this.list();
    return result?.devbox;
  }

  // Waits only while the devbox boots, up to the limit and never past its
  // lease. Every other state fails at once. `check` can refuse a box early.
  // One or two bad status reads, dropped or answered with a 5xx, do not end a
  // long wait: #control sends them again.
  async waitUntilReady(id, { started = false, stopHint = true, check, seconds = this.#waitSeconds } = {}) {
    const begun = Date.now();
    let booting = started;
    for (;;) {
      let box;
      try {
        box = await this.get(id);
      } catch (error) {
        throw new Error(error.message.replace(/\.?$/, ".") + " The Cloudflare devbox " + id +
          " may still be running until its lease ends." + (stopHint ? " Stop it with: pylot-cloudflare devbox down " + id : ""));
      }
      if (["booting", "ready"].includes(box?.state)) check?.(box);
      if (box?.state === "ready") return box;
      const now = Date.now();
      const lease = box?.remainingSeconds == null ? Date.parse(box?.expiresAt) - now : box.remainingSeconds * 1000;
      const left = box?.state === "booting" ? Math.min(begun + seconds * 1000 - now, lease) : 0;
      if (!(left > 0)) {
        const waited = lease > 0 ? "after " + Math.round((now - begun) / 1000) + " seconds" : "at the end of its lease";
        // The step this counts as if usage counts are on. A box that was ready before has passed them.
        const stage = box?.state === "booting" ? "ready_timeout" : box?.state === "failed" || (box && booting) ? "boot" : undefined;
        throw Object.assign(new Error(notReady(id, box, { booting, waited, stopHint })), { stage });
      }
      booting = true;
      await this.#pause(Math.min(POLL_MS, left));
    }
  }

  async submit(id, requestId, prompt) {
    if (!uuidPattern.test(requestId) || !prompt.trim()) throw new Error("Expected a UUIDv4 request ID followed by a prompt");
    const result = await this.#control("submit", { id, requestId, prompt }, { allowMissing: true });
    if (!result) throw new Error("Check devbox availability and upgrade the Worker for keyed submissions");
    if (!validTurnId(result.turnId)) throw new Error("Invalid turn receipt");
    // A Worker that does not say so, such as an older one, leaves it open whose request the turn is from.
    return { turnId: result.turnId, created: result.created === true };
  }

  async stoppedTurns(id) {
    const result = await this.#control("stopped-turns", { id }, { allowMissing: true, repeatable: true });
    if (result?.contentFree === true) return turnSnapshot(id, result);
  }

  async inferenceReceipt(id) {
    if (!uuidPattern.test(id)) throw new Error("Use the full devbox ID");
    const result = await this.#control("inference-receipt", { id }, { allowMissing: true });
    if (!result) throw new Error("No matching grant receipt. Check the box, account and Worker version.");
    const { account, model, expiresAt, state, requestsReserved, maxRequests, outputTokensReserved, maxOutputTokens } = result;
    const bounded = (used, max) => Number.isSafeInteger(max) && max > 0 &&
      Number.isSafeInteger(used) && used >= 0 && used <= max;
    if (result.id !== id || !validAccount(account) || !validAccount(model) ||
        typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)) ||
        !["active", "revoked", "expired", "stopped"].includes(state) ||
        !bounded(requestsReserved, maxRequests) || !bounded(outputTokensReserved, maxOutputTokens)) {
      throw new Error("Invalid inference receipt");
    }
    return { id, account, model, expiresAt, state, requestsReserved, maxRequests, outputTokensReserved, maxOutputTokens };
  }

  async revokeInference(id) {
    const result = await this.#control("revoke-inference", { id });
    if (result.id !== id || result.revoked !== true) throw new Error("Inference revocation unconfirmed");
    return result;
  }

  async terminate(id) {
    // Repeatable: the Worker keeps the time and the reason of the first stop.
    const result = await this.#control("down", { id }, { allowMissing: true, repeatable: true });
    if (!result) throw new Error("Cloudflare rejected this devbox ID or access binding");
    if (result.id !== id || result.running !== false) {
      throw new Error("Cloudflare did not confirm shutdown of this devbox");
    }
    return { verified: true, state: "terminated" };
  }

  endpointForPort(id, port) {
    return this.#endpoint(id, port, true);
  }

  runtimeEndpoint(id, check) {
    return this.#endpoint(id, 8080, false, check);
  }

  async #endpoint(id, port, preview, check) {
    const isApp = box => preview && Number.isInteger(port) && port !== 8080 && port === box.previewPort;
    // A box whose start is not recorded yet has no port to compare.
    const box = await this.waitUntilReady(id, { check: seen => {
      if ((seen.port || seen.state === "ready") && !isApp(seen) && port !== seen.port) {
        throw new Error(seen.recipe + " does not expose port " + port);
      }
      check?.(seen);
    } });
    const app = isApp(box);
    return {
      baseUrl: this.#origin,
      headers: {
        "x-devbox-access": this.#access,
        "x-devbox-id": id,
        ...(preview ? { "x-devbox-preview": "1" } : {}),
        ...(app ? { "x-devbox-app-port": String(port) } : {}),
      },
      expiresAt: box.expiresAt,
    };
  }
}

// Keep the installed Pylot port forward on a fixed origin. A browser or
// local client cannot turn an absolute-form request into a new upstream.
function restrictForward(request) {
  const local = "http://127.0.0.1";
  const input = request.url ?? "/";
  const url = URL.canParse(input, local) ? new URL(input, local) : new URL("/__devbox/blocked", local);
  request.url = url.origin === local && /^\/(?!\/)/.test(url.pathname)
    ? url.pathname + url.search
    : "/__devbox/blocked";
}

export function protectForward(handle, app) {
  const local = new URL(handle.url);
  const protect = request => {
    delete request.headers["x-devbox-app-port"];
    if (app && (request.headers.host !== local.host ||
        (request.headers.origin && request.headers.origin !== local.origin) ||
        request.headers["sec-fetch-site"] === "cross-site")) {
      request.url = "/__devbox/blocked";
    }
    restrictForward(request);
  };
  handle.server.prependListener("request", protect);
  handle.server.prependListener("upgrade", protect);
}
