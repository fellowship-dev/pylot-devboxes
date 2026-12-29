---
type: reference
title: Provider and release compatibility
description: Match the CLI artifact, authentication route, and lifecycle to the provider.
sources:
  - resource: repo://packages/providers/sprites/meter.mjs
  - resource: repo://packages/cli/src/fit.ts
  - resource: repo://packages/cli/src/providers.ts
  - resource: repo://packages/providers/sprites/cli.mjs
  - resource: repo://packages/providers/sprites/startup.mjs
  - resource: repo://packages/providers/sprites/selection.mjs
  - resource: repo://packages/providers/sprites/database.mjs
  - resource: repo://packages/providers/sprites/pylot
  - resource: repo://packages/providers/sprites/prompt.mjs
  - resource: repo://packages/providers/sprites/probe.mjs
  - resource: repo://packages/providers/sprites/usage.mjs
  - resource: repo://packages/core/src/usage-export.ts
  - resource: repo://packages/cli/package.json
  - resource: repo://packages/providers/cloudflare/cli.mjs
  - resource: repo://packages/providers/cloudflare/recipes.mjs
---
# Provider and release compatibility

| Provider | Installed artifact | Authentication | Operator entry |
| --- | --- | --- | --- |
| AWS Lambda MicroVMs | [CLI 2.25.0](https://github.com/fellowship-dev/pylot-devboxes/releases/tag/v2.25.0) with broker API 3 | AWS operator profile. The broker stores the model login and GitHub credentials and delivers the model login into the devbox, where [the guest can use it](credential-support.md#can-the-guest-use-the-model-login) | `pylot devbox`, `pylot mcp` |
| Cloudflare Containers | CLI 2.25.0 plus [selector setup](../handbook/cloudflare.md#setup) | Worker operator token. Direct Claude recipes deliver the Worker's one setup token into the devbox, where [the guest can use it](credential-support.md#can-the-guest-use-the-model-login) | `pylot devbox --provider cloudflare` and `pylot-cloudflare devbox` |
| Fly Sprites (experiment) | Source companion, Node 22 and flyctl 0.5.38 | Selected Fly session and explicit organization | Companion only, `pylot devbox --provider sprites` |
| Local Microsandbox | [Local workspace quickstart](../handbook/local-quickstart.md) | Docker or Podman, Node.js 22+, Linux with KVM or Apple silicon | Experimental. Local command execution without an account or agent login. Ubuntu with Docker tested. Apple silicon untested. |
| Intel Mac local workspace | [Intel setup](../handbook/local-quickstart.md#intel-macs) | x64 Node.js 22.19+, Gondolin and QEMU | Experimental. Command execution only with the packed client. |

## Offline recipe comparison

`pylot fit` ships in CLI 2.10.0 (`pylot fit --help`). It compares
reference profiles without reading operational YAML, contacting a provider
or allocating a workspace. A match exits 0. A mismatch exits 2 with the
first missing or unverified requirement and a remedy. Add `--json` for
the profile evidence, available features, requested features and failure.
The `lambda` profile describes `lambda-microvm`. Check the actual image digest, account, login, lease and recipe before launch.

For the synthetic Rails fixture, start with a pinned checkout and prepared
files, a five-minute lease and an in-guest Chromium walk on loopback port
3100. This task needs no external port, model login or turn metering.

```sh
pylot fit cloudflare-rails --minutes 5 --require pinned files browser
pylot fit cloudflare-rails --minutes 5 --require pinned files browser guest-claude turns --json
```

The second task adds an autonomous coding turn. The snapshot profile has
no agent login. The separate Cloudflare Claude preview cannot contribute
its login to the fixture. A Sprites host probe also fails `guest-claude`.
Use `memory` for live processes, `files` for prepared disk, `forward` for an
external application port and `fresh` when a real digest check is mandatory.
Offline comparison always leaves freshness unresolved. The Microsandbox
memory result covers the Linux KVM process-resume smoke. It says nothing
about host reboot, agent login, macOS or a particular host's readiness. An unknown lifetime
fails any explicit minimum. Charges remain separate from turn accounting.

## AWS package and source builds

Pylot CLI 2.9.0 uses broker API 3 and the namespaced workload-secret
declarations. Before switching an existing operator to 2.9.0, verify the
stack and its recipe declarations have been migrated. Keep the
known-compatible CLI on stacks that still use the legacy broker and secret
layout. For a source build, record its Git revision and tarball checksum.
See [AWS CLI installation](../handbook/aws-quickstart.md#2-install-the-cli)
and [workload secrets](packages/cli.md#workload-secrets).

## Cloudflare preview

The [Cloudflare source build](../handbook/cloudflare.md#setup)
installs a companion that selects Cloudflare only when you pass
`--provider cloudflare`. It reuses the Pylot CLI's HTTP runtime client and
port forwarder. The AWS provider config and MCP setup continue to address the
AWS CLI. Cloudflare recipes use pinned source. A recipe can name Worker secrets for a
[private repository and its tools](../handbook/cloudflare.md#private-repositories-and-recipe-secrets).
There is no image-build, checkpoint, suspend, or restore workflow in this release.

The source preview adds [fixture snapshots](../handbook/cloudflare.md#experimental-fixture-snapshots)
for isolated operator trials. It requires a matching Worker and companion.

The Worker defaults to four concurrent `standard-1` Containers and a
12-minute lease. The owner can set `maxConcurrent` from 1 to 16 and
`leaseSeconds` from 120 to 3,600 through `PYLOT_CONFIG`; account limits still
apply. Each devbox has its own Container, filesystem, and runtime session.
See [Cloudflare setup and recipe profiles](../handbook/cloudflare.md).

## Fly Sprites experiment

See [guest Claude turns](../handbook/sprites-guest.md) for the opt-in fork workflow.

Use the source launcher from the repository root. Confirm the account with
`flyctl auth whoami` and the Sprites 2 organization in the Fly dashboard.
The profile and its adjacent slot records are private operator state. Start
with a private directory retained outside your checkout. Select the
authenticated Fly CLI profile through `FLY_CONFIG_DIR`. The companion
requires this setting for Fly operations and ignores ambient
`FLY_API_TOKEN`, `FLY_ACCESS_TOKEN` and `SPRITE_TOKEN` overrides. Replace the sample organization, account alias, namespace and
image as needed. Give each profile an independent namespace.

```sh
export PYLOT_UPSTREAM="$(command -v pylot)"
mkdir -m 700 "$HOME/.pylot-sprites-trial"
export PYLOT_SPRITES_CONFIG="$HOME/.pylot-sprites-trial/trial.json"
cat >"$PYLOT_SPRITES_CONFIG" <<'JSON'
{"org":"my-org","prefix":"trial","image":"ruby:3.2.11-bookworm",
 "account":"example","namespace":"trial-01","recipe":"ruby-demo",
 "probes":{"ruby-version":["ruby","-v"]},
 "cpu":1,"ram":2,"slots":2,"cents":100,"budgetCents":200}
JSON
pylot_sprite() { ./packages/providers/sprites/pylot devbox --provider sprites "$@"; }
pylot_sprite build 0
pylot_sprite exec 0 -- ruby -v
pylot_sprite checkpoint 0
pylot_sprite up 1 v1
pylot_sprite exec 1 -- ruby -v
pylot_sprite suspend 1
pylot_sprite resume 1
pylot_sprite status 1
pylot_sprite usage 1
```

Use the version returned by checkpoint. Slot zero owns the durable template.
Stop database writers before snapshotting. A fork starts from the saved
disk. Suspension can retain processes. Verify application readiness after
each wake. Optional profile field `"hooks":{"build":["bash","/prepare"],
"up":["bash","/start"],"resume":["bash","/check"]}` runs argv in the
guest after each corresponding operation. Supply scripts in the image or
stream them over exec. The CLI passes stdin through, disables automatic
port forwarding and limits each remote command to 20 minutes. No automatic
Git checkout, broker or guest model login is included. Keep
credentials and production data out of the image and checkpoints.

Slots are single-use. The first build pins the profile limits, organization,
image and UTC billing month. The provider rechecks the template limit
before forking. Keep the same file, values and directory for the
entire run. The launcher reserves a name before creating a machine,
then sets and verifies a monthly Fly spend limit per Sprite. This is
a planning allowance, not a prepaid account limit. Fork setup, delayed
metering, storage after stop and a new billing month can add charges.
Read partial usage again later. A lost response can leave a reservation.
If status cannot read the limit, find the full ID in the adjacent
`.slot-N` file and compare it with the Fly inventory before proceeding. If identity
is missing, reconcile through the Fly dashboard. Never retry with another
profile to bypass a reservation.

To permanently remove only a trial machine, read its full ID with
`pylot_sprite status 1` and pass it to `pylot_sprite down 1 FULL_ID`.
Remove children first, then repeat for slot zero. Keep the records for
audit. Existing AWS and Cloudflare routes remain on the upstream CLI.


### Choose a fork size and verify startup

The source companion accepts an optional size on a new child. For example,
replace `pylot_sprite up 1 v1` above with `pylot_sprite up 1 v1 --size 1x2`
to exercise the checks on the sample profile. For a larger template use
`--size 4x8` for an interactive trial or `--size 2x4` for lighter tasks.
Supported CPU × GiB pairs are `1x2`, `2x4`, `4x8`, `8x16` and `1x8`.
Neither value may exceed the limits set before building the template.

The companion checks the child identity, spend limit and cold state, applies
the size and verifies Fly's resource configuration. It then boots the guest
and checks `nproc` and Linux `MemTotal` before the startup hook. Guest memory
must be above 90% and below 105% of the requested size, allowing for kernel
overhead. The image must supply `sh`, `nproc` and `awk`. A failed check leaves the
slot reserved for inspection and explicit teardown. A running VM alone
does not establish application readiness.

For staged application checks, supply a trusted `startup` object in the
profile **before building**. It replaces `hooks.up` and `hooks.resume`.
The first build pins the object and recipe identity. Install your own
reviewed scripts in the image or prepared template. Each phase is a
nonempty argv array such as `["/ops/check","browser"]` with no stdin.
A nonzero exit fails the operation. Keep output small and free of secrets.

| Required field | Operator contract |
| --- | --- |
| `fingerprint` | Lowercase 64-character SHA-256 of the approved workspace inputs. |
| `checkout` | Select and verify the requested revision. |
| `inspect` | Recompute the fingerprint from the actual checkout, lockfiles, installed tools and local schema and seed. Print only the digest or `drift` on a mismatch. A saved marker alone is insufficient. |
| `dependencies`, `database` | On mismatch, fully reconcile dependencies and the owned local database. The CLI runs inspect again and requires the expected digest. |
| `start` | Start owned processes, handling stale process markers. |
| `wake` | On explicit resume, check revision, credential freshness and restored services instead of running the cold phases. |
| `verify`, `login`, `browser` | Always verify local targets, isolation, service health, sign-in and browser acceptance on both paths. |

The sized or staged command returns JSON after its checks. On a staged
fork, `reused` means the initial inspection matched and the two preparation
steps were skipped. Use a fresh
fork for unrelated work and only resume a trusted workspace.

Run `pylot_sprite lifecycle` to read local JSON Lines, including after
teardown. The adjacent `.lifecycle.jsonl` file records sized or staged
fork attempts, their suspensions, resumes and cleanup. Each row identifies
the attempt, template ID plus version, child ID when known, timestamps,
total elapsed milliseconds and phase times including CLI overhead. Failed
operations retain completed and failing phase durations. Abrupt controller
termination may omit a row. Deduplicate repeated reads by attempt ID.
Unknown billing fields are null. Gather provider usage separately before
teardown. Turn accounting remains separate.

Use `pylot_sprite lifecycle --meter readings.jsonl` for an offline view.
Supply one operator-attributed reading per line with the lifecycle row's
`provider`, `account`, `namespace`, `recipe`, `boxId` and `attemptId`. Include
`cpuSeconds`, `ramGBSeconds`, independently observed `guestCpuSeconds`,
boolean `partial` and unrounded `costUsd` (nullable for partial data).
Use only counters attributable to that attempt. Save raw Fly totals separately.

The view leaves the ledger intact and includes distinct samples. A partial
reading or contradictory zero leaves the charge unknown. A matching final
reading supplies one cost even on replay. Conflicting final readings fail.
No billing API or model usage is inferred from these operator inputs.

### Promote or roll back a Fly checkpoint

Staged profiles require Node 22.13 or newer with built-in SQLite. Plan the
slot count and total allowance before building. For one promotion and one
consumer you need at least four slots including the template. The basic
two-slot example above is for manual selection only.

After creating a checkpoint in slot zero, use its exact version for two
independent canaries. For example, starting with v7 and generation zero:

```sh
pylot_sprite builds 0
pylot_sprite up 1 v7
pylot_sprite up 2 v7
pylot_sprite promote 0 v7 --generation 0
pylot_sprite up 3 active
```

Both canaries must finish the staged checks with `reused: true`. The CLI
checks the template identity, spend cap and immutable profile, then counts
distinct children and slot records for that version in the current
generation. A rebuilt, failed or resumed child cannot supply that proof.
A fork selecting `active` pins the version when it starts. Later promotions
leave existing children unchanged. Missing selections fail without fallback.

Read `builds 0` before each change. For example, after promoting v8 over
v7 at generation one, use `pylot_sprite rollback 0 v7 --generation 2`.
Only the previous checkpoint is eligible. Use a fresh slot to verify the
rollback. Every successful change advances the generation, so stale requests
and earlier canary evidence cannot promote a checkpoint. Preserve the private
`.selection.sqlite` file, lifecycle log and slot files together. This local
pointer does not protect snapshots against external deletion. Fly checks the
selected checkpoint at fork time. Keep both versions available.

### Claude turns and exports

Use Node 22.13 or newer with built-in SQLite and an authenticated operator
Claude Code CLI supporting restricted mode. Keep `flyctl`, `node` and
`claude` on PATH. The optional profile field `model` defaults to
`claude-opus-5-5`. Before removing the fork, run the following from the
same shell used for the launcher.

```sh
pylot_sprite prompt 1 'Call ruby-version and report the interpreter version.'
pylot_sprite usage --turns --account example --since 2026-01-01T00:00:00Z --until "$(node -p 'new Date().toISOString()')" --json
```

Claude runs on the operator host with built-in tools disabled. Its only
tool is a private stdio bridge that accepts a probe name and passes the
operator's fixed argument vector through the same checked Sprite exec path.
The operator must review these commands for read-only behavior and safe
output. Probe stdout goes to Claude. Never include credentials in the
profile or probe results. Each invocation uses a new Claude session and a
five-minute controller timeout. A completed turn describes model completion.
Verify the answer against app evidence separately.

The prompt prints the result and a content-free turn. Preserve the adjacent
`.usage.sqlite` ledger with the profile. A turn export reads it locally,
even after teardown. The first prompt or export establishes `retainedFrom`.
Repeat using that timestamp for the first complete window. Supply ISO
timestamps with timezone. The finish window includes `since` and excludes
`until`. Use an end after the last finish. Earlier coverage, future bounds,
interrupted requests and oversized windows can produce incomplete results.
Check `complete` and `gaps` before totaling. Narrow windows over 2,000 rows.

The shared `pylot.usage.v1` export uses provider `sprites`, region `global`
and the configured account alias and namespace. Unknown token and cost
fields remain null. The Claude estimate in `costUsd` is distinct from a
subscription payment. Read infrastructure counters via `usage SLOT` before
teardown, and check Fly’s partial flag and actual billing separately.
