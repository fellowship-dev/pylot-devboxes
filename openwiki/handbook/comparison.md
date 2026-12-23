---
type: guide
title: "pylot-devboxes compared"
---
# pylot-devboxes compared

How pylot-devboxes on AWS Lambda MicroVMs compares with a hosted sandbox service, using E2B as the reference. Prices are list prices checked in October 2026; check the sources before quoting them.

## What is being compared

pylot-devboxes is two things: the **devbox layer** (broker, recipes, harnesses, MCP tools, checkpoints and restore) and a **provider** that supplies the VM. Today the provider is AWS Lambda MicroVMs, running in your own AWS account. E2B is a hosted sandbox service (VMs plus SDKs and templates); it has no equivalent of pylot's broker, recipes or agent harnesses. A provider is a plugin ([ADR 0001](../decisions/0001-provider-contract.md)); no E2B provider exists today, but one would keep everything above the VM, so "E2B or pylot" is really "which VM under pylot".

## Price

| | pylot on Lambda MicroVMs | E2B Pro |
|---|---|---|
| 2 vCPU / 4 GB, per running hour | $0.25 | $0.17 |
| 4 vCPU / 8 GB, per running hour | $0.50 | $0.33 |
| Fixed monthly fee | $0 (the stack costs a few dollars a month, mostly Secrets Manager) | $150 |
| 100 box-hours a month at 4 GB | about $25, plus the stack's few dollars | about $167 |
| Break-even, 4 GB boxes | | about 1,700 box-hours a month |
| Break-even, 8 GB boxes | | about 870 box-hours a month |

How the numbers are made:

- **Lambda MicroVMs:** about $0.063 per GiB of baseline memory per hour, us-east-1 Arm; vCPU scales with memory. Bursting above baseline costs more while it lasts. A suspended devbox costs snapshot storage ($0.08/GB-month) plus small per-GB fees to write the snapshot on suspend and read it on resume. ([AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/))
- **E2B:** $0.0504 per vCPU-hour plus $0.0162 per GiB-hour of memory (billed per second), storage included, on the Pro plan at $150 a month. The free Hobby plan ($100 one-time credit) caps sessions at 1 hour, which means pausing and resuming at least hourly. ([E2B pricing](https://e2b.dev/pricing))
- **Break-even** is the monthly fee divided by the hourly difference: $150 / ($0.252 − $0.166) ≈ 1,730 hours at 4 GB; $150 / ($0.504 − $0.331) ≈ 870 at 8 GB.

Below the break-even point Lambda is cheaper per month; above it E2B is. A team running a few boxes a day for a few hours each is far below it.

## Capabilities

| | pylot on Lambda MicroVMs | E2B |
|---|---|---|
| Where it runs | Your AWS account | E2B's cloud; bring-your-own-cloud by arrangement (Enterprise has a $3,000/month minimum) |
| Credentials | Secrets live in your account; the broker mints short-lived session tokens and one-hour GitHub tokens that the agent cannot read. The model login is delivered into the VM, where the agent can use and read it ([details](../reference/credential-support.md)) | Whatever you pass into the sandbox |
| Longest single session | 8 hours; pylot checkpoints work and restores it into a fresh devbox, so work and the agent session continue ([ADR 0004](../decisions/0004-persistence.md)) | 24 hours continuous on Pro; pausing and resuming resets it |
| Pause and resume | Native suspend keeps memory and disk, but the 8-hour cap counts suspended time; past it, pylot restores git work and the agent session into a fresh devbox (memory and uncommitted service state are lost) | Pause keeps memory and disk, paused sandboxes are kept indefinitely, and resuming resets the 24-hour runtime limit ([E2B persistence](https://e2b.dev/docs/sandbox/persistence)) |
| CPU architecture | arm64 only | Not published |
| Size range | 0.5–8 GiB, half a vCPU per GiB with up to 4x burst; disk follows the size (8 GB up to 2 GiB, 16 GB at 4 GiB, 32 GB at 8 GiB) | 1–8 vCPU, 1–8 GiB RAM; disk 20 GiB on Pro |
| Concurrency | Bounded by the region's MicroVM memory quota (AWS default 1,024 GB in us-east-1; new accounts can start lower, see [quickstart step 4](aws-quickstart.md#memory-quota)) | 100 concurrent sandboxes on Pro; 600 or 1,100 with $650 or $1,150/month add-ons |
| Coding agents | Claude Code and Codex on your own subscriptions, with recipes, services, MCP tools and PR flow | Bring your own agent and tooling |

## When to pick which

- **pylot on Lambda** when you want credentials and code to stay in your own AWS account, have no monthly fee, and run below roughly 1,700 box-hours a month (4 GB boxes).
- **E2B** when you want a hosted service with nothing to deploy, long-lived sandboxes that pause and resume with memory intact, or you run enough hours that the lower hourly rate pays for the plan.

Either way, the devbox layer (recipes, broker, MCP tools, checkpoints) is what pylot provides on top of the VM.
