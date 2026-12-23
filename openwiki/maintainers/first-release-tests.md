---
type: guide
title: "First-release outside live checks"
---
# First-release outside live checks

Written before the first AWS release and kept as the manual qualification
procedure for a release candidate. This repository has since published
v2.10.0 and holds no receipt of this procedure for 2.9.0 or 2.10.0 (see
[evidence](../evidence/index.md)). The "Not run yet" notes in the table date
from when the page was written; a later workload-secrets receipt is linked
from [its procedure](validation/workload-secrets-acceptance.md).

This maintainer procedure requires a configured release environment. For a public checkout, use the [OpenSEO example](../../README.md#try-a-task).

Run this procedure from the frozen candidate with its installed CLI, on the outside operator host. The tested agent must not have access to this host's evidence directory, AWS operator credentials, reusable GitHub credentials, or cost records. This is a small manual qualification procedure for native Claude subscription and native Codex ChatGPT login on AWS Lambda MicroVMs. It does not qualify API keys, proxy model access, OpenCode or another provider.

## Acceptance by product promise

Use these groups as the primary acceptance ledger. Scenario IDs are secondary tags; a controller phase pass covers only its recorded assertions, not every group. Keep an outside evidence row for each harness and both trials. API-key/model-proxy/OpenCode routes remain outside this release. Git credential proxying and application port forwarding remain in scope.

| Promise / scenario | Affected source | Route and credential type | Outside assertion and broken control |
|---|---|---|---|
| Environment/toolchain (`ENV`) | `packages/core/src/recipe.ts`; `packages/providers/lambda-microvm/src/dockerfile.ts`; `recipes/pylot-devboxes-selftest.*` | AWS image → unprivileged native shell; native harness auth only, no reusable GitHub/AWS operator credential | Record resolved image/tool versions and successful actual `npm ci`, tests, build and packaging. Removing `npx` or making a required command fail must reject the trial, even if final agent text says pass. |
| Harness (`HARNESS`) | `packages/harnesses/{claude,codex}`; `packages/harnesses/kit`; `scripts/live-release-check.mjs` | Unmodified pinned Claude Code / Codex native client, direct subscription route | Require native usage, exact shell tool/result, session identity and successful completion. Missing usage/session, echoed commands and nonzero tool results must fail. |
| Subscription/auth lifecycle (`AUTH`) | `packages/runtime/src/native-auth.ts`; `packages/harnesses/codex`; `packages/broker/src/native-custody.ts`; `scripts/provision-native-auth.mjs` | Owner Claude setup-token / dedicated ChatGPT native login; protected runtime/broker custody | Verify native route and private auth permissions; force genuine native Codex renewal, independently inspect sanitized new-credential/binding/durability proof, then require real work and successor continuation. RPC-only success, stale auth, missing durable state or a live predecessor must fail; generation alone cannot pass. Retain Claude entitlement and owner renewal/revocation handling evidence. |
| Security/isolation (`ISOLATION`) | `packages/runtime/src/{system,supervisor,credential-proxy}.ts`; `packages/broker/src/handler.ts`; `packages/infra/src/stack.ts` | Unprivileged native tool principal versus protected broker/runtime; outside AWS/GitHub authority | Check actual UID, protected file access and separation from outside evidence/credentials. Require harness 401 and local protected/unclaimed routes 404 as below. Accepted or absent denial statuses, root probes or readable outside/operator credentials and runtime control metadata must fail without printing contents. Native client auth intentionally readable by its owner is assessed under AUTH. |
| Networking/proxying (`NETWORK`) | `packages/runtime/src/{credential-proxy,devbox-pr}.ts`; `packages/cli/src/forward.ts`; `packages/broker/src/{handler,github-app}.ts` | Recipe-scoped Git/GitHub proxy and provider token scoped to the requested HTTP app port; reusable GitHub App/PAT stays outside agent | Independently fetch the checkpoint, read back a run-owned fixture PR with exact head/base, and probe the live fixture HTTP service through `devbox forward`. An unlisted repo or protected Git credential route must be rejected; a provider token must not authorize a different port; a known stopped/wrong-response service must fail the HTTP verifier. Presence of `gh` proves no GitHub authorization; test the broker Git/PR path. |
| Work/session recovery (`RECOVERY`) | `packages/runtime/src/{persist,supervisor,native-auth}.ts`; `packages/cli/src/app.ts`; `packages/providers/lambda-microvm/src/provider.ts` | Same native conversation across suspension and terminal-predecessor restores; broker Git/session/auth persistence | Require same-ID native resume, A → B → C lineage, terminated predecessors, inherited tracked/untracked hashes and unchanged B/C checkpoint trees. Missing B branch, fresh clone, wrong nonce/recall, stale auth or persistence denial must fail before later work can conceal loss. |
| Distribution/release + cost/cleanup (`RELEASE`) | `scripts/pack-check.mjs`; `scripts/live-release-check.mjs`; `packages/cli/src/config.ts`; `packages/infra` | Installed frozen tarball, candidate stack/config and outside operator/cost custodian | Verify installed CLI/runtime packaging, all artifact/config fingerprints, every acknowledged attempt, paid-resource inventory and budget reconciliation, then terminal state for all owned VMs and named image/storage custody. Drift, unowned cleanup, an omitted failed attempt or an unresolved cash/resource deficit blocks release. |
| Operator handoff (`BOOTSTRAP`) | `packages/cli/src/{init,aws-profiles}.ts`; `packages/infra/src/stack.ts` | A temporary administrator IAM user's access key in a fresh generic account, then the created `<ns>-operator` profile | Follow the quickstart's commands exactly. Require `✓ operator check` signed by the operator's ARN, `✓ bootstrap key <id> inactive`, a fresh `aws sts get-caller-identity` with that key failing with `InvalidClientTokenId`, and the next ordinary `pylot devbox init --region <r>` and `pylot secrets list` succeeding under `AWS_PROFILE=<ns>-operator` after the documented `unset`; with the retired key still in `AWS_ACCESS_KEY_ID` and `AWS_PROFILE` unset, init must fail with the selection instruction. Broken control: a run whose operator check fails (for example an empty recipes path) must leave the key active. Not run yet: only synthetic-account source tests exist. |
| Workload secrets (`SECRETS`) | `packages/broker/src/{handler,workload-secrets}.ts`; `packages/cli/src/{secrets,ops/secrets}.ts`; `packages/infra/src/stack.ts`; `scripts/workload-secrets-acceptance.mjs` | The `<ns>-operator` profile only, against the deployed operator URL; three sentinels a fresh temporary administrator created and retired its key after | Run the [workload secret procedure](validation/workload-secrets-acceptance.md): in-prefix set/list, equal-bytes fingerprints, selected usage (orphan only with complete coverage), replay, concurrent writes, direct Secrets Manager denial and crafted/legacy refusals for existing sentinels. A missing sentinel (`ResourceNotFoundException` or `404`) fails, never counts as denial. Broken controls in source: each check has one. Delivery inside a devbox, the bake read, deployed IAM readback and bootstrap retirement stay separate held gates. Not run yet: only source tests exist. |

The recipe schema already supports `image.base` and a custom `image.dockerfile`; use a frozen supported image input and record it. This procedure does not introduce a base-image implementation or reorganize packages. Keep separate evidence for environment capability, client presence and actual authorization.

Fixture PR and HTTP forwarding are required outside checks in each complete trial; the controller’s core phase result does not perform or substitute for them. Use a run-owned PR/branch and harmless fixture service, retain exact repository/head/base/URL and expected HTTP response, and verify them from outside the agent. Record cleanup or exact retained-artifact custody. Start the harmless HTTP fixture on A after its accepted continuation checkpoint, outside the repository tree; prove it responds before and after same-ID suspend/resume. On B, first retain the service’s observed state before any restart, then accept the unchanged B checkpoint. Only afterward may an explicitly recorded supplemental native turn recreate an ephemeral `/tmp` service for the forward probe; this is not process persistence. Do not change repository files or commit/push on B or C. After accepting unchanged C, create the fixture PR through the broker path at C’s exact checkpoint head, with no Git writes, and read it back outside. Never repair inherited repository state before its comparison or count a recreated service as survival.

The telemetry, private context and export path has its own procedure and receipt template: [telemetry capture acceptance](validation/telemetry-capture-acceptance.md). Run it against the same accepted deployment.

## Prepare before creating anything

Record the exact source SHA, accepted package checksum, deployed stack-source checksum, account/region/namespace, build/image ID and operator identity. Install that exact package in a clean prefix; use its absolute `pylot` executable. The script fingerprints the executable, package, stack archive, recipe and Dockerfile and refuses changed inputs. At initialization the controller also captures the installed CLI’s nonsecret `devbox config` KEY/VALUE table and freezes every effective key: provider, region, bucket, namespace, execution/build roles, both broker endpoints, recipes/runtime directories and maximum concurrency. It ignores configuration source labels and the reported config-file path; the effective values are authoritative. Every subsequent CLI command rereads and compares that table using the same environment snapshot as its command. Cross-trial handover requires the same effective configuration in both manifests. A drift failure retains attempts and any acknowledged resource ownership; restore the frozen configuration and reconcile custody before continuing.

The installed package tree must remain private to the operator and unchanged; fingerprinting the executable alone is not a recursive installation audit.

Copy `recipes/pylot-devboxes-selftest.yaml` and its adjacent Dockerfile into a protected operator directory. Replace the template `ref` with the frozen full candidate SHA. Keep `github: proxy`, no recipe secrets and `Fellowship Contributors <contributors@fellowship.dev>`. The Dockerfile pins the Linux ARM64 Debian manifest; the provider appends its runtime, Node and pinned native clients. Record the actual resolved provider image/build and generated Dockerfile as well, since its appended layers and apt packages are separate build inputs. The source template intentionally cannot qualify a moving branch.

Run two complete short trials per harness, each with an independently named recipe copy, `maxLifetimeSeconds: 1800` and a fresh evidence directory. Each trial requires initial work, conversation continuation, native suspend/resume and A → unchanged B → C. Every changed recipe/build is a recorded input; do not modify timestamps or simulate expiry. The product retains the provider’s actual eight-hour maximum lifetime; this qualification procedure tests the configured 30-minute lifetime and makes no claim of observing the provider maximum.

Provision dedicated owner-native credentials using [credential support](../reference/credential-support.md) and the candidate's protected provisioning helper. Claude uses a native setup-token. For a new dedicated Codex stream, run `node scripts/provision-native-auth.mjs --out /absolute/private/new-secret.json` on the owner operator host and approve its fresh native `codex login --device-auth`. The helper uses a separate private HOME/CODEX_HOME, retains the retired native home privately, and emits a protected provisioning object without reading desktop auth; follow the credential guide to transfer it without printing values. Codex needs a fresh independent owner ChatGPT login stream with genuine refresh material; never copy the desktop Codex `auth.json` or fan one refresh token into concurrent native clients. AWS has no interactive `devbox shell` login path. If the dedicated login is absent, finish local preparation and record the exact owner sign-in action; do not fall back to an API key or another auth route.

Approve a bounded incremental cash ceiling and name the outside resource/cost custodian before `build` or `up`. The `--budget-usd` value records that authorization; it does not meter AWS or enforce a cloud billing limit. Check observed spend/usage before every next paid action and stop at the ceiling, unexplained charges or unknown resource custody. Subscription quota/equivalent model cost is distinct from cash AWS/CI/storage. Codex may report no dollar cost; write `unknown`, never zero. Failed attempts count.

## Start and capture every attempt

Set absolute paths to the frozen inputs, installed candidate CLI and outside evidence directory. These are nonsecret paths; do not put login/token values in argv, recipes or logs.

```sh
node scripts/live-release-check.mjs init --dir "$EVIDENCE" \
  --candidate "$CANDIDATE_SHA" --cli "$CANDIDATE_PYLOT" \
  --package "$ACCEPTED_TGZ" --stack "$STACK_ARCHIVE" \
  --recipe "$RECIPE" --dockerfile "$DOCKERFILE" \
  --owner "$RESOURCE_CUSTODIAN" --budget-usd "$APPROVED_CASH_LIMIT" --lane short
node scripts/live-release-check.mjs setup --dir "$EVIDENCE" --operation validate
node scripts/live-release-check.mjs setup --dir "$EVIDENCE" --operation build
node scripts/live-release-check.mjs setup --dir "$EVIDENCE" --operation up --harness claude
```

Use only `--lane short`. Run Claude and Codex serially unless independent credential streams and resource capacity have been explicitly established. Substitute `codex` for the other harness. Record the returned full ID as A; do not infer it from a short prefix or discarded terminal output. If create returns no acknowledged ID, retain the attempt and reconcile provider inventory before retrying. Do not create another VM on a presumed failed response.

To reuse one dedicated native Codex stream across independently initialized trials, finish and terminate the previous trial's final C, then initialize a **new** evidence directory with a new recipe name and the same 1800-second TTL. Preserve the frozen candidate, CLI path/digest, package, stack and Dockerfile identities. Recipe configuration must match except for trial name and the path to the identical Dockerfile; repo/ref, Git route, harness/backend/version and all other configuration remain the same. Do not edit the previous manifest or reuse its nonce.

```sh
# EVIDENCE has been independently initialized with the next short-trial recipe.
node scripts/live-release-check.mjs setup --dir "$EVIDENCE" --operation up --harness codex \
  --restore-from "$PREVIOUS_TERMINAL_BOX" --previous-dir "$PREVIOUS_EVIDENCE"
```

This invokes `devbox up <new-recipe> --harness codex --direct --restore-from <terminal-id> --wait`. Use `up` for this cross-trial handover: `resume` reloads the old recipe and its TTL. The controller requires the previous directory's owned final successful phase/checkpoint, no persistence deficit and final verified `down`; it also reads live status and requires termination **before** creating the new resource. A suspended predecessor cannot transfer the stream. The previous ID stays a historical link, never a newly owned resource. The new acknowledged ID is recorded before checking exit/readiness/direct route/harness/restore lineage. The new trial starts its own fixture and challenge, while its initial native turn must retain the linked predecessor's session. Unknown acknowledgements and failed creates retain every attempt and block another create in that directory; reconcile provider custody before preparing any new run.

Every invoked CLI/Git command is retained in an exclusive `attempt-<uuid>.json` plus append-only `attempts.jsonl`, including stdout, stderr, exit and timestamps. The directory is created 0700 and files 0600. Keep all attempts: classify invalid setup, outage, product failure and verifier failure in a separate operator note with their IDs. Do not delete failed runs or rerun silently until green. Raw native traces may contain private source/context; review/redact a separate export before publication.

## Real work, continuation and controls

```sh
node scripts/live-release-check.mjs turn --dir "$EVIDENCE" --harness claude --box "$A" --phase initial
node scripts/live-release-check.mjs turn --dir "$EVIDENCE" --harness claude --box "$A" --phase continue
node scripts/live-release-check.mjs control --dir "$EVIDENCE" --harness claude --box "$A" --kind nonzero-tool
node scripts/live-release-check.mjs control --dir "$EVIDENCE" --harness claude --box "$A" \
  --kind denied-credential --broker-url "$DEVBOX_FACING_BROKER_URL"
```

The initial native turn runs `npm ci && npm test && npm run build && npm run pack:cli` as one actual shell tool. It creates a fresh SHA256 nonce fixture, a pending tracked change and an untracked file. Continuation recalls a conversation-only random challenge without resupplying it. The outside controller requires positive native model usage, session continuity, actual shell command/result, repository test-runner counts and zero native/tool failures. Agent-written final text and a green file cannot pass. Normalized events currently do not expose the exact returned model name; record pinned native client versions and configured model separately, and retain this limitation. Usage/session events prove native work, not independently verified subscription entitlement or refresh.

After each accepted turn the outside controller calls `devbox persist --json`, requires successful work/session persistence, fetches the pushed `devbox/<full-id>` branch into its own bare Git repository, checks candidate ancestry and computes expected fixture hashes itself. B and C are forbidden to commit/push/repair files. Their branches must be produced by the runtime checkpoint; an absent B branch fails before C can mask dropped inherited state. Whole-tree equality with the accepted continuation checkpoint detects lost or altered work.

The nonzero control executes `node -e "process.exit(17)"`; the normal verifier must reject that native tool result before the controller can record the expected control. An agent claiming it failed does not suffice. The credential control runs as the actual unprivileged native tool principal: the real broker's unauthenticated harness endpoint must return 401, while the local proxy's unwhitelisted harness relay, reusable Git credential route and unclaimed-secret route must return 404. It prints status and UID only, never tokens or response bodies. Any accepted, missing, redirect or unexpected status fails. Direct tools intentionally lack the broker LLM token; do not invent a dummy token and call its rejection current-principal proof. Synthetic signed-LLM-token 403 checks belong to broker tests.

If the streaming command fails after acknowledging a turn (including SSE 502), the script retains it and calls `wait` for that same ID, then fetches the stored JSON turn. It never submits another prompt automatically. If reconciliation itself fails, inspect `devbox turns <id> --json` and `devbox turn <id> <turn-id> --json` outside, retaining those reads. Resume the same phase with `--turn-id <acknowledged-id>`; the stored prompt must exactly match. No acknowledgement means an unresolved attempt, not authorization to retry.

## Native suspend and two successive restores

With more than 600 seconds remaining before the configured 1800-second lifetime cap, suspend A and resume it. The returned ID must remain A, with before-cap native resume recorded; a ready-state no-op does not satisfy suspension recovery. Then suspend it again and wait outside the process until the real cap has elapsed. Use an owner-controlled reminder; do not keep a hosted CI worker asleep or add a laptop service merely for this run.

```sh
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$A" --operation suspend
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$A" --operation resume
# Before expiry, suspend A again; after its actual cap, resume and record returned B.
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$A" --operation suspend
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$A" --operation resume
node scripts/live-release-check.mjs turn --dir "$EVIDENCE" --harness claude --box "$B" --phase B
# Suspend B, wait for B's configured 1800-second cap, resume and record C.
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$B" --operation suspend
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$B" --operation resume
node scripts/live-release-check.mjs turn --dir "$EVIDENCE" --harness claude --box "$C" --phase C
```

The controller reads actual provider IDs/state via CLI JSON, requires successor lineage/direct route and independently observed predecessor termination, then verifies the same native conversation and pushed checkpoint. The controller rejects a recipe lifetime other than the plain frozen `maxLifetimeSeconds: 1800` and requires valid provider creation/expiry timestamps separated by exactly 1800 seconds. For both A → B and B → C, retain those native provider snapshots and require the real configured expiry to have elapsed. It refuses an early terminal-predecessor restore and a suspended resume within the CLI’s 600-second restore headroom before issuing the command; unexpected acknowledged successors remain owned for reconciliation and cannot qualify. Observed wall time is real, not a unit fake clock. Suspend before expiry and retain those provider snapshots; do not shorten a wait by modifying state or timestamps.

Native auth is verified at the native harness boundary, not by expecting OAuth in a Bash tool's environment. For Codex, compare protected `sessions/<devboxId>/auth.json` artifacts from a trusted operator/root reader, emitting only harness, opaque stream ID, owner devbox, generation and digest. Never print the envelope, auth JSON, tokens or account identifier. Inspect actual native auth-file permissions and route/configuration at launch; Codex renewal proof requires the genuine native forced-grant procedure below, subsequent successful native model/tool work and protected newer-auth persistence inherited by the successor. Record any observed natural-expiry renewal separately; it does not replace the forced-grant check. The current controller's phase pass does not establish that refresh occurred. Missing auth, stale generation, storage denial or unknown previous-writer custody blocks qualification; do not reseed or borrow desktop auth.

## Close custody and review qualification

Terminate only this run's recorded IDs. Every complete short trial ends at C. A checkpoint/session failure alone is not an instruction to destroy a healthy owned VM. First distinguish a proven pre-mutation operator read failure from behavioral persistence failure or an unknown mutation acknowledgement, retain custody, and reconcile only within the bounded procedure below. An explicitly authorized `down` records any remaining deficit and terminates the owned resource; cleanup cannot turn it into qualification. Verify predecessor terminal state as well as the final active successor, including independent paginated provider inventory and any recorded unknown-success creates. Never use fleet-wide orphan cleanup.

```sh
node scripts/live-release-check.mjs lifecycle --dir "$EVIDENCE" --harness claude --box "$C" --operation down
# Complete the other harness in this run directory, then:
node scripts/live-release-check.mjs check --dir "$EVIDENCE"
node --test scripts/live-release-check.test.mjs
```

`check` refuses missing harness/phase/control/native-resume/cleanup evidence and rereads final provider state. It is a procedure completeness check, not a release verdict. The final outside review must also reconcile both complete short trials per harness, forced native Codex renewal/durability and model continuation, entitlement evidence, exact installed/deployed artifact identities, provider inventory/costs, all failed attempts, fixture PR and HTTP service/forward requirements, and sanitized publication assets. Record zero pending resources or one exact remaining custodian/action. A release remains blocked while any of these are absent.

Local deterministic controls cover missing native model/session/tool/completion evidence, echoed/skipped checks, failed tool hidden behind an agent's green text, known-wrong nonce/conversation result, wrongly accepted credential probes, and a real temporary-Git old-skip regression. These tests do not make cloud calls or spend money. They establish verifier sensitivity; live native work, actual configured lifetime expiry and owner acceptance remain separate evidence.

### Native Codex forced-grant receipt

In each Codex trial, after A’s initial accepted turn and before its continuation checkpoint and first successor transfer, while A is ready and idle, run `pylot devbox auth-renew <id> --wait` and retain its acknowledged maintenance turn ID. This invokes the unmodified native app-server's `account/read` with `refreshToken: true` under the exclusive protected auth lifecycle, without a model prompt or a second writer. Inspect its completed turn with `pylot devbox turn <id> <turnId> --json`. A successful maintenance turn must have `kind: auth-renew` and sanitized `nativeAuthRenewal` proof; it never counts toward model/tool/test checks. Reconcile an interrupted wait using that exact ID; do not blindly rerun an unacknowledged request.

An outside trusted reader must verify the actual new access credential, unchanged account/stream binding, genuine non-stale expiry no earlier than before and durable protected state. Retain only sanitized proof/digests; never publish auth values or account identity. Record `expiryAdvanced` and `refreshTokenChanged` independently; a provider may retain the refresh credential or issue the same expiry horizon. RPC success, generation changes and file timestamps are insufficient. Then perform real native work and verify that the successor inherits the persisted state and continues the same conversation. If a ten-day credential remains naturally unexpired throughout qualification, explicitly leave natural-expiry behavior unproved: the forced grant establishes real native renewal and durability, not natural-expiry observation. Both complete short trials per harness, two successive restores in each trial, fixture PR, service/forward and cleanup remain required. Natural-expiry renewal stays explicitly unproved when it was not observed.

## Explicit deterministic hook security procedure (source-only design)

The default procedure remains `native-tool`, including its original model-executed denied-credential control. Historical manifests and refused controls remain failed and immutable. A later receipt cannot upgrade them. The separately admitted `--procedure-mode deterministic-hook` is a new procedure: it replaces only that security control with an outside, before-model diagnostic receipt. Real native initial/continuation/B/C work and the native nonzero-tool control remain mandatory. Model text, a refusal, readiness, or hook logs cannot produce a security pass. Do not repair the diagnostic, restart it, rerun its probes, or coerce a refused model into executing them.

Before any launch, freeze and review a new workspace source SHA, the two diagnostic scripts, the recipe, and a private scope JSON containing exactly `nonce` (64 lowercase hex), positive nonroot `uid`/`gid`, `sourceSha` (workspace candidate), `scriptSha` (SHA256 of `scripts/qualification-security.mjs`), and the real HTTPS `brokerOrigin`. The frozen script and hook must be the exact reviewed source files at that workspace SHA; caller-selected bytes with a matching digest do not establish code validity. Root review and the new committed source freeze are external admission gates. No box ID or proxy origin exists in this preboot scope. Keep provider runtime8076/image2/package identity separate; this source change does not rebuild, repack, or attest a new image. Reuse an existing image only after review and a new source/recipe freeze with PM admission. This document authorizes no live attempt.

The new recipe must use canonical JSON (valid YAML): recursively sorted object keys, compact `JSON.stringify` representation, then one newline. Freeze its entire bytes. Require the single pinned `fellowship-dev/pylot-devboxes` repository/ref, `maxLifetimeSeconds: 1800`, `ports: [3000]`, `hooks.setup: .selftest-no-setup`, and `hooks.start: scripts/qualification-security-hook.sh`. Its plain environment contains exactly `QUAL_SECURITY_BOX: ${DEVBOX_ID}` plus `QUAL_SECURITY_NONCE`, `QUAL_SECURITY_UID`, `QUAL_SECURITY_GID`, `QUAL_SECURITY_SOURCE_SHA`, `QUAL_SECURITY_SCRIPT_SHA`, and `QUAL_SECURITY_BROKER_ORIGIN`, whose strings match the frozen scope. Never configure `DEVBOX_PROXY_URL` in the recipe: the probe must observe the actual runtime value. Add no secrets.

Initialize a fresh evidence directory with the ordinary frozen CLI/package/stack/Dockerfile/recipe arguments and these additional arguments:

```sh
node scripts/live-release-check.mjs init --dir "$EVIDENCE" \
  --procedure-mode deterministic-hook \
  --security-scope "$PRIVATE_SCOPE" \
  --security-script scripts/qualification-security.mjs \
  --security-hook scripts/qualification-security-hook.sh \
  --candidate "$WORKSPACE_SOURCE_SHA" --cli "$CLI" \
  --package "$PACKAGE" --stack "$STACK" --dockerfile "$DOCKERFILE" \
  --recipe "$CANONICAL_RECIPE" --owner "$OWNER" --budget-usd "$APPROVED_CEILING" --lane short
```

After the controller records the exact setup/up acknowledgement for fresh A, but before **any** model or maintenance turn, the outside operator must retain mandatory native provider Get/image-binding evidence tying that acknowledged full ID to its actual image, runtime, source, recipe, harness and provider incarnation. This independent provider/image binding is an external admission gate; controller CLI status alone cannot establish image identity. Start the existing allowed port-3000 forward and pass its actual localhost origin to the outside controller:

```sh
node scripts/live-release-check.mjs security --dir "$EVIDENCE" \
  --harness claude --box "$A" --forward-url "$ACTUAL_LOCALHOST_FORWARD_URL"
```

The controller checks frozen hashes, owned original A, native direct route, unexpired provider lifetime, ready/idle runtime and zero native turns, then GETs only `/.qualification/security` through that forward with redirects disabled. The full shared validator requires the frozen nonce/principal/source/script/broker scope, exact acknowledged box ID, actual receipt proxy origin restricted to IPv4 loopback, fresh timestamp and four exact status-only route results: 401/404/404/404. The proxy origin is source-derived observation, not independently known outside. The receipt is immutable JSON from the reviewed hook process, which offers no command execution of its own (the runtime's operator `exec` route is separate and needs the operator control header). A second native status read must still show the same provider incarnation and zero turns. Receipt bytes/hash, status snapshots, provider ID, time, manifest hash and scope/script/hook hashes are retained separately before any model phase. `check` requires this proof in this mode and still requires native nonzero failure, all phases, resume and cleanup. An absent/mismatched/late proof blocks prompting.

This diagnostic checks the configured hook's real/effective OS UID/GID and runtime-injected proxy boundary. The launcher rejects capability variables at hook entry; the receipt process inherits only an explicit nonsecret subset of hook environment. It does **not** claim the native harness tool has the identical environment, prove native auth/subscription entitlement or renewal, or prove metadata credential isolation. Those remain separate mandatory native/provider checks. The hook uses the existing runtime-injected proxy URL; it reads no protected native auth or tokens.

Same-ID resume reuses the original validated live receipt process without reprobe or restart; a lost process fails. Actual inherited `devbox/<full UUID>` Git branches identify B/C and skip the receipt server even if fixture files were lost. Detached or ambiguous inherited fixture state cannot trigger repair. Outside B Git publication/fixture absence must fail before later HTTP service recreation can mask it. Cross-trial transfer is explicitly unsupported in this new procedure: a prior C intentionally inherits a branch that skips this diagnostic and cannot supply a fresh before-model A proof. Only the first complete trial per harness is in the currently bounded stage. A second full trial is not authorized; its security/native-auth handoff design and execution require a separate PM owner gate. Do not reseed auth or improvise a transfer. The default native-mode transfer behavior is unchanged. Neither the new first-trial proof nor this source design establishes full first-release acceptance.


In this new procedure A's static hook receipt server already occupies port 3000. Do not apply the old supplement's native-model HTTP-server launch to A. For outside HTTP proof on A and its same-ID resume, GET the fixed receipt route through the actual forward and compare its complete body SHA256, nonce, PID and `startedAt` to the initial captured receipt. An unchanged response proves the hook-created HTTP service persisted; it does not claim a native model launched a service. Never repair, restart or reprobe the server to obtain this evidence. The controller's `check` does not independently qualify this network continuity.

For B, retain outside evidence that the inherited receipt server is absent **before** accepting B's native work/Git checkpoint. Only after B is accepted may the original native B new-nonce HTTP service recreation occur, in that order; preserve C's unchanged Git-tree requirement. This new A service procedure is separate from the old supplement and requires root review and PM admission before any paid execution.


## Bounded operator-read reconciliation

A transient provider read is different from failed native behavior or an uncertain mutation acknowledgement. The reviewed CLI makes at most three typed transient full-ID resolution reads. Only exhaustion **before** invoking `client.persist()` emits `PYLOT_PRE_MUTATION_READ_FAILURE {"operation":"persist","stage":"resolve-devbox","code":"transient-read-exhausted"}`. Missing/permission/unknown reads, prefix-list failures, endpoint errors and persistence failures do not prove non-dispatch and do not qualify for replay. Preserve every failed capture; older free-form `lambda-microvm list failed Throttling` stderr is not this marker and cannot be upgraded. The already terminated earlier A remains a partial failed trial.

For a live ready/idle owned VM with the same native provider incarnation, source and frozen reviewed CLI, an operator may explicitly reconcile the exact original acknowledged phase turn and its captured pre-mutation checkpoint failure:

```sh
node scripts/live-release-check.mjs reconcile-turn --dir "$EVIDENCE" \
  --harness "$HARNESS" --box "$BOX" --phase "$PHASE" \
  --turn-id "$EXACT_ACKNOWLEDGED_TURN_ID" --failed-attempt "$FAILED_CAPTURE_ID"
```

The controller binds the original successful turn read to the exact phase prompt, native session/model/tool proof, box and earlier provider identity/lifetime. The captured failed command must be precisely this box's `persist --json`, nonzero with empty stdout and the new pre-dispatch marker. It appends a single `reconcile-attempt` guard **before** checkpoint dispatch, rereads the same stored turn (never prompts), then may checkpoint once, fetch/validate the outside Git branch and record a separate phase acceptance supplement referencing the failed attempt hash and frozen CLI/source. The original failed attempt is never edited or called successful. Unknown acknowledgement or another failure leaves held custody; this turn's reconciliation cannot dispatch persistence again. Ordinary `turn` cannot resubmit an already attempted prompt or use `--turn-id` to bypass a prior checkpoint attempt.

Read exhaustion alone neither fails the native model's behavior nor authorizes create/resume, auth reseeding, model replay or automatic `down`. Keep the exact resource, failed captures and next custodian/action visible while independent read-only reconciliation is available. An unproved checkpoint, behavioral failure, exhausted bounded reconciliation or unknown mutation acknowledgement remains a qualification hold; owner-approved cleanup still records the deficit and cannot create retroactive acceptance.

## Explicit split scenarios

New split qualifications use `--procedure-mode deterministic-hook` and an immutable
`--scenario native-resume-900` or `--scenario expiry-restore-300` at `init`.
The canonical JSON recipe must have exactly the matching 900 or 300 second TTL.
An omitted scenario retains the historical 1800 second procedure; never edit an
old manifest to reinterpret earlier evidence.

For these split scenarios on `lambda-microvm`, optional `init --build <recipe>@<imageVersion>`
freezes an exact retained image selection (for example, `selftest@3.0`). `setup up`
and expired successor restores use that selection; native same-instance resume
is unchanged. `latest`, prefixes, other recipe names and later selector overrides
are rejected. Omitting the selector preserves the CLI default. Before admitting
model work, independently verify the actual native image version, builds and
resource configuration against the frozen image receipt; a selector is not image
acceptance.

| Profile | Required sequence | Actual repository command |
|---|---|---|
| `native-resume-900` | A with before-model `security`, `initial`, native suspend/resume, `resume-http`, `continue`, nonzero control, cleanup | Initial: `node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs`; continuation: install, full tests, build and packaging |
| `expiry-restore-300` | A with before-model `security`, `initial`, `continue`, nonzero control, actual expiry, resume to B, unchanged B checkpoint, actual B expiry, resume to C, unchanged C checkpoint, cleanup | Each phase: `node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs` |

The compact command uses only Node built-ins and works in a fresh clone without
installing dependencies. Its exact command requires complete TAP counts with no
failures, skips, cancellations or todos; all other test commands still require
the full-suite Vitest report. Compact phases retain real native model usage,
exact paired shell tool/results, the conversation challenge,
pending tracked/untracked work, remote Git readback and archived native session.
No fake clock or early successor qualifies. The production 600 second native
resume threshold is unchanged: complete the same-ID resume within A's first
300 seconds, **before** the expensive full-suite continuation. Both the provider
incarnation and the HTTP receipt (including PID and process start time) must
survive. After native resume, recreate only the operator forward and run:

```sh
node scripts/live-release-check.mjs resume-http --dir "$EVIDENCE" \
  --harness claude --box "$A" --forward-url http://127.0.0.1:LOCAL_PORT
```

This compares the original immutable security application's response, not a
replacement process. Run it before `continue`. Native900 rejects successor
creation; expiry300 rejects native suspend and any resume before actual expiry.

Each transferred harness uses its own evidence directory and frozen scope; run
`check --dir DIR --harness claude` (or `codex`) for that split scenario. The optional
harness flag is unavailable to the historical procedure, whose check still requires
both harnesses. Missing or mismatched harness evidence fails.

Each profile is partial evidence. A complete qualification pairs both profiles
at the same frozen candidate, installed closure, package/stack/image and reviewed
configuration; complete **two pairs per harness**. An outside gate must verify
these pairings, native subscription/renewal and serial auth CAS custody, actual
cost, GitHub and successor HTTP checks, retained failures and all cleanup. Native900→expiry300→native900→expiry300 uses explicit checkpoint transfer;
the subscription conversation and latest native auth continue without reseeding.
Each next scope includes the exact `predecessor` box and accepted `checkpoint`
commit; the recipe adds matching `QUAL_SECURITY_PREDECESSOR` and
`QUAL_SECURITY_CHECKPOINT`. Invoke `setup/up --restore-from BOX --previous-dir DIR`.
The controller requires the preceding profile's complete phases, controls,
security evidence, terminal cleanup, unchanged remote checkpoint, session,
CLI/config/package/stack/Dockerfile and security scripts. Recipe comparison allows
only scenario TTL, name and the nonce/predecessor/checkpoint environment fields to
change. All other configuration must match. An explicit split profile is required;
historical deterministic runs cannot be upgraded into this route.

The start hook may create a **new** security diagnostic only on the exact frozen
predecessor branch and checkpoint, with the candidate as ancestor and matching
script hash. It consumes a per-box `/tmp` marker before starting; a lost process
cannot be repaired on the same VM. Normal expiry B/C restores still skip this
start and do not masquerade as process survival. The outside operator must capture
the new security receipt before any new model turn, verify the transferred native
auth CAS/owner and retain the same native conversation ID. A terminal VM alone is
not authority to reset credentials or abandon auth custody. Keep earlier 1800s
procedures and failures immutable, not substitutes for either profile.

### Relocating an immutable recipe directory between split scenarios

An alternating split-scenario handover may change only the effective `recipesDir`
when both directories contain the exact frozen `<recipe.name>.yaml` path and
SHA256, both recipes retain the same name, and each recipe has its profile's exact
TTL. All other effective configuration must match. Per-command configuration
comparison remains strict, including `recipesDir`; this exception applies only
between the completed predecessor and the newly initialized successor manifest.
It permits distinct immutable 900s and 300s aliases without changing a prior file.
The successor's named recipe lookup must therefore select its frozen 300s recipe
for B/C restores, rather than the predecessor's 900s recipe.

A reviewed outside-controller amendment can run against an already frozen tested
workspace candidate (for example `e93dbcc299c16631aca0eeef94373f9c61fdc3b7`).
Record the amended operator source revision, controller hash, review and tests in
the new outside freeze separately from the workspace candidate/installed CLI.
Retain the predecessor's original controller, manifest, recipe, security receipt
and hashes. Do not relabel old evidence with the operator revision or change its
candidate. This preparation amendment neither upgrades an incomplete predecessor
nor changes any model, security, lifetime, checkpoint or native-auth acceptance.

A terminal cleanup may publish a distinct checkpoint after the accepted phase.
The runtime uses a temporary index and `commit-tree -p HEAD`, so these can be
siblings with the same tree and single parent. Historical phase receipts remain
unchanged. A new split trial can freeze `--terminal-handover /absolute/proof.json`;
its manifest hashes that additive artifact. The version-1 proof binds the previous
manifest hash, harness, box, historical `phaseCheckpoint`, hashed successful
postphase `persistAttempt` and `downAttempt`, and an outside protected-state read
(`protectedState`: state body/hash, read time, exact bucket/key and object metadata
for state.json and the nonempty session.tgz). The controller verifies timestamps,
repository/session identity, both actual Git commit objects, identical tree and
single parent, checkpoint subjects, all inherited fixtures, and fresh terminated
provider identity. The new security scope binds the terminal checkpoint; the
historical phase remains separately recorded. Equal trees alone are insufficient.
The protected read is operator evidence; this controller does not acquire cloud
credentials or claim that object metadata proves archive contents. Native restore
and conversation continuity must still pass in the successor.
