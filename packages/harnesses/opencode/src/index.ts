import { join } from "node:path";
import { BROKER_ROUTES, HarnessCredentialError } from "@pylot-devboxes/core";
import type { AgentHarness, HarnessAccess, HarnessContext, HarnessEvent, Spawner, TurnRequest } from "@pylot-devboxes/core";
import { joinUrl, nodeSpawner, streamTurn } from "@pylot-devboxes/harness-kit";
import { createOpenCodeParser } from "./parse.js";

export { createOpenCodeParser } from "./parse.js";

export interface OpenCodeHarnessOptions {
  /** Process spawner; defaults to node:child_process (stdin closed, which `opencode run` needs). Inject a fake in tests. */
  spawn?: Spawner;
  /** CLI binary; defaults to `opencode` on PATH. */
  bin?: string;
}

/** Model families the harness can route, keyed by the provider prefix of a recipe model (`anthropic/...`). */
export type OpenCodeFamily = "anthropic" | "openai";

/** OpenCode provider ids the harness defines; nothing else is enabled. */
export const PROVIDER_IDS: Record<OpenCodeFamily, string> = { anthropic: "devbox-anthropic", openai: "devbox-openai" };

/** Used when neither the turn nor the recipe names a model. */
export const DEFAULT_OPENCODE_MODEL = "anthropic/claude-sonnet-4-5";

/** Proxy mode: the session token, referenced from the config as `{env:DEVBOX_LLM_TOKEN}`. */
export const PROXY_TOKEN_VAR = "DEVBOX_LLM_TOKEN";
/** Direct mode: one variable per family, referenced from the config. */
export const DIRECT_KEY_VARS: Record<OpenCodeFamily, string> = { anthropic: "DEVBOX_ANTHROPIC_API_KEY", openai: "DEVBOX_OPENAI_API_KEY" };

const DIRECT_BASE_URLS: Record<OpenCodeFamily, string> = { anthropic: "https://api.anthropic.com/v1", openai: "https://api.openai.com/v1" };
const SDK_PACKAGES: Record<OpenCodeFamily, string> = { anthropic: "@ai-sdk/anthropic", openai: "@ai-sdk/openai" };
const FAMILIES: readonly OpenCodeFamily[] = ["anthropic", "openai"];

/** Every inherited variable that could carry a credential, an endpoint or an OpenCode config override. */
const STRIPPED_PREFIXES = ["ANTHROPIC_", "OPENAI_", "OPENCODE_", "CLAUDE_CODE_", "CODEX_"] as const;
const STRIPPED_VARS = [PROXY_TOKEN_VAR, ...Object.values(DIRECT_KEY_VARS)];

/** No self-update, no models.dev fetch, no share links. */
const QUIET_ENV = { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_SHARE: "1" } as const;

/** XDG base directories under the harness home, so config, sessions and caches never land elsewhere. */
export function openCodeDirs(home: string): { config: string; data: string; cache: string; state: string } {
  return { config: join(home, ".config"), data: join(home, ".local", "share"), cache: join(home, ".cache"), state: join(home, ".local", "state") };
}

/** `$XDG_CONFIG_HOME/opencode/opencode.json`. */
export const openCodeConfigPath = (home: string): string => join(openCodeDirs(home).config, "opencode", "opencode.json");

export function openCodeEnvironment(access: HarnessAccess, ctx: HarnessContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(ctx.base)) {
    if (STRIPPED_VARS.includes(k) || STRIPPED_PREFIXES.some((p) => k.startsWith(p))) continue;
    env[k] = v;
  }
  const dirs = openCodeDirs(ctx.home);
  Object.assign(env, { HOME: ctx.home, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_CACHE_HOME: dirs.cache, XDG_STATE_HOME: dirs.state }, QUIET_ENV);
  if (access.mode === "proxy") {
    env[PROXY_TOKEN_VAR] = access.token;
    return env;
  }
  const keys = directKeys(access);
  for (const family of FAMILIES) if (keys[family]) env[DIRECT_KEY_VARS[family]] = keys[family];
  return env;
}

/**
 * The global config: one custom provider per family (the only enabled
 * providers), permissions allowed for headless runs. Models are declared per
 * turn through OPENCODE_CONFIG_CONTENT, because OpenCode only accepts models
 * a custom provider lists and `files()` does not know the turn's model.
 */
export function openCodeFiles(access: HarnessAccess, ctx: HarnessContext): Record<string, string> {
  const provider: Record<string, unknown> = {};
  if (access.mode === "proxy") {
    provider[PROVIDER_IDS.anthropic] = {
      npm: SDK_PACKAGES.anthropic,
      name: "devbox broker (Anthropic)",
      // The Anthropic SDK appends /messages, so the base URL ends in /v1; authToken is sent as a bearer token.
      options: { baseURL: joinUrl(access.baseUrl, `${BROKER_ROUTES.llm.anthropic}/v1`), authToken: `{env:${PROXY_TOKEN_VAR}}` },
    };
    provider[PROVIDER_IDS.openai] = {
      npm: SDK_PACKAGES.openai,
      name: "devbox broker (OpenAI)",
      // The OpenAI SDK appends /responses; the broker's openai route already maps to api.openai.com/v1.
      options: { baseURL: joinUrl(access.baseUrl, BROKER_ROUTES.llm.openai), apiKey: `{env:${PROXY_TOKEN_VAR}}` },
    };
  } else {
    const keys = directKeys(access);
    for (const family of FAMILIES) {
      if (!keys[family]) continue;
      provider[PROVIDER_IDS[family]] = {
        npm: SDK_PACKAGES[family],
        name: `devbox direct (${family})`,
        options: { baseURL: DIRECT_BASE_URLS[family], apiKey: `{env:${DIRECT_KEY_VARS[family]}}` },
      };
    }
  }
  const config = {
    $schema: "https://opencode.ai/config.json",
    autoupdate: false,
    share: "disabled",
    permission: "allow",
    enabled_providers: Object.keys(provider),
    provider,
  };
  return { [openCodeConfigPath(ctx.home)]: `${JSON.stringify(config, null, 2)}\n` };
}

function directKeys(access: Extract<HarnessAccess, { mode: "direct" }>): Partial<Record<OpenCodeFamily, string>> {
  const { anthropicApiKey, openaiApiKey } = access.credentials;
  if (!anthropicApiKey && !openaiApiKey) throw new HarnessCredentialError("opencode", "needs anthropicApiKey or openaiApiKey");
  return { ...(anthropicApiKey ? { anthropic: anthropicApiKey } : {}), ...(openaiApiKey ? { openai: openaiApiKey } : {}) };
}

export interface OpenCodeModel {
  family: OpenCodeFamily;
  /** Model id within the provider, e.g. `claude-sonnet-4-5`. */
  id: string;
  /** What `-m` gets, e.g. `devbox-anthropic/claude-sonnet-4-5`. */
  qualified: string;
}

/**
 * Recipe models use OpenCode's `provider/model` syntax with the upstream
 * provider (`anthropic/claude-sonnet-4-5`, `openai/gpt-5`); the harness maps
 * them onto its own providers. `devbox-<family>/...` is accepted as is.
 */
export function openCodeModel(model: string | undefined): OpenCodeModel {
  const value = model ?? DEFAULT_OPENCODE_MODEL;
  const slash = value.indexOf("/");
  const prefix = slash > 0 ? value.slice(0, slash) : "";
  const id = value.slice(slash + 1);
  const family = FAMILIES.find((f) => prefix === f || prefix === PROVIDER_IDS[f]);
  if (!family || !id) throw new Error(`opencode model "${value}" must be anthropic/<model> or openai/<model>`);
  return { family, id, qualified: `${PROVIDER_IDS[family]}/${id}` };
}

/** Per-turn config, merged last by OpenCode: declares the model and keeps the title/summary model in the same family. */
export function turnConfig(model: OpenCodeModel): string {
  return JSON.stringify({ model: model.qualified, small_model: model.qualified, provider: { [PROVIDER_IDS[model.family]]: { models: { [model.id]: {} } } } });
}

export function openCodeArgs(request: Pick<TurnRequest, "prompt" | "sessionId">, model: OpenCodeModel): string[] {
  // `--title` without a value names the session after the prompt instead of asking the model for a title.
  const args = ["run", "--format", "json", "--auto", "--title", "-m", model.qualified];
  if (request.sessionId) args.push("-s", request.sessionId);
  // `--` keeps a prompt that starts with "-" from being read as a flag.
  args.push("--", request.prompt);
  return args;
}

export function createOpenCodeHarness(opts: OpenCodeHarnessOptions = {}): AgentHarness {
  const spawn = opts.spawn ?? nodeSpawner;
  const bin = opts.bin ?? "opencode";
  return {
    id: "opencode",
    environment: openCodeEnvironment,
    files: openCodeFiles,
    // The SQLite session store (opencode.db) lives here.
    sessionDirs: (home) => [join(openCodeDirs(home).data, "opencode")],
    // Spawns on first iteration, not when runTurn is called.
    async *runTurn(request: TurnRequest, env: Record<string, string>): AsyncGenerator<HarnessEvent> {
      let model: OpenCodeModel;
      try {
        model = openCodeModel(request.model);
      } catch (err) {
        yield* refuse((err as Error).message);
        return;
      }
      if (!env[PROXY_TOKEN_VAR] && !env[DIRECT_KEY_VARS[model.family]]) {
        yield* refuse(`opencode has no ${model.family} credential for model ${model.qualified}`);
        return;
      }
      // The spawner must give the CLI a closed stdin: `opencode run` waits forever on an open, non-TTY one.
      const proc = spawn(bin, openCodeArgs(request, model), { cwd: request.cwd, env: { ...env, OPENCODE_CONFIG_CONTENT: turnConfig(model) } });
      yield* streamTurn("opencode", proc, createOpenCodeParser(), request.signal);
    },
  };
}

function* refuse(message: string): Generator<HarnessEvent> {
  yield { type: "error", message };
  yield { type: "done", exitCode: 1 };
}
