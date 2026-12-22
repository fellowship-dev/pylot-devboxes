import { createHash } from "node:crypto";
import { transaction } from "./database.mjs";
import { guestPayload, guestTurn } from "./guest.mjs";

const instant = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

// Persist the complete intent before either submit. The guest ledger owns
// replay by request ID. The host keeps only content-free terminal receipts.
export function guestPair(cfg, name, args, inspect) {
  if (!name || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(name) || ![0, 5].includes(args.length))
    throw new Error("Use guest-pair NAME [MAX_CENTS SLOT PROMPT SLOT PROMPT]");
  const file = cfg.file + ".pairs.sqlite";
  const submit = args.length > 0;
  const [raw, left, taskA, right, taskB] = args;
  const tasks = [taskA, taskB];
  let intent;
  let targets;
  if (submit) {
    const maxCents = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(maxCents) ||
        2 * cfg.cents > maxCents || maxCents > cfg.budgetCents)
      throw new Error("Combined fork limits must fit the pair ceiling and trial budget");
    if (left === right) throw new Error("Choose two distinct forks");
    const slots = [left, right];
    targets = slots.map(inspect);
    if (targets[0].box.id === targets[1].box.id) throw new Error("Choose two distinct forks");
    const workers = targets.map(({ box }, i) => {
      const payload = guestPayload(box, "guest-submit", [name, tasks[i]]);
      const digest = createHash("sha256").update(payload).digest("hex");
      const id = "pair-" + digest.slice(0, 32);
      return { slot: slots[i], boxId: box.id, id, digest };
    });
    intent = JSON.stringify({ org: cfg.org, maxCents, combinedLimitCents: 2 * cfg.cents, workers });
  }
  const saved = transaction(file, db => {
    db.exec("CREATE TABLE IF NOT EXISTS pairs (name TEXT PRIMARY KEY, intent TEXT, first TEXT, second TEXT)");
    const claimed = submit && db.prepare("INSERT OR IGNORE INTO pairs(name,intent) VALUES(?,?)").run(name, intent).changes === 1;
    const existing = db.prepare("SELECT * FROM pairs WHERE name=?").get(name);
    return existing && { ...existing, claimed };
  });
  if (!saved) throw new Error("Unknown guest pair");
  const pair = JSON.parse(saved.intent);
  if (pair.org !== cfg.org || (submit && saved.intent !== intent))
    throw new Error("Pair name already bound to different workers, budget or tasks");
  const workers = pair.workers.map(({ slot, boxId, id }, i) => {
    const column = i === 0 ? "first" : "second";
    if (saved[column]) return JSON.parse(saved[column]);
    const ref = { slot, boxId, id };
    try {
      const { box, exec } = targets?.[i] ?? inspect(slot);
      if (box.id !== boxId) throw new Error("Fork changed");
      // A replay is always a read. A guest may have lost its local ledger.
      const { status, startedAt, finishedAt } = saved.claimed
        ? guestTurn(box, "guest-submit", [id, tasks[i]], exec)
        : guestTurn(box, "guest-turn", [id], exec);
      if (!instant(startedAt) || (status === "running" ? finishedAt !== null :
          !instant(finishedAt) || finishedAt < startedAt)) throw new Error("Invalid guest timestamps");
      const row = { ...ref, status, startedAt, finishedAt };
      if (status !== "running") transaction(file, db => {
        db.prepare("UPDATE pairs SET " + column + "=? WHERE name=? AND " + column + " IS NULL")
          .run(JSON.stringify(row), name);
      });
      return row;
    } catch {
      // The other worker may be healthy even after an ambiguous reply.
      return { ...ref, status: "unconfirmed" };
    }
  });
  return { name, maxCents: pair.maxCents, combinedLimitCents: pair.combinedLimitCents,
    actualCents: null, guestUsage: "unavailable", workers };
}
