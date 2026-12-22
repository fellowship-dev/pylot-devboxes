import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CODEX_DEFAULT_PROMPT_TOOLS, CODEX_PROMPT_TOOLS, configPath, readRegistration, SERVER_NAME, type ClientId, type Registration } from "./client-config.js";
import { selectTools, toolDefs } from "./tools.js";
import { isVersionedPath, stableEntryPath, stableNodePath } from "./launch-path.js";

/**
 * `pylot mcp doctor <client>`: does the client's own user-level registration
 * of pylot work? It starts the EXACT registered command, args and env through
 * the MCP SDK (never a workspace binary) and reports one outcome per layer:
 *
 *   registration -> executable -> startup -> protocol -> tools -> read (opt-in)
 *
 * Passive by default: initialize and tools/list only. `readCall` adds one
 * `ls` call, the only tool call ever made (nothing that boots, prompts or
 * deletes). The child is closed on every path.
 *
 * The report holds categories and allowlisted values only: no config text,
 * path, child stderr, protocol error message or tool payload. Registration
 * env can carry secrets and a failing server's messages can echo them, so
 * none of it is ever copied into a Layer.
 */

export type LayerName = "registration" | "shadowing" | "operational-config" | "executable" | "startup" | "protocol" | "tools" | "read";
export type LayerStatus = "ok" | "warn" | "fail" | "skipped";
type DetailValue = string | number | boolean | string[];

export interface Layer {
  layer: LayerName;
  status: LayerStatus;
  category: string;
  detail?: Record<string, DetailValue>;
}

export interface DoctorReport {
  client: ClientId;
  /** No layer failed (warnings and skipped layers do not fail it). */
  ok: boolean;
  layers: Layer[];
}

export interface DoctorOptions {
  client: ClientId;
  /** Make the one `ls` call. */
  readCall: boolean;
  env: Record<string, string | undefined>;
  home: string;
  timeouts?: { startupMs?: number; requestMs?: number; readMs?: number };
  signal?: AbortSignal;
  /** Whether the operational config (the YAML `pylot devbox config` reads) parses; context for a startup failure. */
  operationalConfig?: () => "ok" | "absent" | "invalid";
  /** The version doctor reports as its client. */
  version?: string;
}

const DEFAULT_TIMEOUTS = { startupMs: 20_000, requestMs: 20_000, readMs: 60_000 };

const ALL_TOOLS = toolDefs().map((t) => t.name);
const READ_TOOLS = selectTools(toolDefs(), "read").map((t) => t.name);
const known = new Set(ALL_TOOLS);

const skip = (layer: LayerName, why: string): Layer => ({ layer, status: "skipped", category: why });

export async function runDoctor(o: DoctorOptions): Promise<DoctorReport> {
  const t = { ...DEFAULT_TIMEOUTS, ...o.timeouts };
  const layers: Layer[] = [];
  const done = (): DoctorReport => ({ client: o.client, ok: !layers.some((l) => l.status === "fail"), layers });
  const skipFrom = (why: string, ...names: LayerName[]) => layers.push(...names.map((n) => skip(n, why)));

  // registration
  const found = await selectRegistration(o);
  layers.push(found.layer);
  if (found.shadowing) layers.push(found.shadowing);
  const operational = o.operationalConfig?.();
  if (operational && operational !== "ok") layers.push({ layer: "operational-config", status: operational === "invalid" ? "warn" : "ok", category: operational });
  const reg = found.registration;
  if (!reg) {
    skipFrom("no-registration", "executable", "startup", "protocol", "tools", "read");
    return done();
  }
  if (!reg.enabled) {
    skipFrom("registration-disabled", "executable", "startup", "protocol", "tools", "read");
    return done();
  }

  // executable
  const exe = await findExecutable(reg.command, reg.env.PATH ?? getDefaultEnvironment().PATH);
  layers.push(exe);
  if (exe.status === "fail") {
    skipFrom("executable-missing", "startup", "protocol", "tools", "read");
    return done();
  }

  // startup, protocol, tools and the read call share one connection to the child
  const transport = new StdioClientTransport({ command: reg.command, args: reg.args, env: reg.env, stderr: "ignore" });
  const client = new Client({ name: "pylot-doctor", version: o.version ?? "0.0.0" }, { capabilities: {} });
  let invalid = false;
  client.onerror = () => {
    invalid = true;
  };
  const cancelled = () => o.signal?.aborted === true;
  try {
    try {
      await client.connect(transport, { timeout: t.startupMs, ...(o.signal ? { signal: o.signal } : {}) });
    } catch (err) {
      layers.push(...connectFailure(err, invalid, cancelled(), operational === "invalid"));
      skipFrom(layers.at(-1)!.layer === "startup" ? "startup-failed" : "protocol-failed", ...(layers.at(-1)!.layer === "startup" ? (["protocol", "tools", "read"] as LayerName[]) : (["tools", "read"] as LayerName[])));
      return done();
    }
    layers.push({ layer: "startup", status: "ok", category: "running" });
    const info = client.getServerVersion();
    if (info?.name !== SERVER_NAME) {
      layers.push({ layer: "protocol", status: "fail", category: "unexpected-server" });
      skipFrom("protocol-failed", "tools", "read");
      return done();
    }
    layers.push({ layer: "protocol", status: "ok", category: "initialized", detail: { server: SERVER_NAME, ...(safeVersion(info.version) ? { version: safeVersion(info.version)! } : {}) } });

    // tools
    let visible: string[] | undefined;
    try {
      const { tools } = await client.listTools(undefined, { timeout: t.requestMs, ...(o.signal ? { signal: o.signal } : {}) });
      const tl = toolsLayer(tools.map((x) => x.name), reg);
      layers.push(tl.layer);
      visible = tl.visible;
    } catch (err) {
      layers.push({ layer: "tools", status: "fail", category: cancelled() ? "cancelled" : "list-failed", ...(isTimeout(err) ? { detail: { timeout: true } } : {}) });
    }

    // read
    if (!o.readCall) layers.push(skip("read", "not-requested"));
    else if (visible && !visible.includes("ls")) layers.push(skip("read", "ls-unavailable"));
    else layers.push(await readLayer(client, t.readMs, o.signal));
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  }
  return done();
}

// ---- registration -----------------------------------------------------------------

/** Claude Code: how many projects in .claude.json carry their own pylot entry (local scope), which wins there. Counts only, never paths. */
function localScopeEntries(text: string): number {
  try {
    const doc = JSON.parse(text) as { projects?: unknown };
    if (typeof doc.projects !== "object" || doc.projects === null) return 0;
    return Object.values(doc.projects as Record<string, unknown>).filter((p) => {
      const servers = (p as { mcpServers?: unknown } | null)?.mcpServers;
      return typeof servers === "object" && servers !== null && SERVER_NAME in servers;
    }).length;
  } catch {
    return 0;
  }
}

async function selectRegistration(o: DoctorOptions): Promise<{ layer: Layer; registration?: Registration; shadowing?: Layer }> {
  const path = configPath(o.client, o.env, o.home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    return { layer: { layer: "registration", status: "fail", category: missing ? "config-missing" : "config-unreadable" } };
  }
  let reg: Registration | undefined;
  try {
    reg = readRegistration(o.client, text);
  } catch {
    return { layer: { layer: "registration", status: "fail", category: "config-invalid" } };
  }
  const shadowed = o.client === "claude-code" ? localScopeEntries(text) : 0;
  const shadowing: Layer | undefined = shadowed ? { layer: "shadowing", status: "warn", category: "local-scope", detail: { projects: shadowed } } : undefined;
  if (!reg) return { layer: { layer: "registration", status: "fail", category: "not-registered" }, ...(shadowing ? { shadowing } : {}) };
  const sh = shadowing ? { shadowing } : {};
  if (!reg.command) return { layer: { layer: "registration", status: "fail", category: "not-stdio" }, ...sh };
  if (!reg.enabled) return { layer: { layer: "registration", status: "fail", category: "disabled" }, registration: reg, ...sh };
  const detail: Record<string, DetailValue> = { command_absolute: isAbsolute(reg.command) };
  if (reg.toolTimeoutS !== undefined) detail.tool_timeout_s = reg.toolTimeoutS;
  if (reg.defaultApproval !== undefined) detail.default_approval = approval(reg.defaultApproval);
  for (const tool of [...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS]) if (reg.toolApproval?.[tool] !== undefined) detail[`${tool}_approval`] = approval(reg.toolApproval[tool]!);
  // Stale: settings this CLI writes that the entry lacks (an older install), or a Node or entry path inside a versioned keg.
  const unset = o.client === "codex" ? missingManaged(reg) : [];
  const entry = reg.args[0] ?? "";
  const versioned = isVersionedPath(reg.command) || isVersionedPath(entry);
  // --update only clears a versioned path when a stable path to the same file exists (the PATH node or Homebrew's opt link).
  const pathVar = o.env.PATH ?? process.env.PATH;
  const fixable = (!isVersionedPath(reg.command) || stableNodePath(reg.command, pathVar) !== reg.command) && (!isVersionedPath(entry) || stableEntryPath(entry, undefined) !== entry);
  const category = unset.length || (versioned && fixable) ? "stale" : "versioned-path";
  if (unset.length || versioned) return { layer: { layer: "registration", status: "warn", category, detail: { ...detail, ...(unset.length ? { unset } : {}), ...(versioned ? { versioned_path: true } : {}) } }, registration: reg, ...sh };
  return { layer: { layer: "registration", status: "ok", category: "registered", detail }, registration: reg, ...sh };
}

/** Codex fields `pylot mcp install` writes that this registration does not set at all (a deliberate different value is not stale). */
function missingManaged(reg: Registration): string[] {
  const out: string[] = [];
  if (reg.toolTimeoutS === undefined) out.push("tool_timeout_sec");
  if (reg.defaultApproval === undefined) out.push("default_tools_approval_mode");
  if (reg.env.PYLOT_MCP_WAIT_MAX_S === undefined) out.push("env.PYLOT_MCP_WAIT_MAX_S");
  for (const t of [...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS]) if (reg.toolApproval?.[t] === undefined) out.push(`tools.${t}.approval_mode`);
  return out;
}

const approval = (v: string) => (v === "approve" || v === "prompt" || v === "auto" ? v : "custom");

function safeVersion(v: string | undefined): string | undefined {
  return v && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(v) ? v : undefined;
}

// ---- executable ---------------------------------------------------------------------

async function findExecutable(command: string, pathVar: string | undefined): Promise<Layer> {
  const candidates = isAbsolute(command) ? [command] : command.includes("/") ? [] : (pathVar ?? "").split(delimiter).filter(Boolean).map((d) => join(d, command));
  let sawFile = false;
  for (const c of candidates) {
    try {
      if (!(await stat(c)).isFile()) continue;
      sawFile = true;
      await access(c, constants.X_OK);
      return { layer: "executable", status: "ok", category: "found", detail: { absolute: isAbsolute(command) } };
    } catch {
      // try the next PATH entry
    }
  }
  return { layer: "executable", status: "fail", category: sawFile ? "not-executable" : "missing" };
}

// ---- connection failures --------------------------------------------------------------

const isTimeout = (err: unknown) => err instanceof McpError && err.code === ErrorCode.RequestTimeout;

function connectFailure(err: unknown, invalidMessages: boolean, cancelled: boolean, operationalBroken: boolean): Layer[] {
  const ran: Layer = { layer: "startup", status: "ok", category: "running" };
  if (cancelled) return [ran, { layer: "protocol", status: "fail", category: "cancelled" }];
  if (err instanceof McpError && err.code === ErrorCode.ConnectionClosed) {
    return [{ layer: "startup", status: "fail", category: "exited-early", ...(operationalBroken ? { detail: { likely_cause: "operational-config-invalid" } } : {}) }];
  }
  if (!(err instanceof McpError) && (err as NodeJS.ErrnoException)?.code && typeof (err as NodeJS.ErrnoException).code === "string" && /^E[A-Z]+$/.test((err as NodeJS.ErrnoException).code!)) {
    return [{ layer: "startup", status: "fail", category: "spawn-failed" }];
  }
  if (isTimeout(err)) return [ran, { layer: "protocol", status: "fail", category: invalidMessages ? "invalid-messages" : "timeout" }];
  if (err instanceof McpError) return [ran, { layer: "protocol", status: "fail", category: "initialize-rejected" }];
  return [ran, { layer: "protocol", status: "fail", category: "invalid-messages" }];
}

// ---- tools ----------------------------------------------------------------------------

function toolsLayer(names: string[], reg: Registration): { layer: Layer; visible: string[] } {
  const readOnly = reg.env.PYLOT_MCP_TOOLS === "read";
  const expected = readOnly ? READ_TOOLS : ALL_TOOLS;
  const have = new Set(names.filter((n) => known.has(n)));
  const unrecognized = names.length - have.size;
  const clientShows = (n: string) => (reg.enabledTools ? reg.enabledTools.includes(n) : true) && !(reg.disabledTools ?? []).includes(n);
  const visible = [...have].filter(clientShows);
  const hidden = [...have].filter((n) => !clientShows(n)).sort();
  const missing = expected.filter((n) => !have.has(n)).sort();
  const detail: Record<string, DetailValue> = { inventory: readOnly ? "read-only" : "full", count: have.size, ...(unrecognized ? { unrecognized } : {}) };
  if (names.length === 0) return { layer: { layer: "tools", status: "fail", category: "no-tools", detail }, visible };
  if (missing.length) return { layer: { layer: "tools", status: "fail", category: "missing-tools", detail: { ...detail, missing } }, visible };
  if (hidden.length) return { layer: { layer: "tools", status: "warn", category: "client-filtered", detail: { ...detail, hidden } }, visible };
  return { layer: { layer: "tools", status: "ok", category: "complete", detail }, visible };
}

// ---- read ------------------------------------------------------------------------------

async function readLayer(client: Client, timeoutMs: number, signal?: AbortSignal): Promise<Layer> {
  try {
    const r = await client.callTool({ name: "ls", arguments: {} }, undefined, { timeout: timeoutMs, ...(signal ? { signal } : {}) });
    const s = r.structuredContent as { exit?: unknown; status?: unknown; devboxes?: unknown } | undefined;
    const exit = typeof s?.exit === "number" && Number.isInteger(s.exit) && s.exit >= 0 && s.exit <= 255 ? s.exit : undefined;
    // isError is set only for exits 2 and 4; a failed ls can come back without it, so success is the structured exit 0.
    if (r.isError || (exit !== undefined && exit !== 0)) return { layer: "read", status: "fail", category: "tool-error", ...(exit !== undefined ? { detail: { exit } } : {}) };
    if (exit !== 0 || s?.status !== "done" || !Array.isArray(s.devboxes)) return { layer: "read", status: "fail", category: "malformed-result" };
    return { layer: "read", status: "ok", category: "listed", detail: { tool: "ls", devboxes: s.devboxes.length } };
  } catch (err) {
    if (signal?.aborted) return { layer: "read", status: "fail", category: "cancelled" };
    return { layer: "read", status: "fail", category: isTimeout(err) ? "timeout" : "call-failed" };
  }
}

// ---- rendering --------------------------------------------------------------------------

const HINTS: Record<string, string> = {
  "config-missing": "run: pylot mcp install <client>",
  "not-registered": "run: pylot mcp install <client>",
  "config-invalid": "the client's config file does not parse; fix it by hand (this command changed nothing)",
  "config-unreadable": "the client's config file cannot be read",
  "not-stdio": "the entry named pylot is not a stdio command; remove it and run: pylot mcp install <client>",
  "versioned-path": "the registered Node or CLI entry is inside a versioned Homebrew directory that the next upgrade removes, and no stable path to the same file was found; put a stable node on PATH (for example brew link node, giving /usr/local/bin/node), then run pylot mcp install <client> --update",
  "local-scope": "a project or local-scope pylot entry in the Claude Code config overrides this one in those projects; check claude mcp list there (a project's .mcp.json can also shadow it, which doctor does not see)",
  stale: "the registration lacks settings this CLI writes, or points into a versioned Node or package directory that an upgrade removes; preview with pylot mcp install <client> --update --dry-run, then run it without --dry-run",
  disabled: "the registration is switched off in the client's config; enable it there",
  missing: "the registered command no longer exists; run pylot mcp install <client> --update from the current install",
  "not-executable": "the registered command is not executable",
  "exited-early": "the server exited before answering; run the registered command by hand to see why",
  "spawn-failed": "the registered command could not be started",
  timeout: "no answer in time",
  "invalid-messages": "the command printed something other than MCP messages on stdout; is it really pylot mcp?",
  "initialize-rejected": "the server refused to initialize",
  "unexpected-server": "the registered command is not pylot mcp",
  "no-tools": "the server listed no tools",
  "missing-tools": "the server lacks tools this CLI version serves; reinstall, or run pylot mcp install <client> --update",
  "list-failed": "tools/list failed",
  "client-filtered": "the client's config hides some tools from the agent (enabled_tools or disabled_tools)",
  "tool-error": "ls ran but reported an error (check credentials and region)",
  "call-failed": "the ls call failed",
  "malformed-result": "ls answered with something that is not a devbox list result",
  invalid: "the operational config does not parse; run: pylot devbox config",
};

export function renderDoctor(r: DoctorReport, json: boolean): string {
  if (json) return `${JSON.stringify(r, null, 2)}\n`;
  const lines = [`pylot mcp doctor ${r.client}: ${r.ok ? "ok" : "problems found"}`];
  for (const l of r.layers) {
    const detail = l.detail ? ` (${Object.entries(l.detail).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(",") : v}`).join(", ")})` : "";
    const hint = l.status === "ok" || l.status === "skipped" ? "" : HINTS[l.category] ? `: ${HINTS[l.category]!.replace("<client>", r.client)}` : "";
    lines.push(`  ${l.layer.padEnd(20)}${l.status.padEnd(8)}${l.category}${detail}${hint}`);
  }
  if (!r.layers.some((l) => l.layer === "read" && l.status !== "skipped")) lines.push("  (passive check: nothing was called on your devboxes; add --read-call for one ls)");
  return `${lines.join("\n")}\n`;
}
