---
type: decision
title: "ADR 0004: Persistence and resume"
---
# ADR 0004: Persistence and resume

![Lifecycle](../../docs/diagrams/lifecycle.png)

Status: accepted (2026-10-11)

## Context
Lambda MicroVMs support native suspend and resume, keeping memory and disk. However, their 8-hour cap counts suspended time, and the VM is destroyed when the cap is reached. Operators want to step away from a feature and come back to it.

## Decision
- **Before the cap:** use native suspend and resume. An idle policy auto-suspends after `idleSuspendSeconds`.
- **Across the cap:** whenever it suspends, terminates or goes idle, the runtime persists two things:
  1. Work in progress, pushed as a commit to a `devbox/<id>` branch.
  2. The harness session directories (`sessionDirs()`) plus a small `state.json` holding the last harness session id. These go to S3 through presigned URLs issued by the broker, because the VM has no S3 permissions.
  `pylot devbox resume <id>` then calls `resumeStrategy()`. `native` resumes the same VM. `restore` creates a new devbox with `restoreFrom=<id>`, which checks out the WIP branch and unpacks the harness session, so `--resume <sessionId>` continues the conversation.
- No memory snapshots and no filesystem images per session. Durable output is always git plus the small session archive.

## Consequences
- Restore needs a fresh boot, so it is slower than native resume. Uncommitted service state (database rows) is lost across the cap by design.
