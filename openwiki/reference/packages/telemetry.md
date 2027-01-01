---
type: reference
title: "telemetry"
---
# telemetry

Telemetry sinks for pylot-devboxes. Each sink is one package, `packages/telemetry/<sink>`, named `@pylot-devboxes/telemetry-<sink>`. Design: [ADR 0008](../../decisions/0008-telemetry.md).

| Sink | Package | What it does |
|---|---|---|
| `log` (default) | [`telemetry-log`](../../../packages/telemetry/log) | One JSON line per record on the broker's stdout (CloudWatch) |
| `otlp` | [`telemetry-otlp`](../../../packages/telemetry/otlp) | OTLP/HTTP JSON traces with GenAI semantic conventions: Langfuse, LangSmith, any OTel Collector |

## Where records come from

```
harness CLI ──▶ broker /v1/llm/* ──▶ provider          one UsageRecord per model call (the broker meters the stream)
runtime  ──▶ broker POST /v1/telemetry/turn             one TurnRecord per turn (stored as usage/<day>/<devbox>/<turn>.json)
                     │
                     └──▶ every sink in TELEMETRY_SINKS (isolated, 2 s timeout each)
```

The broker is the meter, so usage capture does not depend on the harness. No database is involved. `pylot devbox usage` aggregates the stored turn records straight from S3.

## Contract

Defined in [`@pylot-devboxes/core`](../../../packages/core/src/telemetry.ts):

```ts
interface TelemetrySink {
  name: string;
  usage?(r: UsageRecord): Promise<void>;   // one proxied model call
  turn?(r: TurnRecord): Promise<void>;     // one finished turn
  flush?(): Promise<void>;
}
type TelemetrySinkFactory = (config: Record<string, string>, ctx?: TelemetrySinkContext) => TelemetrySink;
```

- **`UsageRecord`** has these fields: `ts`, `devboxId`, `recipe`, `harness`, `provider` (`anthropic` | `openai` | `chatgpt`), `model?`, `route` (upstream path), `status`, `durationMs`, `turnId?`, `inputTokens?` (uncached), `outputTokens?`, `cacheReadTokens?`, `cacheWriteTokens?` and `costUsd?`. Cost is present only with a `TELEMETRY_PRICES` entry for the model, because the Anthropic and OpenAI APIs do not report cost.
- **`TurnRecord`** has these fields: `devboxId`, `turnId`, `recipe`, `harness`, `model?`, `status` (`done` | `failed` | `aborted`), `startedAt`, `finishedAt`, `durationMs`, `usageBasis?` (`delta-v1`, set once the runtime has normalized session counters), token fields summed over the turn, `costUsd?` (this turn's cost as the harness reports it: Claude Code yes, Codex no; Claude Code reports a running session total, which the runtime turns into the per-turn increase), `errorClass?` (`aborted`, `auth`, `rate_limit`, `timeout`, `network`, `model` (the requested model does not exist or the account may not use it), `harness_exit`, `harness_protocol` or `unknown`), `abortReason?` (`caller_cancel`, `superseded`, `client_timeout`, `operator_stop`, `other` or `unspecified`) and `abortPhase?` (`queued` or `running`). The last two are set on an aborted turn, unless its runtime is at 2.18.0 or older.
- **Content-free.** Both records are cost accounting and are on whenever the broker runs. They never carry prompt or response text, paths, repository or branch names, URLs, native session ids or raw error messages. The agent traces (execution metadata, off by default in the candidate, on by default in 2.26.0) and the opt-in private context are separate: traces go to the devbox's own log stream and context to the operator's bucket, neither through sinks ([runtime README](runtime.md#agent-traces)).
- **Config.** `TELEMETRY_<SINK>_<KEY>=value` in the broker environment arrives as `config.<key in camelCase>`. For example, `TELEMETRY_OTLP_TIMEOUT_MS=500` becomes `{ timeoutMs: "500" }`.
- **Context.** `ctx.secret()` reads the JSON secret `<ns>/telemetry/<sink>`, lazily and cached by the broker for 60 s. Put credentials there, never in environment variables. `ctx.fetch` and `ctx.log` are optional. Never log record contents.
- **Failure.** A sink may throw or hang. The broker runs sinks concurrently, gives each call 2 s, logs a failure as `telemetry.sink_failed` with the sink name, and moves on. Usage is emitted after the response has ended, so the VM never waits on a sink.

## Adding a sink

1. Create `packages/telemetry/<name>/` with `package.json` (`@pylot-devboxes/telemetry-<name>`, core as a **devDependency** only), `tsconfig.json` (copy from [`log`](../../../packages/telemetry/log)), `src/index.ts` exporting `createSink: TelemetrySinkFactory`, tests and a README.
2. **No runtime dependencies.** The broker's Lambda asset ships each sink's `package.json` and `dist/` and nothing else, and the infra stack refuses a sink that declares `dependencies`. Use `fetch` and `node:*`. Import core types with `import type`.
3. Register it in [`broker/src/telemetry.ts`](../../../packages/broker/src/telemetry.ts) `SINKS` (one lazy `import()` line), add it to the broker's `package.json` dependencies and `tsconfig.json` references, and add a reference in the root `tsconfig.json`.
4. Enable it with `TELEMETRY_SINKS=log,<name>` (stack prop `telemetrySinks`, or `-c telemetrySinks=...`).
