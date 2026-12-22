import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function transaction(file, operation) {
  closeSync(openSync(file, "a", 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const result = operation(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
