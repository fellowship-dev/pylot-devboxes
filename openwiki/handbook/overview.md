---
type: concept
title: How Pylot devboxes work
description: Choose a provider and understand the roles of recipes, the runtime, and credentials.
sources:
  - resource: repo://packages/core/src/provider.ts
  - resource: repo://packages/core/src/recipe.ts
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://packages/providers/cloudflare/recipes.mjs
  - resource: repo://packages/cli/package.json
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://openwiki/decisions/0007-baked-images.md
---
# How Pylot devboxes work

Pylot gives coding agents isolated workspaces you control. A prompt and
its result make up a **turn**. On AWS, the **harness** runs Claude Code
or Codex inside the devbox. Cloudflare’s Claude profile also runs the agent
inside the workspace. The [Sprites experiment](../reference/providers.md#claude-turns-and-exports)
runs Claude on your machine with access to named checks inside the Sprite.

## One recipe, different backends

Our goal is to make the recipe portable. A developer should be able to
specify a private checkout, a database, a browser and a test command once.
An agent should be able to check those requirements against a backend
before it starts a workspace.

Some workloads need a running process to survive a pause. Others only need
a fresh copy of a prepared disk. Pylot should explain that difference,
show which credentials and costs are involved, and let you choose.
If a requirement cannot be met, the useful answer names the missing
capability and suggests a remedy before any resources are allocated.

Today each provider has its own configuration. Use the
[compatibility guide](../reference/providers.md) to make that choice.
We judge progress by whether a fresh workspace can complete the task,
show the result, and leave a record of its usage after shutdown.

## Choose a provider

| | AWS Lambda MicroVMs | Cloudflare Containers preview |
| --- | --- | --- |
| Setup | Deploy the AWS stack to an account you control. | Deploy one Worker on Workers Paid and install the Cloudflare companion. |
| Workloads | YAML recipes describe repositories, images, services, hooks, and ports. | The Worker declares pinned GitHub repositories, Pony, and Claude runtime recipes. Private repositories use recipe-named Worker secrets. |
| Agent access | Claude Code or Codex with your own subscription. | Claude Code with a setup token shared by recipes that select the Claude profile. |
| Lifecycle | Record checkpoints. Suspend, resume, and restore where the provider and recipe support it. | Start, list, inspect, forward, prompt, exec, reattach, and stop. Each devbox gets its own Container and an ephemeral workspace. |
| Entry point | `pylot devbox` or the local MCP server. | `pylot devbox --provider cloudflare` through the companion installer. |

Start with [AWS setup](aws-quickstart.md) or [Cloudflare setup](cloudflare.md).
The [provider reference](../reference/providers.md) covers local Microsandbox
and release boundaries.

## Before a big task, is a fresh bake worth it?

A baked image gives developers and agents a workspace with dependencies
installed and services prepared. Before a large change, check whether a
usable image exists and how much setup it would save **for this task**.

For an AWS recipe named `web`, run `pylot devbox builds web --json` in the
target region. Look for a successful build with source `bake` or
`bake+secrets`. Compare its `createdAt` and `repoShas` with the work you plan
to do. Check for changes to lockfiles, database schema, base image, recipe
or setup scripts. An older image can still fit a code-only change. A new
migration can make this morning’s image stale.

If the image is missing or stale, estimate how many fresh workspaces you
and your agents will launch for implementation, review and testing.
Suppose a bake takes five minutes and costs a few cents. Saving three
minutes of setup on four launches saves twelve minutes of setup work.
Parallel launches may save less elapsed time. For one short session, doing
the setup once may be quicker. If you bake, try a fresh launch and check
that the app starts before handing work to agents.

### Suggested refresh intervals

| Repository activity | When to check |
| --- | --- |
| Very active | Hourly |
| Solo developer or small team | Daily |
| Inactive or occasional use | On demand |

Use these as starting points. Adjust for how often people launch workspaces
and how often setup changes. A scheduled check can skip a rebuild when
the inputs are unchanged. See [baked images](../reference/packages/cli.md#baked-images)
for recipe configuration and how secrets are stored.

## AWS architecture

A recipe selects repositories and sets up an operating environment. The CLI
builds an image and asks the broker for a short-lived session before launching
the MicroVM. The runtime clones or checks out the repositories, starts
services, and executes setup and readiness hooks. It streams turns to the
operator or MCP client and can checkpoint work to Git and session state to
object storage.

![AWS Pylot architecture](../../docs/diagrams/overview.png)

The [broker trust model](../decisions/0003-broker-trust-model.md) describes
credential boundaries. The model login is delivered into the MicroVM, where
[the guest can use it](../reference/credential-support.md#can-the-guest-use-the-model-login). The [persistence decision](../decisions/0004-persistence.md)
explains what a restore can recover.

## Cloudflare architecture

One Worker accepts operator requests and admits launches through a registry
Durable Object. Each devbox ID selects a separate Durable Object and
Container. A recipe chooses its credential profile. Claude profiles share
one Worker secret, and each runtime gets a broker session bound to that
devbox ID and lease. In direct mode the runtime receives that login, and
[the guest can use it](../reference/credential-support.md#can-the-guest-use-the-model-login).

[Cloudflare recipes and operations](cloudflare.md#recipes-and-credentials)
covers the profiles and the preview's limits.

## Costs

You pay the hosting provider and any charges associated with your model
subscription. For AWS, see the [CLI price estimates](../reference/packages/cli.md#tiers-and-cost).
For Cloudflare, see [Container pricing](cloudflare.md#usage-and-costs).

## Agent skills

Install the skills shipped with your CLI by running `pylot skills install --target claude` (or `codex`, `agents`).
See the [CLI reference](../reference/packages/cli.md#agent-skills) for
agent clients and installation options.

## Status and credentials

Check the [provider and release matrix](../reference/providers.md) before
setting up a recipe. The [credential reference](../reference/credential-support.md)
says where the model login lives, whether the guest can use it and how the
owner provisions it.
