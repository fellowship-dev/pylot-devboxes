---
type: decision
title: "ADR 0002: Harness contract"
---
# ADR 0002: Harness contract

Status: accepted (2026-10-11); superseded in part by the 2026-10-17 amendment to [ADR 0003](0003-broker-trust-model.md#amendment-2026-10-17-signed-access-mode): `proxy` is not the default access mode. The AWS broker creates `direct` sessions only and answers 403 on `/v1/llm/*`. The runtime accepts `proxy` only for a box-scoped Claude [inference grant on Cloudflare](../reference/cloudflare-inference.md). For what holds today see [which credentials enter the VM](../reference/credential-support.md#which-credentials-enter-the-vm). Note added 2026-12-23; the record below is unchanged.

## Context
Operators use both Claude Code and Codex with their own subscriptions or API keys. Each CLI has its own flags, its own session-resume mechanism and its own streaming JSON format.

## Decision
- An `AgentHarness` turns one prompt into an `AsyncIterable<HarnessEvent>`, using one event schema: `session`, `text`, `tool_use`, `tool_result`, `usage`, `error` and `done` (plus `warning`, and the trace-only `model_call` for opt-in traces, which the runtime never stores in a turn or streams; see ADR 0008). The runtime owns turn boundaries, queuing and persistence. Harnesses own only the CLI translation.
- The harnesses invoke the official CLIs:
  - **Claude Code:** `claude -p <prompt> --output-format stream-json --verbose [--model M] [--resume SID]`, with permissions bypassed inside the VM.
  - **Codex:** `codex exec --json [-m M] <prompt>`, or `codex exec resume <SID> --json <prompt>` to continue a session.
- **Access modes.** `HarnessAccess` is either `proxy` (the default) or `direct`.
  - In proxy mode the CLI is pointed at the broker's LLM proxy and authenticates with the devbox session token. Claude gets `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`; Codex gets a model provider entry in `config.toml`.
  - In direct mode the runtime fetches short-lived credentials before every turn.
  - `environment()` strips every inherited credential variable and sets exactly one way to reach the model. `files()` is rewritten before each turn.
- `sessionDirs()` declares where each CLI keeps conversation state, so the runtime can persist it across the lifetime cap.
- Harness CLIs run as the unprivileged `devbox` user. Claude Code refuses to bypass permissions when run as root.
- Process spawning is injected (`Spawner`) so harnesses are unit-tested against recorded JSONL fixtures.

## Consequences
- A new harness (OpenCode, Gemini CLI) is one package. The CLI and runtime are unchanged.
- CLI output formats drift. The fixture tests must be refreshed whenever the pinned CLI versions change.
