// This function runs inside the owned fork. Only the request and its public
// receipt cross the Fly exec boundary. The login and transcript stay there.
function inside({ boxId, id, prompt }, child = false) {
  const fs = require("node:fs");
  const { join } = require("node:path");
  const { spawn, spawnSync } = require("node:child_process");
  const { createHash } = require("node:crypto");
  const { DatabaseSync } = require("node:sqlite");
  process.umask(0o077);
  const dir = join(require("node:os").homedir(), ".pylot-guest", boxId);
  const info = fs.lstatSync(dir);
  const workspace = fs.realpathSync(join(process.env.HOME, "workspace"));
  if (workspace !== join(process.env.HOME, "workspace") || fs.realpathSync(dir) !== dir)
    throw new Error("Expected a separate workspace and login directory");
  process.chdir(workspace);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw new Error("Expected private per-fork login directory");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CONFIG_DIR: dir };
  const db = new DatabaseSync(join(dir, "turns.db"));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY, digest TEXT, status TEXT, startedAt TEXT, finishedAt TEXT, session TEXT, result TEXT
    )`);
  const read = () => db.prepare("SELECT * FROM turns WHERE id=?").get(id);
  const finish = (session, result) => db.prepare(
    "UPDATE turns SET status=?,finishedAt=?,session=?,result=? WHERE id=? AND status='running'"
  ).run(session ? "done" : "failed", new Date().toISOString(), session, result, id);
  if (child) {
    const previous = db.prepare("SELECT session FROM turns WHERE status='done' ORDER BY rowid DESC LIMIT 1").get();
    const response = spawnSync("claude", [
      "-p", "--restricted", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
      "--permission-mode", "dontAsk", "--tools", "Read,Glob,Grep,Edit,Write",
      "--allowedTools", "Read,Glob,Grep,Edit,Write", "--output-format", "json",
      ...(previous ? ["--resume", previous.session] : []),
    ], { input: prompt, env, encoding: "utf8", timeout: 300000, maxBuffer: 4194304 });
    let message;
    try { message = JSON.parse(response.stdout); } catch { /* incomplete harness output */ }
    const ok = response.status === 0 && message?.type === "result" && message.subtype === "success" &&
      message.is_error === false && typeof message.result === "string" &&
      /^[a-f0-9-]{36}$/.test(message.session_id ?? "") && (!previous || previous.session === message.session_id);
    finish(ok ? message.session_id : null, ok ? message.result : null);
    return;
  }
  if (prompt !== undefined) {
    const digest = createHash("sha256").update(prompt).digest("hex");
    db.exec("BEGIN IMMEDIATE");
    const prior = read();
    if (prior) {
      if (prior.digest !== digest) throw new Error("Request ID already used with a different prompt");
      db.exec("COMMIT");
    } else {
      if (db.prepare("SELECT 1 FROM turns WHERE status='running'").get()) throw new Error("A guest turn is still pending");
      const auth = spawnSync("claude", ["auth", "status", "--json"], { env, encoding: "utf8", timeout: 10000 });
      let login;
      try { login = JSON.parse(auth.stdout); } catch { /* unavailable */ }
      if (auth.status !== 0 || login?.loggedIn !== true || login.authMethod !== "claude.ai")
        throw new Error("Dedicated guest Claude subscription login required");
      db.prepare("INSERT INTO turns(id,digest,status,startedAt) VALUES (?,?,'running',?)")
        .run(id, digest, new Date().toISOString());
      db.exec("COMMIT");
      // If the launcher dies after claiming the ID, reconcile the pending
      // record. Never assume that absence of a reply means no model call.
      const worker = spawn(process.execPath, ["--input-type=commonjs", "-e", "(" + inside.toString() + ")(JSON.parse(process.argv[1]),true)",
        JSON.stringify({ boxId, id, prompt })], { detached: true, stdio: "ignore", env });
      worker.once("error", () => finish(null, null));
      worker.unref();
    }
  }
  const turn = read();
  if (!turn) throw new Error("Unknown guest request");
  const { status, startedAt, finishedAt, session, result } = turn;
  console.log(JSON.stringify({ boxId, id, status, startedAt, finishedAt, session, result, usage: "unavailable" }));
}

export function guestPayload(box, action, args) {
  const [id, prompt] = args;
  const submit = action === "guest-submit";
  if (typeof box.id !== "string" || !/^[a-zA-Z0-9_-]{1,96}$/.test(box.id) || !id || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ||
      args.length !== (submit ? 2 : 1) || (submit && (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 8192)))
    throw new Error("Use guest-submit SLOT REQUEST 'text' or guest-turn SLOT REQUEST");
  return JSON.stringify({ boxId: box.id, id, prompt });
}

export function guestTurn(box, action, args, exec) {
  const payload = guestPayload(box, action, args);
  const [id] = args;
  const receipt = JSON.parse(exec(["node", "--input-type=commonjs", "-e", "(" + inside.toString() + ")(JSON.parse(process.argv[1]))", payload]));
  if (receipt.boxId !== box.id || receipt.id !== id || !["running", "done", "failed"].includes(receipt.status))
    throw new Error("Unconfirmed guest turn identity or status");
  return receipt;
}
