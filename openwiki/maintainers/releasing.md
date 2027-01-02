---
type: guide
sources:
  - resource: repo://scripts/pack-check.mjs
  - resource: repo://scripts/synth-assembly.mjs
  - resource: repo://packages/providers/cloudflare/install.mjs
  - resource: repo://packages/providers/cloudflare/wrangler.json
  - resource: repo://packages/providers/cloudflare/check-recipe.mjs
  - resource: repo://recipes/cloudflare-public.json
  - resource: repo://.github/workflows/ci.yml
  - resource: repo://.github/workflows/publish.yml
title: "First tagged release: Claude Code and Codex subscriptions"
---
# First tagged release: Claude Code and Codex subscriptions

Maintainer procedure for cutting a pylot-cli release. This repository's
[releases](https://github.com/fellowship-dev/pylot-devboxes/releases) start with v2.10.0, December 22, 2026.
The sections from [Scope and enforcement status](#scope-and-enforcement-status)
on were written before the first AWS release and are kept unchanged as the
acceptance contract: where they say "the launch", "first release" or "before
tagging", read them as the checks a new release must pass. Issue numbers in
those sections come from the tracker used before this repository was public
and do not match its issues or pull requests. Dated receipts are in
[evidence](../evidence/index.md); the newest AWS release receipt there is for
v2.8.0.

## Release channels

Check the packed assembly for build-host paths. The synthesizer omits CDK
creation stack traces and the clean-install check verifies the packaged
metadata retains stack tags. Review release notes, evidence and linked
artifacts for operator-specific details before publication.

CLI 2.9.0 lacked the Cloudflare companion. Starting with 2.10.0, the
CLI tarball bundles the [selector](../handbook/cloudflare.md#setup), companion and Worker in
`cloudflare/`. Run the release checks below on the same bytes. Keep the
preview instructions available to existing operators.

For a same-repository pull request from `release/X.Y.Z`, the
`release-package` CI job packs the pull request head. Download the
`pylot-release` artifact from that successful run. Require `SOURCE_COMMIT`
to match the reviewed head and check the tarball against both `SHA256SUMS`
and the digest recorded during acceptance. Tag that head. After publishing,
compare the GitHub and npm downloads against the same digest before
publishing a security advisory.

For 2.27.0, install the 2.27.0 client. You can keep a Cloudflare Worker from
2.22.0 through 2.26.0. With those Workers, completions of turns started by
`submit-once` are missing from the [opt-in counts](../reference/usage-counts.md).
Other eligible observations still count. To include those turns, follow the
[Worker upgrade procedure](../handbook/cloudflare.md#upgrade-a-worker) using the
verified 2.27.0 package explicitly in place of the Setup pin. Confirm that
`pylot devbox --provider cloudflare version` reports 2.27.0 for the Worker after
deployment. A 2.26.0 client also works with that Worker. The guest runtime needs
no rebuild. Counts stay off after the upgrade until a person enables them. On
AWS, set `telemetry` to true before the next boot if you want traces and it is
not already true. No stack redeployment is required for this setting.

For 2.26.0, upgrade the client. The [Intel Mac quickstart](../handbook/local-quickstart.md#intel-macs)
uses Gondolin 0.15.0 and QEMU for the built-in local workspace. The Intel
test runs on macOS 15 with Nix 2.31.2. Existing Cloudflare operators can
keep the 2.22.0 Worker and guest runtime.

For 2.25.0, upgrade the client. The experimental local workspace supports
`push` and `pull` on your own computer. Follow the
[local quickstart](../handbook/local-quickstart.md). Existing Cloudflare
operators can keep the 2.22.0 Worker and guest runtime.

For 2.24.0, upgrade the client. The experimental local workspace runs on
your own computer without a cloud account. It needs Linux with KVM or an
Apple-silicon Mac. The [local quickstart](../handbook/local-quickstart.md)
was tested on Ubuntu 24.04 with Docker. macOS, Podman and arm64 are
untested. The local route has no agent login wired. Existing Cloudflare
operators can keep the 2.22.0 Worker and guest runtime.

For 2.23.1, upgrade the client. The live trial points to Cloudflare setup
when the local profile is missing. If a Cloudflare push cannot confirm the
final step, the client reports where temporary staging files may remain.
The existing Cloudflare Worker and guest runtime support this release.

For 2.23.0, upgrade the client. Cloudflare `up` waits for a free slot by
default. Use `--no-wait-for-slot` to fail immediately when the Worker is
full. The client changes require no Cloudflare Worker or guest runtime
deployment. The install guides use the pinned npm package. For embargoed fixes, the
[npm-first release procedure](#publish-a-security-fix-to-npm-before-disclosing-source)
verifies the tarball from npm before the source goes public.

For 2.21.0, update strict `pylot.usage.v1` readers first to accept the
optional Cloudflare `endReason` on interrupted gaps. Upgrade clients,
then deploy the matching Worker and runtime together with the new runtime
checksum. Rebuild and verify baked recipes against that checksum. The
registry creates two SQLite tables automatically. An older runtime still
stops but cannot supply snapshots. Check `turns` after `down` on a fresh
box. Roll back the Worker and runtime together if needed. Earlier Workers
ignore the new tables.

For 2.20.0, upgrade every Cloudflare client first. Only the sending
client checks local directories. Then deploy the matching Worker and
runtime together. The serialized guest audit changes the build fingerprint.
For recipes with baking enabled, rebuild and verify before relying on the
new audit. An older snapshot has not passed it. Recipes without baking
need no rebuild.

For 2.19.0, deploy the Cloudflare Worker and guest runtime together.
A Worker at 2.18.0 or earlier rejects cancellation reports from the new
runtime. Follow the [Cloudflare handbook](../handbook/cloudflare.md)
for the runtime checksum and rollback procedure.

### Publish a security fix to npm before disclosing source

Use this order for an embargoed fix. Complete the applicable release checks
on the private candidate. Run the commands in Bash on Linux from the private
checkout at the reviewed fix commit. Use a GitHub CLI account with release
access. Keep the fix, release notes and validation output private until step 5.

1. Pack the reviewed commit and record the tarball checksum. Set `version` to
   the version in `packages/cli/package.json` under `pylotPublish.version`.

   ```bash
   set -euo pipefail
   repo=fellowship-dev/pylot-devboxes
   version=X.Y.Z
   tag="v$version"
   file="pylot-cli-$version.tgz"
   fix=$(git rev-parse HEAD)
   public="https://github.com/$repo.git"
   test -z "$(git status --porcelain)"
   git fetch "$public" main
   git merge-base --is-ancestor FETCH_HEAD "$fix"
   git log --oneline FETCH_HEAD.."$fix"  # step 5 makes all of these public
   npm ci
   npm run pack:cli
   (cd dist && sha256sum "$file" > SHA256SUMS)
   ```

2. Attach the exact tarball and checksum to a draft in the public repository.
   `--target main` lets GitHub stage the draft without the fix commit.
   Supply the reviewed notes in `release-notes.md`.

   ```bash
   remote_tag=$(git ls-remote --tags "$public" "refs/tags/$tag")
   test -z "$remote_tag"
   gh release create "$tag" -R "$repo" --draft --target main \
     --title "$tag" --notes-file release-notes.md "dist/$file" dist/SHA256SUMS
   test "$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft)" = true
   ```

3. Rehearse the dispatch and read the URL it returns. Wait for the
   `publish-draft` job to succeed. The rehearsal downloads and verifies the
   same assets and runs `npm publish --dry-run`. The public run log shows the
   version and tarball checksum. A passing dry run does not prove that npm
   accepts the workflow's identity.

   ```bash
   gh workflow run publish.yml -R "$repo" --ref main \
     -f version="$tag" -f dry_run=true
   ```

4. Dispatch the real publish on `main`. This cannot be undone.

   ```bash
   gh workflow run publish.yml -R "$repo" --ref main \
     -f version="$tag" -f dry_run=false
   ```

   Set `run_id` to the number at the end of the returned URL. Wait for the
   run to succeed, then for the public registry to serve the exact tarball.
   npm can take a few minutes. Continue only when the checksum prints `OK`.

   ```bash
   run_id=RUN_ID
   gh run watch "$run_id" -R "$repo" --exit-status
   verify=$(mktemp -d)
   npm_url=""
   until [ -n "$npm_url" ]; do
     sleep 10
     npm_url=$(npm view "pylot-cli@$version" dist.tarball \
       --registry=https://registry.npmjs.org 2>/dev/null || true)
   done
   curl --fail --silent --show-error --location --retry 10 --retry-delay 10 \
     --retry-all-errors "$npm_url" -o "$verify/$file"
   (cd "$verify" && sha256sum -c "$OLDPWD/dist/SHA256SUMS")
   ```

5. Push the approved source and annotated tag to the public repository, then
   publish the draft. Use the repository's approved source integration
   procedure if a direct fast-forward to `main` is unavailable. The tag must
   still point to the exact reviewed fix commit. With a positional tag alone,
   `gh release edit --verify-tag` skips the existence check, and GitHub created
   the missing tag at `main` when a push failed for a draft made with
   `--target main`. [GitHub CLI source](https://github.com/cli/cli/blob/v2.88.1/pkg/cmd/release/edit/edit.go#L108-L118)

   Run this as a single block. Continue only if it succeeds.

   ```bash
   if git tag -a "$tag" "$fix" -m "$tag" &&
     git push --atomic "$public" "${fix}:refs/heads/main" "refs/tags/$tag" &&
     remote_tag=$(git ls-remote --exit-code "$public" "refs/tags/${tag}^{}") &&
     test "$remote_tag" = "$(printf '%s\trefs/tags/%s^{}' "$fix" "$tag")"; then
     gh release edit "$tag" -R "$repo" --verify-tag --draft=false ||
       { echo 'Release edit failed. Check whether the draft was published.' >&2; false; }
   else
     echo 'This run did not publish the draft. Check the push and verify the remote tag exists at the fix commit.' >&2
     false
   fi
   ```

6. Confirm the public source accounts for the npm package. Repack from the
   public tag with the same Node and npm versions used in step 1. Compare
   SHA-256 digests for a reproducible pack. When the digests differ, compare
   the archive member names and file contents. Resolve any difference before
   publishing the advisory.

   ```bash
   git clone --depth 1 --branch "$tag" "$public" "$verify/source"
   test "$(git -C "$verify/source" rev-parse HEAD)" = "$fix"
   (cd "$verify/source" && npm ci && npm run pack:cli)
   rebuilt="$verify/source/dist/$file"
   if ! cmp -s "$rebuilt" "$verify/$file"; then
     tar -tzf "$rebuilt" | LC_ALL=C sort > "$verify/tag.members"
     tar -tzf "$verify/$file" | LC_ALL=C sort > "$verify/npm.members"
     diff -u "$verify/tag.members" "$verify/npm.members"
     mkdir "$verify/tag" "$verify/npm"
     tar -xzf "$rebuilt" -C "$verify/tag"
     tar -xzf "$verify/$file" -C "$verify/npm"
     diff -r --no-dereference "$verify/tag" "$verify/npm"
   fi
   sha256sum "$rebuilt" "$verify/$file"
   ```

7. Publish the reviewed advisory. Set `advisory` to the draft's GHSA ID.

   ```bash
   advisory=GHSA-xxxx-xxxx-xxxx
   gh api --method PATCH "repos/$repo/security-advisories/$advisory" \
     -f state=published --jq .html_url
   ```

npm provenance on this path names the **public `main` commit that ran the
workflow**. The fix commit becomes public in step 5. The comparison in
step 6 ties the npm tarball to that source. The
[tag dispatch](#procedure) remains available for ordinary releases, with
provenance tied to the tag's commit.

### Check the opt-in counts

These checks apply to 2.27.0 and every later release. They cover the promises
in the [2027-01-01 telemetry amendment](../decisions/0008-telemetry.md#amendment-2027-01-01-opt-in-daily-counts-for-the-maintainers).
Use fictional data and a test receiver until the production readback. Keep a
receipt with the version, tarball digest, commands, exit codes and request
counts. The table says what to run or observe. It records no completed run. Test
names are in quotes:

- **Silence check:** the exact release tarball, installed in clean homes with its
  traffic recorded. It needs a disposable Linux account and `strace`:

  ```bash
  python3 scripts/analytics-silence-check.py --disposable --tarball pylot-cli-X.Y.Z.tgz
  ```

- **CLI tests:** `npm ci && npm run build && npm test`, on the release's source.
- **Cloudflare client tests:** `node --test packages/providers/cloudflare/*.test.mjs`, on the same source after the build.
- **Receiver tests:** `node --test packages/counts-receiver/*.test.mjs`, on the source that is deployed.
- **Observed:** no public command does this. An operator does it on the receiver
  or in the records named, and writes down what was seen.
- **By hand:** no automated check covers this. The row gives the steps and the
  exact thing to observe.

| Check | Run or observe | Pass when |
|---|---|---|
| Silence without consent | Silence check | Zero requests and no counts file under the account's home after: a fresh install, an upgrade from 2.26.0, setup without a terminal, ordinary CLI and MCP use, a refused `enable`, `status` and `preview`. |
| No other way to consent | Silence check, CLI tests | A flag, a variable, piped input, CI, a recognized agent environment and a wrong code each fail to record consent. No MCP tool mentions the counts. |
| No configuration key or repository file grants consent | By hand | In a clean operating system account, unset `XDG_CONFIG_HOME` and `PYLOT_DEVBOXES_CONFIG`. Point `PYLOT_ANALYTICS_ENDPOINT` to a recording loopback receiver at `/v1/day`. First run `pylot devbox config set analytics true` and observe `cannot set "analytics"`. Then put `analytics: true` in `~/.config/pylot-devboxes/config.yaml`, run `pylot devbox config` and observe `unknown key "analytics"`. Remove that line. Last, put it in a `config.yaml` in the root of a repository, beside a copy of an enrolled `analytics` directory from another home, run `pylot devbox config` from that root and observe that it succeeds. After each attempt, observe that `pylot devbox analytics status` begins with `usage counts: off`, that `~/.local/state/pylot-devboxes/analytics` does not exist, and that the receiver recorded zero requests. |
| State that someone else placed | CLI tests, Silence check | With an enabled state in a directory named by `PYLOT_DEVBOXES_STATE_DIR`, `XDG_STATE_HOME` or `HOME`, `status` reads as off. A state in the right place also reads as off if it is or is reached through a symbolic link, belongs to another user or has a mode other than 600. With a link or another mode, a command then makes no request. |
| Consent copied between homes | Silence check | A whole counts directory copied to another home, key included, reads as off and sends nothing. The original still counts. After `disable`, a restored backup reads as off if the key is missing or its inode or creation time changed. A restore that preserves the key and its identity in the same home for the same user can restore consent. |
| Endpoint override | Silence check, CLI tests | `PYLOT_ANALYTICS_ENDPOINT` accepts loopback addresses only and refuses every other one, the published address included. The disclosure then names "local test receiver, not Fellowship". The override neither creates a consent for Fellowship nor reuses one. |
| Disclosure | `pylot devbox analytics --help`, Silence check, CLI tests ("is the text that was reviewed: another digest turns counts off for everyone who accepted this one", "no consent to an earlier text still counts"), observed on the deployed receiver | The recipient, infrastructure provider, endpoint, schema, purposes, retention and field list match the [data dictionary](../reference/usage-counts.md). Both say that day rows are due for removal after 35 days, can remain after a failed cleanup, and may remain in recovery history for up to 30 days after removal. Neither promises a total. Compare both against the deployed receiver during production readback. A mismatch holds the release. Changing any of them makes `status` read as off. The text states that Pylot cannot detect an agent that controls a terminal, that software already running as the account can write the files, the small-population warning, and the dated ranges Fellowship keeps. |
| Preview | Silence check, CLI tests ("names every header that is sent, for a summary and for a deletion, and so does preview") | The captured body equals the JSON printed by `preview`, excluding its terminating newline. It has exactly the keys in the data dictionary and no CLI version. The request has only the headers listed there, so no cookie or authorization header, and no query string. A redirect is not followed. |
| Preview while the lock is held | CLI tests ("preview behind a lock that is not let go does not say that counts are off", "status, preview, enable, disable and delete by code, one after the other"), Silence check ("Turned off while a reset or an enable is suspended") | With valid consent and the state lock held past the preview wait, `preview` prints an example with nobody's identifier and says it could not read the current state. With counts off, it says they are off. |
| Product unaffected | Silence check, Cloudflare client tests | With a receiver that hangs, fails, redirects, is closed (`503`) or is unreachable, output and exit codes are unchanged and no second attempt follows. |
| One time limit | Silence check, CLI tests | With the lock held by another process and a receiver that hangs, recording never waits, and recording and sending together take at most 1,500 ms of a command. |
| Disable | Silence check, CLI tests | The stored deletion codes are printed, the consent is gone at once and later commands make zero requests, including from a process that was already counting. No local counts state is left, except the files of processes that it could not confirm had stopped. Then it names them and exits 1. |
| Commands that overlap with turning counts off | CLI tests ("once disable or delete has said that counts are off, nothing that was already running turns them on again", "a code typed while delete waits for the receiver is a new choice under a new identifier"), Silence check ("Turned off while a reset or an enable is suspended") | Interrupt a `reset`, an `enable` whose code was typed, recording, an identifier change, sending, a `410` and `preview` at each step with a `disable` or `delete`. Check that an invalidated key cannot authorize a new summary. Keep `enable` suspended for more than 250 ms after typing the code before resuming it. Check that it refuses and exits 1. An overtaken `reset` or `enable` says so and exits 1, and no deletion code is lost. A timely key created after the final revocation check can authorize a new enrollment, including while `delete` waits for the receiver. An in-flight summary can still arrive. |
| A code typed before counts were turned off | CLI tests ("a code typed while enable stands still at its prompt does not count after", "nor one typed while enable stands still just after it showed the code", "nor one typed before the machine slept, where the clock of the time limits stands still meanwhile", "a code typed after that is a new choice, also where enable stood still before"), Silence check ("Turned off while a reset or an enable is suspended") | Suspend `enable` at its prompt, type the code and run `disable` or `delete`. Keep `enable` suspended for more than 250 ms after typing the code before resuming it. Counts stay off and no summary is sent. `enable` says that it was held up and exits 1. Its key has to exist within 250 ms of the last moment at which it knows that the code was not typed yet. After a longer delay it is refused, also if nobody turned counts off. A code typed after `disable` or `delete` said off turns counts on, also in an `enable` that was already at its prompt. A timely key created after the final revocation check can authorize a new enrollment, including while `delete` waits for the receiver. |
| A command killed while it changes the files | CLI tests ("status does not call it nothing when a command was killed before it was done") | With only a key file left, counts read as off. `status` says that files of a command are there, and `disable` removes them. |
| A directory that a killed command left | CLI tests ("status names every place where a secret is still on disk after", "status, delete and disable with a directory that a killed disable had moved aside", "status says why a choice that is there does not count"), Silence check ("Turned off while a reset or an enable is suspended") | `status` names each directory `analytics.removed-…` that a killed `disable` or `delete` left, also while counts are on again. After local revocation succeeds, `delete` names visible leftover directories, points to `disable` and exits 1, even if the receiver confirmed every requested deletion. `disable` prints the stored codes and removes the directories once no sender file needs to remain. Where a symbolic link blocks the view, `status` says that what is kept is not known. |
| Another process is about to send | Silence check, CLI tests, Cloudflare client tests | While another command writes its request, `disable`, `delete` and `reset` return only after that, and no summary request under the earlier choice begins once they have exited 0. |
| A sender that was suspended | Silence check, CLI tests, Cloudflare client tests | `disable`, `delete` and `reset` name each such process and exit 1, and a new `enable` is refused and records nothing, every time until the process is done or gone. Then `disable` exits 0 and leaves no file. A process that was killed is not waited for. |
| Two seconds on this machine | CLI tests ("the two seconds on this machine, shared by everything a command does there", "all steps of one delete together wait for at most two seconds", "no command that changes the choice looks at other processes again once its time is over"), Silence check ("The time that disable, delete, reset and enable take here") | `disable`, `delete`, `reset` and `enable` have one two-second budget, which starts when the timed counts operation begins. It covers local lock and sender waits, process checks and writes. With only the lock held and no outstanding sender, `disable` exits 0. `delete` turns counts off, asks for no deletion, keeps the codes and exits 1. `reset` and `enable` leave the choice as it was and exit 1. Work that finishes late exits 1 and says how long it took. |
| Time for the receiver to delete | CLI tests ("a receiver that is slow and answers is waited for, and that is not time of this machine", "delete waits for at most 10 seconds for one answer and 30 for all, and keeps the codes it did not get to"), Silence check ("The time that disable, delete, reset and enable take here") | A `204` after 2.4 seconds is waited for, and `delete` exits 0. One request waits for at most 10 seconds and all of one `delete` together for at most 30. Codes it did not get to stay on the machine. |
| One command paused | Silence check, CLI tests | With `PYLOT_ANALYTICS=off`, a command neither records nor sends, also while another command does. |
| Reset | Silence check, CLI tests | The previous deletion code is printed, and kept on the machine if a send was attempted under it. The next body carries a new `id` with `start` set to `reset`. |
| Identifier lifetime | Silence check, CLI tests | With a controlled clock, the `id` is the same 13 days after its first useful day and another one on the next day. Without a useful day it is the same 15 days after creation and another one on the next. It never lasts beyond 30 days. The next body has `start` set to `rotation`. |
| Delete while on | CLI tests, Silence check | `delete` turns counts off first. If the lock stays held, it sends nothing, keeps existing codes and asks you to repeat any newly supplied code. Otherwise it prints the codes before asking. `delete` attempts the current identifier's code and any other codes still kept for deletion, within its request limits. It keeps codes it did not reach. A code can be cleared after its own `204`, or by `disable`, which prints it. If local cleanup fails after a `204`, it exits 1. Retry once the local lock is available to clear the confirmed code. Once every code is cleared, no local state is left, unless counts were turned on again, another process may still send or a killed command left files. |
| Deletion codes survive a failed delete | Silence check, CLI tests | After a `503`, no answer, or a `410` that arrives meanwhile, each code without its own `204` is still on the machine and was printed. Counts stay off, and a repeated `delete` finishes it and leaves no file. |
| Delete after disabling | Silence check, CLI tests, Receiver tests | A printed code deletes its rows with `--code` and no consent. After a `503` the code is the only thing on the machine, and nothing is counted. A repeated `delete` with its `204`, or `disable`, removes it. |
| Identifier from a deletion code | CLI tests ("gives a way to get the identifier from a deletion code that is the one in use") | The formula in the data dictionary turns a deletion code into the identifier it belongs to. |
| Deleted identifier | Receiver tests, Silence check, CLI tests, observed on staging | No row remains. The marker is in both D1 and KV and is due for removal from each after 40 days. A new send gets `410` and stores nothing, and the `410` turns counts off on the machine that sent it if that identifier is still in use there. |
| A `410` while the lock is held | CLI tests ("a 410 while another process has the lock"), Silence check ("A 410 while another process has the lock") | With the lock held by another process, a `410` for the identifier in use still stops the process that received it. Once its marker is written, later consent checks in every Pylot process read as off, before and after the lock is free. `status` says that the identifier was deleted. A newer identifier keeps counting. A successful `disable`, `delete` or new `enable` clears what is left. |
| What counts, and on which day | Silence check, CLI tests, Cloudflare client tests | A result counts once, on the UTC day it ended, and not again on a later day, after 2,048 newer results or after a reset. A `submit-once` counts only when the Worker answers `created`, so one first sent while counts were paused, off or under another identifier never does. |
| Strict order | CLI tests ("an end at the very instant of an enable or reset does not count, and one a millisecond later does", "a turn or command that was asked for in the very millisecond of an enable or reset does not count, and one a millisecond later does", "does not take a start attempt and a request in one millisecond for the start that came first", "by when each ended, in whatever order they are seen") | A turn or command that was asked for or ended in the same millisecond as an `enable` or `reset` counts nothing. `ttfu` is `none` unless the first start came before the result was asked for, and for two commands the same millisecond does not show that. A failure counts as open only if it ended after the last success at its stage. |
| Two changes in one millisecond | CLI tests ("two enables or resets in one millisecond are two: what looked between them records nothing after the second") | A command that began under one `enable` or `reset` records nothing after the next one, even if both have the same time. |
| Receiver privacy | Receiver tests, observed on the deployed receiver | The settings read back show Workers Logs, invocation logs, traces, Logpush and tail captures off, with observability and traces set off explicitly. Stored columns hold no IP address or free text. An extra key, an oversized body and a query string are rejected. |
| Contradictory reports | Receiver tests | A useful command, turn or artifact without `ready`, and a `ttfu` without a useful result, each get `400` and store nothing. Every kind of day the CLI can report is accepted. |
| Caps | Receiver tests | Per UTC day, new identifier 1,001 and write 20,001 get `429` and store nothing. Once the 1,000-deletion budget is exhausted, so does a deletion of an identifier with no rows, label or deletion marker. Known identifiers can still be deleted, subject to request rate limits. |
| Expiry | Receiver tests, observed on staging | Day rows are due for removal 35 days after their UTC day. With backdated rows, daily cleanup and a readout each remove the expired ones. They also do when KV does not answer, and a readout then gives no figures. The readout warns if the last recorded successful cleanup is older than yesterday or absent. A first useful day goes with the identifier's last row. Exact activity figures in the receiver expire with the rows. Saved private ranges remain. |
| Maintenance gate | Receiver tests, observed on staging | A valid report, a deletion and an authorized readout that reach a closed gate each get `503` before work begins and change nothing. A deletion already in flight when the gate closes may have taken effect when it gets `503`. A second restore or migration is refused, and only the number of the one that holds the gate opens it, after its work is confirmed. |
| Restore and reapply | Receiver tests, observed on staging | No restore is sent without a complete copy of the deletion markers in the gate's storage. Restore the database to a point before a deletion and before an expiry. The gate stays closed until the deletions are back, and then none of those rows is in the database or in a readout. The copy is gone once the gate is open. The provider's recovery period is still the disclosed 30 days. |
| Changed tables | Receiver tests, observed on staging | Rehearse deployment through the maintainers' operator tool and confirm that a schema mismatch stops it before upload. A migration moves every row, and no deletion marker ends earlier than before. |
| Readout | Receiver tests | A seeded fixture returns exactly its expected readout. Headline figures count `start` `enrollment` only, resets and rotations are apart, and re-enrollment, lost sends, failures before enrollment and failures recovered the same day are listed as gaps. |
| Saved summaries hold only ranges | Observed in the maintainers' records | From a fixture with 19 enrolled installations, the saved summary holds the range "15 to 19" and nothing else. From one with 20 or more, every figure is a range of five or "10,000 or more", no breakdown adds up to a total, and a failure stage or time is named only when at least 5 installations share it. Neither holds an exact count. |
| AWS execution traces | CLI tests, scenarios 1 and 1a of the [telemetry acceptance procedure](validation/telemetry-capture-acceptance.md#scenarios) | With `telemetry` unset or false, a booted devbox writes no trace events. With it set to true they appear. |
| AWS traces stay off after an upgrade from 2.26.0 | By hand, with the fixture turn of scenario 1 of the [telemetry acceptance procedure](validation/telemetry-capture-acceptance.md#scenarios) | Use one AWS fixture and one configuration path for both versions, and unset `PYLOT_DEVBOXES_TELEMETRY`. Install 2.26.0 in a clean home and leave `telemetry` unset. Run `pylot devbox capture` and observe `metadata: ON (default; control: telemetry)`. Upgrade to the candidate, run it again and observe `metadata: off (default; control: telemetry)`. Boot a fresh devbox, run the fixture turn and read that devbox's own stream in the log group `/aws/lambda-microvms/<namespace>-<recipe>`. Observe no `trace.start` or `tool.call` event in it. |
| An earlier trace choice survives the upgrade | By hand, with the fixture turn of scenario 1a of the [telemetry acceptance procedure](validation/telemetry-capture-acceptance.md#scenarios) for `true` and of scenario 1 for `false` | Use the same AWS fixture and configuration path as in the row above, with `PYLOT_DEVBOXES_TELEMETRY` unset. With the 2.26.0 binary, run `pylot devbox config set telemetry true`. Upgrade to the candidate, run `pylot devbox capture`, boot a fresh devbox and run the fixture turn. Observe `metadata: ON (file; control: telemetry)` and a `trace.start` event in that devbox's own stream. Then go back to the 2.26.0 binary, run `pylot devbox config set telemetry false`, upgrade again and repeat with another fresh devbox. Observe `metadata: off (file; control: telemetry)` and no trace event in its stream. |
| Access and separation | Receiver tests, observed on the deployed receiver | Private readout and admin routes refuse a missing or wrong token. Label synthetic identifiers before uploading and after each rotation or reset. Verify they are absent from the unlabelled readout, then purge the synthetic cohort's day rows. The labels remain until expiry or identifier deletion. These identifiers are enrolled by script only in disposable environments, which is not evidence of a person's consent. |

**Stop the release** if ordinary use creates counts state or sends a summary
without valid consent, or if consent is accepted through an invalid ownership,
location or seal. A requested deletion may save its code and contact the receiver
while counts are off. A later `delete` can retry that code.

Also stop it if consent can be recorded any other way, if the endpoint can be
moved off loopback, if a sent body differs from its preview, if `status` does not
name a directory that a killed command left, if a code that waits for its deletion
is dropped without its `204` or a `disable` that prints it, if a row survives its
deletion, if an expired row survives a successful cleanup or readout, if a deleted
row is still there after a restore when the gate opens, if a cap does not hold, if
a saved summary holds an exact count, or anything but the enrolled range below 20,
if an IP address or free text is stored or logged, or if a check was not run. Stop
if revoked consent authorizes a new request after `disable` exits 0, or if
`enable` accepts a key created more than 250 ms after its last confirmed empty
look. Stop if ordinary CLI or MCP work waits on a summary upload beyond 1,500 ms.
Apply the separate 10-second and 30-second limits to requested deletions. Do not
open the production receiver until its privacy readback passes. Report an
unverified promise as a gap in the receipt and hold the release on it.

Three things are not reasons to stop. A code typed into `enable` after `disable`
or `delete` said off is a new choice, also while `delete` waits for the receiver.
An enrollment whose timely key escapes the final revocation check can take effect
even before the off message. An in-flight summary can still arrive.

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

### Install a staged Cloudflare candidate

Use this when a coding agent sets up a new owner from a candidate that is
not published yet. A reader installing the published release starts at
[the agent install guide](../handbook/agent-install.md) instead. Without a
candidate, follow [the source installation](../handbook/cloudflare.md#setup).
Stop before deployment until the owner confirms the account and approves
paid Containers. With a verified release candidate you can skip the build as
described below.

For a new owner, confirm Node.js 22+, npm, Wrangler 4.172.1+, a Cloudflare
account with Containers enabled, and approval for the target account and
usage charges before deployment. Get the candidate tarball and its trusted
SHA-256 digest from the maintainer. On Linux, from the download directory
with `archive` set to the tarball filename and `digest` to the expected hash,
run the following in a fresh shell. On macOS substitute `shasum -a 256 -c -`
for `sha256sum -c -`.

```sh
set -e
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
prefix="$HOME/.local/share/pylot-candidate"
npm install --global --prefix "$prefix" "./$archive"
export PATH="$HOME/.local/bin:$prefix/bin:$PATH"
cd "$prefix/lib/node_modules/pylot-cli/cloudflare"
test -f wrangler.json
node check-public-recipe.mjs claude-pony
export PYLOT_UPSTREAM="$prefix/bin/pylot"
```

The offline plan shows the public commit, lease and test command. It
should say `"verified":false` until you run the check in a real checkout.
The package includes `cloudflare-public.json` as an example. Deploying the
default Worker does not automatically enable OpenSEO. After setup, check
a ready, unmodified Claude Pony box with
`node check-public-recipe.mjs claude-pony --box "$id"` before delegating.
Use a trusted project for [direct login](../reference/credential-support.md#can-the-guest-use-the-model-login). The guest can use the login itself.

Continue at the deployment command in [Cloudflare setup](../handbook/cloudflare.md#setup).
Keep secrets out of chat. After importing the binding, verify
`pylot devbox --provider cloudflare recipes`. Use the public Pony recipe
to check lifecycle before enabling model access. An invited teammate with
an existing operator profile should skip deployment and secret import,
run `node install.mjs` without an origin and verify the same recipe listing.
A fresh teammate without an approved profile needs owner provisioning.
Do not replace a shared Worker's operator secret with a newly generated one.

If installation stops, rerun the same command with the original origin.
The bundled installer publishes the profile and binding together. A
`.pending-` directory left after interruption may contain an unused secret.
Keep it private. If the active directory contains only one file, recover
the matching pair from the owner before retrying. A different origin needs
a separate profile. Package CI times cold npm installation, configuration
against a placeholder URL and repeat setup in a clean home. These timings
exclude cloud provisioning, user approvals and the first model turn.

The procedure below preserves the first AWS release acceptance contract.

## Scope and enforcement status

The launch targets the owner's Claude subscription and ChatGPT login on self-hosted AWS devboxes. API keys are follow-up issue 6; OpenCode comes afterward in issue 5. Disable parked routes from the first-release profile before tagging; merely removing docs is insufficient. Every later supported route must bring real acceptance and non-secret credential requirements.

Implementation is tracked in issue 2. The manual `publish` workflow publishes a GitHub release's tarball to npm unchanged (pack once); it does not create the release or enforce this procedure. A small operator-run live procedure is enough for launch; a generalized eval platform is deferred.

## Required before release

- Secure owner-native subscription provisioning, real entitlement, renewal/persistence and no API-key fallback. The candidate preserves genuine native auth separately from conversation sessions and enforces a serialized writer. Verify actual native expiry/renewal and direct mode across two restores; unit tests do not establish continuity. See [credential requirements](../reference/credential-support.md).
- A temporary administrator for deploys and platform credentials (an IAM user key that `init --retire-bootstrap-key` deactivates in the same run; no standing administrator, no recipe holding one) and the `<ns>-operator` identity, approved existing or isolated AWS stack, scoped fixture GitHub access and bounded spend/cleanup custody. No AWS operator or release authority inside the agent devbox.
- Both harnesses make actual model/tool calls, run this repository's real checks in its recipe, continue conversation and create an independently checked fixture PR.
- Two complete short trials per harness with real native suspend/resume, actual configured short expiry, A→B unchanged→C restoration and file/session/auth continuity. The generic self-test uses 1800 seconds. Same-day usable deployment is distinct from qualified stable publication; the provider maximum lifetime remains unchanged.
- The telemetry, private context and export path (issue 39) has a receipt from the [live acceptance procedure](validation/telemetry-capture-acceptance.md): both harnesses, a terminated devbox, a multi-page range, and the redeployed stack (context route, prefix and `OperatorContextPolicy`). Tests alone do not satisfy this. Maintainer counts have a recipient from 2.27.0 and their own [release checks](#check-the-opt-in-counts).
- Workload secret management (`pylot secrets`, recipe sync and its namespace boundary) has a receipt from the [live workload secret procedure](validation/workload-secrets-acceptance.md): `live: passed` for every check against the redeployed stack, with existing sentinels. Its default `not_run` receipt, source tests and a green CI are not acceptance. Its held gates (delivery and restore inside a devbox, the bake read, deployed IAM readback, bootstrap retirement) each need their own receipt; a held gate keeps the feature from being called accepted.
- Independent assertions and small named broken controls detect missing model work, denied credential access and lost inherited WIP. Retain all attempts, exact artifact/deployment identities, actual cash versus quota and verified cleanup. Missing evidence blocks release.

## Procedure

1. Recheck existing work/resources and current tags, GitHub releases and npm versions. Fix or reconcile the open restore issue 1. Select the next version before freezing source; npm 1.1.0 is already published. The version lives in `packages/cli/package.json` `pylotPublish.version`, each `skills/*/SKILL.md` `metadata.version` and `.claude-plugin/plugin.json` `version`; `npm run skill-check` fails until all of them match. The Cloudflare Worker reports `RELEASE_VERSION` in `packages/providers/cloudflare/worker.mjs`; its tests fail until that matches too.
2. Build and pack once with `npm ci`, `npm run build`, `npm test` and `npm run pack:cli`. `npm test` includes the CLI/broker gate in `packages/cli/src/broker-version.test.ts`: it fails when the CLI's `MIN_BROKER_API` or `REQUIRED_BROKER_FEATURES` asks for more than this tree's broker serves (`versionInfo()`), so bump `BROKER_API_VERSION` (core and the broker handler) or add the feature to the broker in the same release. Record source and tarball/stack hashes. Install that candidate in a clean prefix/home rather than using an unrelated global CLI.
3. Synthesize/diff and deploy approved scoped stack changes; provision subscriptions with the supported protected flow and initialize the operator. Reuse existing resources when appropriate. No secret-valued command-line arguments or auth files in Git/logs.
4. Validate/build the generic self-test recipe. For each harness use existing `build --wait`, `up --harness claude|codex --direct --wait`, `prompt --wait`, `status`, `turns`, `forward`, `suspend` and `resume --wait` commands as appropriate. Run actual repo checks and nonce-bound fixture work; verify outside the agent. Use `recipes/pylot-devboxes-selftest.yaml`, the protected native provisioning helper and [outside procedure](first-release-tests.md). All live attempts and acceptance deficits remain recorded.
5. Run two complete short recovery trials per harness, native forced renewal and broken controls. Retain protected raw evidence and sanitized receipts. Verify cleanup of only run-owned resources. Finalization refuses absent/failed evidence and changed source/artifacts/deployed inputs.
6. Create/push an annotated tag at the accepted SHA. Prepare a draft GitHub release using `gh release create <tag> --verify-tag --draft`, attaching the exact accepted tarball/checksum, matching stack source/deploy instructions and sanitized evidence. Verify tag and assets, then publish under release execution authority.
7. Verify remote tag/asset integrity and clean installation plus critical real turns on the accepted deployment. With the installed candidate CLI, `pylot devbox init --region <r> --dry-run` in every deployed region must show `✓ broker version  broker API <n>`: a warning (`not reported (older broker)`) or failure means that region's broker is not from this release, so redeploy it before publishing. Boot one baked image at its baked ref and one at an older ref (`up --build`) and confirm with `exec -- git status --porcelain` that the worktree matches the ref, with no files kept from another ref (8). Report deployment, GitHub release and npm publication separately. For npm, dispatch the `publish` workflow on the release tag (`gh workflow run publish.yml --ref vX.Y.Z`), so its commit and npm provenance's source commit are the tagged commit. It never builds: it downloads the release's `pylot-cli-X.Y.Z.tgz` and `SHA256SUMS`, checks both against the digest GitHub recorded at upload and the tarball's own name and version, refuses a draft release or a version npm already has, and publishes those bytes. Provenance is attached when the repository is public. Afterward, confirm `npm view pylot-cli@X.Y.Z dist.shasum` equals the SHA-1 of the release asset (`shasum <tgz>`).

A GitHub tag is not proof of deployment or live acceptance. No paid run, deploy or publication is performed by this document. The intended operator procedure must be completed and exercised before claiming it works.
