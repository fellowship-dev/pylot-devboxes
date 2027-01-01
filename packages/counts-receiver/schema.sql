-- Everything the receiver stores in D1. Apply with:
--   wrangler d1 execute <database> --remote --file schema.sql
-- Repeating it changes nothing.

-- One row per identifier and UTC day, with only the accepted body's values.
-- route: cloudflare 1, aws 2, local 4, unknown 0. surface: cli 1, mcp 2.
-- mcp_ops and ttfu hold the position of the value in its list in payload.mjs.
CREATE TABLE IF NOT EXISTS days (
  id TEXT NOT NULL,
  day TEXT NOT NULL,
  cli TEXT NOT NULL,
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
  PRIMARY KEY (id, day)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS days_by_day ON days (day);

-- Deleted identifiers, refused until the day in `until`. KV holds the copy
-- that a database restore cannot undo.
CREATE TABLE IF NOT EXISTS deleted (
  id TEXT PRIMARY KEY,
  until TEXT NOT NULL
) WITHOUT ROWID;

-- Identifiers the operator marked as our own (`internal`) or as test traffic
-- (`synthetic`). KV holds a copy for the same reason.
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  until TEXT NOT NULL
) WITHOUT ROWID;

-- Totals of a finished week. No identifiers.
CREATE TABLE IF NOT EXISTS weekly (
  week TEXT NOT NULL,
  cohort TEXT NOT NULL,
  metric TEXT NOT NULL,
  value TEXT NOT NULL,
  installs INTEGER NOT NULL,
  PRIMARY KEY (week, cohort, metric, value)
) WITHOUT ROWID;

-- Global totals per UTC day, for the daily caps.
CREATE TABLE IF NOT EXISTS counters (
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, name)
) WITHOUT ROWID;
