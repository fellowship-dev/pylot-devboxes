---
type: evidence
title: "T0 live check: wait contracts (pylot-cli 2.1.0)"
---
# T0 live check: wait contracts (pylot-cli 2.1.0)

Dated record of pylot-cli 2.1.0 on AWS Lambda MicroVMs, kept as observed. T0 names a build milestone of that time. Later releases changed what it reports: the CLI now has an `abort` command, for example. For current behaviour see the [CLI reference](../reference/packages/cli.md) and [providers](../reference/providers.md).

- Date: 2026-10-17, about 01:20 to 01:39 UTC
- Host: an operator workstation, Node v25.8.1
- Code: branch `feat/t0-wait-contracts` at `9d70fa3`
- CLI: `dist/pylot-cli-2.1.0.tgz` from `npm run pack:cli`, sha256 `4c93d28c84aea58f56b81fb67c4edd1c5c47b92593175ddaad5ae7d3a2fc22b0`. It was installed into the temporary prefix `/tmp/devbox-check/t0-cli`, and `pylot --version` reported `2.1.0`. The global `/usr/local/bin/pylot` (2.0.2) was not touched.
- Provider: lambda-microvm in us-east-2, with `PYLOT_DEVBOXES_CONFIG=~/.config/pylot-devboxes/config-us-east-2.yaml` (not edited)
- Images:
  - `example-web@1.0` is the existing build from the 2.0.1 era, with a legacy runtime.
  - `example-web@2.0` was built in this run with the 2.1.0 CLI: `build example-web --wait` exited 0 after 293 s with status `succeeded`.
- Devboxes: two in total, never more than one alive at a time.
  - `23770599` booted from @1.0 (legacy) at 01:29:48Z and was terminated at about 01:34:44Z. It was up for about 5 min. `up --wait` took 75 s.
  - `5a613e69` booted from @2.0 (new) at 01:34:51Z and was terminated at about 01:39:05Z. It was up for about 4 min. `up --wait` took 52 s.
- Agent spend: seven short claude turns, about $0.37 in total.

## Results

| Check | Result |
|---|---|
| A. Legacy runtime degrades cleanly | PASS |
| B. New runtime reports and records version and capabilities | PASS |
| C. Mid-turn stream drop, reconnect without duplicates | PASS (forced live twice per run, on both runtimes) |
| D. `--timeout` gives exit 5 and the turn keeps running | PASS |
| E. Aborted turn gives exit 130 | PASS |
| F. Never-wake guard gives exit 3 and the box stays asleep; `--resume` opts in | PASS |
| G. Stream continues across a forced short-token re-mint | NOT-RUN: covered by unit test only |

## A. Legacy image (box 23770599, @1.0)

- `status 23770599` exited 0. It printed the usual rows (phase ready, busy false, turns 0) with no runtime row and no error.
- `status 23770599 --json` exited 0. It had no `runtime.runtime` field and no `runtimeError`, and `provider.runtime` was `null`. That `null` is the legacy marker that was recorded on the first observation of the ready state.
- `prompt 23770599 --wait "reply ok"` exited 0 after 49 s and printed `ok`, then `› usage in 2 out 4 $0.0467`, then `› done`.
- `wait 23770599` (latest turn, already finished) exited 0 after 4 s and replayed the same output.

## B. New image (box 5a613e69, @2.0)

- `status 5a613e69 --json`, run twice, exited 0 both times:
  - `runtime.runtime` was `{"version": "2.1.0", "capabilities": ["status.runtime", "turn.sse.resume"]}`.
  - `provider.runtime` (the devbox metadata) held the same value. It was already set on the first `status` call, because `up --wait` records the runtime when it first sees the ready state.
- The `ls` and text `status` output have no runtime column or row, so the recorded value shows only in `--json`. This is an observation, not a failure.

## C. Mid-turn stream drop

**Method:** a local CONNECT proxy at `/tmp/devbox-check/t0-proxy/proxy.mjs`. On `SIGUSR1` it destroys every open TLS tunnel to `*.lambda-microvm.*`. `wait` ran with `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:18080`.

- The proxy log confirmed that the CLI's runtime fetches went through the proxy.
- The AWS SDK provider calls did not go through the proxy, so only the runtime stream was cut.
- The turn prompt was ``Run `sleep 20; echo a; sleep 20; echo b; sleep 20; echo c` in Bash and then reply DONE``.
- Tunnels were killed 25 s and 50 s after `wait` started, while the Bash tool was still running.

**New runtime** (box 5a613e69, turn `28a387fe`):

```
kill1 at 25s / kill2 at 50s
01:36:32.684Z KILLED <endpoint-id>-….lambda-microvm.us-east-2.on.aws   (tunnel age 21758ms)
01:36:33.695Z OPEN   <endpoint-id>-…   <- reconnect after ~1 s
01:36:57.697Z KILLED <endpoint-id>-…   (tunnel age 24003ms)
01:36:58.763Z OPEN   <endpoint-id>-…   <- reconnect after ~1 s
01:37:44.063Z CLOSE  (end of turn)
WAIT EXIT 0 96s     stderr: empty
wait stdout:  › tool Bash / DONE / › usage in 4 out 104 $0.0449 / › done
```

- `turn 5a613e69 28a387fe --json` showed status `done` and six events: session, tool_use Bash, tool_result `a|b|c`, text DONE, usage, done.
- Every printable event appears exactly once in the `wait` output.
- `› tool Bash` was delivered before the first drop. It was not printed again after either reconnect, although a fresh connection with no Last-Event-ID replays the turn from the start (see the replay in check A's `wait`). So the reconnects resumed from Last-Event-ID, and no duplicates were printed.

**Legacy runtime** (box 23770599, turn `11a5e190`), same method: there were two kills, each followed by a reconnect about 1 s later. `WAIT EXIT 0 62s` with empty stderr, and each event was printed once. The legacy runtime already honoured Last-Event-ID (it has done since v2.0.0).

## D. `--timeout` (box 23770599, turn `770b88db`, a turn of about 90 s)

- `wait 23770599 770b88db --timeout 5` exited 5 after 8 s of wall time, which includes CLI start-up and the provider read. It printed:
  `turn 770b88db-… is still running after 5s; it was left running. Keep waiting: pylot devbox wait 23770599 770b88db-…`
- Afterwards, `turns` showed `770b88db running 19s` and `status` showed `busy true`, so the turn kept running.

## E. Aborted turn (same box and turn as D)

- The CLI has no abort verb. The abort was sent through `devbox forward 23770599 8080 --local-port 18181` (run in the background) with `curl -X POST 127.0.0.1:18181/v1/turns/<id>/abort`. No tokens were printed, because `forward` injects the auth.
- The abort response was `{"status":"running"}`, which is the state at the moment of the call. The abort then completed.
- A `wait 23770599 770b88db` running concurrently printed `error: aborted` and exited 130 after 7 s.
- `turns` then showed `770b88db aborted 35s`.

## F. Never-wake guard (box 5a613e69)

- `suspend` exited 0, and `ls` showed `suspended`.
- `wait 5a613e69` exited 3 after 2 s:
  `error: devbox 5a613e69 is suspended; its runtime was not contacted, so it stays asleep. Resume it first: pylot devbox resume 5a613e69 --wait (or pass --resume)`
- `prompt 5a613e69 x` exited 3 with the same message.
- `turns 5a613e69` exited 3 with the same message, without the `--resume` hint.
- `status 5a613e69` exited 0 and showed `state suspended` with no runtime rows. `status --json` showed `state=suspended` with no `runtime` key, so it did not contact the runtime.
- `ls` still showed `suspended` after these verbs and after another 15 s, so the box was not woken.
- `wait 5a613e69 --resume` printed `resuming`, then `ready`, then replayed the latest turn, and exited 0 after 5 s. `ls` then showed `ready`.
- After a second suspend, `prompt 5a613e69 --resume --wait "reply ok"` printed `resuming`, then `ready`, then `ok`, and exited 0 after 6 s.

## G. Forced short token: NOT-RUN

- The provider accepts `authTokenMinutes`, clamped to 1 to 60 minutes, in `packages/providers/lambda-microvm/src/provider.ts:287`.
- However, `providerOptions()` in `packages/cli/src/providers.ts` passes only region, bucket, executionRoleArn, buildRoleArn and namespace. No config key or environment variable reaches `authTokenMinutes`, so forcing a short token live would need a code change.
- Even at the 1-minute minimum, `REMINT_MIN_MS = 60_000` in `ops/stream-turn.ts` sets the earliest proactive re-mint at 60 s.
- The proactive re-mint and the re-mint on 403 are covered by the stream-turn unit tests. The live reconnect path they share (the Last-Event-ID resume) is proven by check C.

## Cleanup

- `down 23770599` printed `terminated 23770599`.
- `down 5a613e69` printed `terminated 5a613e69`.
- At the end, `devbox ls` showed no rows.
- `devbox ls -a` showed both `5a613e69` and `23770599` as `terminated`.
- The local proxy process was stopped. The temporary CLI prefix remains under `/tmp/devbox-check/t0-cli`.
- The new image `example-web@2.0` remains in us-east-2 as the latest successful build.

## Recheck after review fixes (4c6b6dd)

- Date: 2026-10-17, about 01:46 to 01:55 UTC, an operator workstation, Node v25.8.1.
- Code: branch `feat/t0-wait-contracts` at `4c6b6dd`.
- CLI: `dist/pylot-cli-2.1.0.tgz` from `npm run pack:cli` (all pack checks passed), sha256 `663f65547da23c2b13316df420c577929b951e11046f2902b48b06adc84bfc39`. It was installed into a fresh prefix `/tmp/devbox-check/t0-cli2`, and `pylot --version` reported `2.1.0`. The global `pylot` was not touched.
- Provider: lambda-microvm in us-east-2, same config file as above.
- Image: `example-web@2.0`, the latest build. `status --json` reported runtime `{"version": "2.1.0", "capabilities": ["status.runtime", "turn.sse.resume"]}`.
- Devbox: one box, `77bc5358`. It booted at about 01:50:15Z (`up --wait` exited 0 after 61 s) and was terminated at about 01:55:25Z, so it was up for about 6 min.
- Agent spend: four short claude turns, about $0.04 in total.
- Proxy: `/tmp/devbox-check/t0-proxy2/proxy.mjs` is a copy of the first proxy with one addition. On `SIGUSR2` it marks the open tunnels as stalled. A stalled tunnel withholds every upstream byte and keeps both sockets open, with no FIN or RST. New tunnels are not stalled. `wait` ran with `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:18080`, as before.

| Check | Result |
|---|---|
| C2. Mid-turn drop (two cuts), reconnect without duplicates, exit 0 | PASS |
| C3. 45 s idle watchdog drops a stalled stream and resumes, exit 0 | PASS |
| D2. `--timeout 5` gives exit 5; `--timeout soon` gives exit 2 | PASS |
| F2. Suspended box: `wait` gives exit 3 and the box stays asleep; `wait --resume` gives exit 0 | PASS |

### C2. Mid-turn drop (turn `6785aef3`)

The prompt was the 60 s `sleep 20; echo a; …` Bash prompt from check C. Tunnels were killed 25 s and 50 s after `wait` started.

```
01:50:57.258Z KILLED <endpoint-id>-….lambda-microvm.us-east-2.on.aws age 21370ms
01:50:58.357Z OPEN   (reconnect after ~1.1 s)
01:51:22.274Z KILLED age 23917ms
01:51:23.572Z OPEN   (reconnect after ~1.3 s)
01:52:11.000Z CLOSE  (end of turn)
WAIT EXIT 0 98s     stderr: empty
wait stdout: › tool Bash / DONE / › usage in 4 out 104 $0.0054 / › done
```

- `turn --json` showed status `done` and six events: session, tool_use Bash, tool_result, text DONE, usage, done.
- Each printable event appears once in the `wait` output, so there were no duplicates.

### C3. Idle watchdog (turn `5140d3d2`)

The turn ran a 90 s Bash command: ``sleep 30; echo a; sleep 30; echo b; sleep 30; echo c``. The live tunnel was stalled 20 s after `wait` started, and it stayed stalled until the client closed it.

```
01:52:50.786Z STALLED <endpoint-id>-… age 16961ms
01:53:34.414Z OPEN    (new tunnel, 43.6 s after the stall)
01:53:34.575Z CLOSE   stalled tunnel after 60750ms (stalled, withheld 147B)
01:53:34.938Z CLOSE   after 524ms
01:53:35.759Z OPEN
01:54:04.040Z CLOSE   (end of turn)
WAIT EXIT 0 93s     stderr: empty
wait stdout: › tool Bash / DONE / › usage in 4 out 104 $0.0117 / › done
```

- The stalled tunnel withheld 147 bytes, which is consistent with runtime keep-alives arriving every 15 s. Without the watchdog, `wait` would have hung on that tunnel.
- The CLI abandoned the tunnel about 44 s after the stall. Allowing for the last byte arriving shortly before the stall, this matches the 45 s idle window. It then resumed on a fresh tunnel. (One short tunnel of 524 ms appears before the long-lived resume tunnel; its cause was not inspected.)
- `turn --json` showed status `done` and six events. Each event was printed once.
- With the watchdog working, wait printed nothing to stderr and exited 0.

### D2. Timeouts and usage errors (turn `05602360`, a turn of about 28 s)

- `wait 77bc5358 05602360 --timeout 5` printed `› tool Bash`, then `turn 05602360-… is still running after 5s; it was left running. Keep waiting: pylot devbox wait 77bc5358 05602360-…`. It exited 5 after 9 s of wall time.
- `turns` afterwards showed `05602360 running`. A plain `wait` then exited 0, and the turn ended `done` after 28 s.
- `wait 77bc5358 05602360 --timeout soon` printed `error: --timeout must be a positive number of seconds, at most 2147483 (got "soon")` and exited 2 in under 1 s.

### F2. Never-wake guard (box 77bc5358)

- `suspend` exited 0, and `ls` showed `suspended`.
- `wait 77bc5358` exited 3 after 2 s:
  `error: devbox 77bc5358 is suspended; its runtime was not contacted, so it stays asleep. Resume it first: pylot devbox resume 77bc5358 --wait (or pass --resume)`
- `ls` still showed `suspended` 10 s later.
- `wait 77bc5358 --resume` printed `resuming`, then `ready`, then replayed the latest turn (`› tool Bash / DONE / › usage … / › done`). It exited 0 after 5 s, and `ls` then showed `ready`.

### Cleanup

- `down 77bc5358` printed `terminated 77bc5358` and exited 0.
- At the end, `devbox ls` showed no rows, and `devbox ls -a` showed `77bc5358` as `terminated`.
- The proxy process was stopped. The temporary CLI prefix `/tmp/devbox-check/t0-cli2` and the proxy copy remain under `/tmp`.
- Git state was not changed. The only change is this appended section in the untracked receipt.
