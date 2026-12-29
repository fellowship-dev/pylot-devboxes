import { join } from "node:path";
import { HarnessCredentialError } from "@pylot-devboxes/core";
import type { AgentHarness, HarnessAccess, HarnessContext, HarnessEvent, Spawner, TurnRequest } from "@pylot-devboxes/core";
import { nodeSpawner, streamTurn, without } from "@pylot-devboxes/harness-kit";
import { renewCodexAuth } from "./renew.js";
import { createCodexParser } from "./parse.js";

export { createCodexParser } from "./parse.js";

/** Legacy option type retained for source compatibility; proxy access is rejected. */
export type CodexProxyBackend = "openai" | "chatgpt";

export interface CodexHarnessOptions {
  /** Process spawner; defaults to node:child_process. Inject a fake in tests. */
  spawn?: Spawner;
  /** CLI binary; defaults to `codex` on PATH. */
  bin?: string;
  proxyBackend?: CodexProxyBackend;
}

/** Every variable through which Codex accepts a credential or an endpoint. */
const CREDENTIAL_VARS = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL", "CODEX_REFRESH_TOKEN_URL_OVERRIDE", "DEVBOX_LLM_TOKEN"] as const;

/** Variable named by the proxy provider's `env_key`. */
export const PROXY_TOKEN_VAR = "DEVBOX_LLM_TOKEN";

const codexHome = (home: string): string => join(home, ".codex");

export function codexEnvironment(access: HarnessAccess, ctx: HarnessContext, backend: CodexProxyBackend = "openai"): Record<string, string> {
  const env: Record<string, string> = { ...without(ctx.base, CREDENTIAL_VARS), HOME: ctx.home, CODEX_HOME: codexHome(ctx.home) };
  if (access.mode !== "direct") throw new HarnessCredentialError("codex", "native direct subscription access required");
  validateNativeLogin(access.credentials.codexAuthJson);
  return env;
}

/** `config.toml` (always, so no stale provider survives) and, for ChatGPT logins, `auth.json`. */
export function codexFiles(access: HarnessAccess, ctx: HarnessContext, backend: CodexProxyBackend = "openai", now = new Date()): Record<string, string> {
  const dir = codexHome(ctx.home);
  const config = join(dir, "config.toml");
  const auth = join(dir, "auth.json");
  const base = ["check_for_update_on_startup = false"];
  if (access.mode === "direct") {
    const raw = access.credentials.codexAuthJson;
    validateNativeLogin(raw);
    return { [config]: toml(base), [auth]: raw! };
  }
  throw new HarnessCredentialError("codex", "native direct subscription access required");
}

/** Native login validation never alters credentials or refresh timestamps. */
export function validateNativeLogin(raw: string | undefined): void {
  try {
    const auth = JSON.parse(raw!);
    const tokens = auth.tokens;
    if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || !tokens ||
      ["access_token", "refresh_token", "id_token", "account_id"].some(key => typeof tokens[key] !== "string" || !tokens[key].trim()) ||
      tokens.refresh_token === "devbox-no-refresh" || tokens.account_id === "devbox") throw new Error();
  } catch {
    throw new HarnessCredentialError("codex", "requires a genuine renewable ChatGPT login; reauthenticate the dedicated native stream");
  }
}



const toml = (lines: string[]): string => `${lines.join("\n")}\n`;

const COMMON_FLAGS = ["--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"];

export function codexArgs(request: Pick<TurnRequest, "prompt" | "model" | "sessionId">): string[] {
  const args = request.sessionId ? ["exec", "resume", ...COMMON_FLAGS] : ["exec", ...COMMON_FLAGS];
  if (request.model) args.push("-m", request.model);
  // `--` keeps a prompt (or session id) that starts with "-" from being read as a flag.
  args.push("--");
  if (request.sessionId) args.push(request.sessionId);
  args.push(request.prompt);
  return args;
}

export function createCodexHarness(opts: CodexHarnessOptions = {}): AgentHarness {
  const spawn = opts.spawn ?? nodeSpawner;
  const bin = opts.bin ?? "codex";
  const backend = opts.proxyBackend ?? "openai";
  return {
    id: "codex",
    environment: (access, ctx) => codexEnvironment(access, ctx, backend),
    files: (access, ctx) => codexFiles(access, ctx, backend),
    renewAuth: (request, env) => renewCodexAuth(spawn, bin, request, env),
    sessionDirs: (home) => [join(codexHome(home), "sessions")],
    // Spawns on first iteration, not when runTurn is called.
    async *runTurn(request: TurnRequest, env: Record<string, string>): AsyncGenerator<HarnessEvent> {
      const proc = spawn(bin, codexArgs(request), { cwd: request.cwd, env });
      yield* streamTurn("codex", proc, createCodexParser(), request.signal, request.filterStderr);
    },
  };
}
