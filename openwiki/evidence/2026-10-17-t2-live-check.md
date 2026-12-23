---
type: evidence
title: "T2 live check: capacity and regions (pylot-cli 2.2.0, pre-bump)"
---
# T2 live check: capacity and regions (pylot-cli 2.2.0, pre-bump)

Dated record of a build labelled pylot-cli 2.2.0, taken before the version bump, on AWS Lambda MicroVMs, kept as observed. T2 names a build milestone of that time. For current behaviour see the [CLI reference](../reference/packages/cli.md) and [providers](../reference/providers.md).

- Date: 2026-10-17, about 14:12 to 14:37 UTC
- Host: an operator workstation, Node v25.8.1
- Code: worktree `pylot-devboxes-t2`, branch `feat/t2-1017` at `88c33008d4b9505c90ef4d4ca8caafc3b3440a12` (version not bumped, the tarball still says 2.2.0)
- CLI: `dist/pylot-cli-2.2.0.tgz` from `npm run pack:cli`, which passed all its checks. The sha256 is `2afc1ea94b2fb979ed36f2af9a3b6179b293b3df1c91c1576ec5820bfba79aad`.
  - Installed into a fresh prefix, `/tmp/devbox-check/t2-cli`; `pylot --version` printed `2.2.0`.
  - The global `pylot` was not touched.
- Config: a temporary profiles file, `/tmp/devbox-check/t2cfg/config.yaml`, built programmatically from the two real files without printing their values. It has the profiles `us-east-1` and `us-east-2` (`harnesses: [claude]`), `regionOrder: [us-east-1, us-east-2]` and `defaultRegion: us-east-1`. No `memoryQuotaMiB` is set, so the quota came from Service Quotas (8192 MiB in each region). The real `~/.config/pylot-devboxes/*.yaml` files were not edited.
- State: `PYLOT_DEVBOXES_STATE_DIR=/tmp/devbox-check/t2state` (legacy run: `t2state-legacy`).
- Pre-check: `ls` across both regions showed no live boxes from other sessions, so the whole 8192 MiB quota of each region was available.
- Devboxes: five in total, at most three alive at once, and no prompts were sent.

| Box | Recipe / build | Region | Up (`--wait`) | Terminated |
|---|---|---|---|---|
| A `b600f608-…` | example-docs@5.0 (2 GiB) | us-east-1 | 14:20:45, 66 s | 14:30:48 |
| B `87af93ef-…` | example-worker@4.0 `--harness claude` (4 GiB) | us-east-1 | 14:20:45, 127 s | 14:35:23 |
| C `c896f7e3-…` | example-site@10.0 (2 GiB) | us-east-1 | 14:23:58, 88 s | 14:30:48 |
| D `4344874c-…` | example-worker@4.0 `--harness claude` (4 GiB) | us-east-1 | 14:31:18, 123 s | 14:35:23 |
| E `4125eb17-…` | example-web@4.0 (2 GiB), picked by `--region auto` | us-east-2 | 14:33:21, 42 s | 14:35:23 |

- Plan note: the recipe `example-worker` now defaults to Claude (changed in the operator's private recipes repo). Check 4 therefore passed `--harness codex` explicitly, and only while us-east-1 had no headroom, so a bug could not boot a box.
- Plan note: two 4 GiB boxes (B and D) filled us-east-1 for the `auto` test. That kept the run within three live boxes at a time.
- Evidence: raw stdout and stderr for every command, plus `timings.txt`, are in `/tmp/devbox-check/t2live/`.

## Results

| # | Check | Result |
|---|---|---|
| 1 | Legacy flat config (real `config-us-east-2.yaml`): `ls` and `recipe ls` | PASS |
| 2 | Profiles: `ls` shows both regions with a REGION column; `ls --json` has a `region` on each record | PASS |
| 3a | Preflight refuses a 4 GiB box at 6144 MiB used, before booting, with a consumer table that matches `ls` | PASS |
| 3b | Preflight allows a 2 GiB box at 6144 MiB (up to exactly 8192); refuses a 2 GiB box at 8192 | PASS |
| 3c | `up --region auto` with us-east-1 full picks us-east-2; `down <id>` works without `--region` | PASS |
| 4 | `auto` with a Codex harness never picks us-east-2 | PASS |
| 5 | Parallel `down`s each exit 0 within 45 s and are verified; `ls` then confirms | PASS (6 concurrent commands, but only 3 live targets; see below) |
| 6 | `status` on a just-terminated box shows the reason; `ls --json` shows it without writing | PASS (`ls` writing to S3 was not inspected; see below) |
| 7a | `recipe ls` BASELINE/DISK/EST $/H; `ls` TIER | PASS |
| 7b | `status` disk is "unknown" on a legacy runtime | PASS |
| 7c | `status` disk row matches `exec df -h /` | NOT-RUN (no deployed image has the U13 runtime) |
| - | Contract: IAM present in only one region degrades gracefully | NOT-RUN (not in this run's scope) |
| - | Contract: a failure reason persists past AWS retention | NOT-RUN (needs hours of wall-clock time and a failed box) |

## 1. Legacy config

With `PYLOT_DEVBOXES_CONFIG=~/.config/pylot-devboxes/config-us-east-2.yaml` (the flat file, unchanged):

- `devbox ls` exited 0 with the header `ID RECIPE HARNESS TIER STATE AGE EXPIRES ENDPOINT`. A single region gets no REGION column.
- `devbox recipe ls` exited 0. It listed all 11 recipes with the new columns `BASELINE DISK EST $/H` (for example, `example-web … 2 GiB 8 GB ~$0.13` and `example-worker … 4 GiB 16 GB ~$0.25`). A footnote says the prices are estimates.

## 2. Profiles

- `ls` (profiles config) exited 0 with a REGION column. Before booting it was empty. `ls -a` mixed us-east-1 and us-east-2 rows.
- `ls --json` with A and B live had `"region":"us-east-1"` on each record, plus a `tier` object (`baselineMiB`, `vcpu`, `diskGiB`, `estUsdPerHour`, `priceBasis`).
- With D and E live, the records were `4125eb17 us-east-2` and `4344874c us-east-1`.
- Observation: every `ls` also printed `warning: ignoring malformed devbox metadata s3://…/custody-preflight.raw.json` on stderr. That object is a stray non-metadata object under the devboxes prefix. It does not affect T2; it belongs to T3's "`ls` prints no warning".

## 3. Preflight and `auto`

All times are UTC.

1. **A and B up concurrently (14:20:45).** us-east-1 then had 6144 MiB in use. `ls` showed A (2G/8G ~$0.13) and B (4G/16G ~$0.25), both ready.
2. **4 GiB refused at 6144.** `--region us-east-1 up example-worker --harness claude` exited 1 in 17.9 s without booting. No new box appeared in `ls`. The output:
   ```
   error: region us-east-1 has no memory headroom: 6144 MiB in use + 4096 MiB needed > 8192 MiB quota
   BOX       RECIPE              STATE    MIB
   87af93ef  example-worker     RUNNING  4096
   b600f608  example-docs  RUNNING  2048
   ```
   The table's rows are exactly `ls`'s two live boxes, with the same ids, recipes and tier memory.
3. **2 GiB allowed at 6144.** `up example-site --wait` booted C and exited 0. Usage reached exactly 8192 MiB, which shows the boundary is `<=`.
4. **2 GiB refused at 8192.** `up example-docs` exited 1 in 20.4 s with `8192 MiB in use + 2048 MiB needed > 8192 MiB quota`. Its table listed 87af93ef (4096), c896f7e3 (2048) and b600f608 (2048), matching `ls` at 14:25:47.
5. **Refill for `auto`.** A and C were brought `down`. D (4 GiB) was booted, so us-east-1 was back at 8192 with two boxes, B and D.
6. **`auto` picks us-east-2.** `--region auto up example-web --wait` exited 0 in 42.2 s. A example-web build exists in both regions (us-east-1 @6.0, us-east-2 @4.0), so this choice was made on quota rather than build availability. The output:
   ```
   region auto: us-east-2 (0 of 8192 MiB in use, needs 2048); skipped us-east-1: no memory headroom: 8192 MiB in use + 2048 MiB needed > 8192 MiB quota
   devbox 4125eb17 booting from build example-web@4.0 (claude)
   ```
   `ls` showed E in us-east-2.
7. **id-to-region resolution.** `down 4125eb17-ea17-…`, with no `--region` and the default region us-east-1, terminated E in us-east-2 with exit 0 in 5.7 s. A concurrent `down 4125eb17` (8-character prefix) also exited 0. `status 4125eb17` then reported `region us-east-2` and `state terminated`.

## 4. `auto` with Codex

This ran while us-east-1 held 6144 MiB, too much for a 4 GiB box.

- `--region auto up example-worker --harness codex` exited 1 in 2.2 s and booted nothing (nothing new appeared in `ls`). The output:
  ```
  error: no region can boot example-worker (codex) now:
    us-east-1: no memory headroom: 6144 MiB in use + 4096 MiB needed > 8192 MiB quota
    us-east-2: no codex harness (profile offers claude)
  ```
  us-east-2 does have a example-worker build (@1.0), and it was still skipped because its profile lacks Codex.
- `--region us-east-2 up example-worker --harness codex` exited 2 in 0.6 s: `region us-east-2 does not offer harness codex (its profile lists claude)`.

## 5. Parallel `down`s

Six `down` commands were started at the same moment (14:35:23) with zsh `&` and `wait`. Within the three-box budget only three of the targets were live; the other three commands targeted already-terminated boxes or duplicated one.

| Command | Target state | Exit | Duration | Output |
|---|---|---|---|---|
| `down 87af93ef-…` (B) | live, us-east-1 | 0 | 9.41 s | `terminated 87af93ef` |
| `down 4344874c-…` (D) | live, us-east-1 | 0 | 9.75 s | `terminated 4344874c` |
| `down 4125eb17-…` (E, no `--region`) | live, us-east-2 | 0 | 5.67 s | `terminated 4125eb17` |
| `down 4125eb17` (E again, prefix, racing) | live, us-east-2 | 0 | 10.35 s | `terminated 4125eb17` |
| `down b600f608-…` (A) | already terminated | 0 | 2.04 s | `devbox b600f608 is already gone` |
| `down c896f7e3-…` (C) | already terminated | 0 | 1.97 s | `devbox c896f7e3 is already gone` |

- An earlier pair, A and C brought down concurrently at 14:30:48, also exited 0, in 5.17 s and 9.32 s.
- Every command exited 0 well under 45 s; the longest took 10.35 s.
- The `terminated <id>` line goes to stderr and stdout stays empty, so the release pin holds.
- Afterwards, `status` on B and E reported `state terminated`, and `ls` was empty in both regions.
- Gap: six live boxes at once would exceed the three-box budget and us-east-1's quota, so the contract's "six parallel downs" ran as three live terminations plus three idempotent ones.

## 6. stateReason

- `status b600f608` and `status c896f7e3`, about 10 s after `down`, both showed `reason    Success.` (the AWS stateReason for a terminate the caller asked for). Later, `status` on B and E showed the same.
- `ls -a --json` returned `"stateReason":"Success."` for all five boxes from this run. Older boxes, terminated before this branch, have no reason (`null`/absent).
- `ls` wrote nothing locally: a find/stat listing of every file in the state directory was identical before and after `ls -a --json`. Whether `ls` writes to the S3 metadata was not inspected; the code (U12) only persists from `status` and `down`.
- A non-success reason (a run-hook timeout) and survival past AWS retention were not exercised.

## 7. Tier, cost and disk

- `recipe ls` shows BASELINE, DISK and EST $/H (section 1). `ls` shows TIER as `2G/8G ~$0.13` or `4G/16G ~$0.25`. `ls --json` carries the `tier` object.
- `status` on A (example-docs@5.0, us-east-1) and on D (example-worker@4.0, us-east-1) printed `disk      unknown`. `ls --json` gives `runtime: null` for both, so these are legacy images.
- `status` on E (example-web@4.0, us-east-2) also printed `disk      unknown`. Its runtime reports `{"version":"2.1.0","capabilities":["status.runtime","turn.sse.resume","stream","exec"],"hookAuth":"uid"}`. That is the T1 runtime: `/v1/status` disk reporting arrives in this branch's U13 (`940b932`), so no deployed image in either region has it yet. The brief expected example-web@4.0 to show disk, which was mistaken.
- `exec 4125eb17 -- df -h / /workspace` exited 0 with `/dev/vdc 7.8G 2.9G 4.5G 40% /` for both paths, which share one device. So the box's real disk is about 8 GB, matching the recipe's `DISK 8 GB`.
- Gap: the live check that `status` disk equals `df` needs an image built with this branch's runtime, for example `build example-web` in us-east-2. That was out of scope, because a build here would change `latest` for that recipe.

## Cleanup

- All five boxes were terminated, each verified by `down` and then `status`.
- `ls` (both regions, profiles config) at 14:36:03 was empty: header only.
- `ls -a` at 14:36:11 listed all five run boxes as `terminated`.
- No builds were made. The real config files and the global `pylot` were untouched.
- Temporary files remain under `/tmp/devbox-check/` (`t2-cli`, `t2cfg`, `t2state`, `t2state-legacy`, `t2live`).

## Recheck after review fixes (dc4182c)

- Date: 2026-10-17, 14:40 to 14:49 UTC. Host: an operator workstation.
- Code: worktree `pylot-devboxes-t2`, branch `feat/t2-1017` at `dc4182c` (pylot-cli 2.3.0).
- CLI: `dist/pylot-cli-2.3.0.tgz` from `npm run pack:cli` (all checks passed), sha256 `4e2bd37f56316f363c9a2ea712707802bf9c7ceadbb67433ba2067b7b769a04f`. It was installed into a fresh prefix, `/tmp/devbox-check/t2-cli2`, and `pylot --version` printed `2.3.0`. The global `pylot` was not touched.
- Config: the same temporary profiles file, `/tmp/devbox-check/t2cfg/config.yaml`. K4 used a copy, `/tmp/devbox-check/t2r/config-broken.yaml`, whose only change is a nonexistent bucket for the us-east-2 profile. State: `PYLOT_DEVBOXES_STATE_DIR=/tmp/devbox-check/t2rstate`. The real `~/.config/pylot-devboxes/*.yaml` files were not edited.
- Pre-check: `ls` was empty in both regions.
- Image: `build example-web` in us-east-2 produced **example-web@5.0** (acme/example-app@3e078fc), which succeeded in 237 s. The box's runtime reports `version 2.3.0`. This build is now `latest` for example-web in us-east-2 (it was @4.0).
- Devboxes: two, both alive at once at most, and no prompts were sent.

| Box | Recipe / build | Region | Up (`--wait`) | Terminated (metadata `terminatedAt`) |
|---|---|---|---|---|
| A `0532d6de-…` | example-web@5.0 (new runtime) | us-east-2 | 14:46:35, 53 s | 14:48:21.033Z |
| B `a1fbb031-…` | example-web@6.0, picked by `--region auto` | us-east-1 | 14:43:39, 63 s | 14:47:59.679Z |

- Evidence: stdout and stderr for every command, plus `timings.txt`, are in `/tmp/devbox-check/t2r/`.

| # | Check | Result |
|---|---|---|
| K1 | `status` disk row matches `df` on a 2.3.0 runtime; `status --json` has `runtime.disk` | PASS (same bytes; the display uses decimal GB, see below) |
| K2 | `devbox config`: the first non-`#` line is the KEY header, and `effectiveConfig()` parses the table | PASS |
| K3 | `down --timeout 0.5` exits 5 unverified; a rerun exits 0 and records `terminatedAt` and `stateReason` | PASS (`terminatedAt` is in the S3 metadata, not in `ls -a --json`) |
| K4 | With us-east-2 unreadable, a us-east-1 `down` still works and a us-east-2 id is never reported "already gone" | PASS |
| K5 | `ls` has a REGION column across both regions; `up --region auto` picks a region | PASS (the first `auto` attempt failed with `fetch failed`, see below) |

### K1 disk vs df

- `status 0532d6de…` printed `disk       /, /workspace  3.1 of 7.8 GB used (39%), 4.8 GB free`.
- `status --json` → `runtime.disk = [{"paths":["/","/workspace"],"totalBytes":8283189248,"usedBytes":3074203648,"availBytes":4762714112}]`, and `runtime.runtime.version` is `2.3.0`.
- `exec -- df -B1 /` → `8283189248 3074203648 4762714112 40%`. The bytes are identical to the status JSON.
- `exec -- df -h /` → `7.8G 2.9G 4.5G 40%` (binary GiB, rounded up). `exec -- df -H / /workspace` → `8.3G 3.1G 4.8G 40%` (decimal), the same for both paths.
- How the numbers line up: the CLI shows decimal GB (`bytes / 1e9`). Its used (3.1) and free (4.8) match `df -H` exactly. Its size is used + avail, which is 7.84 GB, shown as 7.8. `df` sizes include reserved blocks: 8.3 GB with `-H`, and 7.8 GiB with `-h` only by coincidence. The CLI rounds the percentage (39.2% → 39) where `df` rounds up (40).
- Verdict: the data is exact, and the display differs from `df -h` only in units and percentage rounding. Showing GB next to a `df -h` that prints `G` (GiB) can mislead a reader. That is cosmetic and was not changed here.

### K2 config table order

The first three lines of `pylot devbox config` with the profiles config:
```
# file: /tmp/devbox-check/t2cfg/config.yaml
KEY                VALUE                                                                  SOURCE
provider           lambda-microvm                                                         file
```
- The command exited 0. The first non-`#` line is the KEY header.
- A copy of `effectiveConfig()`'s parsing found the header, 11 rows with 0 bad rows, and none of the 11 required keys missing.

### K3 down rerun records

- `down 0532d6de… --timeout 0.5` exited **5** in 2.39 s (14:48:18) with `termination requested, not verified within 0.5s (last terminating: Success.); rerun pylot devbox down 0532d6de-…`.
- The rerun, `down 0532d6de…`, exited **0** in 2.52 s (14:48:21) with `devbox 0532d6de is already gone`.
- The S3 metadata `devboxes/0532d6de-….json` (us-east-2) now has `terminatedAt: 2026-10-17T14:48:21.033Z` and `stateReason: "Success."`. That timestamp is the rerun's, so the rerun wrote the record that the timed-out first call had not.
- `ls -a --json` shows `state: terminated`, `region: us-east-2` and `stateReason: "Success."` for A. Its records have no `terminatedAt` field at all; the keys are devboxId, providerId, recipe, harness, harnessAccess, state, createdAt, expiresAt, tags, region, runtime, stateReason, unmanaged and tier. So `terminatedAt` was verified in the metadata object, and the brief's expectation to see it in `ls -a --json` does not match the listing schema.
- `status 0532d6de` → `state terminated`, `reason Success.`.

### K4 region read error

This used the broken copy of the config, with B (us-east-1) and A (us-east-2) both live.

- `down 0532d6de-…` (A, given as the full id, which exists only in us-east-2) exited **1** in 2 s. Output, with the id abbreviated as `<full id>`:
  ```
  error: region us-east-2 could not be read for devbox <full id>: lambda-microvm get failed: NoSuchBucket: The specified bucket does not exist. Its state there is unknown and nothing was changed; retry, or name that region (--region us-east-2)
  ```
  It did not print "already gone", and it named us-east-2. A stayed `ready` (confirmed with the good config).
- `down a1fbb031-…` (B, us-east-1) exited **0** in 4 s with `terminated a1fbb031`. `status` (good config) then reported `region us-east-1`, `state terminated` and `reason Success.`.
- A was then brought down with the good config (K3).

### K5 regression

- `ls` (profiles) with A and B live had the header `ID RECIPE HARNESS TIER STATE AGE EXPIRES ENDPOINT REGION`, a us-east-2 row for 0532d6de and a us-east-1 row for a1fbb031. `ls --json` records carry `region` (`us-east-2` and `us-east-1`).
- `--region auto up example-web --wait` printed `region auto: us-east-1 (0 of 8192 MiB in use, needs 2048)`, booted B from example-web@6.0 and exited 0 in 63 s. B was brought down in K4.
- Observation: the first `--region auto up example-web --wait` (14:42:07) picked us-east-1, then exited 1 after 20 s with `error: fetch failed` and no other detail. No box was created (`ls` and `ls -a` showed nothing new). An immediate retry succeeded. This looks like a transient network or broker fetch error, and it ran concurrently with the us-east-2 build. The bare `fetch failed` message is unhelpful, because it does not say which endpoint failed or whether anything was booted.
- The `custody-preflight.raw.json` "malformed devbox metadata" warning still appears on stderr (T3 scope, unchanged).

### Cleanup

- A was terminated by the K3 rerun and B by the K4 down. Each was verified by `status` and by `terminatedAt` in its S3 metadata.
- `ls` (both regions, profiles config) at 14:48 was empty: header only. `ls -a` listed 0532d6de (us-east-2) and a1fbb031 (us-east-1) as `terminated`.
- One build was made (example-web@5.0, us-east-2), as the brief authorized. The real config files and the global `pylot` were untouched, and no git state was changed apart from this appended section.
- Temporary files: `/tmp/devbox-check/{t2-cli2,t2r,t2rstate}`.
