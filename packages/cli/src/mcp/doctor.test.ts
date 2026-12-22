import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { beforeEach, describe, expect, it } from "vitest";
import { renderDoctor, runDoctor, type DoctorOptions, type DoctorReport } from "./doctor.js";
import { selectTools } from "./tools.js";
import { toolDefs } from "./tools.js";
import { stableNodePath } from "./launch-path.js";

/** This Node by a stable path: on a Homebrew Mac execPath is a versioned keg, which doctor rightly calls stale. */
const NODE = stableNodePath(process.execPath, process.env.PATH);

const SECRET = "sentinel-secret-7f3a";
const ALL_TOOLS = toolDefs().map((t) => t.name);
const READ_TOOLS = selectTools(toolDefs(), "read").map((t) => t.name);

/** A stdio MCP server speaking raw JSON-RPC lines, its behaviour chosen by FAKE_MODE; it plants SECRET everywhere it can. */
const FAKE_SERVER = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const mode = process.env.FAKE_MODE ?? "ok";
const secret = process.env.PYLOT_TOKEN ?? "";
const log = (x) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, x + "\n");
if (process.env.FAKE_PID) writeFileSync(process.env.FAKE_PID, String(process.pid));
process.stderr.write("startup noise " + secret + "\n");
if (mode === "exit-early") process.exit(3);
if (mode === "garbage") process.stdout.write("this is not json " + secret + "\n");
const tools = (process.env.FAKE_TOOLS ?? "").split(",").filter(Boolean).map((name) => ({ name, description: "d " + secret, inputSchema: { type: "object" } }));
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
const rl = createInterface({ input: process.stdin });
rl.on("close", () => { if (mode !== "hang" && mode !== "garbage") process.exit(0); });
setInterval(() => {}, 1000);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg.method + (msg.params?.name ? ":" + msg.params.name : ""));
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    if (mode === "hang" || mode === "garbage") return;
    if (mode === "init-error") return send({ id: msg.id, error: { code: -32603, message: "boom " + secret } });
    return send({ id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: mode === "other-server" ? "something-" + secret : "pylot", version: "2.5.0" } } });
  }
  if (msg.method === "tools/list") {
    if (mode === "list-error") return send({ id: msg.id, error: { code: -32603, message: "list failed " + secret } });
    if (mode === "no-tools") return send({ id: msg.id, result: { tools: [] } });
    return send({ id: msg.id, result: { tools } });
  }
  if (msg.method === "tools/call") {
    if (mode === "read-slow") return;
    if (mode === "read-exit1") return send({ id: msg.id, result: { content: [{ type: "text", text: "failed " + secret }], structuredContent: { status: "error", exit: 1, failure_reason: secret, devboxes: [] } } });
    if (mode === "read-malformed") return send({ id: msg.id, result: { content: [{ type: "text", text: secret }], structuredContent: { status: "done", exit: 0, devboxes: "x" + secret } } });
    if (mode === "read-noexit") return send({ id: msg.id, result: { content: [{ type: "text", text: secret }], structuredContent: { devboxes: [] } } });
    if (mode === "read-error") return send({ id: msg.id, error: { code: -32603, message: "ls failed " + secret } });
    if (mode === "read-refused") return send({ id: msg.id, result: { content: [{ type: "text", text: "denied " + secret }], structuredContent: { exit: 4, failure_reason: secret, devboxes: null }, isError: true } });
    return send({ id: msg.id, result: { content: [{ type: "text", text: "1 devbox(es) " + secret }], structuredContent: { status: "done", exit: 0, devboxes: [{ devbox_id: "x", label: secret }] } } });
  }
  send({ id: msg.id, error: { code: -32601, message: "no method" } });
});
`;

let root: string;
let home: string;
let fake: string;
let logFile: string;
let pidFile: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pylot doctor "));
  home = join(root, "home dir");
  await mkdir(join(home, ".codex"), { recursive: true });
  fake = join(root, "fake server.mjs");
  logFile = join(root, "calls.log");
  pidFile = join(root, "pid");
  await writeFile(fake, FAKE_SERVER);
  await writeFile(logFile, "");
});

interface Setup {
  mode?: string;
  tools?: string[];
  env?: Record<string, string>;
  extraToml?: string;
  command?: string;
  /** Leave out the per-tool approvals an older install did not write. */
  noApprovals?: boolean;
  /** secrets_set's approval_mode: the prompt default unless given; null leaves it unset. */
  secretsSet?: string | null;
}

/** A Codex registration that runs the fake server exactly as a client would. */
async function register(s: Setup = {}): Promise<void> {
  const env = { PYLOT_MCP_WAIT_MAX_S: "1500", PYLOT_TOKEN: SECRET, FAKE_MODE: s.mode ?? "ok", FAKE_LOG: logFile, FAKE_PID: pidFile, FAKE_TOOLS: (s.tools ?? ALL_TOOLS).join(","), ...s.env };
  const toml = `[mcp_servers.pylot]
command = ${JSON.stringify(s.command ?? NODE)}
args = [${JSON.stringify(fake)}]
tool_timeout_sec = 1800
default_tools_approval_mode = "approve"
${s.extraToml ?? ""}
[mcp_servers.pylot.env]
${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")}
${s.noApprovals ? "" : ["up", "exec", "rerun", "down"].map((t) => `[mcp_servers.pylot.tools.${t}]\napproval_mode = "prompt"\n`).join("")}${s.noApprovals || s.secretsSet === null ? "" : `[mcp_servers.pylot.tools.secrets_set]\napproval_mode = ${JSON.stringify(s.secretsSet ?? "prompt")}\n`}`;
  await writeFile(join(home, ".codex", "config.toml"), toml);
}

const opts = (over: Partial<DoctorOptions> = {}): DoctorOptions => ({ client: "codex", readCall: false, env: {}, home, timeouts: { startupMs: 3000, requestMs: 1500, readMs: 1500 }, ...over });
const calls = async () => (await readFile(logFile, "utf8")).split("\n").filter(Boolean);
const layer = (r: DoctorReport, name: string) => r.layers.find((l) => l.layer === name)!;
const summary = (r: DoctorReport) => Object.fromEntries(r.layers.map((l) => [l.layer, `${l.status}:${l.category}`]));

/** Nothing the child, the config or the protocol carried may reach the output. */
function expectClean(r: DoctorReport) {
  for (const text of [renderDoctor(r, false), renderDoctor(r, true), JSON.stringify(r)]) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("startup noise");
    expect(text).not.toContain("fake server.mjs");
  }
}

async function dead(pid: number): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await sleep(100);
  }
  return false;
}

describe("pylot mcp doctor: passive layers", () => {
  it("a healthy registration passes every layer and makes no tools/call", async () => {
    await register();
    const r = await runDoctor(opts());
    expect(r.ok).toBe(true);
    expect(summary(r)).toMatchObject({
      registration: "ok:registered",
      executable: "ok:found",
      startup: "ok:running",
      protocol: "ok:initialized",
      tools: "ok:complete",
      read: "skipped:not-requested",
    });
    expect(layer(r, "protocol").detail).toMatchObject({ server: "pylot" });
    expect(await calls()).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    expectClean(r);
  });

  it("warns about a registration older than this CLI (unset approvals) or in a versioned keg, and still runs it", async () => {
    await register({ noApprovals: true });
    const r = await runDoctor(opts());
    expect(r.ok).toBe(true);
    expect(layer(r, "registration")).toMatchObject({ status: "warn", category: "stale", detail: { unset: ["tools.up.approval_mode", "tools.exec.approval_mode", "tools.rerun.approval_mode", "tools.down.approval_mode", "tools.secrets_set.approval_mode"] } });
    expect(layer(r, "tools").status).toBe("ok");
    expect(renderDoctor(r, false)).toContain("pylot mcp install codex --update --dry-run");
    expectClean(r);

    // A deliberately different value is the operator's choice, not staleness.
    await register({ extraToml: "" });
    await writeFile(join(home, ".codex", "config.toml"), (await readFile(join(home, ".codex", "config.toml"), "utf8")).replace('[mcp_servers.pylot.tools.exec]\napproval_mode = "prompt"', '[mcp_servers.pylot.tools.exec]\napproval_mode = "approve"'));
    expect(layer(await runDoctor(opts()), "registration")).toMatchObject({ status: "ok", category: "registered", detail: { exec_approval: "approve" } });

    // secrets_set: an explicit choice, approve included, is healthy; only an unset one is the missing default.
    await register({ secretsSet: "approve" });
    expect(layer(await runDoctor(opts()), "registration")).toMatchObject({ status: "ok", category: "registered", detail: { secrets_set_approval: "approve" } });
    await register({ secretsSet: null });
    expect(layer(await runDoctor(opts()), "registration")).toMatchObject({ status: "warn", category: "stale", detail: { unset: ["tools.secrets_set.approval_mode"] } });

    // A Node path inside a Homebrew keg breaks on the next brew upgrade.
    const keg = join(root, "Cellar", "node", "25.8.1", "bin");
    await mkdir(keg, { recursive: true });
    await symlink(process.execPath, join(keg, "node"));
    await register({ command: join(keg, "node") });
    const stableBin = join(root, "stable bin");
    await mkdir(stableBin);
    await symlink(join(keg, "node"), join(stableBin, "node"));
    const v = await runDoctor(opts({ env: { PATH: stableBin } }));
    expect(layer(v, "registration")).toMatchObject({ status: "warn", category: "stale", detail: { versioned_path: true } });
    expect(renderDoctor(v, false)).toContain("--update --dry-run");
    expect(v.ok).toBe(true);
    // No stable path to that binary: --update could not clear it, so the hint says what to do instead.
    const none = await runDoctor(opts({ env: { PATH: "" } }));
    expect(layer(none, "registration")).toMatchObject({ status: "warn", category: "versioned-path" });
    expect(renderDoctor(none, false)).toContain("put a stable node on PATH");
  });

  it("reports a missing or unregistered config as a registration failure and starts nothing", async () => {
    expect(summary(await runDoctor(opts()))).toMatchObject({ registration: "fail:config-missing", executable: "skipped:no-registration", startup: "skipped:no-registration", protocol: "skipped:no-registration", tools: "skipped:no-registration" });
    await writeFile(join(home, ".codex", "config.toml"), `model = "${SECRET}"\n`);
    const r = await runDoctor(opts());
    expect(layer(r, "registration").category).toBe("not-registered");
    await writeFile(join(home, ".codex", "config.toml"), `token = "${SECRET}\n[x`);
    const bad = await runDoctor(opts());
    expect(layer(bad, "registration").category).toBe("config-invalid");
    expect(r.ok || bad.ok).toBe(false);
    expectClean(bad);
    expect(await calls()).toEqual([]);
  });

  it("a registration that is disabled is reported and not started", async () => {
    await register({ extraToml: "enabled = false" });
    const r = await runDoctor(opts());
    expect(summary(r)).toMatchObject({ registration: "fail:disabled", startup: "skipped:registration-disabled", tools: "skipped:registration-disabled" });
    expect(await calls()).toEqual([]);
  });

  it("an executable that is missing fails there, with startup skipped", async () => {
    await register({ command: join(root, "no such node") });
    const r = await runDoctor(opts());
    expect(summary(r)).toMatchObject({ executable: "fail:missing", startup: "skipped:executable-missing", protocol: "skipped:executable-missing", tools: "skipped:executable-missing" });
    expectClean(r);
  });

  it("a server that exits before initialize fails at startup, its stderr never shown", async () => {
    await register({ mode: "exit-early" });
    const r = await runDoctor(opts());
    expect(summary(r)).toMatchObject({ executable: "ok:found", startup: "fail:exited-early", protocol: "skipped:startup-failed", tools: "skipped:startup-failed" });
    expectClean(r);
  });

  it("a server that never answers initialize fails at the protocol layer with a timeout, and the child is closed", async () => {
    await register({ mode: "hang" });
    const r = await runDoctor(opts({ timeouts: { startupMs: 600, requestMs: 600, readMs: 600 } }));
    expect(summary(r)).toMatchObject({ startup: "ok:running", protocol: "fail:timeout", tools: "skipped:protocol-failed" });
    expect(await dead(Number(await readFile(pidFile, "utf8")))).toBe(true);
    expectClean(r);
  });

  it("garbage on stdout is a bad protocol, not a hang", async () => {
    await register({ mode: "garbage" });
    const r = await runDoctor(opts({ timeouts: { startupMs: 600, requestMs: 600, readMs: 600 } }));
    expect(layer(r, "protocol")).toMatchObject({ status: "fail", category: "invalid-messages" });
    expect(await dead(Number(await readFile(pidFile, "utf8")))).toBe(true);
    expectClean(r);
  });

  it("an initialize error carrying a secret is a rejected initialize, the message dropped", async () => {
    await register({ mode: "init-error" });
    const r = await runDoctor(opts());
    expect(layer(r, "protocol")).toMatchObject({ status: "fail", category: "initialize-rejected" });
    expectClean(r);
  });

  it("another program under the pylot name is flagged without echoing what it called itself", async () => {
    await register({ mode: "other-server" });
    const r = await runDoctor(opts());
    expect(layer(r, "protocol")).toMatchObject({ status: "fail", category: "unexpected-server" });
    expectClean(r);
  });

  it("no tools, missing tools and a failing tools/list are separate outcomes", async () => {
    await register({ mode: "no-tools" });
    expect(layer(await runDoctor(opts()), "tools")).toMatchObject({ status: "fail", category: "no-tools" });

    await register({ tools: ALL_TOOLS.filter((t) => t !== "wait" && t !== "exec") });
    const missing = await runDoctor(opts());
    expect(layer(missing, "tools")).toMatchObject({ status: "fail", category: "missing-tools", detail: { missing: ["exec", "wait"] } });

    await register({ mode: "list-error" });
    const failing = await runDoctor(opts());
    expect(layer(failing, "tools")).toMatchObject({ status: "fail", category: "list-failed" });
    expect(layer(failing, "protocol").status).toBe("ok");
    expectClean(failing);
  });

  it("unknown tool names are counted, never printed", async () => {
    await register({ tools: [...ALL_TOOLS, `evil-${SECRET}`] });
    const r = await runDoctor(opts());
    expect(layer(r, "tools")).toMatchObject({ status: "ok", detail: { unrecognized: 1 } });
    expectClean(r);
  });

  it("a read-only inventory (PYLOT_MCP_TOOLS=read) is expected and complete with only the read tools", async () => {
    await register({ env: { PYLOT_MCP_TOOLS: "read" }, tools: READ_TOOLS });
    const r = await runDoctor(opts());
    expect(layer(r, "tools")).toMatchObject({ status: "ok", category: "complete", detail: { inventory: "read-only" } });
    // The same list without the filter in the registration is missing the lifecycle tools.
    await register({ tools: READ_TOOLS });
    expect(layer(await runDoctor(opts()), "tools")).toMatchObject({ status: "fail", category: "missing-tools" });
  });

  it("Codex tool filters in the registration are reported, not mistaken for a broken server", async () => {
    await register({ extraToml: 'disabled_tools = ["down"]' });
    const r = await runDoctor(opts());
    expect(layer(r, "tools")).toMatchObject({ status: "warn", category: "client-filtered", detail: { hidden: ["down"] } });
    expect(r.ok).toBe(true);
  });

  it("reports a broken operational config as context and still explains the startup failure", async () => {
    await register({ mode: "exit-early" });
    const r = await runDoctor(opts({ operationalConfig: () => "invalid" }));
    expect(layer(r, "operational-config")).toMatchObject({ status: "warn", category: "invalid" });
    expect(layer(r, "startup").category).toBe("exited-early");
    expectClean(r);
  });

  it("a cancelled run closes the child", async () => {
    await register({ mode: "hang" });
    const cancel = new AbortController();
    const pending = runDoctor(opts({ signal: cancel.signal, timeouts: { startupMs: 20_000, requestMs: 20_000, readMs: 20_000 } }));
    for (let i = 0; i < 100 && !(await readFile(pidFile, "utf8").catch(() => "")); i++) await sleep(50);
    cancel.abort();
    const r = await pending;
    expect(r.ok).toBe(false);
    expect(layer(r, "protocol").category).toBe("cancelled");
    expect(await dead(Number(await readFile(pidFile, "utf8")))).toBe(true);
  });
});

describe("pylot mcp doctor --read-call", () => {
  it("calls ls exactly once and nothing else, reporting a count and no data", async () => {
    await register();
    const r = await runDoctor(opts({ readCall: true }));
    expect(summary(r)).toMatchObject({ tools: "ok:complete", read: "ok:listed" });
    expect(layer(r, "read").detail).toEqual({ tool: "ls", devboxes: 1 });
    expect((await calls()).filter((c) => c.startsWith("tools/call"))).toEqual(["tools/call:ls"]);
    expectClean(r);
  });

  it("a read failure leaves discovery passing, and a discovery failure leaves the read to its own result", async () => {
    await register({ mode: "read-error" });
    const a = await runDoctor(opts({ readCall: true }));
    expect(summary(a)).toMatchObject({ tools: "ok:complete", read: "fail:call-failed" });
    await register({ mode: "read-refused" });
    const refused = await runDoctor(opts({ readCall: true }));
    expect(layer(refused, "read")).toMatchObject({ status: "fail", category: "tool-error", detail: { exit: 4 } });
    expect(layer(refused, "tools").status).toBe("ok");
    await register({ mode: "list-error" });
    const b = await runDoctor(opts({ readCall: true }));
    expect(summary(b)).toMatchObject({ tools: "fail:list-failed", read: "ok:listed" });
    for (const r of [a, refused, b]) expectClean(r);
  });

  it("isError false is not success: a nonzero exit in structuredContent fails, and malformed results fail safely", async () => {
    await register({ mode: "read-exit1" });
    const failed = await runDoctor(opts({ readCall: true }));
    expect(layer(failed, "read")).toMatchObject({ status: "fail", category: "tool-error", detail: { exit: 1 } });
    expect(failed.ok).toBe(false);
    for (const mode of ["read-malformed", "read-noexit"]) {
      await register({ mode });
      const r = await runDoctor(opts({ readCall: true }));
      expect(layer(r, "read"), mode).toMatchObject({ status: "fail", category: "malformed-result" });
      expect(layer(r, "tools").status).toBe("ok");
      expectClean(r);
    }
    expectClean(failed);
  });

  it("a slow read times out on its own budget", async () => {
    await register({ mode: "read-slow" });
    const r = await runDoctor(opts({ readCall: true, timeouts: { startupMs: 3000, requestMs: 1500, readMs: 500 } }));
    expect(summary(r)).toMatchObject({ tools: "ok:complete", read: "fail:timeout" });
    expect(await dead(Number(await readFile(pidFile, "utf8")))).toBe(true);
  });

  it("makes no call when ls is not available to the client, or the server did not start", async () => {
    await register({ tools: ALL_TOOLS.filter((t) => t !== "ls") });
    const r = await runDoctor(opts({ readCall: true }));
    expect(layer(r, "read")).toMatchObject({ status: "skipped", category: "ls-unavailable" });
    await register({ extraToml: 'disabled_tools = ["ls"]' });
    expect(layer(await runDoctor(opts({ readCall: true })), "read")).toMatchObject({ status: "skipped", category: "ls-unavailable" });
    await register({ mode: "exit-early" });
    expect(layer(await runDoctor(opts({ readCall: true })), "read").status).toBe("skipped");
    expect((await calls()).filter((c) => c.startsWith("tools/call"))).toEqual([]);
  });
});

describe("pylot mcp doctor claude-code", () => {
  it("reads the user-scope entry of the Claude Code config and runs it the same way", async () => {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { pylot: { type: "stdio", command: NODE, args: [fake], env: { PYLOT_TOKEN: SECRET, FAKE_LOG: logFile, FAKE_TOOLS: ALL_TOOLS.join(",") } } } }),
    );
    const r = await runDoctor(opts({ client: "claude-code" }));
    expect(summary(r)).toMatchObject({ registration: "ok:registered", startup: "ok:running", protocol: "ok:initialized", tools: "ok:complete" });
    expectClean(r);
  });

  it("warns when projects carry their own local-scope pylot entry, by count only", async () => {
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({ projects: { [`/work/${SECRET}`]: { mcpServers: { pylot: { command: "x" } } }, "/other": { mcpServers: {} } }, mcpServers: { pylot: { type: "stdio", command: NODE, args: [fake], env: { PYLOT_TOKEN: SECRET, FAKE_LOG: logFile, FAKE_TOOLS: ALL_TOOLS.join(",") } } } }),
    );
    const r = await runDoctor(opts({ client: "claude-code" }));
    expect(layer(r, "shadowing")).toMatchObject({ status: "warn", category: "local-scope", detail: { projects: 1 } });
    expect(r.ok).toBe(true);
    expectClean(r);
  });

  it("an http entry under the pylot name is a registration problem", async () => {
    await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: { pylot: { type: "http", url: `https://example.test/${SECRET}` } } }));
    const r = await runDoctor(opts({ client: "claude-code" }));
    expect(layer(r, "registration")).toMatchObject({ status: "fail", category: "not-stdio" });
    expectClean(r);
  });
});
