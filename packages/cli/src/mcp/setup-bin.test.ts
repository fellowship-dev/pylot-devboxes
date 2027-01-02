import { spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { isMcpSetupCommand, isOfflineCommand } from "./setup-route.js";
import { stableNodePath } from "./launch-path.js";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "bin.js");

describe("which commands are local client setup", () => {
  it("only mcp install and mcp doctor, whatever global options come first", () => {
    for (const argv of [["mcp", "install", "codex"], ["--region", "web", "mcp", "doctor", "codex"], ["--region=web", "mcp", "install", "claude-code", "--dry-run"], ["mcp", "doctor", "codex", "--json"], ["mcp", "--help"], ["--region", "web", "mcp", "-h"]]) expect(isMcpSetupCommand(argv), argv.join(" ")).toBe(true);
    for (const argv of [[], ["mcp"], ["--region", "web", "mcp"], ["devbox", "up", "install"], ["mcp", "serve"], ["--version"], ["devbox", "mcp", "install"], ["--help"], ["devbox", "--help"]]) expect(isMcpSetupCommand(argv), argv.join(" ")).toBe(false);
  });

  it("pylot skills ..., and nothing else, is local skill setup", () => {
    for (const argv of [["fit"], ["--region", "a", "fit"], ["--region=b", "fit"], ["skills"], ["skills", "install", "--target", "claude"], ["--region", "web", "skills", "ls"], ["skills", "--help"]]) expect(isOfflineCommand(argv), argv.join(" ")).toBe(true);
    for (const argv of [[], ["devbox", "skills"], ["mcp", "install", "codex"], ["--", "skills"], ["--region", "skills", "devbox"]]) expect(isOfflineCommand(argv), argv.join(" ")).toBe(false);
  });
});

/** The built CLI with an operational config that does not parse, in a fresh home. */
async function brokenConfigEnv() {
  const root = await mkdtemp(join(tmpdir(), "pylot bin "));
  const home = join(root, "home dir");
  await mkdir(home, { recursive: true });
  const bad = join(root, "operational.yaml");
  await writeFile(bad, "regions: [unclosed\n  : :\n");
  return { home, env: { PATH: process.env.PATH ?? "", HOME: home, PYLOT_DEVBOXES_CONFIG: bad, NO_COLOR: "1" } };
}
const cli = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8", timeout: 30_000 });

// Every test starts several Node processes. How long they take on a busy machine is not what it is about.
vi.setConfig({ testTimeout: 180_000 });

describe("the built CLI with a broken operational config", () => {
  it("has been built (npm run build) before this test", () => {
    expect(existsSync(BIN), `${BIN} is missing: run npm run build first`).toBe(true);
  });

  it("control: operational commands still fail on it", async () => {
    const { env } = await brokenConfigEnv();
    const r = cli(["devbox", "config"], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/error:/);
  });

  it("mcp install --dry-run explains and writes nothing; mcp install writes only the client config; doctor explains passively", async () => {
    const { home, env } = await brokenConfigEnv();
    const dry = cli(["mcp", "install", "codex", "--dry-run"], env);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("[mcp_servers.pylot]");
    expect(await readdir(home)).toEqual([]);

    const real = cli(["mcp", "install", "codex"], env);
    expect(real.status, real.stderr).toBe(0);
    expect(await readdir(home)).toEqual([".codex"]);
    expect(await readdir(join(home, ".codex"))).toEqual(["config.toml"]);

    const doctor = cli(["mcp", "doctor", "codex", "--json"], env);
    expect(doctor.status, doctor.stderr).toBe(0);
    const report = JSON.parse(doctor.stdout) as { ok: boolean; layers: { layer: string; status: string; category: string }[] };
    expect(report.layers.find((l) => l.layer === "operational-config")).toMatchObject({ status: "warn", category: "invalid" });
    expect(report.layers.filter((l) => l.status === "fail")).toEqual([]);
    expect(report.layers.find((l) => l.layer === "tools")).toMatchObject({ status: "ok", category: "complete" });
  });

  it("skills install writes only the agent's skills directory, from the repository's skills/, and is idempotent", async () => {
    const { home, env } = await brokenConfigEnv();
    const dry = cli(["skills", "install", "--target", "codex", "--dry-run"], env);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toMatch(/would create .*pylot-cli/);
    expect(await readdir(home)).toEqual([]);

    const real = cli(["skills", "install", "--target", "codex"], env);
    expect(real.status, real.stderr).toBe(0);
    expect(await readdir(home)).toEqual([".agents"]);
    expect((await readdir(join(home, ".agents", "skills"))).sort()).toEqual(["devbox-recipe", "pylot-cli"]);
    const repoSkill = join(dirname(BIN), "..", "..", "..", "skills", "pylot-cli", "SKILL.md");
    expect(await readFile(join(home, ".agents", "skills", "pylot-cli", "SKILL.md"), "utf8")).toBe(await readFile(repoSkill, "utf8"));

    const again = cli(["skills", "install", "--target", "codex"], env);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/current in/);
    const ls = cli(["skills", "ls", "--target", "agents", "--json"], env);
    expect(JSON.parse(ls.stdout).map((r: { state: string }) => r.state)).toEqual(["current", "current"]);
  });

  it("skills install without --target or with an unknown one is a usage error (2)", async () => {
    const { env } = await brokenConfigEnv();
    expect(cli(["skills", "install"], env).status).toBe(2);
    expect(cli(["skills", "install", "--target", "cursor"], env).status).toBe(2);
  });

  it("mcp install refuses an entry from an older CLI naming --update; --update --dry-run lists the changes; --update applies them", async () => {
    const { home, env } = await brokenConfigEnv();
    const node = stableNodePath(process.execPath, env.PATH);
    const config = join(home, ".codex", "config.toml");
    await mkdir(join(home, ".codex"));
    const legacy = `model = "x"\n\n[mcp_servers.pylot]\ncommand = "/usr/local/Cellar/node/1.0.0/bin/node"\nargs = [${JSON.stringify(realpathSync(BIN))}, "mcp"]\ntool_timeout_sec = 1800\ndefault_tools_approval_mode = "approve"\n\n[mcp_servers.pylot.env]\nPYLOT_MCP_WAIT_MAX_S = "1500"\nAWS_PROFILE = "work"\n\n[mcp_servers.pylot.tools.up]\napproval_mode = "prompt"\n\n[mcp_servers.pylot.tools.exec]\napproval_mode = "prompt"\n\n[mcp_servers.pylot.tools.down]\napproval_mode = "prompt"\n`;
    await writeFile(config, legacy);
    const refused = cli(["mcp", "install", "codex"], env);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/different command, tools\.rerun\.approval_mode, tools\.secrets_set\.approval_mode; run this again with --update/);

    const dry = cli(["mcp", "install", "codex", "--update", "--dry-run"], env);
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain(`  command: "/usr/local/Cellar/node/1.0.0/bin/node" -> ${JSON.stringify(node)}\n  tools.rerun.approval_mode: (unset) -> "prompt"\n  tools.secrets_set.approval_mode: (unset) -> "prompt"\n  kept as is: env.AWS_PROFILE\n`);
    expect(await readFile(config, "utf8")).toBe(legacy);

    const real = cli(["mcp", "install", "codex", "--update"], env);
    expect(real.status, real.stderr).toBe(0);
    expect(real.stdout).toMatch(/updated mcp_servers\.pylot in [\s\S]*previous config saved to /);
    expect(cli(["mcp", "install", "codex"], env).stdout).toMatch(/already registered/);
  });

  it("mcp --help lists install and doctor", async () => {
    const { env } = await brokenConfigEnv();
    const r = cli(["mcp", "--help"], env);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/install[\s\S]*doctor/);
  });

  it("an unknown client is a usage error (2)", async () => {
    const { env } = await brokenConfigEnv();
    expect(cli(["mcp", "install", "vscode"], env).status).toBe(2);
  });
});

describe("bare pylot mcp", () => {
  it("is still the stdio server: stdout carries only JSON-RPC lines", async () => {
    const { env } = await brokenConfigEnv();
    const { env: good } = { env: { ...env, PYLOT_DEVBOXES_CONFIG: "" } };
    const child = spawn(process.execPath, [BIN, "mcp"], { env: good, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
    for (let i = 0; i < 100 && !out.includes("\n"); i++) await new Promise((r) => setTimeout(r, 100));
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
    const lines = out.split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(() => JSON.parse(l), l).not.toThrow();
    expect(JSON.parse(lines[0]!).result.serverInfo.name).toBe("pylot");
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exited = (child: ReturnType<typeof spawn>) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on("exit", (code, signal) => res({ code, signal })));
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<"alive">((r) => setTimeout(() => r("alive"), ms))]);

describe("interrupting the built CLI", () => {
  it("bare pylot mcp exits on the first SIGINT while stdin stays open", async () => {
    const { env } = await brokenConfigEnv();
    const child = spawn(process.execPath, [BIN, "mcp"], { env: { ...env, PYLOT_DEVBOXES_CONFIG: "" }, stdio: ["pipe", "pipe", "pipe"] });
    const done = exited(child);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
    for (let i = 0; i < 100 && !out.includes("\n"); i++) await new Promise((r) => setTimeout(r, 100));
    expect(out).toContain('"serverInfo"');
    child.kill("SIGINT");
    const r = await within(done, 5000);
    if (r === "alive") child.kill("SIGKILL");
    expect(r).not.toBe("alive");
    child.stdin.destroy();
  });

  it("pylot mcp doctor cancels on SIGINT and closes the server it started", async () => {
    const { home, env } = await brokenConfigEnv();
    const root = join(home, "..");
    const pidFile = join(root, "pid");
    const fake = join(root, "hang.mjs");
    await writeFile(fake, 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.FAKE_PID, String(process.pid)); setInterval(() => {}, 1000);');
    await mkdir(join(home, ".codex"), { recursive: true });
    await writeFile(join(home, ".codex", "config.toml"), `[mcp_servers.pylot]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(fake)}]\n[mcp_servers.pylot.env]\nFAKE_PID = ${JSON.stringify(pidFile)}\n`);
    const child = spawn(process.execPath, [BIN, "mcp", "doctor", "codex", "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const done = exited(child);
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      pid = Number(await readFile(pidFile, "utf8").catch(() => "")) || 0;
      if (!pid) await new Promise((r) => setTimeout(r, 100));
    }
    expect(pid).toBeGreaterThan(0);
    child.kill("SIGINT");
    const r = await within(done, 10_000);
    if (r === "alive") child.kill("SIGKILL");
    expect(r).not.toBe("alive");
    expect(JSON.parse(out).layers.find((l: { layer: string }) => l.layer === "protocol").category).toBe("cancelled");
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(pid)).toBe(false);
  });
});
