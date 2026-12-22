import { validAccount } from "./usage.mjs";

// One grant per devbox. Count requests (including token counts) and requested
// output, never an estimate of dollars. An uncertain upstream result stays charged.
export function validInference(value) {
  return !!value && Object.keys(value).length === 3 &&
    typeof value.model === "string" && /^claude-[a-z0-9.-]{1,100}$/.test(value.model) &&
    Number.isSafeInteger(value.maxRequests) && value.maxRequests > 0 &&
    Number.isSafeInteger(value.maxOutputTokens) && value.maxOutputTokens > 0;
}

function validReservation(used, grant, account) {
  return validAccount(account) && used?.account === account &&
    Number.isSafeInteger(used.requests) && used.requests >= 0 && used.requests <= grant.maxRequests &&
    Number.isSafeInteger(used.output) && used.output >= 0 && used.output <= grant.maxOutputTokens &&
    (used.requests > 0 || used.output === 0);
}

// Read a single consistent snapshot, including after teardown. Report reservations,
// never guest-provided usage, provider credentials, or prompt content.
export function inferenceReceipt(storage, id, account) {
  return storage.transaction(async tx => {
    const data = await tx.get("record");
    const grant = data?.recipe?.inference;
    if (data?.record.id !== id || !validInference(grant)) return null;
    const used = await tx.get("inferenceUsage");
    if (!validReservation(used, grant, account)) return null;
    const expiresAt = data.record.expiresAt;
    const state = await tx.get("stopped") || data.record.stoppedAt ? "stopped"
      : !(Date.parse(expiresAt) > Date.now()) ? "expired"
      : !data.access?.llm ? "revoked" : "active";
    return { id, account, model: grant.model, expiresAt, state,
      requestsReserved: used.requests, maxRequests: grant.maxRequests,
      outputTokensReserved: used.output, maxOutputTokens: grant.maxOutputTokens };
  });
}

const denied = (status = 404) => new Response(null, { status, headers: { "cache-control": "no-store" } });
const limit = 4 * 1024 * 1024;

async function readMessage(request) {
  if (!request.body || Number(request.headers.get("content-length")) > limit) return null;
  let size = 0, text = "";
  const decoder = new TextDecoder();
  for await (const bytes of request.body) {
    size += bytes.byteLength;
    if (size > limit) return null;
    text += decoder.decode(bytes, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export async function handleInference(request, data, env, storage, send = fetch) {
  const { access, record, recipe } = data;
  const grant = recipe.inference;
  if (request.method !== "POST" || recipe.profile !== "claude" || !validInference(grant) ||
      !access?.llm || access.llm === access.broker || !env.PYLOT_ANTHROPIC_API_KEY ||
      request.headers.get("authorization") !== "Bearer " + access.llm) return denied();
  const url = new URL(request.url);
  const root = "/__broker/" + record.id + "/v1/llm/anthropic";
  const count = url.pathname === root + "/v1/messages/count_tokens";
  if (!count && url.pathname !== root + "/v1/messages") return denied();

  const body = await readMessage(request).catch(() => null);
  if (body?.model !== grant.model || !Array.isArray(body.messages)) return denied(400);
  // The key belongs to the operator. A guest may describe its local tools,
  // but cannot spend on provider-side tools or refer to other uploaded files.
  if ("mcp_servers" in body || "container" in body || "skills" in body ||
      ("tools" in body && (!Array.isArray(body.tools) || body.tools.some(tool =>
        !tool || (tool.type !== undefined && tool.type !== "custom"))))) return denied(400);
  let serialized;
  try {
    serialized = JSON.stringify(body, (key, value) => {
      if (key === "file_id" && typeof value === "string") throw new Error("File reference");
      return value;
    });
  } catch {
    return denied(400);
  }
  const output = count ? 0 : body.max_tokens;
  if (!count && (!Number.isSafeInteger(output) || output < 1)) return denied(400);

  const status = await storage.transaction(async tx => {
    const current = await tx.get("record");
    if (current?.access?.llm !== access.llm || current.record.id !== record.id ||
        current.record.stoppedAt || !(Date.parse(current.record.expiresAt) > Date.now())) return 404;
    if (await tx.get("stopped")) return 404;
    const used = await tx.get("inferenceUsage");
    if (!validReservation(used, grant, env.PYLOT_USAGE_ACCOUNT)) return 503;
    if (used.requests >= grant.maxRequests || output > grant.maxOutputTokens - used.output) return 429;
    await tx.put("inferenceUsage", { account: used.account, requests: used.requests + 1, output: used.output + output });
    return 200;
  });
  if (status !== 200) return denied(status);
  if (!(Date.parse(record.expiresAt) > Date.now())) return denied();

  const headers = new Headers({
    "content-type": "application/json", "anthropic-version": "2023-06-01",
    "x-api-key": env.PYLOT_ANTHROPIC_API_KEY,
  });
  const beta = request.headers.get("anthropic-beta");
  if (beta) headers.set("anthropic-beta", beta);
  try {
    const target = "https://api.anthropic.com/v1/messages" + (count ? "/count_tokens" : "");
    const upstream = await send(target, {
      method: "POST", headers, redirect: "error", body: serialized, signal: request.signal,
    });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return denied(upstream.status);
    }
    return new Response(upstream.body, { status: upstream.status, headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store",
    } });
  } catch {
    return denied(502);
  }
}
