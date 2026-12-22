import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validAccount } from "../cloudflare/usage.mjs";
import { recordPrompt, timeoutMs } from "./usage.mjs";

export function prompt(cfg, box, slot, args) {
  const { probes, model = "claude-opus-5-5" } = cfg;
  if (args.length !== 1 || !args[0].trim() || !validAccount(model)) throw new Error("Expected prompt SLOT 'text' and valid model");
  if (!probes || !Object.keys(probes).length || !Object.entries(probes).every(([name, argv]) =>
    /^[a-z][a-z0-9-]{0,29}$/.test(name) && Array.isArray(argv) && argv.length && argv.every(s => typeof s === "string")))
    throw new Error("Configure named read-only probes as argv arrays");
  const env = Object.fromEntries(["PATH", "HOME", "USER", "LANG", "TMPDIR"].filter(k => process.env[k])
    .map(k => [k, process.env[k]]));
  const server = {
    command: process.execPath,
    args: [fileURLToPath(new URL("./probe.mjs", import.meta.url)), slot, JSON.stringify(probes)],
    env: { PYLOT_SPRITES_CONFIG: cfg.file, FLY_CONFIG_DIR: resolve(process.env.FLY_CONFIG_DIR) },
  };
  const cwd = mkdtempSync(join(tmpdir(), "sprites-prompt-"));
  try {
    return recordPrompt(cfg, box, () => spawnSync("claude", [
      "-p", "--model", model, "--no-session-persistence", "--restricted",
      "--permission-mode", "dontAsk", "--strict-mcp-config", "--tools", "",
      "--mcp-config", JSON.stringify({ mcpServers: { trial: server } }),
      "--allowedTools", "mcp__trial__probe", "--output-format", "json",
    ], { cwd, env, input: "Use the read-only trial probe tool to inspect the remote workspace. " +
      "Available probe names: " + Object.keys(probes).join(", ") + ".\n" + args[0],
      timeout: timeoutMs, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }));
  } finally {
    try { rmdirSync(cwd); } catch { /* never recursively remove CLI-created files */ }
  }
}
