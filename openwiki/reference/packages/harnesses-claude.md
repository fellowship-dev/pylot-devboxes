---
type: reference
title: "@pylot-devboxes/harness-claude"
sources:
  - resource: repo://packages/harnesses/claude/src/parse.ts
  - resource: repo://packages/runtime/src/turns.ts
---
# @pylot-devboxes/harness-claude

Runs one turn of [Claude Code](https://docs.claude.com/en/docs/claude-code) headlessly and translates its `stream-json` output into `HarnessEvent`s. Shared spawning, JSONL and turn rules: [harness-kit](harnesses-kit.md).

```ts
import { createClaudeHarness } from "@pylot-devboxes/harness-claude";
const harness = createClaudeHarness({ spawn }); // options: { spawn?, bin? }
```

## Command line

Verified against Claude Code 2.1.285 (`--help`); Lambda images now pin 2.1.296 (`DEFAULT_CLAUDE_CODE_VERSION`):

```
claude -p --output-format stream-json --verbose --dangerously-skip-permissions [--model M] [--resume SID] -- <prompt>
```

- `--` stops a prompt that begins with `-` from being parsed as a flag.
- Claude refuses `--dangerously-skip-permissions` as root, so the runtime runs the CLI as a non-root user.

## Native subscription access

First release requires direct `claudeOauthToken` subscription authentication through `CLAUDE_CODE_OAUTH_TOKEN`. API-only input rejects explicitly. A proxy request is accepted only as a scoped inference grant: `PYLOT_INFERENCE_MODEL` set, a token and an `https://` broker URL. It then sets `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_MODEL` and no OAuth token. Any other proxy request rejects. Inherited provider credentials and endpoints are stripped. The CLI receives `DISABLE_TELEMETRY=1` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

The token is set only in the harness process's environment; `files()` writes no `~/.claude/.credentials.json`. Claude Code itself strips `CLAUDE_CODE_OAUTH_TOKEN` (and its file-descriptor variants) from the environment of Bash-tool commands, independently of `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` (checked in 2.1.302), and hooks, services and operator execs never receive it. A nested `claude -p` launched inside the devbox is therefore `Not logged in`; this is unsupported by design (issue #10). Supported alternatives are in the pylot-cli skill, "Nested model calls".

The owner must provision a genuine dedicated Claude subscription OAuth token and verify live entitlement. Synthetic unit tests do not establish entitlement or recovery acceptance.

## Event mapping

| Claude `stream-json` | HarnessEvent |
|---|---|
| `system`/`init` | `session` |
| `assistant` text block | `text` |
| `assistant` `tool_use` block | `tool_use` (`id`, `name`, `input`) |
| `user` `tool_result` block | `tool_result` (`id`, `name`, `isError`, `output`) |
| `result` usage | `usage` |
| `result` with `is_error` | `error` |
| subagent `tool_use` / `tool_result` (`parent_tool_use_id` set) | trace-only `child_tool_use` / `child_tool_result` with `agentId` = the parent tool use id (never stored in a turn, streamed or summed; only the agent traces see them) |
| subagent text and usage, `thinking`, `rate_limit_event` | ignored |

Usage: Claude reports `cache_read_input_tokens` and `cache_creation_input_tokens` separately (`cacheReadTokens`, `cacheWriteTokens`) plus `total_cost_usd`. The result's tokens count this process's API calls only, so they are per turn. `total_cost_usd` is the session's running total: Claude Code restores the cost state saved in the transcript on `--resume` and keeps adding to it (verified with 2.1.302; a turn that fails before any API call reports the previous total unchanged). The harness emits `sessionTotal.costUsd`. The [runtime](runtime.md) subtracts the previous cost for the same session. An unchanged total means zero. Missing prior cost on resume leaves the delta unknown until a new baseline is available.

## Fixtures

| File | Source |
|---|---|
| `src/__fixtures__/text-only.real.jsonl` | Recorded from Claude Code 2.1.285 (`--model haiku`). IDs, signatures and cwd are placeholders; tool list trimmed. |
| `src/__fixtures__/tool-use.synthetic.jsonl` | Hand-written in the recorded schema. |

Refresh the fixtures whenever the pinned CLI version changes.
