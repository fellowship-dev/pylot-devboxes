import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { parse as parseToml, stringify as stringifyToml, TomlError } from "smol-toml";
import { UserError } from "../ops/index.js";

/**
 * What `pylot mcp install` writes into a client's user-level config, and how
 * an existing config is read back (also by `pylot mcp doctor`). Pure text in,
 * text out: the file work is install.ts.
 *
 * Nothing here ever puts config content into a message. A refusal names the
 * kind of problem and, for a conflict, which fields differ, never their values
 * (a config can carry env secrets).
 *
 * `--update` replaces an existing pylot entry. It rewrites only the fields
 * install manages (MANAGED below) and keeps everything else in the entry as it
 * was: other env variables, enabled_tools / disabled_tools, other tools'
 * approvals, startup_timeout_sec and any other key. Its change list shows old
 * and new values of managed fields only (paths, approvals, numbers), and only
 * the names of what it keeps.
 */

export type ClientId = "codex" | "claude-code";
export const CLIENTS: readonly ClientId[] = ["codex", "claude-code"];

/** The server name in both clients; the Claude Code channel flag names it too (hosts.ts CHANNEL_FLAG). */
export const SERVER_NAME = "pylot";

/** Codex tool_timeout_sec: above the longest wait (WAIT_MAX_S) plus slack, so a blocking wait never trips the host timeout. */
export const CODEX_TOOL_TIMEOUT_S = 1800;
export const CODEX_WAIT_MAX_S = 1500;
/** The tools that boot, run commands in, or terminate a devbox: Codex asks before each call. */
export const CODEX_PROMPT_TOOLS = ["up", "exec", "rerun", "down"] as const;
/**
 * Tools whose approval_mode install sets to "prompt" only where the entry has
 * none: secrets_set writes a local file's bytes into a workload secret. An
 * explicit choice, approve included, is the operator's and is never replaced.
 */
export const CODEX_DEFAULT_PROMPT_TOOLS = ["secrets_set"] as const;

/** A refused setup step: the message is safe to print. */
export class McpSetupError extends UserError {}

export interface Launch {
  /** Absolute path of the Node executable. */
  command: string;
  /** Absolute CLI entry, then the subcommand; `--region <name>` sits between them only when requested. */
  args: string[];
}

export function launchFor(nodePath: string, entry: string, region?: string): Launch {
  return { command: nodePath, args: [entry, ...(region ? ["--region", region] : []), "mcp"] };
}

/** A region profile name or AWS region: no whitespace, quoting or leading dash to reinterpret. */
export function checkRegion(region: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(region)) throw new McpSetupError("--region must be a profile name or AWS region (letters, digits, '.', '_' and '-')");
  return region;
}

/** What a client's config holds for the server, reduced to the fields doctor and install compare. */
export interface Registration {
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
  /** Codex only: tool_timeout_sec. */
  toolTimeoutS?: number;
  /** Codex only: default_tools_approval_mode. */
  defaultApproval?: string;
  /** Codex only: per-tool approval_mode, by tool name. */
  toolApproval?: Record<string, string>;
  /** Codex only: enabled_tools / disabled_tools, when set. */
  enabledTools?: string[];
  disabledTools?: string[];
}

/** One managed field an update changes; values are JSON text, "(unset)" when absent. */
export interface FieldChange {
  field: string;
  from: string;
  to: string;
}

export type Plan =
  | { action: "noop" }
  | { action: "create" | "append"; text: string }
  | { action: "update"; text: string; changes: FieldChange[]; kept: string[] };

export interface PlanOptions {
  /** Replace an existing pylot entry instead of refusing a different one. */
  update?: boolean;
}

/**
 * The fields install manages, per client. Codex: command, args, enabled (the
 * registration is on), tool_timeout_sec, default_tools_approval_mode,
 * env.PYLOT_MCP_WAIT_MAX_S and approval_mode of up, exec, rerun and down.
 * Claude Code: type, command and args. An update keeps a --region already in
 * args unless --region is passed again.
 */
export const MANAGED: Record<ClientId, readonly string[]> = {
  codex: ["command", "args", "enabled", "tool_timeout_sec", "default_tools_approval_mode", `env.PYLOT_MCP_WAIT_MAX_S`, ...[...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS].map((t) => `tools.${t}.approval_mode`)],
  "claude-code": ["type", "command", "args"],
};

/** The --region an existing registration passes (args: entry, --region, name, mcp), if any. */
export function registeredRegion(reg: Registration): string | undefined {
  const i = reg.args.indexOf("--region");
  const name = i >= 0 ? reg.args[i + 1] : undefined;
  return name !== undefined && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) ? name : undefined;
}

const UNSET = "(unset)";
const KNOWN_WORDS = new Set(["approve", "prompt", "auto", "stdio", "http", "sse"]);

/**
 * A managed field's value for the change list. Only shapes install itself
 * writes are shown: absolute paths for command, args as entry / --region name
 * / mcp with anything else counted, never shown (a hand-added arg can be a
 * secret), numbers, booleans and known approval words. Anything else is
 * "<custom>".
 */
function show(field: string, v: unknown): string {
  if (v === undefined) return UNSET;
  if (typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  if (field === "args") return showArgs(v);
  if (typeof v !== "string") return "<custom>";
  if (field === "command") return v.startsWith("/") && !/[\x00-\x1f]/.test(v) ? JSON.stringify(v) : "<custom>";
  if (field.startsWith("env.")) return /^\d{1,6}$/.test(v) ? JSON.stringify(v) : "<custom>";
  return KNOWN_WORDS.has(v) ? JSON.stringify(v) : "<custom>";
}

function showArgs(v: unknown): string {
  if (!Array.isArray(v)) return "<custom>";
  const parts: string[] = [];
  let other = 0;
  const flush = () => {
    if (other) parts.push(`<${other} other arg${other === 1 ? "" : "s"}>`);
    other = 0;
  };
  v.forEach((a, i) => {
    const prev = v[i - 1];
    const written = typeof a === "string" && ((i === 0 && a.startsWith("/") && /(?:\/bin\.js|\/pylot)$/.test(a)) || a === "--region" || a === "mcp" || (prev === "--region" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(a)));
    if (written) {
      flush();
      parts.push(JSON.stringify(a));
    } else other++;
  });
  flush();
  return `[${parts.join(", ")}]`;
}

/** Leaf paths of a config object (arrays and scalars are leaves; an empty table has none). */
function leaves(v: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (isObject(v)) for (const [k, x] of Object.entries(v)) for (const [p, y] of leaves(x, prefix ? `${prefix}.${k}` : k)) out.set(p, y);
  else if (prefix) out.set(prefix, v);
  return out;
}

/** Managed fields that differ between two entries, with values; names of the unmanaged fields kept. */
function changeList(before: Json, after: Json, managed: readonly string[]): { changes: FieldChange[]; kept: string[] } {
  const a = leaves(before);
  const b = leaves(after);
  const changes: FieldChange[] = [];
  for (const field of new Set([...a.keys(), ...b.keys()])) {
    if (isDeepStrictEqual(a.get(field), b.get(field))) continue;
    // Only managed fields ever change; anything else would be a bug, and its values are never shown.
    if (!managed.includes(field)) throw new McpSetupError(`internal error: an update would change ${field}; nothing was changed`);
    changes.push({ field, from: show(field, a.get(field)), to: show(field, b.get(field)) });
  }
  const kept = [...a.keys()].filter((k) => !managed.includes(k));
  return { changes, kept };
}

// ---- Codex (TOML) -------------------------------------------------------------

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);

export function parseCodexConfig(text: string): Json {
  try {
    return parseToml(text) as Json;
  } catch (err) {
    const line = err instanceof TomlError ? ` at line ${err.line}` : "";
    throw new McpSetupError(`the Codex config is not valid TOML${line}; fix it by hand (nothing was changed)`);
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : undefined);

/** The pylot entry of a parsed Codex config; undefined when absent. */
export function codexRegistration(doc: Json): Registration | undefined {
  const servers = doc.mcp_servers;
  if (servers === undefined) return undefined;
  if (!isObject(servers)) throw new McpSetupError("mcp_servers in the Codex config is not a table; fix it by hand (nothing was changed)");
  const e = servers[SERVER_NAME];
  if (e === undefined) return undefined;
  if (!isObject(e)) throw new McpSetupError(`mcp_servers.${SERVER_NAME} in the Codex config is not a table; fix it by hand (nothing was changed)`);
  const env = isObject(e.env) ? Object.fromEntries(Object.entries(e.env).filter(([, v]) => typeof v === "string")) as Record<string, string> : {};
  const tools = isObject(e.tools) ? e.tools : {};
  const toolApproval = Object.fromEntries(Object.entries(tools).flatMap(([name, t]) => (isObject(t) && typeof t.approval_mode === "string" ? [[name, t.approval_mode]] : [])));
  return {
    command: str(e.command) ?? "",
    args: strList(e.args) ?? [],
    env,
    enabled: e.enabled !== false,
    ...(typeof e.tool_timeout_sec === "number" ? { toolTimeoutS: e.tool_timeout_sec } : {}),
    ...(str(e.default_tools_approval_mode) ? { defaultApproval: str(e.default_tools_approval_mode)! } : {}),
    toolApproval,
    ...(strList(e.enabled_tools) ? { enabledTools: strList(e.enabled_tools)! } : {}),
    ...(strList(e.disabled_tools) ? { disabledTools: strList(e.disabled_tools)! } : {}),
  };
}

function codexDesired(l: Launch): Registration {
  return {
    command: l.command,
    args: l.args,
    env: { PYLOT_MCP_WAIT_MAX_S: String(CODEX_WAIT_MAX_S) },
    enabled: true,
    toolTimeoutS: CODEX_TOOL_TIMEOUT_S,
    defaultApproval: "approve",
    toolApproval: Object.fromEntries([...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS].map((t) => [t, "prompt"])),
  };
}

const isDefaultOnly = (tool: string) => (CODEX_DEFAULT_PROMPT_TOOLS as readonly string[]).includes(tool);

/** The managed fields of `have` that differ from `want` (names only). */
function differing(have: Registration, want: Registration): string[] {
  const d: string[] = [];
  if (have.command !== want.command) d.push("command");
  if (!isDeepStrictEqual(have.args, want.args)) d.push("args");
  if (!have.enabled) d.push("enabled");
  for (const [k, v] of Object.entries(want.env)) if (have.env[k] !== v) d.push(`env.${k}`);
  if (want.toolTimeoutS !== undefined && have.toolTimeoutS !== want.toolTimeoutS) d.push("tool_timeout_sec");
  if (want.defaultApproval !== undefined && have.defaultApproval !== want.defaultApproval) d.push("default_tools_approval_mode");
  // A default-only tool differs only while unset: any explicit value is the operator's choice.
  for (const [t, v] of Object.entries(want.toolApproval ?? {})) if (isDefaultOnly(t) ? have.toolApproval?.[t] === undefined : have.toolApproval?.[t] !== v) d.push(`tools.${t}.approval_mode`);
  return d;
}

const quote = (s: string) => JSON.stringify(s);

function codexTable(l: Launch): string {
  const want = codexDesired(l);
  return [
    `[mcp_servers.${SERVER_NAME}]`,
    `command = ${quote(l.command)}`,
    `args = [${l.args.map(quote).join(", ")}]`,
    `tool_timeout_sec = ${want.toolTimeoutS}`,
    `default_tools_approval_mode = ${quote(want.defaultApproval!)}`,
    "",
    `[mcp_servers.${SERVER_NAME}.env]`,
    ...Object.entries(want.env).map(([k, v]) => `${k} = ${quote(v)}`),
    ...[...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS].flatMap((t) => ["", `[mcp_servers.${SERVER_NAME}.tools.${t}]`, `approval_mode = ${quote("prompt")}`]),
    "",
  ].join("\n");
}

/** The text `pylot mcp install codex` would add. */
export function codexBlock(l: Launch): string {
  return `# Added by \`pylot mcp install codex\`\n${codexTable(l)}`;
}

export function planCodex(source: string | undefined, l: Launch, o: PlanOptions = {}): Plan {
  const want = codexDesired(l);
  if (source === undefined) return { action: "create", text: codexBlock(l) };
  const doc = parseCodexConfig(source);
  const have = codexRegistration(doc);
  if (have) {
    const d = differing(have, want);
    if (!d.length) return { action: "noop" };
    if (o.update) return updateCodex(source, doc, l);
    throw new McpSetupError(`the Codex config already has mcp_servers.${SERVER_NAME} with different ${d.join(", ")}; run this again with --update to replace it with the current registration (backed up first; --dry-run shows the changes), or edit it by hand (nothing was changed)`);
  }
  const base = source === "" || source.endsWith("\n") ? source : `${source}\n`;
  const text = `${base}${base === "" ? "" : "\n"}${codexBlock(l)}`;
  // The whole result must still parse, keep every existing value, and read back as the registration.
  const after = parseCodexConfig(text);
  const check = codexRegistration(after);
  const without = structuredClone(after);
  if (isObject(without.mcp_servers)) delete without.mcp_servers[SERVER_NAME];
  const original = structuredClone(doc);
  for (const d of [without, original]) if (isObject(d.mcp_servers) && !Object.keys(d.mcp_servers).length) delete d.mcp_servers;
  if (!check || differing(check, want).length || !isDeepStrictEqual(without, original)) throw new McpSetupError("the Codex config cannot take the pylot table by appending (for example mcp_servers is defined inline); add it by hand (nothing was changed)");
  return { action: "append", text };
}

/** A parsed TOML value with plain objects (smol-toml builds null-prototype ones), for deep comparison. */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain);
  if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}

/** One TOML key path from a table header (`a."b.c".d`), unquoted; undefined when it cannot be read. */
function headerPath(inner: string): string[] | undefined {
  const parts: string[] = [];
  let i = 0;
  const skip = () => {
    while (inner[i] === " " || inner[i] === "\t") i++;
  };
  for (;;) {
    skip();
    let m: RegExpExecArray | null;
    const rest = inner.slice(i);
    if ((m = /^"((?:[^"\\]|\\.)*)"/.exec(rest))) {
      try {
        parts.push(JSON.parse(`"${m[1]}"`) as string);
      } catch {
        return undefined;
      }
    } else if ((m = /^'([^']*)'/.exec(rest))) parts.push(m[1]!);
    else if ((m = /^[A-Za-z0-9_-]+/.exec(rest))) parts.push(m[0]);
    else return undefined;
    i += m[0].length;
    skip();
    if (i === inner.length) return parts;
    if (inner[i] !== ".") return undefined;
    i++;
  }
}

const HEADER = /^\s*(\[\[?)([^\]]*)(\]\]?)\s*(?:#.*)?$/;
const MARKER = /^# (?:Added|Updated) by `pylot mcp install codex/;

/**
 * Replaces the [mcp_servers.pylot] table and its sub-tables in place, keeping
 * every other line (comments included) byte for byte. Comments inside the
 * entry's own tables go with it; comments just before the next table stay.
 */
function updateCodex(source: string, doc: Json, l: Launch): Plan {
  const old = plain((doc.mcp_servers as Json)[SERVER_NAME]) as Json;
  const want = codexDesired(l);
  for (const k of ["env", "tools"]) if (old[k] !== undefined && !isObject(old[k])) throw new McpSetupError(`mcp_servers.${SERVER_NAME}.${k} in the Codex config is not a table; fix it by hand (nothing was changed)`);
  const oldTools = (old.tools ?? {}) as Json;
  for (const t of [...CODEX_PROMPT_TOOLS, ...CODEX_DEFAULT_PROMPT_TOOLS]) if (oldTools[t] !== undefined && !isObject(oldTools[t])) throw new McpSetupError(`mcp_servers.${SERVER_NAME}.tools.${t} in the Codex config is not a table; fix it by hand (nothing was changed)`);
  const { command: _c, args: _a, enabled: _e, tool_timeout_sec: _t, default_tools_approval_mode: _d, env: _env, tools: _tools, ...rest } = old;
  const next: Json = {
    command: want.command,
    args: want.args,
    tool_timeout_sec: want.toolTimeoutS,
    default_tools_approval_mode: want.defaultApproval,
    ...(old.enabled === true ? { enabled: true } : {}),
    ...rest,
    env: { ...((old.env ?? {}) as Json), ...want.env },
    tools: {
      ...Object.fromEntries(CODEX_PROMPT_TOOLS.map((t) => [t, { ...((oldTools[t] ?? {}) as Json), approval_mode: "prompt" }])),
      ...Object.fromEntries(CODEX_DEFAULT_PROMPT_TOOLS.map((t) => [t, { approval_mode: "prompt", ...((oldTools[t] ?? {}) as Json) }])),
      ...Object.fromEntries(Object.entries(oldTools).filter(([t]) => !(CODEX_PROMPT_TOOLS as readonly string[]).includes(t) && !isDefaultOnly(t))),
    },
  };

  // Keep the file's line ending: lines keep their own "\r", the new block gets the file's.
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const newline = source.endsWith("\n");
  const body = source.endsWith(eol) ? source.slice(0, -eol.length) : newline ? source.slice(0, -1) : source;
  const lines = body.split("\n");
  const bare = (line: string) => line.replace(/\r$/, "");
  const header = lines.map((line) => {
    const m = HEADER.exec(bare(line));
    if (!m || (m[1] === "[[") !== (m[3] === "]]")) return undefined;
    return headerPath(m[2]!) ?? [];
  });
  const ours = (i: number) => header[i]?.[0] === "mcp_servers" && header[i]?.[1] === SERVER_NAME;
  const drop = new Set<number>();
  let at = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!ours(i)) continue;
    let end = i + 1;
    while (end < lines.length && header[end] === undefined) end++;
    // Blank and comment lines right before another table, or at the end of the file, are not the entry's; before one of the entry's own tables they are.
    let last = end - 1;
    if (end === lines.length || !ours(end)) while (last > i && /^\s*(#.*)?$/.test(bare(lines[last]!))) last--;
    let start = i;
    if (start > 0 && MARKER.test(bare(lines[start - 1]!))) start--;
    if (at < 0) at = start;
    for (let k = start; k <= last; k++) drop.add(k);
  }
  const cannot = () => new McpSetupError(`the Codex config defines mcp_servers.${SERVER_NAME} in a form this cannot rewrite in place (for example inline or as dotted keys); edit it by hand (nothing was changed)`);
  if (at < 0) throw cannot();
  const block = `# Updated by \`pylot mcp install codex --update\`\n${stringifyToml({ mcp_servers: { [SERVER_NAME]: next } }).trimEnd()}`.split("\n").map((line) => (eol === "\r\n" ? `${line}\r` : line));
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (i === at) {
      out.push(...block);
      const following = lines.slice(i).findIndex((_, k) => !drop.has(i + k));
      if (following >= 0 && lines[i + following]!.trim() !== "") out.push(eol === "\r\n" ? "\r" : "");
    }
    if (!drop.has(i)) out.push(lines[i]!);
  }
  const text = `${out.join("\n")}${newline ? eol : ""}`;

  // The result must parse, keep every value outside the entry, and hold exactly the planned entry.
  let after: Json;
  try {
    after = plain(parseToml(text)) as Json;
  } catch {
    throw cannot();
  }
  const outside = (d: Json) => {
    const c = structuredClone(d);
    if (isObject(c.mcp_servers)) delete c.mcp_servers[SERVER_NAME];
    return c;
  };
  if (!isObject(after.mcp_servers) || !isDeepStrictEqual(after.mcp_servers[SERVER_NAME], next) || !isDeepStrictEqual(outside(after), outside(plain(doc) as Json))) throw cannot();
  const check = codexRegistration(after);
  if (!check || differing(check, want).length) throw cannot();
  return { action: "update", text, ...changeList(old, next, MANAGED.codex) };
}

// ---- Claude Code (JSON) -------------------------------------------------------

export function parseClaudeConfig(text: string): Json {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new McpSetupError("the Claude Code config is not valid JSON; fix it by hand (nothing was changed)");
  }
  if (!isObject(doc)) throw new McpSetupError("the Claude Code config is not a JSON object; fix it by hand (nothing was changed)");
  return doc;
}

export function claudeRegistration(doc: Json): Registration | undefined {
  const servers = doc.mcpServers;
  if (servers === undefined) return undefined;
  if (!isObject(servers)) throw new McpSetupError("mcpServers in the Claude Code config is not an object; fix it by hand (nothing was changed)");
  const e = servers[SERVER_NAME];
  if (e === undefined) return undefined;
  if (!isObject(e)) throw new McpSetupError(`mcpServers.${SERVER_NAME} in the Claude Code config is not an object; fix it by hand (nothing was changed)`);
  const env = isObject(e.env) ? (Object.fromEntries(Object.entries(e.env).filter(([, v]) => typeof v === "string")) as Record<string, string>) : {};
  // A non-stdio entry (http, sse) is a different server under our name: a mismatch, never a match.
  const stdio = e.type === undefined || e.type === "stdio";
  return { command: stdio ? (str(e.command) ?? "") : "", args: stdio ? (strList(e.args) ?? []) : [], env, enabled: true };
}

function claudeEntry(l: Launch): Json {
  return { type: "stdio", command: l.command, args: l.args, env: {} };
}

/** Indentation of an existing JSON file (Claude Code writes 2 spaces); 2 when it cannot be told. */
function indentOf(text: string): string | number {
  return /^\{\n(\t| +)"/.exec(text)?.[1] ?? 2;
}

export function planClaude(source: string | undefined, l: Launch, o: PlanOptions = {}): Plan {
  const want: Registration = { command: l.command, args: l.args, env: {}, enabled: true };
  if (source === undefined) return { action: "create", text: `${JSON.stringify({ mcpServers: { [SERVER_NAME]: claudeEntry(l) } }, null, 2)}\n` };
  const doc = parseClaudeConfig(source);
  const have = claudeRegistration(doc);
  if (have) {
    const d = differing(have, want);
    if (!d.length) return { action: "noop" };
    if (o.update) {
      const old = (doc.mcpServers as Json)[SERVER_NAME] as Json;
      if (!have.command) throw new McpSetupError(`mcpServers.${SERVER_NAME} in the Claude Code config is not a stdio command; remove it by hand (claude mcp remove ${SERVER_NAME} --scope user), then run this again (nothing was changed)`);
      if (old.env !== undefined && !isObject(old.env)) throw new McpSetupError(`mcpServers.${SERVER_NAME}.env in the Claude Code config is not an object; fix it by hand (nothing was changed)`);
      // Existing keys keep their place; env and anything else install does not manage are kept as they are.
      const next: Json = { ...old, type: "stdio", command: l.command, args: l.args, env: old.env ?? {} };
      const doc2 = { ...doc, mcpServers: { ...(doc.mcpServers as Json), [SERVER_NAME]: next } };
      const text = `${JSON.stringify(doc2, null, indentOf(source))}${source.endsWith("\n") ? "\n" : ""}`;
      return { action: "update", text, ...changeList(old, next, [...MANAGED["claude-code"], "env"]) };
    }
    throw new McpSetupError(`the Claude Code config already has mcpServers.${SERVER_NAME} with different ${d.join(", ")}; run this again with --update to replace it with the current registration (backed up first; --dry-run shows the changes), or remove it by hand (claude mcp remove ${SERVER_NAME} --scope user) (nothing was changed)`);
  }
  const servers = isObject(doc.mcpServers) ? doc.mcpServers : {};
  const next = { ...doc, mcpServers: { ...servers, [SERVER_NAME]: claudeEntry(l) } };
  return { action: "append", text: `${JSON.stringify(next, null, indentOf(source))}${source.endsWith("\n") || source === "" ? "\n" : ""}` };
}

// ---- locations ---------------------------------------------------------------

/** Codex's user config: $CODEX_HOME/config.toml, else ~/.codex/config.toml. */
export function codexConfigPath(env: Record<string, string | undefined>, home: string): string {
  return join(env.CODEX_HOME || join(home, ".codex"), "config.toml");
}

/** Claude Code's user-scope MCP servers live in .claude.json: under $CLAUDE_CONFIG_DIR when set, else in the home directory. */
export function claudeConfigPath(env: Record<string, string | undefined>, home: string): string {
  return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

export function configPath(client: ClientId, env: Record<string, string | undefined>, home: string): string {
  return client === "codex" ? codexConfigPath(env, home) : claudeConfigPath(env, home);
}

export function plan(client: ClientId, source: string | undefined, l: Launch, o: PlanOptions = {}): Plan {
  return client === "codex" ? planCodex(source, l, o) : planClaude(source, l, o);
}

/** Where the entry sits in a client's config, for messages. */
export const entryName = (client: ClientId) => (client === "codex" ? `mcp_servers.${SERVER_NAME}` : `mcpServers.${SERVER_NAME}`);

/** The block a dry run shows for what would be added. */
export function preview(client: ClientId, l: Launch): string {
  return client === "codex" ? codexBlock(l) : `${JSON.stringify({ mcpServers: { [SERVER_NAME]: claudeEntry(l) } }, null, 2)}\n`;
}

export function readRegistration(client: ClientId, text: string): Registration | undefined {
  return client === "codex" ? codexRegistration(parseCodexConfig(text)) : claudeRegistration(parseClaudeConfig(text));
}

export const expectedRegistration = (client: ClientId, l: Launch): Registration => (client === "codex" ? codexDesired(l) : { command: l.command, args: l.args, env: {}, enabled: true });
export { differing as registrationDifferences };
