---
type: reference
title: "@pylot-devboxes/telemetry-otlp"
---
# @pylot-devboxes/telemetry-otlp

This sink exports telemetry as **OTLP/HTTP JSON traces** (`POST <endpoint>`, `content-type: application/json`), using `fetch` with no OpenTelemetry SDK. Enable it with `TELEMETRY_SINKS=log,otlp`.

## Spans

| Record | Span | Kind | Key attributes |
|---|---|---|---|
| `UsageRecord` (one model call) | `chat {model}` | CLIENT | `gen_ai.operation.name=chat`, `gen_ai.provider.name` (`anthropic` \| `openai`), `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens`, `gen_ai.conversation.id` = devbox id |
| `TurnRecord` (one turn) | `invoke_agent {harness}` | INTERNAL | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name` = harness, `gen_ai.request.model`, the usage attributes, `gen_ai.conversation.id` = devbox id |

Both also carry these `pylot_devboxes.*` attributes:
- `devbox_id`, `recipe`, `harness` and `status` (HTTP status for calls; `done`/`failed`/`aborted` for turns);
- `cost_usd` when known;
- on calls, `route` (upstream path) and `provider_route` (`anthropic` | `openai` | `chatgpt`);
- on turns, `turn_id` and `error_class` (a coarse class such as `auth` or `timeout`, never the error text).

Turn records are content-free, so this sink never exports prompts, responses, error messages or native session ids. The former `capturePrompt` / `TELEMETRY_OTLP_CAPTURE_PROMPT` setting was removed and is ignored.

- **Token semantics.** Records hold *uncached* `inputTokens`. GenAI semconv `gen_ai.usage.input_tokens` is exported as uncached + cache read + cache write, with the cache parts also exported separately. *Assumed reading of the semconv; verify against your backend's cost model.*
- **Traces.** A turn's trace id is `sha256("trace:<devboxId>:<turnId>")[:32]` and its span id `sha256("span:<devboxId>:<turnId>")[:16]`. A call whose request carried `x-devbox-turn-id` shares that trace and has the turn span as parent. No harness sends that header today, so each call is its own trace, correlated with its turn by `gen_ai.conversation.id` and time.
- **Status.** Calls with HTTP ≥ 400, or a broken stream, are `ERROR`. Successful calls are `UNSET`. Turns are `OK` or `ERROR` (with the error class as the status message).

## Configuration

Settings come from two places. The secret wins on conflicts, and headers are merged.

| Where | Keys |
|---|---|
| Secret `<ns>/telemetry/otlp` (JSON; readable only by the devbox broker role) | `{"endpoint": "https://…/v1/traces", "headers": {"Authorization": "…"}}` |
| Broker env `TELEMETRY_OTLP_*` (stack prop `telemetryEnv`) | `ENDPOINT`, `HEADERS` (JSON or `k=v,k2=v2`, URL-encoded values; put non-secret headers here only), `SERVICE_NAME` (default `pylot-devboxes`), `TIMEOUT_MS` (default 3000; the broker's own per-sink bound is 2 s) |

The secret is read on first use and cached for 5 minutes, so a rotation takes effect within about 5 minutes. A non-2xx export throws `otlp export to <host> returned HTTP <status>`. The response body is never surfaced. The broker logs the failure as `telemetry.sink_failed` and the model call is unaffected.

```sh
aws secretsmanager create-secret --name <ns>/telemetry/otlp --secret-string file://otlp.json
# then deploy with: -c telemetrySinks=log,otlp
```

## Backends

> These endpoints and headers come from vendor documentation and have **not been verified live** with this sink. Confirm them before relying on them.

**Langfuse** (OTLP/HTTP, JSON and protobuf; no gRPC):

```json
{
  "endpoint": "https://cloud.langfuse.com/api/public/otel/v1/traces",
  "headers": {
    "Authorization": "Basic <base64(public_key:secret_key)>",
    "x-langfuse-ingestion-version": "4"
  }
}
```

US region: `https://us.cloud.langfuse.com/api/public/otel/v1/traces`. Self-hosted: `<your host>/api/public/otel/v1/traces`. Build the auth value with `printf 'pk-lf-…:sk-lf-…' | base64`. *Verify* that `x-langfuse-ingestion-version: 4` is still the recommended header for your Langfuse version.

**LangSmith:**

```json
{
  "endpoint": "https://api.smith.langchain.com/otel/v1/traces",
  "headers": { "x-api-key": "<LangSmith API key>", "Langsmith-Project": "<project>" }
}
```

*Verify the path.* LangSmith documents the **base** `https://api.smith.langchain.com/otel` for `OTEL_EXPORTER_OTLP_ENDPOINT`, and OTel SDKs append `/v1/traces` to it. This sink posts to `endpoint` exactly as given, like `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. So the traces path must be included, which gives `…/otel/v1/traces`. EU and self-hosted instances use their own host. If LangSmith answers 404, try the documented base with `/v1/traces` appended for your region.

**OpenTelemetry Collector** (fan out anywhere): `{"endpoint": "https://collector.example.com:4318/v1/traces", "headers": {}}`.
