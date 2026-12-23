---
type: reference
title: "@pylot-devboxes/harness-opencode"
---
# @pylot-devboxes/harness-opencode

> Status: parked. `opencode` is not a selectable harness: a recipe that names it fails validation (`harness` accepts `claude` or `codex`), the runtime does not register it, no image installs it and the release tarball leaves it out. This page describes the adapter source.

Runs one turn of [OpenCode](https://opencode.ai) (npm `opencode-ai`) headlessly and translates its `--format json` output into `HarnessEvent`s. Shared spawning, JSONL and turn rules: [harness-kit](harnesses-kit.md).

```ts
import { createOpenCodeHarness } from "@pylot-devboxes/harness-opencode";
const harness = createOpenCodeHarness({ spawn }); // options: { spawn?, bin? }
```

## Command line

Verified against opencode-ai 1.19.0 (`opencode run --help` and real runs):

```
opencode run --format json --auto --title -m devbox-<family>/<model> [-s <sessionID>] -- <prompt>
```

- **stdin must be closed.** With an open non-TTY stdin `opencode run` waits forever. The kit's node spawner gives every CLI an empty stdin (`stdio: "ignore"`); a custom `Spawner` must do the same.
- `--auto` approves every permission that is not explicitly denied; the config also sets `"permission": "allow"`.
- `--title` without a value names the session after the prompt, which skips the extra title request to the model.
- `--` stops a prompt that begins with `-` from being parsed as a flag.
- `-s` resumes a session. An unknown id exits 1 with `Error: Session not found` on stderr and no JSON.

## Models

Recipes use OpenCode's `provider/model` syntax with the upstream provider:

```yaml
harness:
  default: opencode
  models: { opencode: anthropic/claude-sonnet-4-5 }   # or openai/gpt-5
  versions: { opencode: 1.19.0 }                       # npm opencode-ai
```

The harness maps `anthropic/<m>` to `devbox-anthropic/<m>` and `openai/<m>` to `devbox-openai/<m>` (`devbox-*` ids are accepted as is). Any other provider fails the turn before spawning. Without a model it uses `anthropic/claude-sonnet-4-5`.

OpenCode only runs models that a custom provider lists, and `files()` does not know the turn's model. So each turn sets `OPENCODE_CONFIG_CONTENT` (which OpenCode merges last) to declare the model and set `model` and `small_model` to it, keeping any title or summary call in the same family and on the same route.

## Access modes

Both modes write `$XDG_CONFIG_HOME/opencode/opencode.json` (`<home>/.config/opencode/opencode.json`) with `autoupdate: false`, `share: "disabled"`, `permission: "allow"`, the harness's providers and `enabled_providers` listing only them. The environment drops every inherited `ANTHROPIC_*`, `OPENAI_*`, `OPENCODE_*`, `CLAUDE_CODE_*` and `CODEX_*` variable. It sets `HOME`, the XDG directories under the home, `OPENCODE_DISABLE_AUTOUPDATE=1`, `OPENCODE_DISABLE_MODELS_FETCH=1` and `OPENCODE_DISABLE_SHARE=1`.

| Mode | Environment | Providers |
|---|---|---|
| proxy (default) | `DEVBOX_LLM_TOKEN=<llm-scoped session token>` | `devbox-anthropic`: `@ai-sdk/anthropic`, `baseURL <broker>/v1/llm/anthropic/v1`, `authToken {env:DEVBOX_LLM_TOKEN}` (sent as `Authorization: Bearer`). `devbox-openai`: `@ai-sdk/openai`, `baseURL <broker>/v1/llm/openai`, `apiKey {env:DEVBOX_LLM_TOKEN}` (bearer) |
| direct | `DEVBOX_ANTHROPIC_API_KEY`, `DEVBOX_OPENAI_API_KEY` (whichever the broker returned) | the same providers against `https://api.anthropic.com/v1` / `https://api.openai.com/v1`, only for families with a key |

These URLs were checked against a local listener. The Anthropic SDK appends `/messages`, so its base ends in `/v1`. The OpenAI SDK uses the Responses API and appends `/responses`. The broker's `openai` route already maps to `api.openai.com/v1`, so its base has no extra `/v1`. Credentials never appear in the config file, which only holds `{env:...}` references.

Broker side: an `opencode` session may use the `anthropic` and `openai` LLM routes, which spend the `harness/claude` and `harness/codex` credentials. The `chatgpt` route stays Codex-only. Direct mode reads `harness/opencode` (`anthropicApiKey`, `openaiApiKey`). Claude OAuth tokens and ChatGPT logins cannot be used directly.

Unverified: whether a Claude Code OAuth token (`claudeOauthToken` in `harness/claude`) accepts OpenCode's requests through the proxy. The broker adds the OAuth beta header, but Anthropic may restrict these tokens to Claude Code. An Anthropic API key works.

## Sessions and first run

`sessionDirs` is `$XDG_DATA_HOME/opencode`, which holds the SQLite store `opencode.db`, logs and the per-project `repos` cache. Restoring it into a fresh devbox with the same home and working directory resumes the session; this was checked by copying the directory.

The AI SDK providers are bundled in the 1.19.0 binary, so no provider package is downloaded. In the background on every run, OpenCode `npm install`s `@opencode-ai/plugin@<its version>` into each writable config dir that does not already list it in `node_modules`, `package.json` and `package-lock.json`. No provider image pre-installs it, so the first run downloads it, and a failed download is only a warning.

Known 1.19.0 quirk: resuming a session that was created in a *different* working directory finished the turn but never exited. Devboxes keep the same paths across the lifetime cap, so this does not happen there. An abort still kills the process.

## Event mapping

Every line carries `sessionID`; there is no terminal event, so success means exit code 0.

| `opencode run --format json` | HarnessEvent |
|---|---|
| first `sessionID` seen | `session` |
| `text` (whole part, not deltas; the last one is `done.result`) | `text` |
| `tool_use` (emitted once the tool is `completed` or `error`) | `tool_use` (`id` = `callID`, `name` = `tool`, `input`) then `tool_result` (`isError` for `error`, `output` or `error` text) |
| `step_finish` `tokens`/`cost` | summed over the turn into one `usage` before `done` |
| `error` (`{name, data.message}`) | `error` (`"<name>: <message>"`) |
| `step_start`, `reasoning` | ignored |

Usage: `tokens.input` is already uncached, as the recorded Anthropic turn shows (`total` = input + output + cache read + cache write). `reasoning` is added to `outputTokens`. `cost` is 0 for models without pricing in the config, which covers every broker model, so `costUsd` appears only when it is positive.

## Fixtures

| File | Source |
|---|---|
| `src/__fixtures__/tool-use.real.jsonl` | Recorded from opencode-ai 1.19.0 in proxy mode against a local fake Anthropic server that streams a `bash` tool call, then text. |
| `src/__fixtures__/proxy-401.real.jsonl` | Recorded from opencode-ai 1.19.0 in proxy mode against a local listener that answers 401. |
| `src/__fixtures__/tool-error.synthetic.jsonl` | Hand-written from the recorded shapes: a failed tool (`state.error` is inferred, not recorded), reasoning tokens and cost. |

Re-record a turn against real models once broker credentials are available, and refresh the fixtures whenever the pinned CLI version changes.
