// The preview Worker is unbundled. Keep its wire adapter dependency-free and
// exercise its output against the core usageExport schema in the build.
const label = /^[A-Za-z0-9_][A-Za-z0-9_.:@+-]{0,159}$/;
const errors = new Set(["aborted", "auth", "rate_limit", "timeout", "network", "model", "harness_exit", "harness_protocol", "unknown"]);
// The same values as core's TURN_ABORT_REASONS and ABORT_PHASES. A test compares them.
export const abortReasons = ["caller_cancel", "superseded", "client_timeout", "operator_stop", "other", "unspecified"];
export const abortPhases = ["queued", "running"];
const counts = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
const fields = new Set(["devboxId", "turnId", "recipe", "harness", "model", "startedAt", "finishedAt", "status",
  "durationMs", "costUsd", "errorClass", "abortReason", "abortPhase", "usageBasis", ...counts]);
export const validAccount = value => typeof value === "string" && label.test(value);
export const validTurnId = value => typeof value === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/.test(value);
const instant = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const count = n => Number.isSafeInteger(n) && n >= 0;

export function validWindow({ account, since, until }) {
  return validAccount(account) && instant(since) && instant(until) && since < until;
}

export function normalizeTurn(record, body, harness = "claude") {
  if (!body || body.devboxId !== record.id || body.recipe !== record.recipe || body.harness !== harness || !["claude", "codex"].includes(harness) ||
      // Only delta counters can be summed across turns of a Codex thread.
      body.usageBasis !== (harness === "codex" ? "delta-v1" : undefined) ||
      Object.keys(body).some(key => !fields.has(key)) || !validTurnId(body.turnId) ||
      !instant(body.startedAt) || !instant(body.finishedAt) || body.startedAt > body.finishedAt ||
      !count(body.durationMs) || !["done", "failed", "aborted"].includes(body.status) ||
      (body.model !== undefined && !validAccount(body.model)) ||
      (body.errorClass !== undefined && !errors.has(body.errorClass)) ||
      // A runtime older than these two fields sends neither.
      (body.abortReason !== undefined && !abortReasons.includes(body.abortReason)) ||
      (body.abortPhase !== undefined && !abortPhases.includes(body.abortPhase)) ||
      counts.some(key => body[key] !== undefined && !count(body[key])) ||
      (body.costUsd !== undefined && (!Number.isFinite(body.costUsd) || body.costUsd < 0))) return null;
  const priced = body.costUsd !== undefined;
  return {
    devboxId: record.id, turnId: body.turnId, recipe: record.recipe, harness,
    startedAt: body.startedAt, finishedAt: body.finishedAt, durationMs: body.durationMs,
    status: body.status, ...(body.errorClass ? { errorClass: body.errorClass } : {}),
    ...(body.abortReason ? { abortReason: body.abortReason } : {}), ...(body.abortPhase ? { abortPhase: body.abortPhase } : {}), model: body.model ?? null,
    ...Object.fromEntries(counts.map(key => [key, body[key] ?? null])),
    costUsd: body.costUsd ?? null, currency: priced ? "USD" : null, costSource: priced ? "harness" : null,
    sessionRef: null, parentRef: null, workRef: null,
  };
}

// Lives in the SQLite-backed registry, independent of its box rows and their
// retention. Each method runs synchronously in a Durable Object transaction.
export class UsageLedger {
  static source(sql) {
    sql.exec("CREATE TABLE IF NOT EXISTS usage_source (singleton INTEGER PRIMARY KEY, account TEXT, retained TEXT)");
    const [source] = sql.exec("SELECT account, retained FROM usage_source");
    return source;
  }

  constructor(sql, account, now) {
    this.sql = sql;
    const source = UsageLedger.source(sql);
    if (source && source.account !== account) throw new Error("Usage account changed for this deployment");
    sql.exec("INSERT OR IGNORE INTO usage_source VALUES (1, ?, ?)", account, now);
    this.account = account;
    this.retainedFrom = source?.retained ?? now;
    sql.exec(`CREATE TABLE IF NOT EXISTS usage_turns (
      box TEXT, turn TEXT, finish TEXT, payload TEXT, conflict INTEGER DEFAULT 0, PRIMARY KEY(box,turn))`);
    sql.exec("CREATE INDEX IF NOT EXISTS usage_finish ON usage_turns(finish)");
    sql.exec(`CREATE TABLE IF NOT EXISTS usage_pending (
      request TEXT PRIMARY KEY, box TEXT, turn TEXT, submitted TEXT, expires TEXT, stopped TEXT)`);
  }

  // Called inside the same registry transaction as begin. Only one turn
  // can have an outstanding price on a budgeted box.
  refusal(box, { maxTurns, stopAtCents }) {
    if ([...this.sql.exec("SELECT 1 FROM usage_pending WHERE box=? LIMIT 1", box)].length)
      return "Previous model turn has no final receipt";
    let turns = 0, usd = 0;
    for (const row of this.sql.exec("SELECT payload, conflict FROM usage_turns WHERE box=?", box)) {
      if (++turns >= maxTurns) return "Model turn limit reached";
      const cost = JSON.parse(row.payload).costUsd;
      if (row.conflict || !Number.isFinite(cost) || cost < 0) return "Previous model cost is unknown";
      usd += cost;
    }
    if (usd * 100 >= stopAtCents - 1e-9) return "Model cost threshold reached";
    return null;
  }

  begin(record, requestId, now) {
    this.sql.exec("INSERT INTO usage_pending(request,box,submitted,expires) VALUES (?,?,?,?)",
      requestId, record.id, now, record.expiresAt);
  }

  rejected(requestId) {
    this.sql.exec("DELETE FROM usage_pending WHERE request=? AND turn IS NULL", requestId);
  }

  accepted(requestId, turnId) {
    if (!validTurnId(turnId)) return;
    this.sql.exec("UPDATE usage_pending SET turn=? WHERE request=?", turnId, requestId);
    // A short turn can report before the prompt response arrives.
    this.sql.exec(`DELETE FROM usage_pending WHERE request=? AND EXISTS
      (SELECT 1 FROM usage_turns t WHERE t.box=usage_pending.box AND t.turn=usage_pending.turn)`, requestId);
  }

  stop(box, now) {
    this.sql.exec("UPDATE usage_pending SET stopped=? WHERE box=? AND stopped IS NULL", now, box);
  }

  report(turn) {
    const { devboxId, turnId, finishedAt } = turn;
    const payload = JSON.stringify(turn);
    const [prior] = this.sql.exec("SELECT payload, conflict FROM usage_turns WHERE box=? AND turn=?", devboxId, turnId);
    if (!prior) {
      this.sql.exec("INSERT INTO usage_turns(box,turn,finish,payload) VALUES(?,?,?,?)", devboxId, turnId, finishedAt, payload);
    } else if (prior.conflict || prior.payload !== payload) {
      this.sql.exec("UPDATE usage_turns SET conflict=1 WHERE box=? AND turn=?", devboxId, turnId);
      return { conflict: true };
    }
    this.sql.exec("DELETE FROM usage_pending WHERE box=? AND turn=?", devboxId, turnId);
    return prior ? { stored: true, duplicate: true } : { stored: true };
  }

  read({ since, until }, observedAt) {
    const turns = [], gaps = [];
    const sourceGap = reason => gaps.push({ devboxId: null, turnId: null, reason });
    if (since < this.retainedFrom) sourceGap("unsupported");
    if (until > observedAt) sourceGap("partial");
    // Bound a single export. Clients can subdivide windows on a partial response.
    for (const row of this.sql.exec(`SELECT * FROM usage_turns WHERE finish>=? AND finish<?
      ORDER BY finish,box,turn LIMIT 2001`, since, until)) {
      if (turns.length + gaps.length >= 2000) { sourceGap("partial"); break; }
      if (row.conflict) gaps.push({ devboxId: row.box, turnId: row.turn, reason: "conflict" });
      else turns.push(JSON.parse(row.payload));
    }
    for (const row of this.sql.exec(`SELECT * FROM usage_pending WHERE submitted<? AND COALESCE(stopped,expires)>=?
      ORDER BY submitted,request LIMIT 2001`, until, since)) {
      if (turns.length + gaps.length >= 2000) { sourceGap("partial"); break; }
      gaps.push({ devboxId: row.box, turnId: row.turn, reason: row.stopped || row.expires <= observedAt ? "interrupted" : "missing" });
    }
    return { schema: "pylot.usage.v1", provider: "cloudflare", account: this.account, namespace: "pylot-cloudflare",
      region: "global", since, until, observedAt, retainedFrom: this.retainedFrom, complete: !gaps.length, turns, gaps };
  }
}
