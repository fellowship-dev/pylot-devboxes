---
type: decision
title: "ADR 0007: Baked images"
---
# ADR 0007: Baked images

Status: accepted (2026-10-11)

## Context
Boot may include fetching secrets, starting services and preparing application data. Lambda MicroVM images are memory snapshots taken after `/ready`, so every process running at that moment is captured, including a seeded database.

## Decision
- Recipes choose `source: clone` (the default) or `source: bake`.
- **Clone.** Repos are cloned at boot with a broker-minted token. Images stay generic, and boot always starts from fresh code.
- **Bake.** The CLI adds a `git archive` of each repo at the recorded SHA to the build. During the build, the runtime starts the recipe's services and runs `bake.script` (for example create, load the schema and seed), then answers `/ready`. The snapshot captures running services and data. At boot the runtime fast-forwards each repo to its ref and runs the start hook. A repo whose files or history differ from the ref is reset to it, untracked files absent from the ref are removed (`git clean -fd`; gitignored files such as dependency caches stay), and each change is reported.
- `bake.secrets: true` gives the bake script the recipe's secrets, using the build role. Those values then live inside the image snapshot. This is opt-in, and the setting is shown in `builds` output.

## Consequences
- Boot drops to seconds plus a fast-forward. Each image is tied to a code snapshot, so rebuild it when dependencies or the schema change.
- Images built with secrets are as sensitive as the secrets they contain. They are private to the account and expire with the image version.
