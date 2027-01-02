// D1 and KV. Every value reaches SQL as a bound parameter, because Cloudflare
// keeps the text of D1 queries for its own query metrics.
import { gate } from "./gate.mjs";
import { BOOLEANS, ENUMS, SCHEMA, routeName, surfaceName, toRow, utcDay } from "./payload.mjs";

export const DAY_ROWS_DAYS = 35;
export const TOMBSTONE_DAYS = 40;
export const RECOVERY_DAYS = 30;
export const WINDOW_DAYS = 30;
export const RETURN_DAYS = 14;
// An identifier lives 30 days, its rows 35 more, and a restore reaches 30 back.
const LABEL_DAYS = 100;
// Global limits per UTC day. They bound what anyone can make this Worker store.
export const CAPS = { new_ids: 1_000, writes: 20_000, deletions: 1_000 };
export const LABELS = ["internal", "synthetic"];
export const COHORTS = ["unlabelled", ...LABELS];

const TOMBSTONE = "deleted:", LABEL = "label:";
/** Deletion records read from D1 at a time. */
const PART = 5_000;
/** The moment `days` full days from now, in epoch seconds. Both stores keep this same number. */
const secondsIn = days => Math.floor(Date.now() / 1000) + days * 86_400;

// A counter stops at its cap plus one, which means "refuse".
const count = (env, name, unless, ...values) => env.DB.prepare(
  `INSERT INTO counters (day, name, n) SELECT ?1, '${name}', 1 WHERE ${unless}
   ON CONFLICT (day, name) DO UPDATE SET n = n + 1 WHERE n <= ${CAPS[name]}`).bind(utcDay(), ...values);
const open = (name, day) =>
  `COALESCE((SELECT n FROM counters WHERE day = ${day} AND name = '${name}'), 0) <= ${CAPS[name]}`;

const LAST = ["fail_stage"], FIRST = ["start", "install"];
const WIDEN = ["route", "surface"], MAX = [...BOOLEANS, "mcp_ops", "ttfu"];
const COLUMNS = ["id", "day", ...LAST, ...FIRST, ...WIDEN, ...MAX];
const MERGE = [
  ...LAST.map(c => `${c} = excluded.${c}`),
  ...WIDEN.map(c => `${c} = ${c} | excluded.${c}`),
  ...MAX.map(c => `${c} = MAX(${c}, excluded.${c})`),
].join(", ");

// SQLite also keeps a value of another type than its column's. So wherever a stored
// value is used, a yes is exactly 1 and a day is a real date or none.
const USEFUL = "(d.useful_command IS 1 OR d.useful_turn IS 1 OR d.artifact IS 1)";
const REAL_DAY = "d.day IS date(d.day)";
const FIRST_USEFUL = "CASE WHEN d.first_useful IS date(d.first_useful) THEN d.first_useful END";

// What the readout must know about an identifier's beginning is written on each
// of its rows, so it does not change when the oldest row expires: how it began,
// from its earliest day, and its first useful day. It goes with the last row.
const ANCHOR = `UPDATE days SET start = a.start, install = a.install, first_useful = a.first_useful
  FROM (SELECT start, install, (SELECT MIN(day) FROM (
      SELECT ${FIRST_USEFUL} AS day FROM days d WHERE id = ?1
      UNION ALL SELECT day FROM days d WHERE id = ?1 AND ${REAL_DAY} AND ${USEFUL})) AS first_useful
    FROM days d WHERE id = ?1 AND ${REAL_DAY} ORDER BY day LIMIT 1) AS a
  WHERE days.id = ?1 AND (days.start, days.install, days.first_useful) IS NOT (a.start, a.install, a.first_useful)`;

/** Merges one valid body. Returns "stored", "deleted" or "limited". */
export async function storeDay(env, body) {
  const row = toRow(body);
  const today = `?${COLUMNS.length + 1}`;
  const gone = "EXISTS (SELECT 1 FROM deleted WHERE id = ?1)";
  const known = "EXISTS (SELECT 1 FROM days WHERE id = ?1)";
  // One transaction: a deletion is either before all of it or after all of it.
  const [tombstone, , , stored] = await env.DB.batch([
    env.DB.prepare("SELECT 1 FROM deleted WHERE id = ?1").bind(row.id),
    count(env, "new_ids", "NOT EXISTS (SELECT 1 FROM deleted WHERE id = ?2) AND NOT EXISTS (SELECT 1 FROM days WHERE id = ?2)", row.id),
    count(env, "writes", `NOT EXISTS (SELECT 1 FROM deleted WHERE id = ?2)
      AND (EXISTS (SELECT 1 FROM days WHERE id = ?2) OR ${open("new_ids", "?1")})`, row.id),
    env.DB.prepare(
      `INSERT INTO days (${COLUMNS}) SELECT ${COLUMNS.map((_, i) => `?${i + 1}`)}
       WHERE NOT ${gone} AND ${open("writes", today)} AND (${known} OR ${open("new_ids", today)})
       ON CONFLICT (id, day) DO UPDATE SET ${MERGE} RETURNING 1`)
      .bind(...COLUMNS.map(c => row[c]), utcDay()),
    env.DB.prepare(ANCHOR).bind(row.id),
  ]);
  if (tombstone.results.length) return "deleted";
  return stored.results.length ? "stored" : "limited";
}

const forget = (env, ids) => [
  env.DB.prepare("DELETE FROM days WHERE id IN (SELECT value FROM json_each(?1))").bind(ids),
  env.DB.prepare("DELETE FROM labels WHERE id IN (SELECT value FROM json_each(?1))").bind(ids),
];

/** Deletes an identifier and refuses it from now on. Returns "deleted" or "limited". */
export async function deleteId(env, id) {
  const gone = "EXISTS (SELECT 1 FROM deleted WHERE id = ?2)";
  const [, state] = await env.DB.batch([
    count(env, "deletions", `NOT ${gone}`, id),
    env.DB.prepare(
      `SELECT ${gone} AS gone, ${open("deletions", "?1")} AS open,
         EXISTS (SELECT 1 FROM days WHERE id = ?2) OR EXISTS (SELECT 1 FROM labels WHERE id = ?2) AS known`).bind(utcDay(), id),
  ]);
  const { gone: already, open: allowed, known } = state.results[0];
  // Identifiers with rows are always deleted. Others could be invented without end.
  if (!known && already) return "deleted";
  if (!known && !allowed) return "limited";
  // KV first: if it fails nothing is reported as deleted, and a repeat starts over.
  const until = secondsIn(TOMBSTONE_DAYS);
  await env.DELETED.put(TOMBSTONE + id, "", { expiration: until });
  await env.DELETED.delete(LABEL + id);
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO deleted (id, until) VALUES (?1, ?2)").bind(id, until),
    ...forget(env, JSON.stringify([id])),
  ]);
  return "deleted";
}

/** Sets or, with "unlabelled", clears an identifier's label. */
export async function setLabel(env, id, label) {
  if (label === "unlabelled") {
    await env.DELETED.delete(LABEL + id);
    await env.DB.prepare("DELETE FROM labels WHERE id = ?1").bind(id).run();
    return;
  }
  const until = secondsIn(LABEL_DAYS);
  await env.DELETED.put(LABEL + id, "", { expiration: until, metadata: { label } });
  await env.DB.prepare("INSERT OR REPLACE INTO labels (id, label, until) VALUES (?1, ?2, ?3)").bind(id, label, until).run();
}

/**
 * Removes one label's rows. The labels stay, so a client that is still sending
 * cannot come back as an unlabelled one.
 */
export async function purge(env, label) {
  const days = await env.DB.prepare("DELETE FROM days WHERE id IN (SELECT id FROM labels WHERE label = ?1)").bind(label).run();
  return { day_rows: days.meta.changes };
}

/** The records of one kind in KV, a page at a time. */
async function* listed(env, prefix) {
  let cursor;
  do {
    const page = await env.DELETED.list({ prefix, cursor });
    if (page.keys.length) yield page.keys.map(key => ({ ...key, id: key.name.slice(prefix.length) }));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

/** Calls `use` with each page of the records of one kind in KV, and returns how many there were. */
async function eachPage(env, prefix, use) {
  let total = 0;
  for await (const keys of listed(env, prefix)) {
    await use(keys);
    total += keys.length;
  }
  return total;
}

/** Every deletion record that D1 has and then every one that KV has, `{ id, until }`, in parts. Throws rather than leave one out. */
export async function* deletions(env) {
  const exact = ({ id, until }) => {
    if (!Number.isSafeInteger(until)) throw new Error("A deletion record has no second at which it ends");
    return { id, until };
  };
  let after = "", page;
  do {
    page = (await env.DB.prepare("SELECT id, until FROM deleted WHERE id > ?1 ORDER BY id LIMIT ?2").bind(after, PART).all()).results;
    if (page.length) yield page.map(exact);
    after = page.at(-1)?.id;
  } while (page.length === PART);
  for await (const keys of listed(env, TOMBSTONE)) yield keys.map(key => exact({ id: key.id, until: key.expiration }));
}

/** Puts KV's deletions and labels back into D1, which a restore may have undone. */
async function reapply(env) {
  const labels = await eachPage(env, LABEL, keys => env.DB.prepare(
    `INSERT OR REPLACE INTO labels (id, label, until)
     SELECT value->>'id', value->>'label', value->>'until' FROM json_each(?1) AS k
     WHERE NOT EXISTS (SELECT 1 FROM labels WHERE labels.id = k.value->>'id' AND labels.label = k.value->>'label')`)
    .bind(JSON.stringify(keys.map(key => ({ id: key.id, label: key.metadata.label, until: key.expiration })))).run());
  const deletions = await eachPage(env, TOMBSTONE, keys => env.DB.batch([
    env.DB.prepare(`INSERT INTO deleted (id, until) SELECT value->>'id', value->>'until' FROM json_each(?1) WHERE true
      ON CONFLICT (id) DO UPDATE SET until = excluded.until WHERE excluded.until > until`)
      .bind(JSON.stringify(keys.map(key => ({ id: key.id, until: key.expiration })))),
    ...forget(env, JSON.stringify(keys.map(key => key.id))),
  ]));
  return { deletions, labels };
}

async function expire(env) {
  const expired = utcDay(-DAY_ROWS_DAYS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM days WHERE day <= ?1").bind(expired),
    env.DB.prepare("DELETE FROM counters WHERE day <= ?1").bind(expired),
    env.DB.prepare("DELETE FROM deleted WHERE until <= ?1").bind(secondsIn(0)),
    env.DB.prepare("DELETE FROM labels WHERE until <= ?1").bind(secondsIn(0)),
  ]);
}

/** Removes everything that is due: deletions a restore undid, and expired rows. */
export async function settle(env) {
  try {
    return await reapply(env);
  } finally {
    await expire(env); // rows still expire on time when KV does not answer
  }
}

/** The daily schedule. Logs are off, so its mark is how an operator sees that it works. */
export async function maintain(env) {
  try {
    await settle(env);
  } finally {
    await gate(env, { expire: true }); // the gate's object does this by itself too, in case its alarm was lost
  }
  await env.DB.prepare("INSERT OR REPLACE INTO counters (day, name, n) VALUES (?1, 'maintenance', 1)").bind(utcDay()).run();
}

// One row per identifier seen in the window. What it did comes from its days in
// the window, `fail_stage` from the last of them. How it began and its first
// useful day are anchored on every row (see ANCHOR), so they reach further back
// than the rows do, and an install that was useful before is not a new one.
//
// A row can be older than a rule in payload.mjs. So what the figures promise about
// each other is made true here, whatever the rows say: a useful day is a ready one,
// and a time counts only on a useful day. Each stored value is replaced by what it
// counts as where it is read, before anything else uses it, and is used only so:
// a name that is not in its list as `otherwise`, and a position in an ordered list
// that is not a whole number as the first, or beyond either end as that end.
const oneOf = (key, otherwise) => `CASE WHEN d.${key} IN (${ENUMS[key].map(value => `'${value}'`)}) THEN d.${key} ELSE '${otherwise}' END`;
const placeOf = key => `CASE typeof(d.${key}) WHEN 'integer' THEN MIN(MAX(d.${key}, 0), ${ENUMS[key].length - 1}) ELSE 0 END`;
const ofFirstDay = value => `substr(MIN(d.day || ${value}), 11)`, ofLastDay = value => `substr(MAX(d.day || ${value}), 11)`;
// An identifier whose beginning is not known is not counted as a first enrollment,
// and one with a label that is not known is not counted as an outsider's.
const IN_WINDOW = `d.day BETWEEN ?1 AND ?2 AND ${REAL_DAY}`;
const PER_INSTALL = `SELECT d.id AS id,
    CASE WHEN l.id IS NULL THEN 'unlabelled' WHEN l.label IN (${LABELS.map(label => `'${label}'`)}) THEN l.label ELSE 'internal' END AS cohort,
    ${ofFirstDay(oneOf("start", "rotation"))} AS start, ${ofFirstDay(oneOf("install", "unknown"))} AS install,
    ${ofLastDay(oneOf("fail_stage", "unknown"))} AS fail_stage,
    MAX(d.route & 1) | MAX(d.route & 2) | MAX(d.route & 4) AS route,
    MAX(d.surface & 1) | MAX(d.surface & 2) AS surface,
    MAX(${placeOf("mcp_ops")}) AS mcp_ops, MAX(CASE WHEN ${USEFUL} THEN ${placeOf("ttfu")} ELSE 0 END) AS ttfu,
    MAX(d.create_attempted IS 1) AS create_attempted, MAX(d.ready IS 1 OR ${USEFUL}) AS ready, MAX${USEFUL} AS useful,
    MAX(d.artifact IS 1) AS artifact, MAX(d.cleanup IS 1) AS cleanup, f.first_useful AS first_useful,
    MAX(${USEFUL} AND d.day > f.first_useful AND d.day <= date(f.first_useful, '+${RETURN_DAYS} days')) AS returned
  FROM days d LEFT JOIN labels l ON l.id = d.id
    JOIN (SELECT d.id AS id, MIN(${FIRST_USEFUL}) AS first_useful FROM days d WHERE ${IN_WINDOW} GROUP BY d.id) f ON f.id = d.id
  WHERE ${IN_WINDOW} GROUP BY d.id`;
const FUNNEL = ["create_attempted", "ready", "useful", "artifact", "cleanup"];

const GAPS = [
  "Counts cover only people who chose to enable them. Installs that did not are not counted or estimated.",
  "Origin unknown, self-enrolled: the receiver accepts any valid report and cannot confirm who sent it.",
  "Lost sends: a report that did not arrive is not sent again unless that day's state changes, and never on a later day.",
  "Dropped observations: what Pylot sees while another Pylot process holds the local lock, or cannot send within its time limit, is not kept. So these counts are a lower bound of what opted-in installs did.",
  "Failures before enrollment are not reported, so trouble that stopped someone before they enabled the counts is missing.",
  "Same-day recovered failures are not reported: a failure followed by success at that stage on the same day leaves no trace. Only what an install's last day ended on is counted.",
  "An install that began before the window counts only with what it did inside it, so it can be in a later step without the earlier ones, and without a time to its first useful result.",
  "Re-enrollment after disable looks like a new enrollment, so one install can be counted more than once.",
  "An identifier changes after at most 30 days and on reset. Later identifiers are only in the continuations, so a return across a change is missed.",
  "An install whose owner deleted its data is in no figure.",
  "One of our own installs counts as unlabelled until an operator labels its current identifier.",
];

/** The private totals. `cohort` is a name in COHORTS, or "all". */
export async function readout(env, cohort) {
  await settle(env);
  const today = utcDay(), from = utcDay(1 - WINDOW_DAYS), mature = utcDay(-RETURN_DAYS);
  const inWindow = (await env.DB.prepare(PER_INSTALL).bind(from, today).all()).results;
  const installs = inWindow.filter(row => cohort === "all" || row.cohort === cohort);
  // Everything except `observed`, `by_start` and `continuations` is about first enrollments.
  const enrolled = installs.filter(row => row.start === "enrollment");
  const size = (rows, test) => rows.filter(test).length;
  const by = (rows, key, name = value => value) => {
    const counts = Object.fromEntries(ENUMS[key].map(value => [value, 0]));
    for (const row of rows) counts[name(row[key])]++;
    return counts;
  };
  const continued = start => {
    const rows = installs.filter(row => row.start === start);
    return { ids: rows.length, with_useful: size(rows, row => row.useful) };
  };
  const first = enrolled.filter(row => row.useful && row.first_useful >= from);

  const marks = (await env.DB.prepare("SELECT day, name, n FROM counters WHERE day IS date(day) ORDER BY day").all()).results;
  const gaps = [...GAPS];
  for (const name of ["new_ids", "writes"]) {
    const full = marks.filter(mark => mark.name === name && mark.n > CAPS[name]);
    if (full.length) gaps.push(`The daily limit (${name}) was reached on ${full.length} of the last ${DAY_ROWS_DAYS} days, most recently ${full.at(-1).day}, and later reports on such a day were refused.`);
  }
  const lastRun = marks.filter(mark => mark.name === "maintenance").at(-1)?.day;
  if (!lastRun || lastRun < utcDay(-1)) gaps.push(`The daily schedule last finished on ${lastRun ?? "no recorded day"}. This readout removed what was due, but between readouts expired rows may stay stored.`);
  return {
    generated_at: new Date().toISOString(), schema: SCHEMA, cohort, window_days: WINDOW_DAYS,
    installs: { observed: installs.length, by_start: by(installs, "start"), by_install: by(enrolled, "install") },
    continuations: { reset: continued("reset"), rotation: continued("rotation") },
    funnel: Object.fromEntries(FUNNEL.map(key => [key, size(enrolled, row => row[key])])),
    fail_stage: by(enrolled, "fail_stage"), ttfu: by(enrolled, "ttfu", i => ENUMS.ttfu[i]),
    mcp: { installs_with_ops: size(enrolled, row => row.mcp_ops), ops_buckets: by(enrolled, "mcp_ops", i => ENUMS.mcp_ops[i]) },
    route: by(enrolled, "route", routeName), surface: by(enrolled, "surface", surfaceName),
    return: {
      mature_with_useful: size(first, row => row.first_useful <= mature),
      second_useful_day_within_14d: size(first, row => row.first_useful <= mature && row.returned),
      not_yet_mature: size(first, row => row.first_useful > mature),
    },
    labels: Object.fromEntries(COHORTS.map(name => [name, size(inWindow, row => row.cohort === name)])),
    coverage_gaps: gaps,
    retention: { day_rows_days: DAY_ROWS_DAYS, database_recovery_days: RECOVERY_DAYS, deletion_records_days: TOMBSTONE_DAYS },
  };
}
