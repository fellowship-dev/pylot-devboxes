// Use the same dependency-free SQLite ledger and wire validation as the
// Cloudflare preview. The host keeps records even after a Sprite is gone.
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { transaction } from "./database.mjs";
import { UsageLedger, normalizeTurn, validAccount, validWindow } from "../cloudflare/usage.mjs";

function withLedger(cfg, operation) {
  const { org, account, namespace, recipe } = cfg;
  if (![account, namespace, recipe].every(validAccount)) throw new Error("Expected account, namespace and recipe labels");
  const file = cfg.file + ".usage.sqlite";
  return transaction(file, db => {
    const sql = { exec: (query, ...args) => db.prepare(query).all(...args) };
    const key = JSON.stringify([org, account, namespace, recipe]);
    const ledger = new UsageLedger(sql, key, new Date().toISOString());
    return operation(ledger);
  });
}

export function exportUsage(cfg, args) {
  const { values } = parseArgs({ args, options: {
    turns: { type: "boolean" }, json: { type: "boolean" }, account: { type: "string" },
    since: { type: "string" }, until: { type: "string" },
  } });
  const instant = s => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(s) ||
        !Number.isFinite(Date.parse(s)) || Number(s.slice(11, 13)) >= 24 ||
        new Date(s.slice(0, 10)).toISOString().slice(0, 10) !== s.slice(0, 10))
      throw new Error("Expected ISO timestamp with timezone");
    return new Date(s).toISOString();
  };
  const query = { account: values.account, since: instant(values.since), until: instant(values.until) };
  if (!values.turns || !values.json || values.account !== cfg.account || !validWindow(query))
    throw new Error("Expected usage --turns --account ALIAS --since ISO --until ISO --json");
  return withLedger(cfg, ledger => ({
    ...ledger.read(query, new Date().toISOString()),
    provider: "sprites", account: cfg.account, namespace: cfg.namespace,
  }));
}

export const timeoutMs = 300_000;

// Record intent before launch. If the operator is interrupted between the
// two transactions the next export shows a gap, never a zero-cost completion.
export function recordPrompt(cfg, box, invoke) {
  const startedAt = new Date().toISOString();
  const record = { id: box.id, recipe: cfg.recipe, expiresAt: new Date(Date.now() + timeoutMs).toISOString() };
  const turnId = randomUUID();
  withLedger(cfg, ledger => {
    ledger.begin(record, turnId, startedAt);
    ledger.accepted(turnId, turnId);
  });
  const response = invoke();
  const finishedAt = new Date().toISOString();
  let message;
  try { message = JSON.parse(response.stdout); } catch { /* no trustworthy counters */ }
  if (message?.type !== "result") message = null;
  const ok = response.status === 0 && message?.subtype === "success" && message.is_error === false;
  const errorClass = response.error?.code === "ETIMEDOUT" ? "timeout"
    : response.status !== 0 ? "harness_exit" : "harness_protocol";
  const models = Object.keys(message?.modelUsage ?? {});
  const counts = message?.usage;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const usd = message?.total_cost_usd;
  const turn = normalizeTurn(record, {
    devboxId: box.id, turnId, recipe: cfg.recipe, harness: "claude",
    startedAt, finishedAt, durationMs: Date.parse(finishedAt) - Date.parse(startedAt),
    status: ok ? "done" : "failed", ...(ok ? {} : { errorClass }),
    model: models.length === 1 && validAccount(models[0]) ? models[0] : undefined,
    inputTokens: count(counts?.input_tokens), outputTokens: count(counts?.output_tokens),
    cacheReadTokens: count(counts?.cache_read_input_tokens),
    cacheWriteTokens: count(counts?.cache_creation_input_tokens),
    costUsd: Number.isFinite(usd) && usd >= 0 ? usd : undefined,
  });
  if (!turn || !withLedger(cfg, ledger => ledger.report(turn)).stored) throw new Error("Turn accounting incomplete");
  return { turn, result: ok ? message.result : null };
}
