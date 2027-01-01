// D1 and KV. Every value reaches SQL as a bound parameter, because Cloudflare
// keeps the text of D1 queries for its own query metrics.
import { BOOLEANS, ENUMS, SCHEMA, routeName, surfaceName, toRow, utcDay } from "./payload.mjs";

export const DAY_ROWS_DAYS = 35;
export const WEEKLY_DAYS = 400;
export const TOMBSTONE_DAYS = 40;
export const RECOVERY_DAYS = 30;
export const WINDOW_DAYS = 30;
export const RETURN_DAYS = 14;
// An identifier lives 30 days, its rows 35 more, and a restore reaches 30 back.
const LABEL_DAYS = 100;
// Global limits per UTC day. They bound what anyone can make this Worker store.
export const CAPS = { new_ids: 500, writes: 20_000, unknown_deletes: 500 };
export const LABELS = ["internal", "synthetic"];
export const COHORTS = ["unlabelled", ...LABELS];

const TOMBSTONE = "deleted:", LABEL = "label:";
const ttl = days => ({ expirationTtl: days * 86_400 });

// A counter stops at its cap plus one, which means "refuse".
const count = (env, name, unless, ...values) => env.DB.prepare(
  `INSERT INTO counters (day, name, n) SELECT ?1, '${name}', 1 WHERE ${unless}
   ON CONFLICT (day, name) DO UPDATE SET n = n + 1 WHERE n <= ${CAPS[name]}`).bind(utcDay(), ...values);
const open = (name, day) =>
  `COALESCE((SELECT n FROM counters WHERE day = ${day} AND name = '${name}'), 0) <= ${CAPS[name]}`;

const LAST = ["cli", "fail_stage"], FIRST = ["start", "install"];
const WIDEN = ["route", "surface"], MAX = [...BOOLEANS, "mcp_ops", "ttfu"];
const COLUMNS = ["id", "day", ...LAST, ...FIRST, ...WIDEN, ...MAX];
const MERGE = [
  ...LAST.map(c => `${c} = excluded.${c}`),
  ...WIDEN.map(c => `${c} = ${c} | excluded.${c}`),
  ...MAX.map(c => `${c} = MAX(${c}, excluded.${c})`),
].join(", ");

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
  const { tombstone, known } = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM deleted WHERE id = ?1) AS tombstone,
       EXISTS (SELECT 1 FROM days WHERE id = ?1) OR EXISTS (SELECT 1 FROM labels WHERE id = ?1) AS known`).bind(id).first();
  if (!known) {
    if (tombstone) return "deleted";
    // Identifiers with rows are always deleted. Others could be invented without end.
    const [, allowed] = await env.DB.batch([
      count(env, "unknown_deletes", "1"),
      env.DB.prepare(`SELECT ${open("unknown_deletes", "?1")} AS ok`).bind(utcDay()),
    ]);
    if (!allowed.results[0].ok) return "limited";
  }
  // KV first: if it fails nothing is reported as deleted, and a repeat starts over.
  await env.DELETED.put(TOMBSTONE + id, "", ttl(TOMBSTONE_DAYS));
  await env.DELETED.delete(LABEL + id);
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO deleted (id, until) VALUES (?1, ?2)").bind(id, utcDay(TOMBSTONE_DAYS)),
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
  await env.DELETED.put(LABEL + id, "", { ...ttl(LABEL_DAYS), metadata: { label } });
  await env.DB.prepare("INSERT OR REPLACE INTO labels (id, label, until) VALUES (?1, ?2, ?3)").bind(id, label, utcDay(LABEL_DAYS)).run();
}

/**
 * Removes one label's rows and weekly aggregates. The labels stay, so a client that
 * is still sending cannot come back as an unlabelled one.
 */
export async function purge(env, label) {
  const [days, weekly] = await env.DB.batch([
    env.DB.prepare("DELETE FROM days WHERE id IN (SELECT id FROM labels WHERE label = ?1)").bind(label),
    env.DB.prepare("DELETE FROM weekly WHERE cohort = ?1").bind(label),
  ]);
  return { day_rows: days.meta.changes, weekly_aggregates: weekly.meta.changes };
}

async function listAll(env, prefix, use) {
  let cursor, total = 0;
  do {
    const page = await env.DELETED.list({ prefix, cursor });
    if (page.keys.length) await use(page.keys.map(key => ({ ...key, id: key.name.slice(prefix.length) })));
    total += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return total;
}

const untilDay = key => new Date(key.expiration * 1000).toISOString().slice(0, 10);

/** Puts KV's deletions and labels back into D1, which a restore may have undone. */
async function reapply(env) {
  const labels = await listAll(env, LABEL, keys => env.DB.prepare(
    `INSERT OR REPLACE INTO labels (id, label, until)
     SELECT value->>'id', value->>'label', value->>'until' FROM json_each(?1) AS k
     WHERE NOT EXISTS (SELECT 1 FROM labels WHERE labels.id = k.value->>'id' AND labels.label = k.value->>'label')`)
    .bind(JSON.stringify(keys.map(key => ({ id: key.id, label: key.metadata.label, until: untilDay(key) })))).run());
  const deletions = await listAll(env, TOMBSTONE, keys => env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO deleted (id, until) SELECT value->>'id', value->>'until' FROM json_each(?1)")
      .bind(JSON.stringify(keys.map(key => ({ id: key.id, until: untilDay(key) })))),
    ...forget(env, JSON.stringify(keys.map(key => key.id))),
  ]));
  return { deletions, labels };
}

// One row per identifier seen between two days. `start` and `install` come from
// its first day there and `fail_stage` from its last.
const PER_INSTALL = `SELECT d.id AS id, COALESCE(l.label, 'unlabelled') AS cohort,
    substr(MIN(d.day || d.start), 11) AS start, substr(MIN(d.day || d.install), 11) AS install,
    substr(MAX(d.day || d.fail_stage), 11) AS fail_stage,
    MAX(d.route & 1) | MAX(d.route & 2) | MAX(d.route & 4) AS route,
    MAX(d.surface & 1) | MAX(d.surface & 2) AS surface,
    MAX(d.mcp_ops) AS mcp_ops, MAX(d.ttfu) AS ttfu,
    MAX(d.create_attempted) AS create_attempted, MAX(d.ready) AS ready,
    MAX(d.useful_command | d.useful_turn | d.artifact) AS useful,
    MAX(d.artifact) AS artifact, MAX(d.cleanup) AS cleanup
  FROM days d LEFT JOIN labels l ON l.id = d.id WHERE d.day BETWEEN ?1 AND ?2 GROUP BY d.id`;
const FUNNEL = ["create_attempted", "ready", "useful", "artifact", "cleanup"];

/** Counts installs by each property. Every list except the funnel adds up to `observed`. */
function tally(installs) {
  const by = (key, name = value => value) => {
    const counts = Object.fromEntries(ENUMS[key].map(value => [value, 0]));
    for (const install of installs) counts[name(install[key])]++;
    return counts;
  };
  return {
    observed: installs.length,
    start: by("start"), install: by("install"), fail_stage: by("fail_stage"),
    route: by("route", routeName), surface: by("surface", surfaceName),
    mcp_ops: by("mcp_ops", i => ENUMS.mcp_ops[i]), ttfu: by("ttfu", i => ENUMS.ttfu[i]),
    funnel: Object.fromEntries(FUNNEL.map(key => [key, installs.filter(install => install[key]).length])),
  };
}

const installsBetween = async (env, from, to) => (await env.DB.prepare(PER_INSTALL).bind(from, to).all()).results;
const addDays = (day, n) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

/** Adds up each finished week once, on the day its first rows are due for deletion. */
async function fold(env) {
  const weeks = (await env.DB.prepare(
    `SELECT DISTINCT date(day, '-6 days', 'weekday 1') AS week FROM days
     WHERE week <= ?1 AND NOT EXISTS (SELECT 1 FROM weekly WHERE weekly.week = date(days.day, '-6 days', 'weekday 1'))`)
    .bind(utcDay(-DAY_ROWS_DAYS)).all()).results;
  for (const { week } of weeks) {
    const installs = await installsBetween(env, week, addDays(week, 6));
    const totals = COHORTS.flatMap(cohort => {
      const { observed, ...metrics } = tally(installs.filter(install => install.cohort === cohort));
      return Object.entries({ observed: { all: observed }, ...metrics }).flatMap(([metric, values]) =>
        Object.entries(values).filter(([, n]) => n).map(([value, n]) => ({ cohort, metric, value, n })));
    });
    await env.DB.prepare(
      `INSERT OR IGNORE INTO weekly (week, cohort, metric, value, installs)
       SELECT ?1, value->>'cohort', value->>'metric', value->>'value', value->>'n' FROM json_each(?2)`)
      .bind(week, JSON.stringify(totals)).run();
  }
  return weeks.length;
}

async function expire(env) {
  const expired = utcDay(-DAY_ROWS_DAYS);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM days WHERE day <= ?1").bind(expired),
    env.DB.prepare("DELETE FROM counters WHERE day <= ?1").bind(expired),
    env.DB.prepare("DELETE FROM weekly WHERE week <= ?1").bind(utcDay(-WEEKLY_DAYS)),
    env.DB.prepare("DELETE FROM deleted WHERE until <= ?1").bind(utcDay()),
    env.DB.prepare("DELETE FROM labels WHERE until <= ?1").bind(utcDay()),
  ]);
}

/** The daily schedule, and what an operator runs after a restore. */
export async function maintain(env) {
  let applied, weeks;
  try {
    applied = await reapply(env);
  } finally {
    // Rows still expire on time when KV does not answer.
    weeks = await fold(env);
    await expire(env);
  }
  // Logs are off, so this mark is how an operator sees that the schedule works.
  await env.DB.prepare("INSERT OR REPLACE INTO counters (day, name, n) VALUES (?1, 'maintenance', 1)").bind(utcDay()).run();
  return { ...applied, weeks_added: weeks };
}

const GAPS = [
  "Counts cover only people who chose to enable them. Installs that did not are not counted or estimated.",
  "Origin unknown, self-enrolled: the receiver accepts any valid report and cannot confirm who sent it.",
  "An identifier changes every 30 days and on reset, so one install can be counted more than once and a return across a change is missed.",
  "One of our own installs counts as unlabelled until an operator labels its current identifier.",
  "A report that did not arrive is not sent again unless that day's state changes.",
];

/** The private aggregate. `cohort` is a name in COHORTS, or "all". */
export async function readout(env, cohort) {
  const today = utcDay(), from = utcDay(1 - WINDOW_DAYS);
  const inWindow = await installsBetween(env, from, today);
  const { observed, start, install, funnel, fail_stage, ttfu, mcp_ops, route, surface } =
    tally(inWindow.filter(row => cohort === "all" || row.cohort === cohort));
  const back = await env.DB.prepare(
    `WITH useful AS (SELECT id, day FROM days WHERE useful_command | useful_turn | artifact),
       firsts AS (SELECT id, MIN(day) AS day FROM useful GROUP BY id)
     SELECT COUNT(*) FILTER (WHERE f.day <= ?2) AS mature,
       COUNT(*) FILTER (WHERE f.day <= ?2 AND EXISTS (
         SELECT 1 FROM useful u WHERE u.id = f.id AND u.day > f.day AND u.day <= date(f.day, '+${RETURN_DAYS} days'))) AS returned,
       COUNT(*) FILTER (WHERE f.day > ?2) AS recent
     FROM firsts f LEFT JOIN labels l ON l.id = f.id
     WHERE f.day >= ?1 AND (?3 = 'all' OR COALESCE(l.label, 'unlabelled') = ?3)`)
    .bind(from, utcDay(-RETURN_DAYS), cohort).first();
  const marks = (await env.DB.prepare("SELECT day, name, n FROM counters ORDER BY day").all()).results;
  const gaps = [...GAPS];
  for (const name of ["new_ids", "writes"]) {
    const full = marks.filter(mark => mark.name === name && mark.n > CAPS[name]);
    if (full.length) gaps.push(`The daily limit (${name}) was reached on ${full.length} of the last ${DAY_ROWS_DAYS} days, most recently ${full.at(-1).day}, and later reports on such a day were refused.`);
  }
  const lastRun = marks.filter(mark => mark.name === "maintenance").at(-1)?.day;
  if (!lastRun || lastRun < utcDay(-1)) gaps.push(`The daily schedule last finished on ${lastRun ?? "no recorded day"}, so expired rows may still be counted or stored.`);
  return {
    generated_at: new Date().toISOString(), schema: SCHEMA, cohort, window_days: WINDOW_DAYS,
    installs: { observed, by_start: start, by_install: install },
    funnel, fail_stage, ttfu,
    mcp: { installs_with_ops: observed - mcp_ops["0"], ops_buckets: mcp_ops },
    route, surface,
    return: { mature_with_useful: back.mature, second_useful_day_within_14d: back.returned, not_yet_mature: back.recent },
    labels: Object.fromEntries(COHORTS.map(name => [name, inWindow.filter(row => row.cohort === name).length])),
    coverage_gaps: gaps,
    retention: {
      day_rows_days: DAY_ROWS_DAYS, weekly_aggregates_days: WEEKLY_DAYS,
      deletion_records_days: TOMBSTONE_DAYS, database_recovery_days: RECOVERY_DAYS,
    },
  };
}
