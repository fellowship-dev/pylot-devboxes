---
type: reference
title: "@pylot-devboxes/harness-codex"
sources:
  - resource: repo://packages/harnesses/codex/src/parse.ts
  - resource: repo://packages/runtime/src/turns.ts
---
# @pylot-devboxes/harness-codex

Runs one turn of the [Codex CLI](https://github.com/openai/codex) headlessly and translates its `--json` output into `HarnessEvent`s. Shared spawning, JSONL and turn rules: [harness-kit](harnesses-kit.md).

```ts
import { createCodexHarness } from "@pylot-devboxes/harness-codex";
const harness = createCodexHarness({ spawn }); // options: { spawn?, bin?, proxyBackend?: "openai" | "chatgpt" }
```

## Command lines

Verified against codex-cli 0.147.0 (`--help` of each subcommand); Lambda images now pin 0.162.1 (`DEFAULT_CODEX_VERSION`):

```
codex exec        --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox [-m M] -- <prompt>
codex exec resume --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox [-m M] -- <SID> <prompt>
```

- `--` stops a prompt that begins with `-` from being parsed as a flag.
- `codex exec resume` takes the working directory from the spawn `cwd`. An unknown ID fails before any JSONL with `Error: thread/resume failed: no rollout found`, which appears in the `error` event.

## Native subscription access

First release supports direct ChatGPT subscription login only. API-only and proxy requests fail explicitly. The adapter preserves the genuine `auth.json` byte for byte, including `last_refresh`, ID, access and refresh tokens. Native Codex uses its normal endpoints and refresh flow; no custom provider, refresh override or key variables are generated.

Runtime bootstrap consumes one dedicated login once. Non-expiring broker stream custody rejects a second live writer. Transfer requires an operator-signed attestation that the predecessor actually terminated and the latest protected auth artifact. Missing or invalid restore requires explicit reauthentication; the original seed is never reused.

Auth is stored separately from session archives, with account, stream, devbox, generation and digest bindings. Auth upload is awaited after the process exits on successful, failed and aborted turns, before the next turn. An upload failure blocks further native use. This supports observed turn/checkpoint boundaries; an unobserved rotation immediately before VM loss still requires owner recovery. Live entitlement, expiry refresh and eight-hour recovery qualification are separate release gates.

`config.toml` sets `check_for_update_on_startup = false`; it carries no provider endpoint override.

## Event mapping

| Codex `--json` | HarnessEvent |
|---|---|
| `thread.started` | `session` |
| `item.completed` `agent_message` (last one is `done.result`) | `text` |
| `item.started` tool item, or a completed one never started | `tool_use` (`id`, `name`, `input`) |
| `item.completed` tool item | `tool_result` (`id`, `name`, `isError`, `output`) |
| `turn.completed` usage | `usage` |
| `turn.failed`, top-level `error` (deduplicated) | `error` |
| `item.completed` `error` item (e.g. missing model metadata) | `warning` |
| `turn.started`, `item.updated`, `reasoning`, `todo_list` | ignored |

Codex CLI 0.147.0 reported cumulative `turn.completed` tokens across `codex exec resume`. The harness passes these counters in `sessionTotal`. It separates cached reads from inclusive input before the [runtime](runtime.md) computes per-turn deltas. Missing cache reads leave uncached input unknown. Inconsistent inclusive and cached input counts invalidate both input baselines until the next valid sample. Codex supplies no cost. Verify counter semantics on new CLI versions against native per-turn usage.

Tool items: `command_execution` → `shell` (`{ command }`, output `aggregated_output`, error on nonzero `exit_code` or `failed`), `file_change` → `file_change` (`"<kind> <path>"` lines), `mcp_tool_call` → `<server>.<tool>` (result text or error), `web_search` → `web_search`.

## Fixtures

| File | Source |
|---|---|
| `src/__fixtures__/auth-failure.real.jsonl` | Recorded from codex-cli 0.147.0 with a stale login (`refresh_token_reused`). |
| `src/__fixtures__/proxy-401.real.jsonl` | Recorded from codex-cli 0.147.0 in proxy mode against a local listener that answers 401. |
| `src/__fixtures__/{text-only,tool-use}.synthetic.jsonl` | Hand-written; field names checked against strings in the 0.147.0 binary. |

Re-record a successful turn once a working login is available, and refresh all fixtures whenever the pinned CLI version changes.
