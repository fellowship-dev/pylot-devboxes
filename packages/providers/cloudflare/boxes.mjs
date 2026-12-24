// How long the registry keeps a box after it stopped. A box that never
// recorded a stop counts from the end of its lease, so a live box stays.
const RETENTION_MS = 90 * 86400000;
const instant = now => new Date(now).toISOString();

// One row per box, in the SQLite-backed registry. Each method runs
// synchronously, so it is part of the caller's storage transaction. Every
// query binds at most four values.
export class BoxLedger {
  // An earlier Worker kept the boxes in one stored list, newest first. Its rows
  // move here once, and the list stays as it is for a rollback. Construct the
  // ledger in a transaction: a restart halfway then starts over.
  constructor(sql, earlierList) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS boxes (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE, expires TEXT, stopped TEXT, payload TEXT)`);
    sql.exec("CREATE INDEX IF NOT EXISTS boxes_end ON boxes(COALESCE(stopped,expires))");
    sql.exec("CREATE INDEX IF NOT EXISTS boxes_open ON boxes(seq) WHERE stopped IS NULL");
    sql.exec("CREATE TABLE IF NOT EXISTS boxes_moved (singleton INTEGER PRIMARY KEY)");
    if ([...sql.exec("SELECT 1 FROM boxes_moved")].length) return;
    for (const row of earlierList().toReversed()) this.save(row);
    sql.exec("INSERT INTO boxes_moved VALUES (1)");
  }

  rows(query, ...values) {
    return Array.from(this.sql.exec("SELECT payload FROM boxes " + query, ...values), row => JSON.parse(row.payload));
  }

  find(id) { return this.rows("WHERE id=?", id)[0]; }

  // Newest first: every kept box, or only those with no recorded stop.
  list({ open = false } = {}) { return this.rows((open ? "WHERE stopped IS NULL " : "") + "ORDER BY seq DESC"); }

  live(now) { return this.rows("WHERE COALESCE(stopped,expires)>? AND stopped IS NULL", instant(now)); }

  // A saved box keeps its place in the list.
  save(row) {
    this.sql.exec(`INSERT INTO boxes(id,expires,stopped,payload) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET expires=excluded.expires, stopped=excluded.stopped, payload=excluded.payload`,
    row.id, row.expiresAt, row.stoppedAt ?? null, JSON.stringify(row));
  }

  prune(now) { this.sql.exec("DELETE FROM boxes WHERE COALESCE(stopped,expires)<?", instant(now - RETENTION_MS)); }
}
