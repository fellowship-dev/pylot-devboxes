---
type: guide
title: "Live acceptance: operator telemetry, private context and export (issue #39)"
---
# Live acceptance: operator telemetry, private context and export (issue #39)

**Status: NOT RUN.** This is the procedure and the receipt template. The automated tests (`npm test`) exercise the schema, tracer, parsers, broker route, stack template and export engine with in-memory substitutes. They do not establish behaviour against a released runtime image, a real Claude Code or Codex session, CloudWatch, S3, a checkpoint/restore, a terminated devbox or a multi-page range. Per [CONTRIBUTING](../../handbook/contributing.md) and [releasing](../releasing.md), a feature is not accepted until the scenarios below have been run against the released runtime and export path and a receipt is committed here. Fill in the receipt; do not edit the procedure to match what happened.

Design: [ADR 0008 amendment](../../decisions/0008-telemetry.md). Operator guide: [telemetry-capture](../../guides/telemetry-capture.md).

## Preconditions (checked, not assumed)

- The release under test is built and its runtime is baked into the images used (`pylot devbox build <recipe> --wait`). Record the CLI version and runtime version (`pylot devbox status <id>` shows `runtime.version` and `telemetry.capture` in capabilities).
- **The stack is redeployed from this release** (new `/v1/telemetry/context` route and `telemetry-context` feature, `context/` prefix and lifecycle rule, `OperatorContextPolicy`). This needs the deploy identity; the acceptance run itself must not use admin credentials. Verify with `aws s3api get-bucket-lifecycle-configuration` (rule `expire-context`) and the stack outputs. Not done by the change author.
- Two operator identities: (A) `OperatorPolicy` only; (B) `OperatorPolicy` plus `OperatorContextPolicy`. Record non-secret role names in the receipt.
- Test credentials for both supported routes, per [credential support](../../reference/credential-support.md): a Claude subscription token and a ChatGPT-login Codex login (dedicated, not a desktop login). A skipped route is not a pass.
- The export's CloudWatch JSON filter is accepted by the real service and matches the lines the runtime writes (the tests use an in-memory client that does not parse filter syntax): run `aws logs filter-log-events --log-group-name <group> --filter-pattern '{ $.telemetry = "trace" && ($.event = "skill.load" || $.event = "trace.end") }' --limit 5` after one turn and confirm events come back, and that the lines are bare JSON (no prefix the Lambda MicroVM log layer adds). Record the result; if it fails, export finds nothing and that is a defect, not an empty result.
- A recipe using a public throwaway repository, and a fixture skill (below). Use generic content only: no real client names, accounts or paths in the receipt.

Fixture skill (`<repo>/.claude/skills/fixture-greeter/SKILL.md`, and the same under `.codex/skills/` or `.agents/skills/` for Codex):

```
---
name: fixture-greeter
description: Writes a one-line greeting to greeting.txt. Use when asked to say hello.
version: 1.0
---
Write the word "hello" to greeting.txt and stop.
```

## Scenarios

For each, run on **both** Claude Code and Codex unless the table says otherwise, and record the commands, devbox ids (shortened), UTC times, exit codes and the relevant output excerpts (no task text beyond the fixture prompts).

| # | Scenario | Steps | Pass when |
|---|---|---|---|
| 1 | Fresh operator, defaults | Leave both keys unset. Boot, run a fixture turn and stop. Repeat with explicit false. | Usage remains visible. No trace events, private context, debug objects or publisher requests. |
| 1a | Explicit metadata | Run `config set telemetry true` before a fresh boot. Run the fixture again. Keep metadata enabled for subsequent trace checks. | Export returns named tool and skill events with turn and devbox IDs. No context or debug objects. |
| 2 | Context capture on | `config set telemetry true`, then `config set captureContext true`; `up`; prompt "say hello using the fixture-greeter skill"; deliberately incomplete case: a second turn whose prompt is >5 KiB. | identity B `export --include-context` returns `context.availability: present`, the request excerpt, `skill.description` "Writes a one-line greeting…", `skill.version` `1.0`, `hash` equal to `sha256sum` of the file. The long prompt shows `request.truncated: true` and `health.complete: false`. A consumer abstains on the second. `analytics status`: still off. Identity A gets `context.availability: access_denied` and exit 1 (separate permission). |
| 3 | Successful vs failed load; dedup | Prompts that: read the skill file twice; try to load a nonexistent skill; invoke the skill, then retry. Claude: also type `/fixture-greeter`. | the nonexistent attempt is `attempted` then `failed`, `counted: false`; repeated reads and typed-plus-load give exactly one `counted: true` per `useKey`; Codex shows file-read evidence only (and `coverage.harnesses` lists its `skillDetection`). A Codex `Skill`-style invocation does not exist: record that as the supported boundary. |
| 4 | Lifecycle | One failed turn (e.g. impossible prompt with a bad `--model`), one aborted turn (`abort`), one done. `persist`/`down`, then `up --restore-from <id>` and a further turn. Spawn a Claude child agent (Task) that uses a skill. Export after the devbox is **terminated**. | `turn.summary.status` shows `done`, `failed`, `aborted`; the restored turn has `continuity: restored` and the same `nativeSessionId`; child skill use has `agentId: child:…`; copied history is not counted again; export works with the devbox terminated and without waking anything (verify no `lambda:ResumeMicrovm` in CloudTrail for the export run). |
| 5 | Batch and replay | Produce more than one page (e.g. 25+ turns, or `--limit 5`). Export twice. Export while a source is broken: remove `logs:FilterLogEvents` from a test identity; export a window older than the log retention; use a region with no devboxes. | `--all` exhausts pagination; a second run yields identical `recordId`s and revisions; a late context bundle raises `revision` 1 → 2 on re-export; each failure has its own coverage state (`access_denied`, `expired`/`partial_expired`, `no_log_group`) and exit 1, never an empty success. |
| 6 | Privacy | Prompt containing synthetic credential fixtures (a fake `ghp_` token, fake private key block, `API_KEY=` assignment) and a fake environment dump. Debug off. | none of the fixtures appears in CloudWatch, in `context/` objects, or in the export; the env dump is `withheld`; with default settings no tool input/output or file body is stored. |
| 7 | Debug capture | `up --capture-debug Bash --capture-debug-hours 1`; run commands before and after expiry (or set 1 and wait; do not claim a result for an expiry you did not wait for). | only `Bash` excerpts, bounded to 4 KiB, appear before expiry and only with `--include-debug`; none after; `Read` never. Next boot without the flag stores none. |
| 8 | Accounting | Compare a Claude turn's `llm.call` events with `pylot devbox usage`. | summing `accounting: turn_total` matches the turn record; `call_breakdown` events are never needed for the total; `unavailable` and `costKind: harness_reported` present; `usage` output unchanged from the previous release for the same range. Codex: one `turn_total` per turn (and the #33 accounting from PR 38, if merged). |
| 9 | Failure and volume limits | A turn exceeding 2,000 events (a loop of tool calls); break the broker route (older broker, or temporarily unreachable) with context on; export with a very short `--timeout`-equivalent (an unreachable endpoint) and with `--limit 1`. | `trace.end.capped: true` with `dropped > 0` and `seq` gaps; `capture.status` `failed` with a reason, the turn still `done`; an export timeout is `unavailable`/exit 1 with a partial document; none of these changes the agent's turn result. |
| 11 | Namespace prefix, ambiguity | Two stacks in one account and region whose namespaces share a prefix (`ns` and `ns-staging`), each with one devbox that ran one turn; export `ns`. Include one older-runtime (v1) devbox log in the hyphenated group if available. | only `ns` records appear (each carries its own `namespace`); the other stack's turn is absent; an older line in the ambiguous group is `ambiguous_source` (exit 0, `complete: false`). NOT RUN. |
| 12 | Per-prompt model, harness version, restore lineage | One turn with `--model <other>` against a devbox with a different default; a Claude and a Codex turn; a restore. | `turn.summary.model` is the override; Claude shows `harnessVersion`, Codex `harnessVersionUnavailable: "not_reported"`; the restored box's turns carry `restoredFrom`; resumed turns show `llm.call.uncertain` where documented. NOT RUN. |
| 13 | Secrets in the wild, unsettled window | A prompt and a debug-listed `Bash` call that print a JSON `{"password":"…"}`, `--password x`, `printenv` and `cat ~/.aws/credentials` fixtures (generic fake values); export the window right after it closed. | none of the values appears in CloudWatch, `context/`, `debug/` or the export; the `printenv` and credentials output is `withheld`; the recent window has `settled: false` and `complete: false`; the same window re-exported later returns the same ids. NOT RUN. |
| 10 | Overhead | Time the same scripted turn with defaults, explicit metadata only, and metadata plus context (five runs each). | record the medians; no regression that matters is claimed without the numbers. |
| 14 | Restored devbox, colliding turn ids | Run a turn on devbox A, `persist`, then `up --restore-from <A>` as devbox B and run a first turn. A snapshot can make B regenerate A's turn and native session ids; if the ids collide, that is the case to check (do not assume it happens). Export the day with `--include-context`. | A's and B's records have different `recordId`s (`<region>/<namespace>/<devboxId>/...`), each devbox has its own `turn.summary`, `useKey` of B's counted skill use differs from A's, `coverage.harnesses[].turns` counts both, and each `contextStatus`/`debugStatus` and bundle belongs to its own devbox. A skill used twice in one turn is still one `counted: true`. Older events (before this key contract) normalize into the same shape on export. |

The maintainer counts are not accepted here. From `pylot-cli` 2.27.0 they have a recipient, and the [opt-in counts release checks](../releasing.md#check-the-opt-in-counts) cover them on the exact tarball and the deployed receiver. In this procedure, record only that `pylot devbox analytics status` reads as off and that no capture setting changes it.

For a release up to 2.26.0, which has no recipient, maintainer analytics (R6/scenario 7 in the PRD) cannot be accepted. Record that `analytics enable --accept` exits 2 and records nothing, and that `preview` prints the allowlisted payload with no identifiers. `send` reads operator turn records and, if that read succeeds, normally reports `consent_off` or `no_recipient`. It makes no request to the maintainers.

## Owner dependency: maintainer analytics recipient

The project owner resolved this on 2027-01-01, for `pylot-cli` 2.27.0, in the [telemetry amendment](../../decisions/0008-telemetry.md#amendment-2027-01-01-opt-in-daily-counts-for-the-maintainers). Until then the setting was present, inspectable, off and not deliverable, and releases up to 2.26.0 stay that way.

| What the owner had to do | What resolves it |
|---|---|
| Designate who receives the aggregate and state its purpose, retention and deletion path | Fellowship (the Pylot maintainers). One summary per day replaces the aggregate. [Opt-in usage counts](../../reference/usage-counts.md) states the purposes, retention and deletion |
| Provide and operate the endpoint, or choose an existing destination | From 2.27.0 Fellowship operates a first-party receiver on Cloudflare, at the address on that page |
| Publish `recipient`, `endpoint` and `retention` in the disclosure (`ANALYTICS_DISCLOSURE` in core) in a release, and review the allowlist once more | All three are in the disclosure, and the field list is new: schema version 3. The release that publishes them is 2.27.0 |
| Run the live opt-in and opt-out acceptance | The [release checks](../releasing.md#check-the-opt-in-counts) replace it. They must pass before that release |

## Receipt template

Copy to `docs/validation/<date>-telemetry-capture.md` when run.

```
Release: <version>   CLI: <ver>   runtime: <ver>   region(s): <...>   date (UTC): <...>
Stack redeployed from this release: yes/no (how verified)
Identities: A=<role>, B=<role>
Claude route: <token source, harness version>     Codex route: <login source, harness version>

Scenario | Harness | Result (pass/fail/not run) | Evidence (commands, exit codes, record counts)
1 ...
Defects found: ...
Not verified: ...
```
