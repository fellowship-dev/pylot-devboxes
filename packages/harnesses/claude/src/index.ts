import { join } from "node:path";
import { BROKER_ROUTES, HarnessCredentialError } from "@pylot-devboxes/core";
import type { AgentHarness, HarnessAccess, HarnessContext, HarnessEvent, Spawner, TurnRequest } from "@pylot-devboxes/core";
import { nodeSpawner, streamTurn, without } from "@pylot-devboxes/harness-kit";
import { createClaudeParser } from "./parse.js";

export { createClaudeParser } from "./parse.js";

export interface ClaudeHarnessOptions {
  /** Process spawner; defaults to node:child_process. Inject a fake in tests. */
  spawn?: Spawner;
  /** CLI binary; defaults to `claude` on PATH. */
  bin?: string;
}

/** Every variable through which Claude Code accepts a credential or an endpoint. */
const CREDENTIAL_VARS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"] as const;

/** Turns off telemetry, error reporting, auto-update and other non-essential network calls. */
const QUIET_ENV = { DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } as const;

/**
 * Keep native subscriptions and scoped inference grants mutually exclusive.
 */
export function claudeEnvironment(access: HarnessAccess, ctx: HarnessContext): Record<string, string> {
  const env: Record<string, string> = { ...without(ctx.base, CREDENTIAL_VARS), HOME: ctx.home, ...QUIET_ENV };
  if (access.mode === "proxy") {
    const model = ctx.base.PYLOT_INFERENCE_MODEL;
    if (!model || !access.token || !access.baseUrl.startsWith("https://")) {
      throw new HarnessCredentialError("claude", "native direct subscription or scoped inference grant required");
    }
    env.ANTHROPIC_AUTH_TOKEN = access.token;
    env.ANTHROPIC_BASE_URL = access.baseUrl + BROKER_ROUTES.llm.anthropic;
    env.ANTHROPIC_MODEL = model;
    env.CLAUDE_CODE_SUBAGENT_MODEL = model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
  } else if (access.credentials.claudeOauthToken?.trim()) {
    env.CLAUDE_CODE_OAUTH_TOKEN = access.credentials.claudeOauthToken;

  } else {
    throw new HarnessCredentialError("claude", "requires claudeOauthToken for native subscription access");
  }
  return env;
}

export function claudeArgs(request: Pick<TurnRequest, "prompt" | "model" | "sessionId">): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"];
  if (request.model) args.push("--model", request.model);
  if (request.sessionId) args.push("--resume", request.sessionId);
  // `--` keeps a prompt that starts with "-" from being read as a flag.
  args.push("--", request.prompt);
  return args;
}

export function createClaudeHarness(opts: ClaudeHarnessOptions = {}): AgentHarness {
  const spawn = opts.spawn ?? nodeSpawner;
  const bin = opts.bin ?? "claude";
  return {
    id: "claude",
    environment: claudeEnvironment,
    files: () => ({}),
    sessionDirs: (home) => [join(home, ".claude", "projects")],
    // Spawns on first iteration, not when runTurn is called.
    async *runTurn(request: TurnRequest, env: Record<string, string>): AsyncGenerator<HarnessEvent> {
      const proc = spawn(bin, claudeArgs(request), { cwd: request.cwd, env });
      yield* streamTurn("claude", proc, createClaudeParser(), request.signal, request.filterStderr);
    },
  };
}
