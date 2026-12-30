---
type: guide
title: "Telemetry, private context and export"
---
# Telemetry, private context and export

> Published 2.26.0 enables AWS execution metadata by default. To decline, run `pylot devbox config set telemetry false` and check `pylot devbox capture` before booting. The new off-by-default behavior described here applies to the candidate only.

What a devbox records about its own work, where it goes, who can read it, how long it stays, and how to get it out. Design decisions and history: [ADR 0008](../decisions/0008-telemetry.md) (Amendment 2026-10-24). Release and live acceptance: [acceptance procedure](../maintainers/validation/telemetry-capture-acceptance.md).

Nothing here is sent to the Pylot maintainers. Everything below stays in your own AWS account. The one optional setting that could send something to the maintainers is [analytics](#maintainer-analytics-separate-and-not-deliverable-yet), which is separate, off, and has no recipient in this release.

## Four settings, four defaults

| Category | Default | Where it goes | Setting |
|---|---|---|---|
| Execution **metadata** | off | CloudWatch Logs group of each recipe's devboxes, in your account | `telemetry` (`pylot devbox config set telemetry false` turns it off) |
| Private task **context** | off | your stack's S3 bucket, `context/` prefix | `captureContext` (`config set captureContext true`) |
| **Debug** capture (tool input/output excerpts) | off, per boot | your bucket, `debug/` prefix (its own objects, lifecycle and read grant) | `up --capture-debug <tools> --capture-debug-hours <1-24>` |
| **Analytics** for the maintainers | off | nowhere: no recipient exists | `pylot devbox analytics enable` (refused today) |

Enabling any one of them never enables another. Context and debug need metadata capture: with `telemetry false`, nothing is traced, whatever else is set. Declining any of them leaves devbox work untouched. `pylot devbox capture` prints the effective value, source, destination, scope and retention of each (`--json` for scripts). `pylot devbox init` prints the same defaults when it finishes.

The broker enforces the choice, not just the runtime: `up` signs what you authorised (`context`, and a debug window with the exact tools you listed) into the devbox's session, and the broker stores a bundle only for a session that carries that authorisation. A runtime that captured something it was not asked to still cannot persist it. For debug capture the broker also checks the exact tools you listed (it refuses a bundle with any other tool's payload) and cuts uploads off at the expiry plus five minutes of clock grace: excerpts captured before the expiry can be lost if the upload arrives after that cutoff (the turn ends late), in which case `capture.status` reports `failed` (`access_denied`) unless the bundle was already stored.

Settings apply to devboxes booted after the change; a running devbox keeps the settings it booted with. Images need the runtime from this release (capability `telemetry.capture`); `up --wait` warns when an image is older. An older runtime still honours `telemetry` and writes the older v1 traces, whose limits are [listed below](#older-evidence-trace-v1).

## What is recorded

### Metadata (opt-in)

Run `pylot devbox config set telemetry true` before booting to opt in. Unset now means off, including upgrades from 2.26.0. Existing explicit choices stay in place. Check `pylot devbox capture` for environment overrides. To stop, set telemetry to false, clear conflicting overrides and replace running boxes. Context and debug require this opt-in too.

Disabling capture or uninstalling the client leaves previous records in place. For early removal, the account operator can delete the affected CloudWatch log streams and S3 objects (including retained versions) under the prefixes below after checking shared retention requirements. Streams may contain unrelated operational logs. Required usage accounting continues independently. Review any operator-configured OTLP destination separately for its own retention and deletion policy.

One JSON line per event on the devbox's stdout, which is its CloudWatch log stream (`/aws/lambda-microvms/<namespace>-<recipe>`). Schema version 2 (`"v": 2`), strict and validated before writing. Ordinary names are kept as they are: tool names (`Bash`, `mcp__crm__lookup_contact`), skill names, recipe names. A value that looks like a credential or a path is withheld (the tool is recorded as `(withheld)`). No prompt, response, tool input or output, file body, path, repository or branch name is ever in these lines.

Every event carries: `eventId` (`<devbox digest>:<turnId>:<seq>`, stable; events written before this form used `<turnId>:<seq>`. Never deduplicate on it alone: see [Identity keys](#identity-keys)), `seq` (gapless from 0 within the turn), `ts`, `turnId`, `traceId` (derived from devbox and turn), `spanId`, `parentSpanId?`, `harness`, `devboxId`, `recipe`, `namespace?` (the stack namespace: log group names alone cannot tell `ns` from `ns-staging`, so export attributes an event to a stack by this field; absent on lines written before it existed), `region?`, and `nativeSessionId` once the harness has reported it (never invented: a turn before the session is known has none).

| Event | Extra fields |
|---|---|
| `trace.start` | `model?` (the model this turn runs with: a per-prompt `--model` replaces the devbox default), `resumed`, `continuity` (`new`, `continued`, or `restored` for the first turn on a session restored from a checkpoint), `restoredFrom?` (the predecessor devbox of a restored box), `pylotVersion?`, `capture` (`metadata`, `context`, `debug` in effect for this turn) |
| `tool.call` | `tool`, `agentId` (`root` or `child:<parent tool use id>`), `toolInvocationId?`, `parentToolInvocationId?`, `retryOf?` (this repeats an earlier errored call of the same tool with the same input) |
| `tool.result` | `tool`, `agentId`, `status`, `toolInvocationId?`, `startedAt?`, `durationMs?` (measured by the runtime between observing call and result), `errorClass: "tool_error"` on error |
| `skill.load` | `skill`, `agentId`, `outcome`, `evidence`, `counted`, `duplicateOf?`, `useKey`, `toolInvocationId?`, `versionEvidence`, `skillHash?`, `skillVersion?`, `contextCapture?` |
| `llm.call` | `scope` (`turn` or `call`), `accounting` (`turn_total` or `call_breakdown`), `approximate`, `uncertain?` (why a turn total may be wrong: `resumed_total_unverified` for a resumed Codex turn, whose usage may be the thread's running total; `cost_may_include_session_total` for a resumed Claude Code turn that reports cost, which can be the session's running total after a restore or session change), `unavailable` (token fields the harness did not report), token fields, `costUsd?` with `costKind: "harness_reported"` |
| `capture.status` | written after `trace.end` when a context bundle was submitted: `sink: "context"`, `outcome` (`stored` or `failed`), `reason?`, `bytes?`, `truncated?` |
| `trace.end` | `status`, `errorClass?`, `durationMs`, `toolCalls`, `toolErrors`, `llmCalls`, `skillLoads`, `skillCounted`, and capture health: `emitted`, `dropped` (per-turn cap of 2,000 events; the last 200 are reserved for `skill.load`, so tool events cannot crowd out skill evidence), `rejected` (failed validation), `writeFailures`, `capped`, `capture`, `context?`, `pylotVersion?`, `model?`, `continuity`, `restoredFrom?` (repeated from `trace.start`, so a summary stands alone in an export), `harnessVersion?` (the harness CLI's own version when its stream reported one: Claude Code's init message does) or `harnessVersionUnavailable: "not_reported"` (Codex's stream carries none: unknown, not a version), `skillEventsLost?` (`skill.load` events not written, with a per-skill breakdown) |

**Measurement scope.** Token counts appear at two scopes that describe the same tokens. Aggregate `accounting: "turn_total"` events for totals; `call_breakdown` events (Claude Code only) are the parts of that total. Never sum both. `costUsd` is the figure the harness reports (Claude Code does; Codex does not), not a billed amount. Call durations are `approximate`. A field in `unavailable` was not reported and is absent, not zero.

**Capture health.** `seq` has no gaps unless an event was dropped, rejected, or failed to write; `trace.end` counts each, and `skillEventsLost` says which skills' `skill.load` events were among them (a skill with a loss has incomplete coverage for that turn: not absent, not zero). Export sums it in `coverage.skillEventsLost`. A turn with no `trace.end` is incomplete. Capture is best effort and never blocks or fails a turn, so these counters are how incompleteness shows.

### Skill-use evidence

A skill name is an observation, not proof that the skill suited the task or that the task succeeded.

**What is a skill file.** A `SKILL.md` that is a direct child directory of a skill root, confirmed by the real path (symlinks and anything resolving outside every root are refused). The standard roots are `.claude/skills`, `.agents/skills` and `.codex/skills` in each repository and in the agent home, plus the agent home's `.claude/plugins` tree (a plugin's `skills/<name>/SKILL.md`). A repository that vendors its own skills (for example under `skills/`) says so with the `skillRoots` setting (`pylot devbox config set skillRoots skills`, comma separated; absolute, or relative to each repository). A `SKILL.md` anywhere else, such as documentation in a repository, is an ordinary file and its reading is not a skill use. A shell read counts only as one plain `cat`, `head`, `tail`, `sed -n` or `bat` of one skill file: no pipe, redirect, `&&`, `;` or substitution, and the command must have succeeded. `grep`, `rg`, `ls`, `find`, `nl` and `less` do not count.

| `outcome` | Meaning | Counted |
|---|---|---|
| `requested` | the request began with `/name`; says nothing about loading | never |
| `attempted` | a skill invocation or a skill-file read began | never |
| `loaded` | it completed without an error | the first one per agent, native session, turn and skill |
| `failed` | it completed with an error | never |
| `unknown` | no completion was seen before the turn ended | never |

`counted: true` is the number to aggregate. Repeated reads, retries and typed-plus-loaded evidence in one turn collapse to one counted use (later `loaded` events carry `counted: false` and `duplicateOf`). A new turn is a new use. A child agent's use is its own (`agentId: child:...`). History is not re-emitted on resume or restore, because only live events are traced, so inherited history is not counted twice. `useKey` is stable for the same devbox, agent, session, turn and skill (events from before the devbox was part of the key hash without it: pair `useKey` with the devbox, below).

`versionEvidence: "file_hash"` means the runtime read the `SKILL.md` when the load completed and recorded its sha256 (`skillHash`) and front-matter `version`: the exact file the agent read, or, for the `Skill` tool, the file found by name in the roots. Nothing is hashed at export time. `unavailable` carries a reason (`versionUnavailable`): `not_found`, `ambiguous` (several roots hold differing copies: no guess), `unsafe` (a symlink or outside every root) or `unreadable` (over 1 MiB). A consumer must not substitute its own current copy of a skill for an unavailable historical one.

| Harness | Detected | Not detected |
|---|---|---|
| Claude Code | `Skill` tool (loaded only after a non-error result); read of a skill file through `Read` or a plain read command in `Bash`; typed `/name`; child-agent tool calls and text | a plugin skill invoked by name has its definition found only if it is under a configured root |
| Codex | read of one `…/skills/<name>/SKILL.md` through a read-style `shell` command; typed `/name` | there is no skill invocation event; child agents |
| OpenCode (parked) | nothing | everything: reported as `skillDetection: "unsupported"` in export coverage, never as zero use |

### Private context (opt-in)

With `captureContext true`, the runtime builds one bounded bundle per turn and the broker stores it create-only at `context/<YYYY-MM-DD>/<devboxId>/<turnId>.v<version>.json`, where the day is the UTC day the bundle was captured (so a retry that arrives after midnight is the same object, not a second one). It never reaches a telemetry sink and never appears in a trace line. Schema `pylot.context.v1`:

| Part | Content | Bound |
|---|---|---|
| `request` | the user request driving the turn (`role: user`, `origin: user_prompt`) | 4 KiB |
| `parent` | the previous request of the same session, from Pylot's own turn log (`Turn.prompt`, `origin: parent_context`); never the native transcript, and never spliced from an earlier bundle. If it is not available it says why (`no_previous_turn`, `restored_session_history_unavailable`, `session_changed`, `history_unavailable`) | 2 KiB |
| `responses` | the last 5 agent text replies (`role: assistant`, `origin: agent_response`) | 2 KiB each |
| `childOutputs` | what child agents said (`origin: child_agent`), kept apart from the agent's own replies; never usage or a model call | 5 × 2 KiB |
| `skills` | each skill attempted this turn: description, version, content hash, or `availability: missing` with a reason | description 1 KiB |
| `health` | `complete`, and a list of what is missing (`request:truncated`, `skill:<name>`, `debug:oversize`, …) | |

`version` numbers the bundle (from 1): objects are create-only, so a correction is a higher version stored beside the earlier one, and the export reads the highest.

Every excerpt carries `availability` (`present`, `missing`, `withheld`), `truncated`, `redacted` and `bytes` of the original. Missing and withheld context stays visible as such and is never reconstructed from neighbouring records. Harness instructions and child-agent text are not captured. A bundle over 96 KiB is shrunk in order (child output, responses, skill descriptions, the request text) and says so in `health.missing`; one that still does not fit is not submitted and `trace.end.context` says `skipped: oversize`.

**What is not captured**: environment dumps (withheld whole), credential stores, session authentication material, unrestricted file bodies, and full tool arguments or results (unless debug capture lists that tool, until its expiry).

**Credential filtering is best effort.** It removes well-known token shapes, private key blocks, URL passwords, `Authorization` and `Basic` credentials, secret-named fields in plain or JSON-quoted form (`DB_PASS=…`, `"password":"…"`, `_authToken=…`), secret-taking flags (`--password x`, `curl -u user:pw`, `mysql -pPW`) and `.netrc` passwords, plus the runtime's own exact secret values (session tokens and the like, which no pattern would recognise: removed from names and payloads before they are bounded), before anything is written or posted; the broker filters again (and validates every nested field) before storing and the export again on output. An environment dump is withheld whole (four lines with a secret-named variable, or six), and debug capture withholds the whole output of a command or read that dumps the environment or reads a credential store (`printenv`, `cat ~/.aws/credentials`, `.netrc`, `.npmrc`, `.env`, `aws secretsmanager get-secret-value`, `gh auth token`, and similar): such output cannot be filtered line by line, because the values that matter are the ones no pattern recognises. It cannot recognise confidential prose: task text can still hold confidential data. Treat the bucket's `context/` prefix and any export with `--include-context` as confidential.

**Debug capture** is for diagnosis, not routine, and is stored apart from context (`debug/<day>/<devboxId>/<turnId>.v1.json`, schema `pylot.debug.v1`) so that reading task context does not read tool payloads and file bodies: `pylot devbox up <recipe> --capture-debug Bash,Read --capture-debug-hours 2` stores bounded excerpts for those tools until two hours after boot (24 hours at most), then stops by itself. It is a flag of the boot, not a persistent setting, so it cannot be left on by accident.

## Who can read what

| Data | Permission | Granted by |
|---|---|---|
| Metadata (CloudWatch logs) | `logs:FilterLogEvents`, `logs:DescribeLogGroups` | the stack's `OperatorPolicy` (already attached to operators) |
| Turn records (`usage/`) | `s3:GetObject`, `s3:ListBucket` on `usage/*` | `OperatorPolicy` |
| Private context (`context/`) | `s3:GetObject` on `context/*`, and `s3:ListBucket` for that prefix (without it S3 reports a missing object as access denied) | the **separate** `OperatorContextPolicy` (stack output `OperatorContextPolicyArn`); attach it only to people who may read task content |
| Debug excerpts (`debug/`) | `s3:GetObject` and `s3:ListBucket` for that prefix | the **third**, separate `OperatorDebugPolicy` (stack output `OperatorDebugPolicyArn`) |
| Writing context and debug | `s3:PutObject` on `context/*` and `debug/*` | the devbox broker role only (create-only; no reads or deletes), and only for a session whose signed claims authorised it |

The main `OperatorPolicy`, which every existing operator has, grants none of the `context/` or `debug/` actions (a synth test pins it), so redeploying the stack does not give anyone private content. Reading metadata does not grant reading context, and reading context does not grant reading debug payloads. Neither needs administrative credentials, and no runtime credential is exposed.

## Retention

| Data | Default | Control | Note |
|---|---|---|---|
| CloudWatch trace lines | 30 days, applied only to a log group with no retention | `logRetentionDays` (`0` leaves it alone) | existing behaviour, unchanged: a retention you set is never overwritten without `logRetentionDays` |
| Turn records (`usage/`) | 90 days | stack prop `usageRetentionDays` | unchanged |
| Private context (`context/`) | 30 days | stack prop `contextRetentionDays` | a new lifecycle rule on a new prefix; it changes no existing rule |
| Debug excerpts (`debug/`) | 7 days | stack prop `debugRetentionDays` | shorter by default: tool payloads are the stronger disclosure |

Deleting early: `aws logs delete-log-group` removes a recipe's logs (and runtime logs); delete `s3://<bucket>/context/` (and `debug/`) to purge all private content.

## Export

```
pylot devbox export --day 2026-10-01 --regions all --all > day.json
pylot devbox export --from 2026-10-01 --to 2026-10-08 --limit 500            # one page
pylot devbox export --from 2026-10-01 --to 2026-10-08 --limit 500 --cursor <nextCursor>
pylot devbox export --day 2026-10-01 --all --include-context --format ndjson
```

It reads CloudWatch Logs (and, with `--include-context`, the bucket) with your own AWS identity. It never contacts, wakes or resumes a devbox, so it works after the runtime is terminated, for as long as the retention allows.

- **Window.** `--from` inclusive, `--to` exclusive, UTC; `--day` is one UTC day. A time needs an explicit zone (`2026-10-01T06:00:00Z`). The window must end at or before the start of the current UTC day, so a daily run never counts a partial day; `--allow-partial` lifts that (the request echoes `partial: true`, and a window that reaches past now, such as `--day <today>`, ends at now). Every export states `request.asOf`. A window that ended less than 30 minutes ago is still exported, but `request.settled` is false, `request.lateArrivalCaveat` says why, `page.complete` is false and a warning goes to stderr: CloudWatch and the context upload deliver late, so it is a snapshot as of `asOf`. Export the window again later: the same ids return with any later events, and a later `revision` supersedes an earlier one. Every record's `ts` is when the runtime wrote the event, in UTC; the window judges that time, with a ten-minute allowance for ingestion delay.
- **Pagination.** `--limit` (1–10,000) records per page. `page.nextCursor` continues the same request (the cursor is bound to window, regions and include options). It wraps CloudWatch's own page token, which is opaque and short-lived: a cursor is valid for 20 hours (`page.cursorValidUntil`) and an older one is refused with an instruction to start again. Starting again is safe because records have stable ids. A cursor resumes the same query; events ingested late into an already-read part of the window are not seen by it, so reconcile with a later full re-export of the day, which returns the same ids plus the late ones. The cursor also carries short hashes of the last 128 record ids returned, so an event the log service delivered twice, once on each side of a page boundary, is returned once. `--all` pages until exhausted. `--include-debug` reads `debug/` objects (a separate source and permission) and attaches them to `turn.summary` records; it does not require `--include-context`. A page never claims `complete: true` while a cursor remains, a source failed, or a cap applied: `page.capped` says `call_budget` or `max_records`.
- **Output.** `--format json` (default): one document on stdout `{schema, request, records, page, coverage}`. `--format ndjson`: records, then an `export.page` line and an `export.coverage` line. Diagnostics, warnings and the cursor hint go to stderr only.
- **Exit codes.** `0`: the page was produced with every source readable (a cursor may remain: check `page.nextCursor`). `1`: a source could not be read or the export was capped; the document is still printed and its `coverage` says why. `2`: usage error (bad window, cursor, or options), nothing on stdout.

### Records (`pylot.export.v1`)

`recordId` is `<region>/<namespace>/<devboxId>/<eventId>` (a turn summary: `.../turn:<turnId>`), stable, and `revision` is a monotonic integer: for one `recordId`, keep the record with the highest revision. Records are immutable observations, not mutable objects; a correction is a new revision of the same id. Replaying an interval yields the same ids, so appending by `recordId` never duplicates. Late evidence raises the revision: a skill observation exported before its context bundle was stored has `revision: 1` and `context.availability: "missing"`; once a bundle exists it has `revision: 1 + <bundle version>` (so 2 for version 1, 3 for a corrected version 2) and the context of the highest version.

| `kind` | `recordId` | Content |
|---|---|---|
| `skill.observation` | the scoped event id | one per `skill.load` event: identities (`region`, `devboxId`, `recipe`, `harness`, `turnId`, `nativeSessionId?`, `agentId`), `skill`, `outcome`, `evidence`, `counted`, `duplicateOf?`, `useKey`, `versionEvidence`, `skillHash?`, `skillVersion?`; with `--include-context`, `context` |
| `capture.status` | the event id | the runtime's own report of storing a private bundle: `sink` (`context` or `debug`), `outcome` (`stored` or `failed`), `reason` (`broker_unsupported`, `access_denied`, `pending_lost`, `timeout`, …) |
| `turn.summary` | `<region>/<namespace>/<devboxId>/turn:<turnId>` | one per `trace.end`: `status`, `errorClass?`, counts, `skillCounted`, `health` (`emitted`, `dropped`, `rejected`, `writeFailures`, `capped`), `capture`, `model?`, `continuity?`, `restoredFrom?`, `harnessVersion?` or `harnessVersionUnavailable`, `skillEventsLost?`, `contextSubmission?`, `debugStatus?` (`stored` or `failed:<reason>`, from the runtime's own `capture.status` line), and, when the whole range was seen, `contextStatus` (`stored`, `failed:<reason>`, `disabled`, `skipped:<reason>`, or `unknown`: submitted but no `capture.status` line, as when the VM ended first; never read as "no context"); with `--include-debug`, `debug` |

Aggregate `skill.observation` records with `counted: true`, once per (`region`, `source.namespace`, `devboxId`, `useKey`).

#### Identity keys

A turn id (and a native session id) is generated per devbox and is **not unique across devboxes**: a devbox restored from a snapshot can regenerate the very turn and session ids the original already used. Everything that joins or deduplicates telemetry therefore keys on region + namespace (the log source) + `devboxId` + turn, never the turn id alone.

- Runtime: new events' `eventId`, `duplicateOf` and `useKey` include the devbox. Repeats within one turn still collapse to one counted use, and a replay produces the same ids.
- Export: every `recordId` and `duplicateOf` is `<region>/<namespace>/<devboxId>/<eventId>`, including for events already written with the older `<turnId>:<seq>` form (they are normalized on read; no event is rejected). Records carry `source.namespace`. Older events' `useKey` does not contain the devbox, so count them per (region, namespace, `devboxId`, `useKey`).
- Joins: `contextStatus`, `debugStatus`, loss totals (`coverage.lostEvents`), `coverage.harnesses[].turns` and `coverage.turns.incomplete` (entries are `<region>/<namespace>/<devboxId>/<turnId>`) are all per devbox turn. Context and debug bundles are read from `<prefix>/<day>/<devboxId>/<turnId>`, and a body that names another devbox or turn is `unavailable` (`bundle_identity_mismatch`).
- Cursors from before this change may re-return records once under their new ids; the replay deduplicates by `recordId`.

`captureContext` governs the additional telemetry only (context bundles, skill context, the debug payload). Native checkpoint archives of the harness's own session files keep their existing behavior and are not changed by it. Observed counts, semantic annotations and execution outcomes stay separate: the export carries observations only, and no grounding label.

### Coverage

`coverage.sources` has one entry per source (metadata per log group, context per region) with a `state`:

| State | Meaning |
|---|---|
| `ok` | answered and returned events |
| `verified_empty` | answered for the whole window and had no events |
| `partial_expired` / `expired` | the window starts before / is entirely before the log retention boundary (`retentionBoundary`, `retentionDays`) |
| `access_denied` | the operator policy does not allow the read (the message names the permission) |
| `unavailable` | an outage or timeout (`detail`) |
| `no_log_group` | no log group exists for the namespace in that region: nothing ever logged there. Not an empty result |
| `ambiguous_source` | events with no `namespace` (written before it existed) sit in a log group whose name could also belong to a longer namespace (`ns-staging-web` is `ns` + `staging-web` or `ns-staging` + `web`): they are not attributed to this stack and not exported, `coverage.sources[].ambiguous` counts them, `page.complete` is false, and the exit code stays 0 (an unattributable older line is incompleteness, not a failed read). A group whose name after `<namespace>-` has no hyphen is unambiguous and counts |
| `capture_disabled` | the source had nothing **and** your current configuration has that capture off (`telemetry false`, or no `captureContext`): the emptiness may be that. It is not a failure (exit 0); history captured earlier would have been returned |

A source that is not `ok` or `verified_empty` makes `page.complete` false and the exit code 1. A failure never presents as zero usage. `coverage.harnesses` lists, per harness, the turns seen, how many are legacy v1 evidence, and `skillDetection` (what the runtime can observe, or `"unsupported"`). `coverage.rejectedLines` counts trace lines that could not be read. `coverage.lostEvents` sums the events the runtime says it lost (every v2 event carries a running `lost` counter once something was lost, so a loss shows even if `trace.end` itself was lost). `coverage.turns` lists, when the whole range was seen, the turns that have records but never delivered a summary (`incomplete`); a turn without a `trace.end` is incomplete, not empty. `legacySkillDetection: "unsupported"` on a harness row means the legacy v1 evidence recorded no skill outcomes: unsupported, not zero. A record's `context.availability` is `present`, `missing` (no bundle found), `disabled` (context capture was off for that turn), `access_denied`, `unavailable` or `unsupported` (legacy).

`complete` does not mean exhaustive. Metadata export cannot tell a turn whose events were all lost to a failed write from a turn that never ran; compare `turn.summary.health` (and `seq` gaps) with the records you received.

### Grounding contract (for consumers)

Whether a skill fit the task is the consumer's judgement. The export gives it the inputs: the actual request (`context.request`), the parent request, the skill's description, version and hash (`context.skill`, from the file the runtime read), the successful-load evidence (`counted`, `evidence`), and the agent, turn and session identities. Pylot buys no model and routes nothing. A consumer should classify (for example grounded, incidental, misgrounded), keep its uncertainty, and abstain when `context.availability` is not `present`, when `request.truncated` or `redacted` is true, when `skill.availability` is `missing`, or when `health.complete` is false. A grounding label must never change an observed count, and published usage metrics must not contain prompts, responses, tool payloads or file bodies: keep raw context in the private store.

## Maintainer analytics: separate, and not deliverable yet

`pylot devbox analytics` is its own setting with its own consent. It is **off**, and in this release **no recipient is designated**: there is no endpoint, no destination and no retention statement, so `analytics enable` is refused (exit 2) and consent to nothing is not recorded. This guide does not invent one. Designating the recipient and publishing its endpoint, retention and deletion path is an open dependency for the project owner (see the [acceptance procedure](../maintainers/validation/telemetry-capture-acceptance.md#owner-dependency-maintainer-analytics-recipient)).

**Status: deferred.** Delivery and its live opt-in/opt-out acceptance are PRD step 5 and are not part of this change; issue #39 cannot be closed on analytics until a recipient exists. Verifying the real outbound payload would need a controlled receiver, and this change deliberately ships no test-only endpoint override. What exists, so the contract can be inspected (the builder imports no trace, context or export code, and a test pins that):

- `pylot devbox analytics preview` prints the exact payload that would be sent, computed on demand from your own turn records. Nothing is sent. Its allowlist (schema version 2): Pylot version, UTC day window, turn count, outcome counts, counts per harness type (`claude`, `codex`, `opencode`, `other`), failure category counts, a five-bucket turn duration distribution, and `features`: whether metadata, context and debug capture are `on`, `off` or `unknown` (the settings only; debug is a per-boot flag the CLI cannot know, so it says `unknown`). A stored record with a status, failure category or duration outside the known sets contributes to none of those fields, and the sender validates the payload against the strict schema and sends only that validated copy.
- Never included: prompts, responses, file paths or contents, repository, branch or account names, hostnames, custom tool, skill or recipe names, raw errors, native session ids, devbox ids, or any private operator telemetry. No installation identifier is created, so there is nothing to reset.
- There is no queue: a payload is built when you ask, so disabling leaves no unsent records. Disabling stops future sends; it does not delete anything a recipient already received.
- Adding a data category raises the schema version. Consent records the version, the recipient, the endpoint and a digest of the whole disclosure (including retention and the field list): after an upgrade that grows the payload, or when the recipient, endpoint or disclosure changes, `analytics status` reports `renewal required` and nothing is sent until you accept again. A consent recorded without that binding does not carry over to a recipient. The endpoint must be https (plain http only to this machine, for a local receiver) with no credentials in the URL, and a redirect is never followed.
- When a recipient is published, `analytics enable --accept` records consent and `analytics send` posts the payload. A failing or unavailable endpoint makes only that command report failure; devbox work and operator telemetry are unaffected.

## Older evidence (trace v1)

Trace v1 lines (devboxes whose runtime predates this release) stay readable. Export marks them `legacy: true` with `capabilities: {names: false, skillOutcomes: false, identity: false}`: skill names are collapsed to `skill`/`plugin` except a handful of known ones, a `skill.load` was written when the tool call began so it is at most an `attempted`, and there is no devbox, turn or session identity. Counts from legacy turns are lower bounds. Rebuild images (`pylot devbox build <recipe>`) to get v2.

## Known limits

- Child-agent tool calls are visible for Claude Code only. Codex has no such events and no skill invocation event.
- A skill read through a command this release does not recognise (a pipeline, `awk`, a script) is not detected.
- The runtime records the skill file it finds on disk when the load completes; if the skill changed during the turn, or came from a plugin directory outside the searched paths, the evidence is the file as found or `unavailable`.
- The harness CLI version is recorded where the harness stream reports one (Claude Code); Codex's stream carries none, so its turns say `harnessVersionUnavailable`. The effective model is the one the turn was started with; the harness may report the model it actually used differently, and that is not recorded.
- Bundle submissions are flushed with a bounded wait (3 s) before a checkpoint (which every shutdown, suspend and idle persist runs); whatever has not settled is recorded as `pending_lost`. A VM that is terminated without a checkpoint can still lose the last bundle; the export then shows `contextStatus: unknown`, not an absence.
- Export carries counts and identities, not token totals. Token totals on a resumed turn are marked uncertain in the trace (`llm.call.uncertain`) where this base cannot vouch for them; resumed-Codex token accounting (issue #33) and the Claude session-total cost exception are separate changes, not touched here, and `pylotVersion` on each `turn.summary` identifies which runtime produced a record.
- Context for a turn after a restore has no parent request (`restored_session_history_unavailable`): history is not reconstructed.
- Log groups are found by the prefix `/aws/lambda-microvms/<namespace>-`, as the operator policy's own resource pattern is, so another stack's groups (`pylot-devboxes-staging-*` next to `pylot-devboxes`) are listed too. Export does not count their events as yours: it attributes each v2 event by its own `namespace` field, and reports older lines in a group that could belong to either as `ambiguous_source`. The operator IAM policy's `${namespace}-*` resource pattern is unchanged and still covers both stacks for reading; avoid namespaces that are prefixes of each other if you need that separation in IAM too.
- Export reads CloudWatch with `FilterLogEvents`: very large windows take many calls (`--all` pages through them, bounded by a call budget per page).
- A broker deployed before this release has no `/v1/telemetry/context` route: context capture then reports `capture.status` `failed` with reason `broker_unsupported` until the stack is redeployed (`cdk deploy`). The CLI's `OperatorContextPolicy` is also new and must be attached by whoever may read context.
- None of this has been run against a live deployment by the tests; see the acceptance procedure.
