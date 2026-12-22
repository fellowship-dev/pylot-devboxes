import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

/**
 * The guided parts of `pylot devbox init`: deploying the stack bundled with
 * this CLI and capturing model logins. Everything that touches the terminal,
 * child processes or the filesystem goes through OnboardEnv, so init stays
 * testable.
 */

/** The aws-cdk CLI that deploys the bundled assembly. Checked against a deployed stack with `cdk diff` before a bump. */
export const CDK_CLI_VERSION = "2.1146.0";
/** The namespace the bundled assembly was synthesized for (it is part of every resource name). */
export const BUNDLED_NAMESPACE = "pylot-devboxes";
/** "Max allocated ARM_64 MicroVM memory" (matches the lambda-microvm provider). */
export const QUOTA_SERVICE_CODE = "lambda";
export const QUOTA_CODE = "L-CD1C0CC4";
/** Below this many GB, two or three devboxes fill the region. */
export const LOW_QUOTA_GB = 16;

export type CodexLogin = { ok: true; authJson: string; dispose(): void } | { ok: false; message: string };

export interface OnboardEnv {
  /** stdin and stdout are terminals: prompts and interactive login UIs work. */
  interactive: boolean;
  /** A y/N question; false unless answered yes. */
  ask(question: string): Promise<boolean>;
  /** On a terminal, prompts and reads one line without echo; otherwise reads all of stdin. */
  readSecret(prompt: string): Promise<string>;
  readFile(path: string): string;
  /** Runs a command with inherited stdio and resolves to its exit code (127 when it cannot start). */
  run(cmd: string, args: string[], env?: Record<string, string | undefined>, cwd?: string): Promise<number>;
  /** The cloud assembly bundled with this CLI, when present. */
  assemblyDir: string | undefined;
  /** The bootstrap stack version the bundled assembly requires. */
  requiredBootstrapVersion: number;
  /**
   * A private copy of the assembly to deploy from: cdk writes locks and asset
   * zips into it, and the installed package may be read-only or shared.
   */
  stageAssembly(): { dir: string; cleanup(): void };
  /** A native `codex login --device-auth` in a fresh private home. */
  codexLogin(): Promise<CodexLogin>;
}

/** `npx` arguments for a pinned aws-cdk command. */
export function cdkArgs(...args: string[]): string[] {
  return ["--yes", `aws-cdk@${CDK_CLI_VERSION}`, ...args, "--no-notices"];
}

/** Why a Claude token cannot be stored, or undefined when it looks like a `claude setup-token` token. */
export function claudeTokenError(token: string): string | undefined {
  if (!token) return "no token given";
  if (token.startsWith("sk-ant-api")) return "that is an Anthropic API key; API keys are not supported yet (issue #6). Use the token from `claude setup-token`";
  // Real tokens are sk-ant-oat01- plus 95 characters; a much shorter one was cut by a line wrap while pasting.
  if (!/^sk-ant-oat\d+-[A-Za-z0-9_-]{80,}$/.test(token)) return "not a whole `claude setup-token` token (expected sk-ant-oat01- and about 95 more characters; if the paste wrapped, use --claude-token-file)";
  return undefined;
}

/**
 * Why a Codex auth.json cannot be stored, or undefined when it is a genuine
 * managed ChatGPT login (the rules of scripts/provision-native-auth.mjs).
 */
export function codexAuthError(raw: string): string | undefined {
  let auth: { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: Record<string, unknown> };
  try {
    auth = JSON.parse(raw) as typeof auth;
  } catch {
    return "the native login did not produce valid JSON";
  }
  const tokens = auth.tokens;
  if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || !tokens) return "the native login is not a ChatGPT login";
  if (["access_token", "refresh_token", "id_token", "account_id"].some((k) => typeof tokens[k] !== "string" || !(tokens[k] as string).trim()) || tokens.refresh_token === "devbox-no-refresh") {
    return "the native login has no genuine refresh credentials";
  }
  return undefined;
}

// ---- node implementations -----------------------------------------------

export function nodeOnboardEnv(): OnboardEnv {
  const interactive = !!process.stdin.isTTY && !!process.stdout.isTTY;
  const bundled = fileURLToPath(new URL("../assembly/", import.meta.url));
  const present = existsSync(join(bundled, "manifest.json"));
  return {
    interactive,
    async ask(question) {
      if (!interactive) return false;
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
      } finally {
        rl.close();
      }
    },
    readSecret,
    readFile: (path) => readFileSync(path, "utf8"),
    run,
    assemblyDir: present ? bundled : undefined,
    requiredBootstrapVersion: present ? requiredBootstrapVersion(bundled) : 0,
    stageAssembly() {
      const work = mkdtempSync(join(tmpdir(), "pylot-assembly-"));
      const dir = join(work, "assembly");
      cpSync(bundled, dir, { recursive: true });
      return { dir, cleanup: () => rmSync(work, { recursive: true, force: true }) };
    },
    codexLogin: () => nodeCodexLogin(),
  };
}

/** The highest bootstrap version any artifact of the assembly requires (CDK's own deploy check). */
function requiredBootstrapVersion(dir: string): number {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { artifacts?: Record<string, { properties?: { requiresBootstrapStackVersion?: number } }> };
  return Math.max(0, ...Object.values(manifest.artifacts ?? {}).map((a) => a.properties?.requiresBootstrapStackVersion ?? 0));
}

function run(cmd: string, args: string[], env?: Record<string, string | undefined>, cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: "inherit", env: { ...process.env, ...env }, ...(cwd ? { cwd } : {}) });
    child.once("error", () => resolve(127));
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 130 : 1)));
  });
}

async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (err?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };
    // A pasted token that wrapped arrives as one chunk with line breaks inside: only Enter at the end of a chunk submits.
    const onData = (s: string) => {
      const ends = /[\r\n]$/.test(s);
      for (const ch of s) {
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\r" || ch === "\n") continue;
        if (ch === "\u007f" || ch === "\b") buf = buf.slice(0, -1);
        else buf += ch;
      }
      if (ends) done();
    };
    stdin.on("data", onData);
  });
}

/**
 * Device login in a fresh 0700 home with file-backed ChatGPT auth, never the
 * desktop login. dispose() removes the home: after the secret is stored it is
 * the only copy, so no second Codex can refresh the same login. A failed
 * login, an exit or a signal removes it too.
 */
async function nodeCodexLogin(): Promise<CodexLogin> {
  const work = mkdtempSync(join(tmpdir(), "pylot-codex-login-"));
  chmodSync(work, 0o700);
  const dispose = () => {
    rmSync(work, { recursive: true, force: true });
    process.off("exit", dispose);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
  // Ctrl-C or a kill while the login or the store is in flight must not leave a refreshable login behind.
  const onSignal = (signal: NodeJS.Signals) => {
    dispose();
    process.kill(process.pid, signal);
  };
  process.once("exit", dispose);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const home = join(work, "home");
  const codexHome = join(work, "codex");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(codexHome, { mode: 0o700 });
  writeFileSync(join(codexHome, "config.toml"), 'cli_auth_credentials_store = "file"\nforced_login_method = "chatgpt"\n', { mode: 0o600, flag: "wx" });
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, ".config") };
  for (const k of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "CODEX_REFRESH_TOKEN_URL_OVERRIDE"]) delete env[k];
  const code = await new Promise<number>((resolve) => {
    const child = spawn("codex", ["login", "--device-auth"], { stdio: "inherit", cwd: work, env });
    child.once("error", () => resolve(127));
    child.once("exit", (c, signal) => resolve(c ?? (signal ? 130 : 1)));
  });
  const authFile = join(codexHome, "auth.json");
  if (code !== 0 || !existsSync(authFile)) {
    dispose();
    if (code === 127) return { ok: false, message: "the codex CLI was not found: install Codex (npm i -g @openai/codex) and run again" };
    return { ok: false, message: code !== 0 ? `codex login exited ${code}; run again` : "codex login finished without writing auth.json" };
  }
  chmodSync(authFile, 0o600);
  return { ok: true, authJson: readFileSync(authFile, "utf8"), dispose };
}
