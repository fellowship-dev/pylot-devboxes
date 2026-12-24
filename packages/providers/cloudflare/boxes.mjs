const DAY = 86400000;
// A stopped box stays listed this long after `stoppedAt`. A box that has not
// stopped is never dropped.
export const RETENTION_MS = 90 * DAY;

const time = value => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

// The registry rows, newest first. Each row is kept whole as JSON. The
// columns beside it are what the registry queries.
export class BoxTable {
  // Creates the table and copies the old "boxes" list once. The copy and the
  // marker commit together; the old value is only read, so older code still
  // finds it. Nothing is cached: a failed transaction leaves nothing behind.
  static open(storage) {
    const { sql } = storage;
    const done = () => sql.exec("SELECT 1 FROM sqlite_master WHERE name='box_meta'").toArray().length &&
      sql.exec("SELECT 1 FROM box_meta WHERE key='migrated'").toArray().length;
    if (!done()) {
      storage.transactionSync(() => {
        sql.exec(`CREATE TABLE IF NOT EXISTS boxes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, build_id TEXT,
          stopped TEXT, stopped_ms INTEGER, row TEXT NOT NULL)`);
        sql.exec("CREATE INDEX IF NOT EXISTS boxes_build ON boxes(build_id)");
        sql.exec("CREATE INDEX IF NOT EXISTS boxes_stopped ON boxes(stopped_ms)");
        sql.exec("CREATE INDEX IF NOT EXISTS boxes_active ON boxes(seq) WHERE stopped IS NULL");
        sql.exec("CREATE TABLE IF NOT EXISTS box_meta (key TEXT PRIMARY KEY, value TEXT)");
        if (sql.exec("SELECT 1 FROM box_meta WHERE key='migrated'").toArray().length) return;
        const old = storage.kv.get("boxes");
        const table = new BoxTable(sql);
        // The list is newest first, so the oldest row gets the lowest number.
        if (Array.isArray(old)) for (const row of [...old].reverse()) table.insert(row, true);
        sql.exec("INSERT INTO box_meta VALUES ('migrated', '1')");
      });
    }
    return new BoxTable(sql);
  }

  constructor(sql) { this.sql = sql; }

  #rows(query, ...args) { return this.sql.exec(query, ...args).toArray().map(item => JSON.parse(item.row)); }

  get(id) { return this.#rows("SELECT row FROM boxes WHERE id=?", id)[0]; }

  byIds(ids) {
    return ids.length ? this.#rows(`SELECT row FROM boxes WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY seq DESC`, ...ids) : [];
  }

  // Boxes without `stoppedAt`, or all of them.
  list({ active = false } = {}) {
    return this.#rows(`SELECT row FROM boxes ${active ? "WHERE stopped IS NULL " : ""}ORDER BY seq DESC`);
  }

  byBuilds(ids) {
    return ids.length ? this.#rows(`SELECT row FROM boxes WHERE build_id IN (${ids.map(() => "?").join(",")}) ORDER BY seq DESC`, ...ids) : [];
  }

  // The first writer of an ID wins, which keeps a copied list free of repeats.
  insert(row, ignore = false) {
    this.sql.exec(`INSERT ${ignore ? "OR IGNORE " : ""}INTO boxes(id, build_id, stopped, stopped_ms, row) VALUES (?,?,?,?,?)`,
      row.id, row.buildId ?? null, row.stoppedAt ?? null, row.stoppedAt ? time(row.stoppedAt) : null, JSON.stringify(row));
  }

  save(row) {
    this.sql.exec("UPDATE boxes SET build_id=?, stopped=?, stopped_ms=?, row=? WHERE id=?",
      row.buildId ?? null, row.stoppedAt ?? null, row.stoppedAt ? time(row.stoppedAt) : null, JSON.stringify(row), row.id);
  }

  prune(now) {
    this.sql.exec("DELETE FROM boxes WHERE stopped_ms IS NOT NULL AND stopped_ms < ?", now - RETENTION_MS);
  }
}
