---
type: reference
title: "@pylot-devboxes/harness-kit"
---
# @pylot-devboxes/harness-kit

Shared plumbing for agent harnesses: each harness package (`packages/harnesses/<name>`, e.g. [claude](../../../packages/harnesses/claude), [codex](../../../packages/harnesses/codex), [opencode](../../../packages/harnesses/opencode)) runs one turn of a coding-agent CLI headlessly and translates its JSONL output into the shared `HarnessEvent` stream defined by core's `AgentHarness` contract ([ADR 0002](../../decisions/0002-harness-contract.md)). The kit holds what every harness needs: JSONL parsing, process spawning and the turn loop.

```ts
import { createClaudeHarness } from "@pylot-devboxes/harness-claude";
import { createNodeSpawner } from "@pylot-devboxes/harness-kit";

const harness = createClaudeHarness({ spawn: createNodeSpawner({ uid, gid }) }); // options: { spawn?, bin? } (+ proxyBackend? for codex)
const access = { mode: "direct", credentials } as const; // HarnessCredentials from the broker; the released harnesses require direct
const ctx = { base: { PATH, LANG }, home: "/home/devbox" };
for (const [path, contents] of Object.entries(harness.files(access, ctx))) writeFile(path, contents, 0o600); // before every turn
const env = harness.environment(access, ctx);
for await (const event of harness.runTurn({ prompt, cwd, model, sessionId, signal }, env)) { /* ... */ }
harness.sessionDirs(ctx.home); // what the runtime persists across the lifetime cap
```

## What the kit provides

| Export | Purpose |
|---|---|
| `nodeSpawner`, `createNodeSpawner({ uid, gid })` | The default `Spawner`: gives the CLI exactly `env` (nothing inherited from the host) and an empty stdin; with `uid`/`gid` it runs as another user. |
| `jsonLines`, `collectTail`, `asObject`/`asString`/`asNumber` | Line-buffered JSONL decoding of a CLI's stdout and a bounded stderr tail. |
| `streamTurn(cli, proc, parser, signal)` | Drives one turn: feeds each JSON object to a harness's `StreamParser` and enforces the turn rules below. |
| `failureMessage`, `tailSuffix`, `joinUrl`, `without` | Error text, broker URL joining and credential-variable stripping. |

Test helpers (`fakeSpawner`, `fixtureReader`, `chunked`, `collect`) live in `src/test-support/fakes.ts`; harness tests import them as `@pylot-devboxes/harness-kit/test-support/fakes` (resolved to source by the root vitest config, never shipped).

## Turn rules

`environment()` always strips inherited credential and endpoint variables and sets `HOME`. The released harnesses run in direct mode: Codex rejects any other mode, and Claude accepts proxy mode only for a [scoped inference grant](harnesses-claude.md#native-subscription-access). In proxy mode the CLI talks to the broker's LLM proxy with the devbox's llm-scoped session token (accepted on the LLM routes only) and never sees a provider credential ([ADR 0003](../../decisions/0003-broker-trust-model.md)); in direct mode the runtime fetches short-lived credentials from the broker before every turn.

Every turn ends with exactly one `done` (`exitCode`, `sessionId`, `result`):
- A nonzero exit without an error event adds one with the last 2,000 characters of stderr. A clean exit without the CLI's terminal message (Claude `result`, Codex `turn.completed`) is also an error.
- An aborted `signal` sends SIGTERM, then SIGKILL after 5 seconds, and ends with `error` and `done` with `exitCode` 130 (`ABORTED_EXIT_CODE`).
- If the consumer stops iterating early, the CLI is killed.

Usage: `inputTokens` is always uncached input; `cacheReadTokens`, `cacheWriteTokens` and cost are reported when the CLI provides them.

## Adding a harness

1. Create `packages/harnesses/<name>` (`@pylot-devboxes/harness-<name>`) depending on core and the kit; implement `AgentHarness` with a `StreamParser` and `streamTurn`. Keep recorded fixtures in `src/__fixtures__`.
2. Add the id to `HarnessIdSchema` in core, one line to `HARNESSES` in `packages/runtime/src/harnesses.ts`, the package to the runtime's dependencies and `tsconfig.json` references, the root `tsconfig.json` references, `pylotPublish.bundle` in `packages/cli/package.json`, and the package list and bundle probe in `scripts/pack-check.mjs`.
3. Broker: `tsc` flags the `Record<HarnessId, ...>` maps to fill in (`HARNESS_IDS` in `tokens.ts` and `handler.ts`, `HARNESS_FIELDS` in `secrets.ts` for direct-mode credentials). Add the harness to `ALLOWED` in `proxy.ts` for each LLM route it may use.
4. Install the CLI in both provider Dockerfiles (`providers/lambda-microvm/src/dockerfile.ts` with a pinned `DEFAULT_<NAME>_VERSION` and `harness.versions.<id>`, `providers/microsandbox/src/provider.ts`). Bake whatever the CLI would otherwise download on its first run.
5. The spawner closes stdin; keep it that way (`opencode run` hangs on an open one). If the CLI needs per-turn config that depends on the model, pass it through the env in `runTurn` (as `harness-opencode` does with `OPENCODE_CONFIG_CONTENT`), because `files()` and `environment()` do not see the turn.
