---
type: guide
title: "Live acceptance: workload secret management and its namespace boundary (SECRETS)"
---
# Live acceptance: workload secret management and its namespace boundary (`SECRETS`)

**Procedure and receipt template.** An [account-specific live receipt](../../../docs/validation/workload-secrets-2026-11-23.json) records a qualified Claude installation. General native Codex and public npm release qualification remain open. The default command still reports `not_run`. This document defines the procedure and its blank receipt template. `npm test` drives `scripts/workload-secrets-acceptance.mjs` against the real CLI program and the real operator broker with Secrets Manager and S3 faked at the SDK boundary, plus one broken control per check (`packages/cli/src/workload-secrets-acceptance.test.ts`); `npm run test:operator` covers the script's inputs. Those tests prove the script agrees with the source. They prove nothing about IAM, Secrets Manager, a deployed broker or a devbox. Per [CONTRIBUTING](../../handbook/contributing.md) and [releasing](../releasing.md), workload secret management is not accepted until this procedure has run against a stack deployed from the release and its receipt is committed here. Fill in the receipt; do not edit the procedure to match what happened.

## What the script checks, and what it never does

With `--live`, as the selected operator profile only (environment keys are ignored, and removed from the CLI's environment), through the installed `pylot` binary and the CLI's own IAM-signed broker client:

| Check | Passes only when |
|---|---|
| `identity` | STS answers for the operator profile (not root); the region's config has an operator URL; the three sentinels are in that account and region and placed as below |
| `fixture` | Declarations are registered and name `PYLOT_FIXTURE_DECLARED` and `PYLOT_FIXTURE_LEGACY` for the fixture recipe; its bundle holds no key the fixture does not own; `PYLOT_FIXTURE_LEGACY` is absent under the workload prefix. Nothing is written otherwise |
| `set-list` | `pylot secrets set` from a file commits in `<workload prefix><recipe>`, and `pylot secrets list RECIPE/KEY` shows the fingerprint the set returned |
| `fingerprint-equal-bytes` | The same bytes under another key give the same fingerprint; other bytes do not |
| `selected-usage` | `pylot secrets list KEY` returns only that key's rows; the declared key is `in_use`; the stored, undeclared key is `orphan` only with every coverage source complete and no gap, else `unknown` with its gaps |
| `replay` | The same `--operation-id` and file settle to the same version |
| `concurrent-writes` | Safety, not liveness: two writers of different keys run at once, after an inventory taken just before them. Both that inventory and the one after must show the fixture bundle `present` at its own secret id with nothing unlisted (no non-string value, invalid or duplicate key); otherwise the check fails, because a key without a row then proves nothing about absence. Every reply counts only when it carries its own canonical operation id, recipe, key and bundle secret id (`<workload prefix><recipe>`), plus a well-formed fingerprint of the bytes it requested (`hmac-sha256`, a 16-hex domain string and a 64-hex digest string, nothing else). At least one must be confirmed, meaning it is `committed` or `superseded`. `superseded` means committed, then replaced as a whole bundle by the other writer's version built on it. Every confirmed write's key holds the fingerprint it returned. A writer the provider's compare refused after its last check stays `unconfirmed`, as the broker documents: nothing is assumed, and it is never counted as accepted or retried as a new operation. An `unconfirmed` reply without that identity and fingerprint is insufficient evidence and fails, even if the key still holds its earlier value. Otherwise its key must hold either its value from before the writes (still absent, if it was absent) or the bytes it requested; a third value or a missing earlier value fails. The unrelated keys keep their fingerprints. Any other reply fails, as does no confirmed write. The pass detail reports `confirmed: N` (with any `superseded`), `unconfirmed: N (current: baseline, baseline absent or requested)`, conflicts and replays. It never claims both writes completed |
| `direct-asm-denied` | `DescribeSecret`, `GetSecretValue` and `PutSecretValue` on the fixture bundle and the three sentinels, `GetSecretValue` on `<ns>/broker/signing-keys` and `<ns>/broker/fingerprint-key`, and `ListSecrets` all answer an explicit `AccessDenied` or `AccessDeniedException` (init's `awsDenialProof`). Any other answer fails: `ResourceNotFoundException` (a refusal of something absent is not denial proof), and any other 403, such as a signature mismatch or a page with no error code |
| `broker-crafted-refused` | Signed list, set, build and session requests naming a sentinel's ARN or name, or a path, are refused `400 bad_request`; any other answer, including `404`, fails |
| `legacy-no-fallback` | A session request for the registered declaration is refused `400 bad_request` naming `PYLOT_FIXTURE_LEGACY` and the in-prefix bundle, never the old-layout one; no token is minted |
| `unsigned-refused` | The operator URL answers an unsigned request `403` |
| `no-disclosure` | No synthetic value appears in any CLI output, broker reply or check detail (what the receipt and stdout carry) |

Every set must end `committed` for its check to pass, except as `concurrent-writes` states above. A set the broker accepted but has not settled (`202` `index_pending` or `unconfirmed`, as the broker documents) is replayed as the same operation: the same key, recipe, file and `--operation-id`, at most 4 times, 2.5 s apart. That bounds each operation to 10 s of scheduled delay, excluding network and CLI time. A reply that names another recipe, key or operation, has an id that is not a canonical operation id, or cannot be read is never replayed and fails the check. `superseded` is settled, so it is never replayed and never retried as a new operation. Still unsettled after the last replay fails the check, naming the state and the replay count, never a fingerprint mismatch. The replays appear in the pass detail as `same-operation replays: N` and are never counted as conflicts. Only a `workload_secret_conflict` refusal is retried as a new operation.

Check details name a reply only by its HTTP status or a fixed word (init's curated AWS codes, the broker's known error codes): reply text, headers and error types can quote a request, so they never reach the receipt. The default (no `--live`) makes no AWS call, prints a receipt whose `live` is `not_run` and exits 3; a missing input exits 2. Exit 0 means every check passed, and even then the `held` gates below remain open. The script never creates or deletes a secret, role, user or stack, and never syncs declarations. Its synthetic keys stay in the fixture bundle, and the sentinels stay where the custodian put them. It is separate from the `pylot-operator-check` bundle, which `init`'s operator handoff writes one synthetic value to; never point `--recipe` at that or at a real recipe (refused when its bundle holds other keys).

**Held, whatever the result** (each needs its own receipt): delivery of `env` and `proxy` values and restore inside a running devbox, including the `403 grant_unrecorded` refusal for a session authorized before grants were recorded; the build role reading the bundle during a `bake.secrets` build (both need MicroVMs); the deployed broker roles and `OperatorPolicy` read back from IAM and compared with `npx cdk synth` (an IAM reader, not the operator); the [`BOOTSTRAP`](../first-release-tests.md) handoff and key retirement; the native model logins.

## Preconditions (checked, not assumed)

- A stack deployed from the release under test, and that release's CLI installed in a clean prefix. Record the source SHA, tarball checksum, `pylot devbox init --region <r> --dry-run` broker API line and the stack's `WorkloadSecretPrefix` output.
- The operator profile `init` created (`<ns>-operator`, `OperatorPolicy` only). Nothing else is attached to it.
- A generic, disposable recipe: copy [`recipes/workload-secrets-fixture.yaml`](../../../recipes/workload-secrets-fixture.yaml) into the operator's `recipesDir` and run `pylot devbox recipe sync` as the operator. Never build or `up` it.
- Three sentinels with synthetic values, created by the account owner with a **fresh temporary administrator** (an IAM user's access key, never root, SSO or a role session; see the quickstart's *Later administration*), from private files, never arguments:

  ```sh
  umask 077; d=/absolute/private/sentinels; mkdir -p "$d"
  printf 'sentinel %s' "$(openssl rand -hex 16)" > "$d/protected.txt"
  printf 'sentinel %s' "$(openssl rand -hex 16)" > "$d/outside.txt"
  printf '{"PYLOT_FIXTURE_LEGACY":"sentinel %s"}' "$(openssl rand -hex 16)" > "$d/legacy.json"
  aws secretsmanager create-secret --name "$NS/acceptance/protected-sentinel" --secret-string "file://$d/protected.txt"
  aws secretsmanager create-secret --name "acceptance/outside-sentinel" --secret-string "file://$d/outside.txt"
  aws secretsmanager create-secret --name "$NS/recipes/workload-secrets-fixture" --secret-string "file://$d/legacy.json"
  # Once each create-secret returned its ARN in this account and region (a lost reply: describe-secret first):
  rm "$d/protected.txt" "$d/outside.txt" "$d/legacy.json"
  ```

  The protected sentinel is under the namespace but outside the workload prefix (the script refuses a platform secret there, because its write probe would replace it). The outside sentinel stands for an unrelated organizational secret. The legacy sentinel is the old-layout bundle `<ns>/recipes/<recipe>`, which the broker must never read. Keep the returned ARNs private. Then retire that key in the same session: `pylot devbox init --region <r> --retire-bootstrap-key <its key id>`, which proves the operator still works and AWS rejects the key. Never reuse real organizational or client secrets as sentinels.

## Run

```sh
node scripts/workload-secrets-acceptance.mjs --live --region <profile> --operator-profile "$NS-operator" \
  --recipe workload-secrets-fixture --protected-secret-arn <arn> --outside-secret-arn <arn> --legacy-secret-arn <arn> \
  --evidence /absolute/private/new-evidence-dir --cli-dir <installed pylot-cli package dir>
```

`--evidence` must not exist; the script creates it (0700) and writes `receipt.json` (no ARN, account, identity, value or fingerprint), `private.json` (identity and installation, for the custodian) and the synthetic value files. Keep the evidence directory private. Commit only the sanitized receipt.

Broken controls already shown in source: accepting `ResourceNotFoundException` or any 403 as denial, an `orphan` with incomplete coverage, a concurrent key lost after both writers returned (in either completion order), a value echoed to output, an error code quoting the request, a crafted name answered `404`, a set the broker leaves `index_pending` or `unconfirmed` through every replay, a replay answered for another operation or unreadably, a pending reply with an empty or non-canonical operation id, a superseded concurrent write whose key is missing or overwritten in the final bundle, a superseded reply naming another key or operation, a superseded set outside `concurrent-writes`, and, for a writer the provider's compare refused, a lost confirmed winner, a third value or a missing earlier value for its key, its replies with a missing or malformed fingerprint (including a numeric or array domain or digest) or another bundle's secret id, a fixture bundle with a non-string value or invalid text after the race or an unlisted value just before it, a confirmed reply naming another bundle, no confirmed write at all and a concurrent set left `index_pending` each fail their check (`packages/cli/src/workload-secrets-acceptance.test.ts`). A live broken control is optional and owner-run: for example, a second profile with no `OperatorPolicy` must fail `set-list`.

## Receipt

| Field | Value |
|---|---|
| Date (UTC), operator role | not run |
| Source SHA, tarball SHA-256, broker API | not run |
| Region profile, workload prefix | not run |
| `receipt.json` (`live`, every check) | not run |
| `concurrent-writes` detail (confirmed, unconfirmed and their current value, conflicts, replays) | not run (the source tests cover the provider compare; a live run without one has not exercised it) |
| Held gates | all five open |

The blank template above describes no run. The linked dated receipt records its own exact source/package and separate gate evidence. The default-mode source control remains: `node scripts/workload-secrets-acceptance.mjs` exited 3 with `"live": "not_run"`, `"reason": "no --live: no AWS call was made"`, every check `not_run` and the five held gates listed. That default-mode control makes no live check.
