---
type: decision
title: "ADR 0001: Provider contract"
---
# ADR 0001: Provider contract

Status: accepted (2026-10-11)

## Context
Devboxes must run on more than one substrate: AWS Lambda MicroVMs first, a local microVM on a laptop for development, and possibly Fargate as a fallback. Open-Inspect (MIT) already defines a well-tested `SandboxProvider` shape: capability flags, optional lifecycle verbs, and typed transient/permanent errors. We want our providers to be adaptable to it.

## Decision
- `DevboxProvider` in `@pylot-devboxes/core` covers builds (`buildImage`, `getBuild`, `listBuilds`) and devboxes (`create`, `get`, `list`, `endpoint`, `terminate`, plus optional `suspend` and `resume`).
- Behaviour is declared through `capabilities`: `suspendResume`, `explicitStop`, `maxLifetimeSeconds` and `arch`. Callers branch on these flags, never on the provider name.
- Errors are `DevboxProviderError` with `kind: "transient" | "permanent"`. Only transient errors are retried.
- State is kept in substrate tags (`TAGS`) and listing APIs. There is no database. `list()` must be able to reconstruct every live devbox from the substrate alone.
- Build history is the substrate's own image and build listing, filtered by the recipe tag.
- Mapping to Open-Inspect:

  | Open-Inspect | Ours |
  |---|---|
  | `createSandbox` | `create` |
  | `stopSandbox` | `terminate` |
  | `resumeSandbox` | `resume` |
  | `supportsPersistentResume` | `suspendResume` |

  We never claim `supportsSnapshots`. A future `compat-open-inspect` package adapts one interface to the other.

## Consequences
- Adding a substrate means adding a package, never editing core.
- There is no cross-substrate scheduler or warm pool. If boot latency ever matters more than simplicity, revisit.
