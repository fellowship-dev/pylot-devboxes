import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { dirname, relative, sep } from "node:path";

/**
 * Side-effect seams. Everything the runtime does to the machine goes through
 * these interfaces so the supervisor, persistence and credential helper are
 * unit-testable without processes, git or a real filesystem.
 */

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Run as this user and group (requires a root parent). */
  uid?: number;
  gid?: number;
}

/** A non-root user the agent, its git and its hooks run as. */
export interface AgentUser {
  uid: number;
  gid: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a program with an argument vector (never through a shell unless the caller passes `sh -c`). */
export type Exec = (command: string, args: string[], options?: ExecOptions) => Promise<ExecResult>;

export class ExecError extends Error {
  constructor(
    readonly command: string,
    readonly result: ExecResult,
  ) {
    super(`${command} exited ${result.code}: ${tail(result.stderr || result.stdout)}`);
    this.name = "ExecError";
  }
}

/** Run and require exit code 0. */
export async function run(exec: Exec, command: string, args: string[], options?: ExecOptions): Promise<ExecResult> {
  const res = await exec(command, args, options);
  if (res.code !== 0) throw new ExecError(`${command} ${args[0] ?? ""}`.trim(), res);
  return res;
}

export function tail(text: string, max = 500): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(t.length - max)}` : t;
}

export interface Fs {
  exists(path: string): Promise<boolean>;
  readFile(path: string): Promise<Uint8Array>;
  /**
   * Creates parent directories. `mode` applies to newly created and existing
   * files. `owner` is applied to the file and to any directories it created.
   */
  writeFile(path: string, data: string | Uint8Array, mode?: number, owner?: AgentUser): Promise<void>;
  rm(path: string): Promise<void>;
}

export interface Logger {
  info(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: (msg, fields) => console.log(JSON.stringify({ level: "info", msg, ...fields })),
  error: (msg, fields) => console.error(JSON.stringify({ level: "error", msg, ...fields })),
};

export const silentLogger: Logger = { info: () => {}, error: () => {} };

export const nodeFs: Fs = {
  async exists(path) {
    try {
      await fsp.access(path);
      return true;
    } catch {
      return false;
    }
  },
  async readFile(path) {
    return new Uint8Array(await fsp.readFile(path));
  },
  async writeFile(path, data, mode, owner) {
    const parent = dirname(path);
    const created = await fsp.mkdir(parent, { recursive: true, mode: 0o700 });
    await fsp.writeFile(path, data, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await fsp.chmod(path, mode);
    if (!owner) return;
    await fsp.chown(path, owner.uid, owner.gid);
    if (created === undefined) return;
    // Every directory from the first one mkdir created down to the parent.
    let dir = created;
    await fsp.chown(dir, owner.uid, owner.gid);
    for (const part of relative(created, parent).split(sep).filter(Boolean)) {
      dir = `${dir}${sep}${part}`;
      await fsp.chown(dir, owner.uid, owner.gid);
    }
  },
  async rm(path) {
    await fsp.rm(path, { force: true, recursive: true });
  },
};

export const nodeExec: Exec = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? (process.env as Record<string, string>),
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
      timeout: options.timeoutMs,
      ...(options.uid === undefined ? {} : { uid: options.uid }),
      ...(options.gid === undefined ? {} : { gid: options.gid }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") resolve({ code: 127, stdout, stderr: `${command}: not found` });
      else reject(err);
    });
    child.on("close", (code, sig) => resolve({ code: code ?? (sig ? 128 : 1), stdout, stderr }));
    // A child may exit without reading stdin (e.g. `id -u`); EPIPE there must not crash the runtime.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });

/**
 * The environment hooks, bakes and the agent start from: everything the image
 * declares (Dockerfile ENV such as GEM_HOME or JAVA_HOME), minus credentials,
 * the runtime's own settings and per-user values the runtime sets itself.
 */
const PRIVATE_ENV = /^(AWS_|ECS_|DEVBOX_|RUNTIME_API_TOKEN$|PYLOT_RUNTIME_CONTROL_TOKEN$|ANTHROPIC_|CLAUDE_|OPENAI_|CODEX_|GITHUB_TOKEN$|GH_TOKEN$|HOME$|USER$|LOGNAME$|PWD$|OLDPWD$|SHLVL$|_$)/;

/**
 * The local provider's runtime bearer, removed from `env` so no child (agent,
 * services, hooks, git) can inherit it: spawns without an explicit env inherit
 * process.env. Empty means unset.
 */
export function takeRuntimeApiToken(env: NodeJS.ProcessEnv): string | undefined {
  const token = env.RUNTIME_API_TOKEN;
  delete env.RUNTIME_API_TOKEN;
  return token || undefined;
}

export function imageEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && !PRIVATE_ENV.test(e[0])));
}
