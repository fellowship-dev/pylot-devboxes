import { validTurnId } from "./usage.mjs";

const SCHEMA = "pylot.export.v1";
const REGION = "cloudflare";
const NAMESPACE = "pylot-cloudflare";
const SOURCE = { region: REGION, namespace: NAMESPACE, logGroup: NAMESPACE };
const HARNESSES = { claude: ["skill_tool", "file_read"], codex: ["file_read"] };
const outcomes = ["requested", "attempted", "loaded", "failed", "unknown"];
const identity = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,199}$/;
const skillName = /^\/?[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/;
const secret = /(?:sk[-_]|(?:gh[pousr]|github_pat|xox[baprs])[-_]|(?:AKIA|ASIA)[A-Z0-9]{12}|eyJ[A-Za-z0-9_-]{12})/i;
const safe = (value, pattern = identity) => typeof value === "string" && pattern.test(value) && !value.includes("..") && !secret.test(value);
const instant = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e10;
export const SKILL_BODY_LIMIT = 256 * 1024;
export const skillCaptureEnabled = env => typeof env.PYLOT_RUNTIME_SHA256 === "string" &&
  /^[a-f0-9]{64}$/.test(env.PYLOT_RUNTIME_SHA256) && instant(env.PYLOT_SKILL_TELEMETRY_SINCE);
const MAX_EXPORT_RECORDS = 1_000_000;

function observation(event, base, scope) {
  if (!safe(event.eventId) || !safe(event.agentId) || !safe(event.skill, skillName) ||
      !outcomes.includes(event.outcome) || !["typed", ...HARNESSES[base.harness]].includes(event.evidence) ||
      typeof event.counted !== "boolean" || event.contextCapture === true ||
      (event.counted && (event.outcome !== "loaded" || event.evidence === "typed"))) return null;
  return {
    ...base, kind: "skill.observation", recordId: scope + event.eventId, eventId: event.eventId,
    agentId: event.agentId, skill: event.skill, outcome: event.outcome, evidence: event.evidence,
    counted: event.counted,
    ...(/^[a-f0-9]{64}$/.test(event.skillHash ?? "") ? { skillHash: event.skillHash } : {}),
  };
}

function summary(event, base, scope) {
  const { capture, status, durationMs, toolCalls, toolErrors, llmCalls, skillLoads, skillCounted,
    emitted, dropped, rejected, writeFailures, capped, skillEventsLost } = event;
  if (capture?.metadata !== true || capture.context !== false || capture.debug !== false ||
      !["done", "failed", "aborted"].includes(status) || typeof capped !== "boolean" ||
      ![durationMs, toolCalls, toolErrors, llmCalls, skillLoads, skillCounted, emitted, dropped, rejected, writeFailures].every(count)) return null;
  if (skillEventsLost && (!count(skillEventsLost.total) || !Array.isArray(skillEventsLost.skills) ||
      skillEventsLost.skills.length > 32 || skillEventsLost.skills.some(x => typeof x?.skill !== "string" || !count(x.count)))) return null;
  return {
    ...base, kind: "turn.summary", recordId: scope + "turn:" + base.turnId,
    status, durationMs, toolCalls, toolErrors, llmCalls, skillLoads, skillCounted,
    health: { emitted, dropped, rejected, writeFailures, capped },
    capture: { metadata: true, context: false, debug: false },
    ...(skillEventsLost ? { skillEventsLost: { total: skillEventsLost.total,
      skills: skillEventsLost.skills.map(({ skill, count }) => ({ skill: skill.startsWith("(") ? skill.slice(1, -1) : safe(skill, skillName) ? skill : "withheld", count })) } } : {}),
  };
}

// Project only these two validated trace kinds. Never store the incoming envelope.
export function skillRecords(box, harness, body) {
  const events = body?.events;
  if (!Object.hasOwn(HARNESSES, harness) || !Array.isArray(events) || events.length === 0 || events.length > 2000) return null;
  const turn = events.at(-1);
  if (turn?.event !== "trace.end" || !validTurnId(turn.turnId)) return null;
  const scope = REGION + "/" + NAMESPACE + "/" + box.id + "/";
  const records = new Map();
  let withheld = 0;
  for (const event of events) {
    if (event?.telemetry !== "trace" || event.v !== 2 || event.devboxId !== box.id || event.recipe !== box.recipe ||
        event.harness !== harness || event.region !== REGION || event.namespace !== NAMESPACE ||
        event.turnId !== turn.turnId || !instant(event.ts) || event.ts > turn.ts) return null;
    const base = {
      schema: SCHEMA, revision: 1, legacy: false, region: REGION, source: SOURCE,
      ts: event.ts, harness, devboxId: box.id, turnId: turn.turnId,
      ...(safe(event.nativeSessionId) ? { nativeSessionId: event.nativeSessionId } : {}),
    };
    const record = event === turn ? summary(event, base, scope) :
      event.event === "skill.load" ? observation(event, base, scope) : null;
    if (!record && event !== turn && event.event === "skill.load" &&
        (!safe(event.skill, skillName) || !safe(event.agentId) || !safe(event.eventId))) {
      withheld++;
      continue;
    }
    if (!record || records.has(record.recordId)) return null;
    if (event === turn && withheld) {
      record.health.rejected += withheld;
      record.skillEventsLost ??= { total: 0, skills: [] };
      record.skillEventsLost.total += withheld;
    }
    records.set(record.recordId, record);
  }
  return [...records.values()];
}

export function validSkillPage({ from, to, limit, asOf, after, id }) {
  return instant(from) && instant(to) && from < to && /^[1-9]\d{0,3}$|^10000$/.test(limit ?? "") &&
    (!asOf || instant(asOf)) &&
    ((!after && !id) || (instant(after) && after >= from && after < to &&
      typeof id === "string" && /^cloudflare\/pylot-cloudflare\/[a-f0-9-]{36}\/[A-Za-z0-9_.:@+-]{1,200}$/.test(id)));
}

// Uses the existing private registry's SQLite storage. Report is atomic in the
// caller's transaction; identical broker retries do not change stored evidence.
export class SkillLedger {
  constructor(sql, now) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS skill_source (singleton INTEGER PRIMARY KEY, retained TEXT NOT NULL)");
    sql.exec("INSERT OR IGNORE INTO skill_source VALUES (1,?)", now);
    sql.exec(`CREATE TABLE IF NOT EXISTS skill_records (
      id TEXT PRIMARY KEY, ts TEXT NOT NULL, stored TEXT NOT NULL, body TEXT NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS skill_records_window ON skill_records(ts,id)");
  }

  report(records, now) {
    const batch = records.map(record => ({ record, body: JSON.stringify(record) }));
    for (const { record, body } of batch) {
      const [prior] = this.sql.exec("SELECT body FROM skill_records WHERE id=?", record.recordId);
      if (prior && prior.body !== body) return { conflict: true };
    }
    for (const { record, body } of batch) {
      this.sql.exec("INSERT OR IGNORE INTO skill_records VALUES (?,?,?,?)", record.recordId, record.ts, now, body);
    }
    return { stored: true };
  }

  page({ from, to, limit, asOf = "", after = "", id = "" }, now) {
    const snapshot = asOf && asOf < now ? asOf : now;
    const [source] = this.sql.exec("SELECT retained FROM skill_source");
    const rows = [...this.sql.exec(`SELECT id,ts,body FROM skill_records
      WHERE ts>=? AND ts<? AND stored<=? AND (ts,id)>(?,?)
      ORDER BY ts,id LIMIT ?`, from, to, snapshot, after, id, Number(limit) + 1)];
    const more = rows.length > Number(limit);
    if (more) rows.pop();
    const tail = rows.at(-1);
    // A failed skill flush still has an independently reported finished turn.
    // Report that as missing coverage, including turns from boxes booted before activation.
    const hasUsage = [...this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='usage_turns'")].length > 0;
    const missing = !after && hasUsage ? [...this.sql.exec(`SELECT u.box,u.turn FROM usage_turns u
      WHERE u.finish>=? AND u.finish<? AND u.finish<=? AND NOT EXISTS (
        SELECT 1 FROM skill_records s WHERE s.id=?||u.box||'/turn:'||u.turn AND s.stored<=?
      ) ORDER BY u.finish,u.box,u.turn LIMIT 10001`,
      from > source.retained ? from : source.retained, to, snapshot, REGION + "/" + NAMESPACE + "/", snapshot)]
      .map(row => row.box + ":" + row.turn) : [];
    if (missing.length > 10000) throw new Error("Too many uncovered skill turns; use a shorter window");
    return { asOf: snapshot, retainedFrom: source.retained, missing, records: rows.map(row => JSON.parse(row.body)),
      ...(more ? { next: { after: tail.ts, id: tail.id } } : {}) };
  }
}

export async function skillExport(read, { from, to, limit, allowPartial }) {
  if (!validSkillPage({ from, to, limit })) throw new Error("Expected increasing ISO dates and a valid record limit");
  const records = [];
  let query = { from, to, limit };
  let first;
  for (;;) {
    const page = await read(query);
    if (!instant(page?.asOf) || !instant(page.retainedFrom) || !Array.isArray(page.records) || !Array.isArray(page.missing) ||
        page.records.length > limit || (first && (page.asOf !== first.asOf || page.retainedFrom !== first.retainedFrom))) {
      throw new Error("Invalid Cloudflare skill export page");
    }
    first ??= page;
    records.push(...page.records);
    if (records.length > MAX_EXPORT_RECORDS) throw new Error("Cloudflare skill export is too large; use a shorter window");
    if (!page.next) break;
    const { after, id } = page.next;
    if (!validSkillPage({ from, to, limit, asOf: first.asOf, after, id }) ||
        after < (query.after ?? "") || (after === query.after && id <= query.id) ||
        after !== page.records.at(-1)?.ts || id !== page.records.at(-1)?.recordId) {
      throw new Error("Invalid Cloudflare skill export cursor");
    }
    query = { ...query, asOf: first.asOf, after, id };
  }
  const { asOf, retainedFrom } = first;
  const settled = to <= asOf;
  if (!settled && !allowPartial) throw new Error("Cloudflare skill export window is still open");
  const withSummary = new Set(), observed = new Set(), harnesses = new Map(), losses = new Map();
  let lostEvents = 0, rejectedLines = 0, total = 0;
  for (const row of records) {
    const turn = row.devboxId + ":" + row.turnId;
    observed.add(turn);
    if (row.kind !== "turn.summary") continue;
    withSummary.add(turn);
    harnesses.set(row.harness, (harnesses.get(row.harness) ?? 0) + 1);
    rejectedLines += row.health.rejected;
    lostEvents += row.health.dropped + row.health.writeFailures;
    total += row.skillEventsLost?.total ?? 0;
    for (const entry of row.skillEventsLost?.skills ?? []) {
      losses.set(entry.skill, (losses.get(entry.skill) ?? 0) + entry.count);
    }
  }
  const state = to <= retainedFrom ? "expired" : from < retainedFrom ? "partial_expired" :
    records.length ? "ok" : "verified_empty";
  return {
    schema: SCHEMA,
    request: { from, to, inclusive: "from", timezone: "UTC", regions: [REGION], includeContext: false,
      includeDebug: false, partial: Boolean(allowPartial), limit, asOf, settled },
    records, page: { limit, returned: records.length, complete: true },
    coverage: {
      sources: [{ kind: "metadata", region: REGION, state, retentionBoundary: retainedFrom }],
      harnesses: [...harnesses].map(([harness, turns]) => ({ harness, turns, legacyTurns: 0, skillDetection: HARNESSES[harness] })),
      rejectedLines, lostEvents,
      skillEventsLost: { total, skills: [...losses].map(([skill, count]) => ({ skill, count })) },
      turns: { evaluated: true, withSummary: withSummary.size, incomplete: [...new Set([...first.missing, ...[...observed].filter(turn => !withSummary.has(turn))])] },
    },
  };
}
