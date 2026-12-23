---
type: reference
title: "@pylot-devboxes/core"
---
# @pylot-devboxes/core

These are the contracts every other package codes against. Core has no I/O. Its only dependency is `zod`.

| Module | Contents |
|---|---|
| `recipe.ts` | Recipe schema and helpers |
| `provider.ts` | `DevboxProvider`, capability flags, typed errors, tag keys, `ProviderFactory` |
| `harness.ts` | `AgentHarness`, `HarnessEvent`, `HarnessAccess` (proxy or direct) |
| `runtime-api.ts` | Runtime routes, turn and status types, SSE framing, `BootPayload` |
| `broker-api.ts` | Broker routes, session claims, request and response types |
| `trace.ts`, `trace-v2.ts` | Agent trace schemas: v1 (collapsed names, legacy, still readable) and v2 (named, identified, with capture health); `parseTraceLine` reads both |
| `capture.ts`, `context.ts` | Capture settings, limits, best-effort credential filter and bounded excerpts; the private context bundle schema (`pylot.context.v1`) |
| `export.ts` | Export contract: schema id, source/coverage states, the harness skill-detection matrix |
| `analytics.ts` | Maintainer analytics: allowlisted payload schema and builder, disclosure (no recipient in this release), consent evaluation |
| `telemetry.ts` | Usage and turn records, sink contract, error classes |
| `usage-export.ts` | The `pylot.usage.v1` turn export document (`pylot devbox usage --turns`) |
| `lifecycle.ts` | Devbox and turn state machines, `resumeStrategy` |
| `ids.ts`, `zip.ts` | Devbox ids and prefix resolution; a dependency-free zip reader and writer |

The design behind these contracts is in [docs/adr](../../../docs/adr).
