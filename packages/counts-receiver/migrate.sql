-- Moves the rows of earlier tables into the ones schema.sql makes. The operator's
-- migration closes the gate, renames every table to before_<name>, applies
-- schema.sql and then this, all in one transaction. It removes the before_ tables
-- only after comparing them with the new ones.
--
-- The earlier tables had no first_useful, and `until` was the date on which a
-- record could go. A date becomes the end of its day, so nothing ends earlier
-- than it did. The migration then sets the exact second that KV has.

INSERT INTO days (id, day, start, install, route, surface, create_attempted, ready,
    useful_command, useful_turn, artifact, cleanup, fail_stage, mcp_ops, ttfu, first_useful)
  SELECT id, day, start, install, route, surface, create_attempted, ready,
    useful_command, useful_turn, artifact, cleanup, fail_stage, mcp_ops, ttfu,
    (SELECT MIN(day) FROM before_days u WHERE u.id = b.id AND (useful_command | useful_turn | artifact))
  FROM before_days b;

INSERT INTO deleted (id, until)
  SELECT id, CASE WHEN until GLOB '*-*' THEN unixepoch(until, '+1 day') ELSE CAST(until AS INTEGER) END
  FROM before_deleted;

INSERT INTO labels (id, label, until)
  SELECT id, label, CASE WHEN until GLOB '*-*' THEN unixepoch(until, '+1 day') ELSE CAST(until AS INTEGER) END
  FROM before_labels;

INSERT INTO counters (day, name, n) SELECT day, name, n FROM before_counters;
