// Starts `pylot mcp` the way a host does (stdio, 2025-11-25 initialize) and
// lists its tools, so pack-check and skill-check exercise the server's
// startup without AWS. Used as a module:
//
//   const { serverInfo, capabilities, tools } = await probeMcp(command, args, { env });
import { spawn } from "node:child_process";

export async function probeMcp(command, args, { env = process.env, cwd, timeoutMs = 20_000 } = {}) {
  const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const replies = new Map();
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === undefined) continue;
      replies.set(msg.id, msg);
      waiting.get(msg.id)?.(msg);
    }
  });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const reply = (id) =>
    replies.has(id)
      ? Promise.resolve(replies.get(id))
      : new Promise((resolve, reject) => {
          waiting.set(id, resolve);
          exited.then(({ code }) => reject(new Error(`pylot mcp exited (${code}) before replying to ${id}:\n${stderr}`)));
        });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pylot-probe", version: "0" } } });
    const init = await reply(1);
    if (init.error) throw new Error(`initialize failed: ${JSON.stringify(init.error)}`);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await reply(2);
    if (list.error) throw new Error(`tools/list failed: ${JSON.stringify(list.error)}`);
    child.stdin.end();
    const { code } = await exited;
    if (code !== 0) throw new Error(`pylot mcp exited ${code} after stdin closed:\n${stderr}`);
    return { protocolVersion: init.result.protocolVersion, serverInfo: init.result.serverInfo, capabilities: init.result.capabilities, tools: list.result.tools, stderr };
  } finally {
    clearTimeout(timer);
    child.kill();
  }
}
