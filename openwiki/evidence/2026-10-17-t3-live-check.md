---
type: evidence
title: "T3 live check: harness install sets, builds prune, metadata listing (pylot-cli 2.3.0, pre-bump)"
---
# T3 live check: harness install sets, builds prune, metadata listing (pylot-cli 2.3.0, pre-bump)

Dated record of a build labelled pylot-cli 2.3.0, taken before the version bump, on AWS Lambda MicroVMs, kept as observed. T3 names a build milestone of that time. For current behaviour see the [CLI reference](../reference/packages/cli.md) and [providers](../reference/providers.md).

- Date: 2026-10-17, about 14:53 to 15:06 UTC
- Host: an operator workstation
- Code: worktree `pylot-devboxes-t3`, branch `feat/t3-1017` at `bb07d829994b368b289825d480ddbfe5ab9bf122` (U14 `2fdbe44`, U15/U16 `bb07d82`; version not bumped, the tarball still says 2.3.0)
- CLI: `dist/pylot-cli-2.3.0.tgz` from `npm run pack:cli`, which passed all its checks. The sha256 is `5e5dedbd2bfe890164ff5c1603b3700acd2f8135aff179b1c02089c8e705ce6f`.
  - Installed into a fresh prefix, `/tmp/devbox-check/t3-cli`; `pylot --version` printed `2.3.0`.
  - The global `pylot` (2.3.0, `/usr/local/bin/pylot`) was not touched. It was used only for read-only baseline `ls` timings.
- Config: builds and boxes used `PYLOT_DEVBOXES_CONFIG=~/.config/pylot-devboxes/config-us-east-2.yaml` (us-east-2, Claude-only). Read-only checks also used the default config (us-east-1). No config file was edited.
- Recipes: a private operator recipes directory (`example-web` declares `harness.default: claude` and no `install`, so the computed set is `[claude]`).
- Devboxes: two in total, at most one alive at a time. No prompts were sent.

| Box | Build | Region | Up | Terminated |
|---|---|---|---|---|
| `48b6d643-…` | example-web@6.0 (new, Claude-only), harness claude | us-east-2 | 15:01:27, ready in 47 s | 15:02:51 (`down` exit 0, status `terminated`) |
| `ecb55596-…` | example-web@5.0 (legacy, no marker), harness codex | us-east-2 | 15:03:10, `up` exited 1 after 10.4 s | about 15:03:30 (`down` exit 0) |

- Evidence: raw stdout and stderr for each command plus `timings.txt` are in `/tmp/devbox-check/t3live/`.

## Results

| # | Check | Result |
|---|---|---|
| L1 | Claude-only image is smaller; build prints the harness set; no `codex` in the image | PASS |
| L2 | `up --harness codex` on the Claude-only build exits 2 before boot | PASS |
| L3 | A legacy build without the marker still allows Codex | PASS (refusal check skipped as designed; boot then failed on Codex credentials, which is expected in us-east-2) |
| L4 | `builds prune --all --keep 1` dry run in both regions; nothing deleted | PASS (only KEEP rows were possible; DELETE and SKIP were not exercised live) |
| L5 | `ls` prints no malformed-metadata warning; speed | PASS for the warning; no speed improvement measured (see below) |

## L1. Claude-only image

- `devbox build example-web --wait` (us-east-2) exited 0 in about 3 min 52 s (14:57:12 to 15:01:04) and produced **example-web@6.0**. stderr printed:
  ```
  tier 2 GiB baseline (1 vCPU), 8 GB disk, ~$0.13/h (up to $0.50/h at full burst; us-east-1 list price, est.)
  harnesses: claude (codex not installed; up --harness codex will refuse this build)
  ```
- `builds --json` records the marker on @6.0 (`harnesses: ["claude"]`). Builds @1.0 to @5.0 have no marker.
- In box `48b6d643`, `exec` measured:

  | Path | Size |
  |---|---|
  | `/opt/devbox/lib` | **262 MB** (268272 KiB) |
  | `lib/node_modules/@anthropic-ai/claude-code` | 245 MB |
  | `lib/node_modules/npm` | 18 MB |
  | `lib/node_modules/@openai` | absent |
  | `/opt/devbox/bin` | 117 MB |
  | `/opt/devbox` total | 385 MB |

  The previous measurement was 652 MB, with Codex at 389 MB. The new 262 MB is inside the expected 245 to 265 MB range, a saving of about 390 MB.
- `command -v codex` printed `no-codex` (`codex: not found`). `claude --version` printed `2.1.296 (Claude Code)`. `/opt/devbox/bin` holds `claude devbox-pr node npm npx`.
- Observation: the tier line says "us-east-1 list price" while building in us-east-2. That is a labeling detail, not a T3 failure.

## L2. Codex refused on the Claude-only build

`up example-web --harness codex` (resolves to @6.0) exited **2** in **1.51 s**:

```
error: build example-web@6.0 installs [claude], not codex; add codex to harness.install in recipe example-web and rebuild (pylot devbox build example-web), or pick another --build
```

`ls -a --json` returned 24 records both before and after, with no new `devboxId`. No box was booted and no broker session was opened.

## L3. A legacy build still allows Codex

`up example-web --build example-web@5.0 --harness codex --wait` was **not** refused by the U14 check. It booted box `ecb55596` from `example-web@5.0 (codex)` and then failed in the credentials phase. It exited 1 after 10.4 s:

```
devbox ecb55596 booting from build example-web@5.0 (codex)
devbox ecb55596: credentials
devbox ecb55596: failed
error: credentials: broker /v1/credentials/harness returned HTTP 503: not_configured: dedicated renewable native Codex stream and protected custody storage required
```

This is the expected result for us-east-2, which has no Codex custody.

- Observation (not T3 scope): after this failed `up`, `status` still showed the VM as `state ready` with 1h59m left. The failed `up` does not terminate the VM, so it was taken down by hand. A failed boot keeps a box alive, and billing, until someone runs `down` or the lifetime cap ends it. This is worth a follow-up.

## L4. Prune dry run

Neither run passed `--yes`, so nothing was deleted.

- **us-east-1 (default config):** exit 0 in about 3 s. It listed 50 rows, all `KEEP`, and stderr printed `50 builds: 0 to delete, 50 kept`. The reasons were `latest succeeded; younger than 7 days` or `younger than 7 days`; failed builds such as `example-api@2.0` were also kept as younger than 7 days. `builds --json` returned 50 records before and 50 after.
- **us-east-2:** exit 0. It listed 12 rows, all `KEEP`, and stderr printed `12 builds: 0 to delete, 12 kept`. It was run while box `48b6d643` was alive, and the in-use reason appeared on that build:
  ```
  example-web@6.0   succeeded  3m ago  KEEP  latest succeeded; younger than 7 days; in use by microvm-7c006ca5-… (PENDING)
  ```
  `builds --json` returned 12 records before and 12 after, with identical `imageRef` lists.
- Limit: every build in both regions is under 7 days old, so no `DELETE` or `SKIP` row could appear live. Those paths are covered only by unit tests (`prune.test.ts`).
- Observation: `builds prune --help` lists `--logs` and `--json` under "Global Options", inherited from the parent `builds` command. That is cosmetic.

## L5. `ls` warning and speed

| Run | Config | Exit | Seconds | stderr bytes | Rows |
|---|---|---|---|---|---|
| global 2.3.0 (baseline) | us-east-1 | 0 | 8.6 | **196** (`warning: ignoring malformed devbox metadata s3://…`) | 0 live |
| global 2.3.0 (baseline) | us-east-2 | 0 | 2.5 | 0 | 0 live |
| T3 `ls` | us-east-1 | 0 | 10.2 | **0** | 0 live |
| T3 `ls -a` | us-east-1 | 0 | 9.7 | **0** | 310 |
| T3 `ls` | us-east-2 | 0 | 2.8 | 0 | 0 live |
| T3 `ls -a` | us-east-2 | 0 | 2.8 | 0 | 24 |
| T3 `ls`, after cleanup | us-east-1 | 0 | 9.2 | 0 | 0 live |
| T3 `ls`, after cleanup | us-east-2 | 0 | 2.3 | 0 | 0 live |
| global 2.3.0, rerun | us-east-1 | 0 | 8.6 | 196 | - |

- The warning is gone: the T3 build writes 0 bytes to stderr, where the global build writes 196.
- Speed: no improvement was measured. T3 took 9.2 to 10.2 s against 8.6 s for the global CLI in the same session, on about 310 metadata objects in us-east-1. The 17.6 s noted in an earlier run did not reproduce with either CLI today. U16 stops reading nested evidence objects, but the cost is dominated by the roughly 300 top-level metadata reads, so this is not a regression in any meaningful sense.

## Cleanup

- Both boxes were taken `down` (exit 0). `status 48b6d643` showed `terminated` (reason `Success.`), and `ls -a` showed `ecb55596` as `terminated`.
- After cleanup, `ls` showed no live boxes in either us-east-1 or us-east-2.
- Nothing was pruned or deleted. The build counts were unchanged: 50 in us-east-1 and 12 in us-east-2.
- One new image version remains, **example-web@6.0** in us-east-2 (Claude-only). It is kept intentionally as the latest build.
- No config, global CLI, or git state was changed apart from this receipt, which is not committed.

## Recheck after review fixes (8b6849c)

- Date: 2026-10-17, about 15:10 to 15:23 UTC, on an operator workstation.
- Code: `feat/t3-1017` at `8b6849c` (pylot-cli 2.4.0). `npm run pack:cli` exited 0 with all checks passed. `dist/pylot-cli-2.4.0.tgz` sha256 is `5d572a967e31c234300d5782cd5df27d47669f76b5c5fa7f668c3f3b509a1169`.
  - It was installed into a fresh prefix, `/tmp/devbox-check/t3-cli2`, and `pylot --version` printed `2.4.0`. The global `/usr/local/bin/pylot` (2.3.0) was used only for M1 and was not changed.
- Config and recipes were the same as above: us-east-2 through `PYLOT_DEVBOXES_CONFIG=…/config-us-east-2.yaml`, and the default config for us-east-1 reads.
- Devboxes: one in total, `15e40800-…`. No prompts were sent.
- New image: **example-web@7.0** in us-east-2, built by 2.4.0. It is Claude-only, and its `builds --json` marker is `harnesses: ["claude"]`.
- Evidence: raw output is in `/tmp/devbox-check/t3live2/`.

| # | Check | Result |
|---|---|---|
| M1 | The old 2.3.0 CLI, which ignores the marker, boots codex on a Claude-only image and the runtime fails fast | PASS |
| M2 | 2.4.0 `up --harness codex` exits 2 before boot | PASS |
| M3 | `recipe ls --json` computes the install sets | PASS |
| M4 | `--keep` accepts only integers, `--region auto` is refused, and the dry runs keep everything | PASS |
| M5 | `ls` in both configs prints nothing to stderr | PASS |

### M1. Mixed-version fast fail

- `devbox build example-web --wait` (2.4.0, us-east-2) exited 0 in 3 min 52 s (15:18:31 to 15:22:23) and produced `example-web@7.0`. stderr printed `harnesses: claude (codex not installed; up --harness codex will refuse this build)`.
- The global 2.3.0 CLI then ran `up example-web --harness codex --wait`. It exited **1** after **8.9 s** (15:22:30 to 15:22:39):
  ```
  devbox 15e40800 booting from build example-web@7.0 (codex)
  devbox 15e40800: failed
  error: harness codex is not installed in this image; rebuild with harness.install including codex
  ```
  It failed before the credentials phase; no `credentials` line appeared, unlike the 10.4 s failure in L3. `status` showed `harness codex`, `state ready`, `expires 1h59m`, and the same error. As in L3, the failed `up` leaves the VM alive, so it was taken `down` by hand at 15:22:49 (exit 0, `terminated 15e40800`). `status` afterwards showed `terminated`, reason `Success.`

### M2. Codex refused before boot

`up example-web --harness codex` (2.4.0, resolving to @6.0, because this ran before the @7.0 build) exited **2** after **1.36 s**:
```
error: build example-web@6.0 installs [claude], not codex; add codex to harness.install in recipe example-web and rebuild (pylot devbox build example-web), or pick another --build
```
`ls -a --json` returned 26 records before and 26 after, so no box was created.

### M3. Computed install sets

`recipe ls --json` exited 0:
- `devboxes-self`: the recipe has `default: claude` and `codexBackend: chatgpt`, with no `install`. The computed set is `install: ["claude", "codex"]`.
- `example-web`: the recipe has `default: claude` and no `codexBackend` in its YAML. The computed set is `install: ["claude"]`. The `codexBackend: chatgpt` value in the JSON is the parsed default, and it does not add codex.

### M4. Prune guards and dry run

| Command | Exit | stderr |
|---|---|---|
| `builds prune --all --keep abc` | 2 | `--keep must be a whole number, 0 or more (got "abc")` |
| `--keep 1.5` / `--keep -1` | 2 / 2 | same message |
| `builds prune --all --keep 1 --region auto` | 2 | `builds prune takes one region (--region <name>) or several (--regions all\|a,b); auto applies to up` |
| `builds prune --all --region auto` (no `--keep`) | 2 | refused first for the missing `--keep` |
| `builds prune --all --keep 1` (us-east-1) | 0 | `50 builds: 0 to delete, 50 kept` (50 KEEP rows) |
| `builds prune --all --keep 1` (us-east-2) | 0 | `12 builds: 0 to delete, 12 kept` (12 KEEP rows) |

- `builds --json` counts were 50 before and 50 after in us-east-1, and 12 before and 12 after in us-east-2. The dry run deleted nothing. us-east-2 later went to 13, after the M1 build.
- The new per-harness-set rule appears in the us-east-2 plan: `example-web@6.0 … KEEP latest succeeded; …` and `example-web@5.0 … KEEP latest succeeded with harnesses claude, codex; …`.

### M5. `ls` stderr

| Config | Exit | Seconds | stderr bytes | Live rows |
|---|---|---|---|---|
| default (us-east-1) | 0 | 8.5 | 0 | 0 |
| us-east-2 | 0 | 2.4 | 0 | 0 |

### Cleanup

- Box `15e40800` is `terminated`. `ls -a` in us-east-2 lists 27 records, including it as terminated. After cleanup, `ls` shows no live boxes in us-east-1 or us-east-2.
- Nothing was pruned. Final build counts are 50 in us-east-1 and 13 in us-east-2, where `example-web@7.0` is the new latest succeeded build and is kept intentionally.
- No config, global CLI, or git state was changed, apart from appending this section.
