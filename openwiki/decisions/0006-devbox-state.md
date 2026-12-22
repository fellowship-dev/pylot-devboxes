---
type: decision
title: "ADR 0006: Devbox state without tags"
---
# ADR 0006: Devbox state without tags

Status: accepted (2026-10-11), supersedes the tag clause of ADR 0001

## Context
ADR 0001 kept devbox state in substrate tags so that `list()` needed no database. The M0 validation showed that running Lambda MicroVMs cannot be tagged: `TagResource` accepts only function, layer and network-connector ARNs.

## Decision
- Every devbox keeps our own UUID (`devboxId`). The session token, persistence keys and CLI all use it. The substrate id (for example a `microvmId`) is `providerId`.
- At `create`, the provider writes one metadata object, `devboxes/<devboxId>.json`, to its state bucket: `{devboxId, providerId, recipe, harness, model, restoreFrom, createdAt, expiresAt}`. `terminate` leaves the object in place, marked terminated, so history survives.
- `list()` reads those objects and joins them with the substrate's live state (`ListMicrovms`). A substrate instance with no metadata is reported as unmanaged, never silently ignored.
- Images remain taggable, so build history still comes from image versions.

## Consequences
- One S3 prefix holds all devbox state. There is still no database, and the state is human-readable.
- A crash between `RunMicrovm` and the metadata write leaves an unmanaged VM. `list()` shows it and `down` can terminate it by provider id.
