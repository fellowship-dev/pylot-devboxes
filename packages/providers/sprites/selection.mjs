import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { transaction } from "./database.mjs";

function requireCanaries(cfg, parentId, version, generation, policy) {
  const file = cfg.file + ".lifecycle.jsonl";
  const lines = existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  const slots = new Set(), boxes = new Set();
  for (const line of lines) {
    const row = JSON.parse(line);
    if (row.provider !== "sprites" || row.operation !== "up" || row.status !== "done" ||
        row.policy !== policy || row.generation !== generation || row.reused !== true ||
        row.buildId !== parentId + ":" + version || !row.boxId ||
        !/^[1-9][0-9]*$/.test(row.slot) || Number(row.slot) >= cfg.slots) continue;
    const slot = JSON.parse(readFileSync(cfg.file + ".slot-" + row.slot, "utf8"));
    if (slot.org !== cfg.org || slot.id !== row.boxId || slot.buildId !== row.buildId)
      throw new Error("Canary ownership changed");
    slots.add(row.slot);
    boxes.add(row.boxId);
  }
  if (slots.size < 2 || boxes.size < 2) throw new Error("Require two distinct successful unchanged forks");
}

// Read the pointer before starting each fork. Hold the writer lock only for
// local compare-and-swap, never across a Fly request or a readiness check.
export function selection(cfg, parentId, action, args, attempt) {
  const policy = createHash("sha256").update(readFileSync(cfg.file + ".policy")).digest("hex");
  return transaction(cfg.file + ".selection.sqlite", db => {
    db.exec("CREATE TABLE IF NOT EXISTS releases (generation INTEGER PRIMARY KEY, parent TEXT, policy TEXT, active TEXT, previous TEXT)");
    const head = db.prepare("SELECT * FROM releases ORDER BY generation DESC LIMIT 1").get();
    if (head && (head.parent !== parentId || head.policy !== policy)) throw new Error("Template identity changed");
    const { generation = 0, active = null, previous = null } = head ?? {};
    if (action === "up") {
      if (args[0] === "active") {
        if (!active) throw new Error("No promoted checkpoint");
        return active;
      }
      Object.assign(attempt, { generation, policy });
      return args[0];
    }
    if (action === "builds" && args.length === 0) return { generation, active, previous };
    const [version, flag, expected] = args;
    if (!["promote", "rollback"].includes(action) || args.length !== 3 ||
        !/^v[0-9]+$/.test(version) || flag !== "--generation" || expected !== String(generation) || active === version)
      throw new Error("Expected a different checkpoint vN and current --generation N");
    if (action === "rollback") {
      if (previous !== version) throw new Error("Only the previous checkpoint can be restored");
    } else {
      requireCanaries(cfg, parentId, version, generation, policy);
    }
    db.prepare("INSERT INTO releases VALUES (?, ?, ?, ?, ?)").run(generation + 1, parentId, policy, version, active);
    return { generation: generation + 1, active: version, previous: active };
  });
}
