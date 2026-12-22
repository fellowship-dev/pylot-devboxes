import { validAccount, validTurnId, validWindow } from "./usage.mjs";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

export class CloudflareProvider {
  name = "cloudflare";
  capabilities = CAPABILITIES;
  #origin;
  #access;
  #bakeAccess;

  constructor({ origin, access, bakeAccess }) {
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
  }

  async #control(route, payload, { allowMissing = false, operator = false } = {}) {
    if (operator && (!/^[a-f0-9]{64}$/.test(this.#bakeAccess) || this.#bakeAccess === this.#access)) {
      throw new Error("Set PYLOT_CLOUDFLARE_BAKE_ACCESS to a separate 64-hex operator binding");
    }
    let response;
    try {
      response = await fetch(this.#origin + "/__devbox/" + route, {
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
    } catch {
      throw new Error("The Cloudflare control request failed. Inspect the devbox before retrying.");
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
    if (response.status === 409) throw new Error((await response.json().catch(() => ({}))).error ?? "Cloudflare rejected the start. Inspect the devbox with ls --all.");
    if (response.status === 412) {
      const { error } = (await response.json().catch(() => null)) ?? {};
      if (error === "CLAUDE_DEVBOX_OAUTH is required")
        throw new Error("The Cloudflare Worker needs a valid Claude Code setup token binding (CLAUDE_DEVBOX_OAUTH).");
      if (typeof error === "string" && error.startsWith("Missing recipe secrets: "))
        throw new Error("The Cloudflare Worker lacks secrets this recipe names. " + error);
      if (["Model budgets require durable usage", "Codex requires durable usage and a pinned native-auth runtime",
        "Scoped inference requires durable usage and a pinned proxy-capable runtime",
        "Dedicated Codex custody unavailable"].includes(error)) throw new Error(error);
      throw new Error("The Cloudflare Worker rejected the recipe prerequisites");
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

  async create({ devboxId, recipe, buildId }) {
    if (buildId !== undefined && !uuidPattern.test(buildId)) throw new Error("Invalid build ID");
    const response = await this.#control("up", { id: devboxId, recipe, buildId });
    if (response.id !== devboxId || !response.running || (buildId && response.buildId !== buildId)) {
      throw new Error("Cloudflare did not confirm the requested devbox start");
    }
    return response;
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

  async recipeSecrets(recipe) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(recipe)) throw new Error("Expected a recipe name");
    const result = await this.#control("recipes?" + new URLSearchParams({ secrets: recipe }))
      .catch(() => null); // Never echo an upstream error body for binding checks.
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
    return result?.devbox;
  }

  async submit(id, requestId, prompt) {
    if (!uuidPattern.test(requestId) || !prompt.trim()) throw new Error("Expected a UUIDv4 request ID followed by a prompt");
    const result = await this.#control("submit", { id, requestId, prompt }, { allowMissing: true });
    if (!result) throw new Error("Check devbox availability and upgrade the Worker for keyed submissions");
    if (!validTurnId(result.turnId)) throw new Error("Invalid turn receipt");
    return result.turnId;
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
    const result = await this.#control("down", { id }, { allowMissing: true });
    if (!result) throw new Error("Cloudflare rejected this devbox ID or access binding");
    if (result.id !== id || result.running !== false) {
      throw new Error("Cloudflare did not confirm shutdown of this devbox");
    }
    return { verified: true, state: "terminated" };
  }

  endpointForPort(id, port) {
    return this.#endpoint(id, port, true);
  }

  runtimeEndpoint(id) {
    return this.#endpoint(id, 8080, false);
  }

  async #endpoint(id, port, preview) {
    const box = await this.get(id);
    if (box?.state !== "ready") throw new Error("The specified Cloudflare devbox is not ready");
    const app = preview && Number.isInteger(port) && port !== 8080 && port === box.previewPort;
    if (!app && port !== box.port) throw new Error(box.recipe + " does not expose port " + port);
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
