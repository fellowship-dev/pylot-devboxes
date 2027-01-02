// The gate an operator closes while the database is being restored. A restore
// brings deleted rows back, so nothing may be stored or counted until the
// deletions are in place again. It is a Durable Object because it must be
// outside D1, which the restore overwrites, and because every request must see
// it closed at once: KV can answer with an old value for a minute or more.
//
// A restore, or a migration of the tables, holds the gate. `changes` goes up
// with every change, and its value when a hold begins is that hold's generation.
// Only the operator who presents it can open the gate, and only once the work in
// the database is confirmed.
//
// For a restore the object also keeps the deletion records from before it, where
// neither the restore nor the loss of the operator's computer can reach them. A
// deletion that was under way when the gate closed can still be written after the
// first look, so the copy is complete only with a look that began after the wait.
// `copy_complete` says so, and is stored only once every record of that look is.
// Without a complete copy no restore may be sent and its gate never opens. `sent`
// is the last restore that was sent and is not yet confirmed: its generation and
// second. Both outlive a take-over, so whoever comes next knows what is there and
// what is left to account for.
//
// The copy is a table with a row for each record, and arrives in parts, because
// one stored value holds 2 MB and there can be more records than that.

/** A hold whose work was never confirmed can be taken over after this long. A restore takes about two minutes. */
const ABANDONED_SECONDS = 600;
/** Work that had begun when the gate closed is over after this long. A D1 query may take 30 seconds. */
const DRAIN_SECONDS = 60;
/**
 * The most records a copy may have. The daily limits let about 116,000 be in force
 * at once: 40 days of 1,000 deletions of identifiers without rows, and every one
 * of 1,000 new identifiers a day whose rows or deletion record could still exist.
 */
const MAX_COPIED = 250_000;
/** Records in one answer when the copy is read back. */
const PAGE = 10_000;

/**
 * The state after `change`, or undefined when the change is refused. `stored` says
 * whether the copy itself is there, and `complete` at which millisecond of this
 * object's clock the look for a complete one began.
 */
function move(now, { open, hold, release, generation, ready, copied, complete, sending }, stored) {
  const current = generation === now.changes;
  const changes = now.changes + 1;
  const ms = Date.now(), seconds = Math.floor(ms / 1000);
  const lasted = (until, least) => until - now.hold.since_ms >= least * 1000;
  if (hold) {
    const free = now.hold
      ? current && (now.hold.ready || lasted(ms, ABANDONED_SECONDS))
      : generation === undefined;
    const { copied: kept, copy_complete, sent } = now.hold ?? {};
    return free ? { open: false, changes, hold: { for: hold, ready: false, since: seconds, since_ms: ms, copied: kept, copy_complete, sent } } : undefined;
  }
  // Without a complete copy no restore was ever sent under this hold, and after this none can be.
  if (release) return now.hold?.for === "restore" && current && !now.hold.copy_complete ? { open: false, changes } : undefined;
  const held = changed => now.hold && current ? { ...now, hold: { ...now.hold, ...changed } } : undefined;
  if (complete !== undefined) {
    // A look after a restore cannot stand for the one before it.
    return now.hold && !now.hold.sent && lasted(complete, DRAIN_SECONDS) ? held({ copied, copy_complete: true }) : undefined;
  }
  if (copied !== undefined) return held({ copied });
  const safe = stored && now.hold?.copy_complete;
  // Only a migration in which nobody began to restore can do without a copy.
  const sure = safe || now.hold?.for === "migration" && now.hold.copied === undefined;
  if (sending) return safe ? held({ sent: { generation, at: seconds }, ready: false }) : undefined;
  if (ready) return sure ? held({ ready: true, sent: undefined }) : undefined;
  if (now.hold) return open && current && now.hold.ready && sure ? { open, changes } : undefined;
  return generation === undefined || current ? { open, changes } : undefined;
}

/** The one object that holds the gate. All it knows about any install is the copy of the deletion records. */
export class Gate {
  constructor(state) {
    this.storage = state.storage;
  }

  rows(query, ...values) {
    return this.storage.sql.exec(query, ...values).toArray();
  }

  /** Whether there is a copy. An empty one is a copy too. */
  stored() {
    return this.rows("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'copy'").length > 0;
  }

  table() {
    this.rows("CREATE TABLE IF NOT EXISTS copy (id TEXT PRIMARY KEY, until INTEGER NOT NULL) WITHOUT ROWID");
  }

  /** The second at which the first record of the copy ends, or Infinity. */
  earliest() {
    return this.stored() && this.rows("SELECT MIN(until) AS until FROM copy")[0].until || Infinity;
  }

  /**
   * Removes the expired records from the copy, and comes back when the next one
   * ends. So the alarm is never later than the first expiry that is still to come.
   */
  async clean() {
    if (this.stored()) this.rows("DELETE FROM copy WHERE until <= ?", Math.floor(Date.now() / 1000));
    const next = this.earliest();
    if (next < Infinity) await this.storage.setAlarm(next * 1000);
  }

  /** The object's own clock, so an expired record goes whether or not D1, KV and the daily schedule work. */
  alarm() {
    return this.clean();
  }

  async fetch(request) {
    const change = request.method === "PUT" ? await request.json() : undefined;
    const refused = () => new Response(null, { status: 409 });
    if (change?.expire) await this.clean();
    if (change?.records) {
      const now = Math.floor(Date.now() / 1000);
      change.records = change.records.filter(({ until }) => until > now);
      // A refused change leaves the alarm alone. An accepted one sets it before its records are there, so that none is ever without.
      if (!move(this.state(), { ...change, copied: 0 })) return refused();
      const first = change.records.reduce((least, { until }) => Math.min(least, until), this.earliest());
      if (first < Infinity) await this.storage.setAlarm(first * 1000);
    }
    // Nothing waits from here on, so no other request can come between reading and writing.
    const now = this.state(), seconds = Math.floor(Date.now() / 1000);
    if (!change || change.expire) return Response.json(now);
    if (change.look) {
      const began = Date.now();
      return move(now, { ...change, copied: 0, complete: change.complete ? began : undefined }) ? Response.json({ began }) : refused();
    }
    if (change.read) {
      if (now.hold?.copied === undefined || change.generation !== now.changes || !this.stored()) return refused();
      const page = this.rows("SELECT id, until FROM copy WHERE id > ? AND until > ? ORDER BY id LIMIT ?", change.after ?? "", seconds, PAGE);
      return Response.json({ records: Object.fromEntries(page.map(({ id, until }) => [id, until])), after: page.length === PAGE ? page.at(-1).id : null });
    }
    if (change.records) return move(now, { ...change, copied: 0 }) ? Response.json({ full: !this.keep(change.records) }) : refused();
    if (change.looked) change.copied = this.stored() ? this.rows("SELECT COUNT(*) AS n FROM copy WHERE until > ?", seconds)[0].n : 0;
    const next = move(now, change, this.stored());
    if (!next) return refused();
    // All of it or nothing: the state never speaks of a copy that is not there.
    this.storage.transactionSync(() => {
      if (change.looked) this.table();
      this.storage.kv.put("gate", next);
      if (!next.hold) this.rows("DROP TABLE IF EXISTS copy");
    });
    return Response.json(next);
  }

  state() {
    return this.storage.kv.get("gate") ?? { open: true, changes: 0 };
  }

  /** Adds one part of a look to the copy. False, with nothing added, when the copy would be larger than it may be. */
  keep(records) {
    const part = JSON.stringify(records);
    this.table();
    const [{ n }] = this.rows(`SELECT (SELECT COUNT(*) FROM copy)
      + (SELECT COUNT(*) FROM json_each(?) WHERE value->>'id' NOT IN (SELECT id FROM copy)) AS n`, part);
    if (n > MAX_COPIED) return false;
    // Only ever added to: a later look at the database may come after the restore.
    this.rows(`INSERT INTO copy (id, until) SELECT value->>'id', value->>'until' FROM json_each(?) WHERE true
      ON CONFLICT (id) DO UPDATE SET until = excluded.until WHERE excluded.until > until`, part);
    return true;
  }
}

/**
 * The gate's state, after making `change` when it is given. Undefined when the
 * gate refuses the change. Throws if the object does not answer.
 */
export async function gate(env, change) {
  const object = env.GATE.get(env.GATE.idFromName("gate"));
  const answer = await object.fetch("https://gate/", change && { method: "PUT", body: JSON.stringify(change) });
  if (answer.status === 409) return undefined;
  if (!answer.ok) throw new Error("The gate did not answer");
  return answer.json();
}

/**
 * Runs `work` only while the gate is open, and passes its answer on only if the
 * gate was not touched meanwhile. Otherwise the answer is 503, "not done".
 */
export async function whileOpen(env, work) {
  const before = await gate(env);
  if (!before.open) return 503;
  const answer = await work();
  return (await gate(env)).changes === before.changes ? answer : 503;
}
