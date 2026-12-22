---
type: reference
title: "@pylot-devboxes/telemetry-log"
---
# @pylot-devboxes/telemetry-log

The default telemetry sink (`TELEMETRY_SINKS=log`). It writes one JSON line per record to stdout, which the broker Lambda's log group (`/aws/lambda/<ns>-broker-devbox`) captures. It takes no configuration and needs no secret.

```json
{"telemetry":"usage","ts":"2026-10-12T16:26:53.004Z","devboxId":"…","recipe":"web","harness":"claude","provider":"anthropic","model":"claude-sonnet-4-5-20250929","route":"/v1/messages","status":200,"durationMs":5321,"inputTokens":12,"outputTokens":420,"cacheReadTokens":18000,"cacheWriteTokens":900}
{"telemetry":"turn","devboxId":"…","turnId":"…","recipe":"web","harness":"claude","status":"done","startedAt":"…","finishedAt":"…","durationMs":61000,"inputTokens":40,"outputTokens":3100,"costUsd":0.41,"prompt":"…"}
```

These lines are written directly, not through the broker's redacting logger. That logger drops any key matching `token`, which would remove every token count. Prompts in turn records were already capped at 2 KB and masked by the broker.

CloudWatch Logs Insights:

```
fields @timestamp, devboxId, model, inputTokens, outputTokens, cacheReadTokens
| filter telemetry = "usage"
| stats sum(inputTokens + cacheReadTokens) as input, sum(outputTokens) as output by model
```

The runtime writes the same `{"telemetry":"turn",…}` line to the devbox's own log group (`pylot devbox logs <id>`).
