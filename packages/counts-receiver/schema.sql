-- Everything the receiver stores in D1. Apply it to an empty database:
--   wrangler d1 execute <database> --remote --file schema.sql
-- It never changes a table that exists, so running it over earlier tables leaves
-- them as they were. Rows of earlier tables are moved with migrate.sql.

-- One row per identifier and UTC day, with only the accepted body's values.
-- route: cloudflare 1, aws 2, local 4, unknown 0. surface: cli 1, mcp 2.
-- mcp_ops and ttfu hold the position of the value in its list in payload.mjs.
-- start, install and first_useful (the identifier's first useful day) are the
-- same on all rows of an identifier, so they last until its last row expires.
CREATE TABLE IF NOT EXISTS days (
  id TEXT NOT NULL,
  day TEXT NOT NULL,
  start TEXT NOT NULL,
  install TEXT NOT NULL,
  route INTEGER NOT NULL,
  surface INTEGER NOT NULL,
  create_attempted INTEGER NOT NULL,
  ready INTEGER NOT NULL,
  useful_command INTEGER NOT NULL,
  useful_turn INTEGER NOT NULL,
  artifact INTEGER NOT NULL,
  cleanup INTEGER NOT NULL,
  fail_stage TEXT NOT NULL,
  mcp_ops INTEGER NOT NULL,
  ttfu INTEGER NOT NULL,
  first_useful TEXT,
  PRIMARY KEY (id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS days_by_day ON days (day);

-- Deleted identifiers, refused until the epoch second in `until`. KV holds the
-- copy that a database restore cannot undo, with the same expiry.
CREATE TABLE IF NOT EXISTS deleted (
  id TEXT PRIMARY KEY,
  until INTEGER NOT NULL
) WITHOUT ROWID;

-- Identifiers the operator marked as our own (`internal`) or as test traffic
-- (`synthetic`). KV holds a copy for the same reason.
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  until INTEGER NOT NULL
) WITHOUT ROWID;

-- Global totals per UTC day, for the daily caps.
CREATE TABLE IF NOT EXISTS counters (
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, name)
) WITHOUT ROWID;
