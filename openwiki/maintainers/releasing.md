---
type: guide
sources:
  - resource: repo://scripts/pack-check.mjs
  - resource: repo://scripts/synth-assembly.mjs
  - resource: repo://packages/providers/cloudflare/install.mjs
  - resource: repo://packages/providers/cloudflare/wrangler.json
  - resource: repo://.github/workflows/publish.yml
title: "First tagged release: Claude Code and Codex subscriptions"
---
# First tagged release: Claude Code and Codex subscriptions

## Release channels

Check the packed assembly for build-host paths. The synthesizer omits CDK
creation stack traces and the clean-install check verifies the packaged
metadata retains stack tags. Review release notes, evidence and linked
artifacts for operator-specific details before publication.

Published CLI 2.9.0 still requires the separate [Cloudflare preview archive](../handbook/cloudflare.md#setup).
The next CLI tarball bundles the selector, companion and Worker in
`cloudflare/`. Run the release checks below on the same bytes. Keep the
preview instructions available to existing operators.

### Check a bundled Cloudflare candidate

Use a clean user account on Linux or macOS with Node 22 or newer.
Set `CLI_TGZ` to the absolute path to the verified candidate. After
publication repeat with `CLI_TGZ=pylot-cli@X.Y.Z` and no GitHub credentials.

```sh
prefix="$(mktemp -d)"
npm install -g --prefix "$prefix" "$CLI_TGZ"
export PATH="$HOME/.local/bin:$prefix/bin:$PATH"
cd "$prefix/lib/node_modules/pylot-cli/cloudflare"
test -f wrangler.json
```

Keep this prefix while using the installed selector. With owner approval,
follow the [deployment steps](../handbook/cloudflare.md#setup) starting at
`wrangler deploy` in this directory. Use an isolated account and Worker.
The installer only configures the client. Repeat the install against the
same origin and verify that `pylot devbox --provider cloudflare recipes`
still works and `pylot devbox --help` still selects the upstream CLI.
Verify two containers can do work concurrently, have isolated filesystems
and stop independently. Record the deployed Worker, guest runtime version,
CLI version and cleanup. The guest runtime has its own version pin.

`npm run pack:cli` tests the installed selector and checks a repeat install
preserves the operator profile and binding. These checks run offline after
installation. They do not prove a deployment, model turn or setup time.

The procedure below preserves the first AWS release acceptance contract.

## Scope and enforcement status

The launch targets the owner's Claude subscription and ChatGPT login on self-hosted AWS devboxes. API keys are follow-up issue 6; OpenCode comes afterward in issue 5. Disable parked routes from the first-release profile before tagging; merely removing docs is insufficient. Every later supported route must bring real acceptance and non-secret credential requirements.

Implementation is tracked in issue 2. The manual `publish` workflow publishes an existing GitHub release's tarball to npm unchanged (pack once); it does not create the release or enforce this procedure. A small operator-run live procedure is enough for launch; a generalized eval platform is deferred.

## Required before release

- Secure owner-native subscription provisioning, real entitlement, renewal/persistence and no API-key fallback. The candidate preserves genuine native auth separately from conversation sessions and enforces a serialized writer. Verify actual native expiry/renewal and direct mode across two restores; unit tests do not establish continuity. See [credential requirements](../reference/credential-support.md).
- A temporary administrator for deploys and platform credentials (an IAM user key that `init --retire-bootstrap-key` deactivates in the same run; no standing administrator, no recipe holding one) and the `<ns>-operator` identity, approved existing or isolated AWS stack, scoped fixture GitHub access and bounded spend/cleanup custody. No AWS operator or release authority inside the agent devbox.
- Both harnesses make actual model/tool calls, run this repository's real checks in its recipe, continue conversation and create an independently checked fixture PR.
- Two complete short trials per harness with real native suspend/resume, actual configured short expiry, A→B unchanged→C restoration and file/session/auth continuity. The generic self-test uses 1800 seconds. Same-day usable deployment is distinct from qualified stable publication; the provider maximum lifetime remains unchanged.
- The telemetry, private context and export path (issue 39) has a receipt from the [live acceptance procedure](validation/telemetry-capture-acceptance.md): both harnesses, a terminated devbox, a multi-page range, and the redeployed stack (context route, prefix and `OperatorContextPolicy`). Tests alone do not satisfy this. Maintainer analytics is not releasable as a delivery feature until its recipient exists (owner dependency in that document); the release notes must say so.
- Workload secret management (`pylot secrets`, recipe sync and its namespace boundary) has a receipt from the [live workload secret procedure](validation/workload-secrets-acceptance.md): `live: passed` for every check against the redeployed stack, with existing sentinels. Its default `not_run` receipt, source tests and a green CI are not acceptance. Its held gates (delivery and restore inside a devbox, the bake read, deployed IAM readback, bootstrap retirement) each need their own receipt; a held gate keeps the feature from being called accepted.
- Independent assertions and small named broken controls detect missing model work, denied credential access and lost inherited WIP. Retain all attempts, exact artifact/deployment identities, actual cash versus quota and verified cleanup. Missing evidence blocks release.

## Procedure

1. Recheck existing work/resources and current tags, GitHub releases and npm versions. Fix or reconcile the open restore issue 1. Select the next version before freezing source; npm 1.1.0 is already published. The version lives in `packages/cli/package.json` `pylotPublish.version`, each `skills/*/SKILL.md` `metadata.version` and `.claude-plugin/plugin.json` `version`; `npm run skill-check` fails until all of them match.
2. Build and pack once with `npm ci`, `npm run build`, `npm test` and `npm run pack:cli`. `npm test` includes the CLI/broker gate in `packages/cli/src/broker-version.test.ts`: it fails when the CLI's `MIN_BROKER_API` or `REQUIRED_BROKER_FEATURES` asks for more than this tree's broker serves (`versionInfo()`), so bump `BROKER_API_VERSION` (core and the broker handler) or add the feature to the broker in the same release. Record source and tarball/stack hashes. Install that candidate in a clean prefix/home rather than using an unrelated global CLI.
3. Synthesize/diff and deploy approved scoped stack changes; provision subscriptions with the supported protected flow and initialize the operator. Reuse existing resources when appropriate. No secret-valued command-line arguments or auth files in Git/logs.
4. Validate/build the generic self-test recipe. For each harness use existing `build --wait`, `up --harness claude|codex --direct --wait`, `prompt --wait`, `status`, `turns`, `forward`, `suspend` and `resume --wait` commands as appropriate. Run actual repo checks and nonce-bound fixture work; verify outside the agent. Use `recipes/pylot-devboxes-selftest.yaml`, the protected native provisioning helper and [outside procedure](first-release-tests.md). All live attempts and acceptance deficits remain recorded.
5. Run two complete short recovery trials per harness, native forced renewal and broken controls. Retain protected raw evidence and sanitized receipts. Verify cleanup of only run-owned resources. Finalization refuses absent/failed evidence and changed source/artifacts/deployed inputs.
6. Create/push an annotated tag at the accepted SHA. Prepare a draft GitHub release using `gh release create <tag> --verify-tag --draft`, attaching the exact accepted tarball/checksum, matching stack source/deploy instructions and sanitized evidence. Verify tag and assets, then publish under release execution authority.
7. Verify remote tag/asset integrity and clean installation plus critical real turns on the accepted deployment. With the installed candidate CLI, `pylot devbox init --region <r> --dry-run` in every deployed region must show `✓ broker version  broker API <n>`: a warning (`not reported (older broker)`) or failure means that region's broker is not from this release, so redeploy it before publishing. Boot one baked image at its baked ref and one at an older ref (`up --build`) and confirm with `exec -- git status --porcelain` that the worktree matches the ref, with no files kept from another ref (8). Report deployment, GitHub release and npm publication separately. For npm, dispatch the `publish` workflow on the release tag (`gh workflow run publish.yml --ref vX.Y.Z`), so its commit and npm provenance's source commit are the tagged commit. It never builds: it downloads the release's `pylot-cli-X.Y.Z.tgz` and `SHA256SUMS`, checks both against the digest GitHub recorded at upload and the tarball's own name and version, refuses a draft release or a version npm already has, and publishes those bytes. Provenance is attached when the repository is public. Afterward, confirm `npm view pylot-cli@X.Y.Z dist.shasum` equals the SHA-1 of the release asset (`shasum <tgz>`).

A GitHub tag is not proof of deployment or live acceptance. No paid run, deploy or publication is performed by this document. The intended operator procedure must be completed and exercised before claiming it works.
