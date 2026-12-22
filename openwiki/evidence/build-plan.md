---
type: evidence
title: "Build plan"
---
# Build plan

> **Historical.** The original build milestones, kept for context. Current status is in the [README](../handbook/overview.md#status-and-credentials) and the releases.

Milestones are ordered. Each one ends in an accepted, demonstrable outcome.

| # | Milestone | Acceptance |
|---|---|---|
| M0 | Substrate validation | A real web app with Postgres, Redis and Chromium boots on an arm64 Lambda MicroVM, and its test suite passes. Boot, suspend/resume and cost are measured. |
| M1 | Contracts and core | Recipe schema, provider/harness/broker contracts, lifecycle state machines, ADRs 0001–0004. Fast suite green. |
| M2 | Runtime and harnesses | The runtime serves the prompt API. Claude Code and Codex turns stream through one event schema, with fixture tests. |
| M3 | Broker and AWS provider | Session tokens, App-token minting and env/harness credentials. The Lambda MicroVM provider implements build, run, suspend, resume, terminate and list. CDK synth snapshot. |
| M4 | Local provider | microsandbox-backed devboxes run the full loop on a laptop. |
| M5 | End-to-end acceptance | An issue goes to a PR through step-by-step prompts, once with each harness, on a fresh AWS account deployed from the docs. |
| M6 | Open-Inspect compatibility | A shim lets Open-Inspect drive our devboxes. Then an upstream provider PR. |
| M7 | Public release | Security review, history audit, docs site, v0.1.0. |

Non-goals for v1: web UI, multi-tenant orgs, schedulers, Slack, warm pools, memory snapshots.
