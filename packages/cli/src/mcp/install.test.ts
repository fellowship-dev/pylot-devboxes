import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { beforeEach, describe, expect, it } from "vitest";
import { installClient, McpSetupError, type InstallOptions } from "./install.js";

const SECRET = "sentinel-secret-7f3a";
const FIXED = new Date("2026-01-02T03:04:05Z");

let root: string;
let home: string;
let nodePath: string;
let entry: string;

/** Every file under dir with its bytes and mode, to prove a run changed nothing. */
async function tree(dir: string, base = dir): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    const p = join(dir, name);
    const s = await lstat(p);
    const rel = p.slice(base.length);
    if (s.isDirectory()) {
      out[`${rel}/`] = (s.mode & 0o777).toString(8);
      Object.assign(out, await tree(p, base));
    } else if (s.isSymbolicLink()) out[rel] = `-> ${await readlink(p)}`;
    else out[rel] = `${(s.mode & 0o777).toString(8)} ${s.mtimeMs} ${await readFile(p, "utf8")}`;
  }
  return out;
}

beforeEach(async () => {
  // A directory name with a space: registration must survive it.
  root = await mkdtemp(join(tmpdir(), "pylot install "));
  home = join(root, "home dir");
  await mkdir(home, { recursive: true });
  nodePath = join(root, "bin dir", "node");
  entry = join(root, "lib dir", "dist", "bin.js");
  await mkdir(join(root, "bin dir"), { recursive: true });
  await mkdir(join(root, "lib dir", "dist"), { recursive: true });
  await writeFile(nodePath, "#!/bin/sh\n", { mode: 0o755 });
  await writeFile(entry, "// cli\n");
});

const opts = (over: Partial<InstallOptions> = {}): InstallOptions => ({ client: "codex", dryRun: false, env: {}, home, nodePath, entry, now: () => FIXED, ...over });
const codexPath = () => join(home, ".codex", "config.toml");
const claudePath = () => join(home, ".claude.json");

describe("pylot mcp install codex", () => {
  it("writes the registration into a fresh home: absolute node and entry, long timeout, wait cap, approvals, no region", async () => {
    const r = await installClient(opts());
    expect(r).toMatchObject({ outcome: "installed", path: codexPath() });
    expect(r.backup).toBeUndefined();
    const doc = parseToml(await readFile(codexPath(), "utf8")) as Record<string, any>;
    expect(doc.mcp_servers.pylot).toEqual({
      command: nodePath,
      args: [entry, "mcp"],
      tool_timeout_sec: 1800,
      default_tools_approval_mode: "approve",
      env: { PYLOT_MCP_WAIT_MAX_S: "1500" },
      tools: { up: { approval_mode: "prompt" }, exec: { approval_mode: "prompt" }, rerun: { approval_mode: "prompt" }, down: { approval_mode: "prompt" }, secrets_set: { approval_mode: "prompt" } },
    });
    expect(JSON.stringify(doc)).not.toContain("--region");
    expect((await stat(codexPath())).mode & 0o777).toBe(0o600);
  });

  it("an explicit --region goes before the mcp subcommand; a malformed one is refused before any write", async () => {
    await installClient(opts({ region: "web-west" }));
    const doc = parseToml(await readFile(codexPath(), "utf8")) as Record<string, any>;
    expect(doc.mcp_servers.pylot.args).toEqual([entry, "--region", "web-west", "mcp"]);
    for (const bad of ["--x", "a b", "", "a\nb", "$(x)"]) {
      await rm(join(home, ".codex"), { recursive: true, force: true });
      await expect(installClient(opts({ region: bad }))).rejects.toThrow(McpSetupError);
      await expect(stat(join(home, ".codex"))).rejects.toThrow();
    }
  });

  it("honours CODEX_HOME and leaves the default location alone", async () => {
    const custom = join(root, "codex home");
    const r = await installClient(opts({ env: { CODEX_HOME: custom } }));
    expect(r.path).toBe(join(custom, "config.toml"));
    await expect(stat(join(home, ".codex"))).rejects.toThrow();
  });

  it("dry run changes nothing on disk: no files, no directories, no backup (fresh and existing)", async () => {
    const before = await tree(root);
    const fresh = await installClient(opts({ dryRun: true }));
    expect(fresh).toMatchObject({ outcome: "dry-run", action: "create" });
    expect(fresh.preview).toContain("[mcp_servers.pylot]");
    expect(await tree(root)).toEqual(before);

    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), '# mine\nmodel = "x"\n', { mode: 0o640 });
    const existing = await tree(root);
    const r = await installClient(opts({ dryRun: true }));
    expect(r).toMatchObject({ outcome: "dry-run", action: "append" });
    expect(await tree(root)).toEqual(existing);
  });

  it("appends only the absent table, keeping comments and unrelated text, after a backup of the exact bytes", async () => {
    await mkdir(join(home, ".codex"));
    const original = '# my settings\nmodel = "x"   # keep\n\n[mcp_servers.other]\ncommand = "other"\n# trailing note';
    await writeFile(codexPath(), original, { mode: 0o640 });
    await writeFile(join(home, ".codex", "auth.json"), `{"token":"${SECRET}"}`);
    const authBefore = await tree(join(home, ".codex"));
    const r = await installClient(opts());
    expect(r.outcome).toBe("installed");
    const text = await readFile(codexPath(), "utf8");
    expect(text.startsWith(original + "\n")).toBe(true);
    const doc = parseToml(text) as Record<string, any>;
    expect(doc.model).toBe("x");
    expect(doc.mcp_servers.other).toEqual({ command: "other" });
    expect(doc.mcp_servers.pylot.command).toBe(nodePath);
    // Source mode preserved, backup restrictive and byte-identical.
    expect((await stat(codexPath())).mode & 0o777).toBe(0o640);
    // The installer resolves the config directory's real path (a temp dir may sit behind a symlink, e.g. /var -> /private/var).
    expect(r.backup).toBe(join(await realpath(join(home, ".codex")), "config.toml.pylot-backup-20260102T030405Z"));
    expect(await readFile(r.backup!, "utf8")).toBe(original);
    expect((await stat(r.backup!)).mode & 0o777).toBe(0o600);
    // Nothing else in the directory changed, and no temp file is left.
    const after = await tree(join(home, ".codex"));
    expect(Object.keys(after).sort()).toEqual(["/auth.json", "/config.toml", "/config.toml.pylot-backup-20260102T030405Z"]);
    expect(after["/auth.json"]).toBe(authBefore["/auth.json"]);
  });

  it("never overwrites an existing backup name", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), "model = 'x'\n");
    const taken = join(home, ".codex", "config.toml.pylot-backup-20260102T030405Z");
    await writeFile(taken, "someone else's backup");
    const r = await installClient(opts());
    expect(r.backup).not.toBe(taken);
    expect(await readFile(taken, "utf8")).toBe("someone else's backup");
    expect(await readFile(r.backup!, "utf8")).toBe("model = 'x'\n");
    expect((await stat(r.backup!)).mode & 0o777).toBe(0o600);
  });

  it("is a no-op when the registration is already there, even written by hand in another layout", async () => {
    await installClient(opts());
    const first = await tree(root);
    const again = await installClient(opts());
    expect(again).toMatchObject({ outcome: "already-registered", action: "noop" });
    expect(await tree(root)).toEqual(first);

    const handWritten = `[mcp_servers.pylot]
command = ${JSON.stringify(nodePath)}
args = [${JSON.stringify(entry)}, "mcp"]
tool_timeout_sec = 1800
default_tools_approval_mode = "approve"
startup_timeout_sec = 30
env = { PYLOT_MCP_WAIT_MAX_S = "1500" }
tools.up.approval_mode = "prompt"
tools.exec.approval_mode = "prompt"
tools.rerun.approval_mode = "prompt"
tools.down.approval_mode = "prompt"
tools.secrets_set.approval_mode = "prompt"
`;
    await writeFile(codexPath(), handWritten);
    const before = await tree(root);
    expect((await installClient(opts())).outcome).toBe("already-registered");
    expect(await tree(root)).toEqual(before);
  });

  it("refuses a conflicting pylot entry without printing it, and changes nothing", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), `[mcp_servers.pylot]\ncommand = "/elsewhere/${SECRET}"\nargs = ["mcp"]\n[mcp_servers.pylot.env]\nPYLOT_TOKEN = "${SECRET}"\n`);
    const before = await tree(root);
    const err = await installClient(opts()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect((err as Error).message).not.toContain(SECRET);
    expect((err as Error).message).not.toContain("/elsewhere");
    expect((err as Error).message).toMatch(/command/);
    expect(await tree(root)).toEqual(before);
    // Dry run refuses the same way.
    await expect(installClient(opts({ dryRun: true }))).rejects.toThrow(McpSetupError);
  });

  it("refuses a disabled registration and one with a different timeout", async () => {
    await mkdir(join(home, ".codex"));
    for (const extra of ["enabled = false", "tool_timeout_sec = 60"]) {
      const mine = `[mcp_servers.pylot]\ncommand = ${JSON.stringify(nodePath)}\nargs = [${JSON.stringify(entry)}, "mcp"]\ntool_timeout_sec = 1800\ndefault_tools_approval_mode = "approve"\nenv = { PYLOT_MCP_WAIT_MAX_S = "1500" }\ntools.up.approval_mode = "prompt"\ntools.exec.approval_mode = "prompt"\ntools.rerun.approval_mode = "prompt"\ntools.down.approval_mode = "prompt"\ntools.secrets_set.approval_mode = "prompt"\n`;
      await writeFile(codexPath(), extra.startsWith("tool_timeout") ? mine.replace("tool_timeout_sec = 1800", extra) : `${mine}${extra}\n`);
      const before = await tree(root);
      await expect(installClient(opts())).rejects.toThrow(McpSetupError);
      expect(await tree(root)).toEqual(before);
    }
  });

  it("refuses invalid TOML without echoing it, and a document that cannot take a table", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), `token = "${SECRET}\n[broken\n`);
    let before = await tree(root);
    const err = await installClient(opts()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect((err as Error).message).not.toContain(SECRET);
    expect(await tree(root)).toEqual(before);

    // An inline mcp_servers table: appending [mcp_servers.pylot] would corrupt the file.
    await writeFile(codexPath(), `mcp_servers = { other = { command = "${SECRET}" } }\n`);
    before = await tree(root);
    const inline = await installClient(opts()).catch((e: Error) => e);
    expect(inline).toBeInstanceOf(McpSetupError);
    expect((inline as Error).message).not.toContain(SECRET);
    expect(await tree(root)).toEqual(before);
  });

  it("refuses when the file changes between planning and replacing, leaving the new content and no leftovers", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), "model = 'x'\n");
    const err = await installClient(opts({ hooks: { beforeReplace: () => writeFile(codexPath(), "model = 'edited meanwhile'\n") } })).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect(await readFile(codexPath(), "utf8")).toBe("model = 'edited meanwhile'\n");
    expect(await readdir(join(home, ".codex"))).toEqual(["config.toml"]);
  });

  it("refuses when the file appears between planning and creating", async () => {
    const err = await installClient(opts({ hooks: { beforeReplace: async () => { await mkdir(join(home, ".codex"), { recursive: true }); await writeFile(codexPath(), "model = 'late'\n"); } } })).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect(await readFile(codexPath(), "utf8")).toBe("model = 'late'\n");
    expect(await readdir(join(home, ".codex"))).toEqual(["config.toml"]);
  });

  it("updates the real file behind a symlink and keeps the link", async () => {
    await mkdir(join(home, ".codex"));
    const real = join(root, "dotfiles.toml");
    await writeFile(real, "model = 'x'\n");
    await symlink(real, codexPath());
    await installClient(opts());
    expect((await lstat(codexPath())).isSymbolicLink()).toBe(true);
    expect(await readFile(real, "utf8")).toContain("[mcp_servers.pylot]");
  });

  it("fails safely, before writing, when node or the CLI entry is missing or not absolute", async () => {
    const before = await tree(root);
    await expect(installClient(opts({ nodePath: join(root, "nope", "node") }))).rejects.toThrow(McpSetupError);
    await expect(installClient(opts({ entry: join(root, "nope.js") }))).rejects.toThrow(McpSetupError);
    await expect(installClient(opts({ nodePath: "node" }))).rejects.toThrow(McpSetupError);
    await expect(installClient(opts({ entry: "dist/bin.js" }))).rejects.toThrow(McpSetupError);
    await chmod(nodePath, 0o644);
    await expect(installClient(opts())).rejects.toThrow(McpSetupError);
    await chmod(nodePath, 0o755);
    expect(Object.keys(await tree(root))).toEqual(Object.keys(before));
  });
});

/** What pylot-cli before 2.6.0 wrote: no rerun prompt. */
const legacyCodex = (node: string, ent: string, extra = "") => `# Added by \`pylot mcp install codex\`
[mcp_servers.pylot]
command = ${JSON.stringify(node)}
args = [${JSON.stringify(ent)}, "mcp"]
tool_timeout_sec = 1800
default_tools_approval_mode = "approve"
${extra}
[mcp_servers.pylot.env]
PYLOT_MCP_WAIT_MAX_S = "1500"

[mcp_servers.pylot.tools.up]
approval_mode = "prompt"

[mcp_servers.pylot.tools.exec]
approval_mode = "prompt"

[mcp_servers.pylot.tools.down]
approval_mode = "prompt"
`;

describe("pylot mcp install codex --update", () => {
  const before = '# my settings\nmodel = "x"   # keep\n\n[mcp_servers.other]\ncommand = "other"\n\n';
  const after = '\n# about the next table\n[profiles.fast]\nmodel = "y" # inline note\n';

  it("without --update, refuses an entry from an older CLI and names the flag", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), before + legacyCodex("/old/node", entry) + after);
    const snap = await tree(root);
    const err = await installClient(opts()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect((err as Error).message).toMatch(/different command, tools\.rerun\.approval_mode/);
    expect((err as Error).message).toContain("--update");
    expect((err as Error).message).not.toContain("/old/node");
    expect(await tree(root)).toEqual(snap);
  });

  it("dry run lists the managed field changes and what is kept, and writes nothing", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), before + legacyCodex("/old/node", entry, `startup_timeout_sec = 30\nenabled_tools = ["ls", "up"]`).replace('PYLOT_MCP_WAIT_MAX_S = "1500"', `PYLOT_MCP_WAIT_MAX_S = "1500"\nPYLOT_TOKEN = "${SECRET}"`) + after);
    const snap = await tree(root);
    const r = await installClient(opts({ dryRun: true, update: true }));
    expect(r).toMatchObject({ outcome: "dry-run", action: "update" });
    expect(r.changes).toEqual([
      { field: "command", from: JSON.stringify("/old/node"), to: JSON.stringify(nodePath) },
      { field: "tools.rerun.approval_mode", from: "(unset)", to: '"prompt"' },
      { field: "tools.secrets_set.approval_mode", from: "(unset)", to: '"prompt"' },
    ]);
    expect(r.kept).toEqual(["startup_timeout_sec", "enabled_tools", "env.PYLOT_TOKEN"]);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(await tree(root)).toEqual(snap);
  });

  it("replaces only the entry: unrelated lines and comments stay byte for byte, unmanaged values are kept, with a backup", async () => {
    await mkdir(join(home, ".codex"));
    const original = before + legacyCodex("/old/node", entry, 'startup_timeout_sec = 30\ndisabled_tools = ["down"]').replace('PYLOT_MCP_WAIT_MAX_S = "1500"', `PYLOT_MCP_WAIT_MAX_S = "60"\nPYLOT_TOKEN = "${SECRET}"`) + "\n[mcp_servers.pylot.tools.ls]\napproval_mode = \"approve\"\n\n[mcp_servers.pylot.tools.secrets_set]\napproval_mode = \"approve\"\n" + after;
    await writeFile(codexPath(), original, { mode: 0o640 });
    const r = await installClient(opts({ update: true }));
    expect(r).toMatchObject({ outcome: "installed", action: "update" });
    expect(r.changes!.map((c) => c.field)).toEqual(["command", "env.PYLOT_MCP_WAIT_MAX_S", "tools.rerun.approval_mode"]);
    expect(await readFile(r.backup!, "utf8")).toBe(original);
    expect((await stat(r.backup!)).mode & 0o777).toBe(0o600);
    expect((await stat(codexPath())).mode & 0o777).toBe(0o640);
    const text = await readFile(codexPath(), "utf8");
    expect(text.startsWith(before)).toBe(true);
    expect(text.endsWith(after)).toBe(true);
    expect(text).not.toContain("Added by");
    const doc = parseToml(text) as Record<string, any>;
    expect(doc.model).toBe("x");
    expect(doc.mcp_servers.other).toEqual({ command: "other" });
    expect(doc.profiles).toEqual({ fast: { model: "y" } });
    expect(doc.mcp_servers.pylot).toEqual({
      command: nodePath,
      args: [entry, "mcp"],
      tool_timeout_sec: 1800,
      default_tools_approval_mode: "approve",
      startup_timeout_sec: 30,
      disabled_tools: ["down"],
      env: { PYLOT_MCP_WAIT_MAX_S: "1500", PYLOT_TOKEN: SECRET },
      tools: { up: { approval_mode: "prompt" }, exec: { approval_mode: "prompt" }, rerun: { approval_mode: "prompt" }, down: { approval_mode: "prompt" }, ls: { approval_mode: "approve" }, secrets_set: { approval_mode: "approve" } },
    });
    // Now current: plain install and another update are no-ops.
    const done = await tree(root);
    expect((await installClient(opts())).outcome).toBe("already-registered");
    expect((await installClient(opts({ update: true }))).outcome).toBe("already-registered");
    expect(await tree(root)).toEqual(done);
  });

  it("secrets_set: an explicit choice is the operator's (install is a no-op, --update keeps it); only an absent one gets the prompt default", async () => {
    for (const choice of ["approve", "prompt", "auto"]) {
      await rm(join(home, ".codex"), { recursive: true, force: true });
      expect((await installClient(opts())).outcome).toBe("installed");
      const text = (await readFile(codexPath(), "utf8")).replace(`[mcp_servers.pylot.tools.secrets_set]\napproval_mode = "prompt"`, `[mcp_servers.pylot.tools.secrets_set]\napproval_mode = "${choice}"\nnote = "mine"`);
      await writeFile(codexPath(), text);
      const snap = await tree(root);
      expect((await installClient(opts())).outcome, choice).toBe("already-registered");
      expect((await installClient(opts({ update: true }))).outcome, choice).toBe("already-registered");
      expect(await tree(root), choice).toEqual(snap);
    }
    // A secrets_set table without approval_mode (other settings only) gets the default and keeps the rest.
    await rm(join(home, ".codex"), { recursive: true, force: true });
    await installClient(opts());
    await writeFile(codexPath(), (await readFile(codexPath(), "utf8")).replace(`[mcp_servers.pylot.tools.secrets_set]\napproval_mode = "prompt"`, `[mcp_servers.pylot.tools.secrets_set]\nnote = "mine"`));
    const r = await installClient(opts({ update: true }));
    expect(r.changes).toEqual([{ field: "tools.secrets_set.approval_mode", from: "(unset)", to: '"prompt"' }]);
    expect((parseToml(await readFile(codexPath(), "utf8")) as Record<string, any>).mcp_servers.pylot.tools.secrets_set).toEqual({ approval_mode: "prompt", note: "mine" });
  });

  it("keeps a --region already in the entry unless --region is passed again", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), legacyCodex("/old/node", entry).replace(`args = [${JSON.stringify(entry)}, "mcp"]`, `args = [${JSON.stringify(entry)}, "--region", "web-west", "mcp"]`));
    const kept = await installClient(opts({ update: true, dryRun: true }));
    expect(kept.launch.args).toEqual([entry, "--region", "web-west", "mcp"]);
    expect(kept.changes!.map((c) => c.field)).toEqual(["command", "tools.rerun.approval_mode", "tools.secrets_set.approval_mode"]);
    const moved = await installClient(opts({ update: true, region: "web-east" }));
    expect(moved.changes!.find((c) => c.field === "args")).toBeDefined();
    expect((parseToml(await readFile(codexPath(), "utf8")) as Record<string, any>).mcp_servers.pylot.args).toEqual([entry, "--region", "web-east", "mcp"]);
  });

  it("re-enables a disabled entry and fixes a hand-written layout with dotted keys inside its table", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), `model = "x"\n\n[mcp_servers.pylot]\ncommand = "/old/node"\nargs = ["/old/bin.js", "mcp"]\nenabled = false\nenv = { A = "b" }\ntools.up.approval_mode = "approve"\n`);
    const r = await installClient(opts({ update: true }));
    expect(r.changes!.map((c) => c.field).sort()).toEqual(["args", "command", "default_tools_approval_mode", "enabled", "env.PYLOT_MCP_WAIT_MAX_S", "tool_timeout_sec", "tools.down.approval_mode", "tools.exec.approval_mode", "tools.rerun.approval_mode", "tools.secrets_set.approval_mode", "tools.up.approval_mode"]);
    const doc = parseToml(await readFile(codexPath(), "utf8")) as Record<string, any>;
    expect(doc.model).toBe("x");
    expect(doc.mcp_servers.pylot.enabled).toBeUndefined();
    expect(doc.mcp_servers.pylot.env).toEqual({ A: "b", PYLOT_MCP_WAIT_MAX_S: "1500" });
  });

  it("refuses an entry it cannot rewrite in place (inline or dotted under [mcp_servers]), unchanged and redacted", async () => {
    await mkdir(join(home, ".codex"));
    for (const body of [`mcp_servers.pylot = { command = "/x/${SECRET}", args = [] }\n`, `[mcp_servers]\npylot.command = "/x/${SECRET}"\npylot.args = []\n`]) {
      await writeFile(codexPath(), body);
      const snap = await tree(root);
      const err = await installClient(opts({ update: true })).catch((e: Error) => e);
      expect(err).toBeInstanceOf(McpSetupError);
      expect((err as Error).message).toMatch(/edit it by hand/);
      expect((err as Error).message).not.toContain(SECRET);
      expect(await tree(root)).toEqual(snap);
    }
  });

  it("keeps comments and blank lines after the entry when it is the last table in the file", async () => {
    await mkdir(join(home, ".codex"));
    const tail = "\n# keep me: notes at the end of the file\n# second line\n\n";
    await writeFile(codexPath(), legacyCodex("/old/node", entry) + tail);
    await installClient(opts({ update: true }));
    const text = await readFile(codexPath(), "utf8");
    expect(text.endsWith(`approval_mode = "prompt"\n${tail}`)).toBe(true);
    expect((parseToml(text) as Record<string, any>).mcp_servers.pylot.tools.rerun).toEqual({ approval_mode: "prompt" });
  });

  it("keeps CRLF line endings and the comment block before the next table in a CRLF file", async () => {
    await mkdir(join(home, ".codex"));
    const crlf = (t: string) => t.replace(/\n/g, "\r\n");
    const head = crlf('model = "x"\n\n');
    const tail = crlf("\n# about profiles\n[profiles.fast]\nmodel = \"y\" # note\n");
    await writeFile(codexPath(), head + crlf(legacyCodex("/old/node", entry)) + tail);
    await installClient(opts({ update: true }));
    const text = await readFile(codexPath(), "utf8");
    expect(text.startsWith(head)).toBe(true);
    expect(text.endsWith(tail)).toBe(true);
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    const doc = parseToml(text) as Record<string, any>;
    expect(doc.profiles).toEqual({ fast: { model: "y" } });
    expect(doc.mcp_servers.pylot.tools.rerun).toEqual({ approval_mode: "prompt" });
  });

  it("the change list never shows args or values install does not write", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), legacyCodex("/old/node", entry).replace(`args = [${JSON.stringify(entry)}, "mcp"]`, `args = [${JSON.stringify(entry)}, "--token", "${SECRET}", "mcp", "${SECRET}2"]`).replace('default_tools_approval_mode = "approve"', `default_tools_approval_mode = "${SECRET}"`).replace('PYLOT_MCP_WAIT_MAX_S = "1500"', `PYLOT_MCP_WAIT_MAX_S = "${SECRET}"`));
    const r = await installClient(opts({ update: true, dryRun: true }));
    expect(JSON.stringify(r.changes)).not.toContain(SECRET);
    expect(r.changes!.find((c) => c.field === "args")!.from).toBe(`[${JSON.stringify(entry)}, <2 other args>, "mcp", <1 other arg>]`);
    expect(r.changes!.find((c) => c.field === "default_tools_approval_mode")!.from).toBe("<custom>");
    expect(r.changes!.find((c) => c.field === "env.PYLOT_MCP_WAIT_MAX_S")!.from).toBe("<custom>");
  });

  it("an empty env table and no newline at the end of the file are handled", async () => {
    await mkdir(join(home, ".codex"));
    await writeFile(codexPath(), `[mcp_servers.pylot]\ncommand = "/old/node"\nargs = [${JSON.stringify(entry)}, "mcp"]\n\n[mcp_servers.pylot.env]`);
    const r = await installClient(opts({ update: true }));
    expect(r.kept).toEqual([]);
    const text = await readFile(codexPath(), "utf8");
    expect(text.endsWith("\n")).toBe(false);
    expect((parseToml(text) as Record<string, any>).mcp_servers.pylot.env).toEqual({ PYLOT_MCP_WAIT_MAX_S: "1500" });
  });

  it("with no entry yet, --update installs as usual", async () => {
    const r = await installClient(opts({ update: true }));
    expect(r).toMatchObject({ outcome: "installed", action: "create" });
  });
});

describe("pylot mcp install claude-code", () => {
  it("registers at user scope in ~/.claude.json and touches nothing else", async () => {
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude", "settings.json"), '{"permissions":{"allow":["Bash"]}}');
    await writeFile(join(home, ".claude", ".credentials.json"), `{"token":"${SECRET}"}`);
    const others = await tree(join(home, ".claude"));
    const r = await installClient(opts({ client: "claude-code" }));
    expect(r).toMatchObject({ outcome: "installed", path: claudePath() });
    expect(JSON.parse(await readFile(claudePath(), "utf8"))).toEqual({ mcpServers: { pylot: { type: "stdio", command: nodePath, args: [entry, "mcp"], env: {} } } });
    expect(await tree(join(home, ".claude"))).toEqual(others);
  });

  it("honours CLAUDE_CONFIG_DIR", async () => {
    const dir = join(root, "claude cfg");
    const r = await installClient(opts({ client: "claude-code", env: { CLAUDE_CONFIG_DIR: dir } }));
    expect(r.path).toBe(join(dir, ".claude.json"));
    await expect(stat(claudePath())).rejects.toThrow();
  });

  it("preserves every unrelated value and other servers, backing up the original", async () => {
    const original = JSON.stringify({ numStartups: 3, oauthAccount: { note: SECRET }, projects: { "/x": { allowedTools: ["a"] } }, mcpServers: { other: { type: "http", url: "https://example.test" } } }, null, 2) + "\n";
    await writeFile(claudePath(), original, { mode: 0o640 });
    const r = await installClient(opts({ client: "claude-code", region: "web-west" }));
    const doc = JSON.parse(await readFile(claudePath(), "utf8"));
    expect(doc.numStartups).toBe(3);
    expect(doc.oauthAccount).toEqual({ note: SECRET });
    expect(doc.projects).toEqual({ "/x": { allowedTools: ["a"] } });
    expect(doc.mcpServers.other).toEqual({ type: "http", url: "https://example.test" });
    expect(doc.mcpServers.pylot.args).toEqual([entry, "--region", "web-west", "mcp"]);
    expect(await readFile(r.backup!, "utf8")).toBe(original);
    expect((await stat(r.backup!)).mode & 0o777).toBe(0o600);
    expect((await stat(claudePath())).mode & 0o777).toBe(0o640);
  });

  it("dry run is untouched; a second run is a no-op", async () => {
    const before = await tree(root);
    expect(await installClient(opts({ client: "claude-code", dryRun: true }))).toMatchObject({ outcome: "dry-run" });
    expect(await tree(root)).toEqual(before);
    await installClient(opts({ client: "claude-code" }));
    const done = await tree(root);
    expect((await installClient(opts({ client: "claude-code" }))).outcome).toBe("already-registered");
    expect(await tree(root)).toEqual(done);
  });

  it("refuses a conflicting entry and invalid or non-object JSON, redacted and unchanged", async () => {
    for (const body of [
      JSON.stringify({ mcpServers: { pylot: { type: "stdio", command: `/x/${SECRET}`, args: [], env: { K: SECRET } } } }),
      `{"a": "${SECRET}", `,
      `["${SECRET}"]`,
      JSON.stringify({ mcpServers: [SECRET] }),
    ]) {
      await writeFile(claudePath(), body);
      const before = await tree(root);
      const err = await installClient(opts({ client: "claude-code" })).catch((e: Error) => e);
      expect(err).toBeInstanceOf(McpSetupError);
      expect((err as Error).message).not.toContain(SECRET);
      expect(await tree(root)).toEqual(before);
    }
  });

  it("refuses when the file changes between planning and replacing", async () => {
    await writeFile(claudePath(), "{}\n");
    await expect(installClient(opts({ client: "claude-code", hooks: { beforeReplace: () => writeFile(claudePath(), '{"edited":true}\n') } }))).rejects.toThrow(McpSetupError);
    expect(await readFile(claudePath(), "utf8")).toBe('{"edited":true}\n');
    expect((await readdir(home)).sort()).toEqual([".claude.json"]);
  });

  it("--update replaces type, command and args in place and keeps env and other keys; without it the error names the flag", async () => {
    const original = JSON.stringify({ numStartups: 3, mcpServers: { pylot: { type: "stdio", command: "/usr/local/Cellar/node/25.8.1/bin/node", args: ["/old/bin.js", "--region", "web-west", "mcp"], env: { AWS_PROFILE: SECRET }, timeout: 5 }, other: { type: "http", url: "https://example.test" } } }, null, 2) + "\n";
    await writeFile(claudePath(), original);
    const err = await installClient(opts({ client: "claude-code" })).catch((e: Error) => e);
    expect((err as Error).message).toContain("--update");
    expect((err as Error).message).not.toContain(SECRET);

    const snap = await tree(root);
    const dry = await installClient(opts({ client: "claude-code", update: true, dryRun: true }));
    expect(dry.changes).toEqual([
      { field: "command", from: '"/usr/local/Cellar/node/25.8.1/bin/node"', to: JSON.stringify(nodePath) },
      { field: "args", from: '["/old/bin.js", "--region", "web-west", "mcp"]', to: `[${JSON.stringify(entry)}, "--region", "web-west", "mcp"]` },
    ]);
    expect(dry.kept).toEqual(["env.AWS_PROFILE", "timeout"]);
    expect(JSON.stringify(dry)).not.toContain(SECRET);
    expect(await tree(root)).toEqual(snap);

    const r = await installClient(opts({ client: "claude-code", update: true }));
    expect(await readFile(r.backup!, "utf8")).toBe(original);
    const doc = JSON.parse(await readFile(claudePath(), "utf8"));
    expect(Object.keys(doc)).toEqual(["numStartups", "mcpServers"]);
    expect(Object.keys(doc.mcpServers)).toEqual(["pylot", "other"]);
    expect(doc.mcpServers.pylot).toEqual({ type: "stdio", command: nodePath, args: [entry, "--region", "web-west", "mcp"], env: { AWS_PROFILE: SECRET }, timeout: 5 });
    expect(doc.mcpServers.other).toEqual({ type: "http", url: "https://example.test" });
    expect((await installClient(opts({ client: "claude-code", update: true }))).outcome).toBe("already-registered");
    expect((await installClient(opts({ client: "claude-code", region: "web-west" }))).outcome).toBe("already-registered");
  });

  it("--update refuses a non-stdio entry under the pylot name", async () => {
    await writeFile(claudePath(), JSON.stringify({ mcpServers: { pylot: { type: "http", url: `https://example.test/${SECRET}` } } }));
    const snap = await tree(root);
    const err = await installClient(opts({ client: "claude-code", update: true })).catch((e: Error) => e);
    expect(err).toBeInstanceOf(McpSetupError);
    expect((err as Error).message).not.toContain(SECRET);
    expect(await tree(root)).toEqual(snap);
  });
});
