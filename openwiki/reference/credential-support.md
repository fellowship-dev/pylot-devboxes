---
type: reference
title: "Credential requirements and support decisions"
---
# Credential requirements and support decisions

For AWS setup, use the [AWS quickstart](../handbook/aws-quickstart.md)
and the [provider matrix](providers.md). The Cloudflare preview accepts a
Worker secret containing one Claude setup token for all recipes selecting
the `claude` profile. Runtime recipes can also name `RECIPE_` Worker secrets
for environment variables, and check out a private repository with tokens the
Worker mints from a GitHub App. See [Cloudflare recipe credentials](../handbook/cloudflare.md#recipes-and-credentials).

The first tagged release targets **Claude subscription + ChatGPT login only**, through user-owned native Claude Code and Codex authentication. This is the launch contract, not evidence that provisioning, renewal or live acceptance already pass. API-key/proxy-model routes reject in the first-release profile; deferred OpenCode source is excluded from its launch selection and runtime bundle. No API key is a launch prerequisite or an allowed test fallback.

| Harness | First-release credential | Required evidence |
|---|---|---|
| Claude Code | Owner's Claude subscription via supported native setup-token/sign-in | Actual model/tool work, continued session, native suspension, two restores and documented renewal/revocation handling |
| Codex | Owner's ChatGPT login via supported native managed auth | Actual model/tool work, native refresh with durable writeback, continued session, suspension and two restores |

Native direct mode is the first-release default. AWS MicroVMs do not provide an interactive shell. The candidate preserves genuine native auth and protects refreshed state separately from sessions; a genuine native renewal grant, durable writeback and successor acceptance remain mandatory. Natural expiry is recorded separately and is not inferred from a forced grant. Broker-held subscription proxy compatibility is outside the first-release profile.

API keys for both native harnesses are follow-up issue 6. OpenCode is later issue 5, dependent on issue 9. Each new supported combination adds real tests and credential requirements.

## Which credentials enter the VM

Only a session whose operator-signed claim says `harnessAccess: "direct"` can fetch a model credential from the broker. A `proxy` session, or a token without the claim, gets 403 from `/v1/credentials/harness` for any harness or body. The first release mints direct sessions only, so these model credentials are intentionally inside the VM and readable by a prompt-injected agent:

- **Claude:** the owner's `claudeOauthToken`.
- **Codex:** the native `auth.json` (first holder of a stream). Successors restore it from protected persistence.

Broker-held API keys are never returned. GitHub tokens and recipe `proxy` secrets stay in the root runtime. Recipe `env` secrets reach the agent by design. Logs, telemetry and receipts never carry credential values. Full table: [ADR 0003](../decisions/0003-broker-trust-model.md#what-enters-the-vm).

## Subscription constraints

Anthropic permits a user signing into unmodified hosted Claude Code with their own subscription, subject to hosting conditions. Developer collection/intermediation of subscription tokens is restricted. Native direct use and broker custody therefore need separate decisions. [Anthropic rules](https://code.claude.com/docs/en/legal-and-compliance). Its [authentication guide](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token) documents a one-year setup token for scripts/CI after initial approval; that capability does not waive the intermediary rules.

OpenCode's [provider documentation](https://opencode.ai/docs/providers/) warns against Claude subscription plugins. OpenAI's [integration directory](https://learn.chatgpt.com/docs/sign-in-with-chatgpt) separately lists OpenCode; its ChatGPT integration is not prohibited merely because it is a third-party harness.

For native Codex account automation, the official [CI guide](https://learn.chatgpt.com/docs/auth/ci-cd-auth) requires trusted private automation, native refresh and one machine or serialized credential stream; it excludes public/open-source repositories. Do not assume a private controller running tests of a public repo bypasses that restriction. A retained subscription route needs an applicable supported qualification path or provider clarification. The [gateway guide](https://learn.chatgpt.com/docs/enterprise/sign-in-with-chatgpt-through-a-gateway) forwards the user's auth headers; it does not establish permission for arbitrary broker-owned token refresh/injection.

## Publication inventory

For every retained route publish its required credential type, supported access modes, permitted provisioning/renewal method, owner role, provider/model/CLI pins, scenario IDs and sanitized qualification receipt. Keep actual identities, secret locations/values, account IDs, auth files and raw evidence protected. Record availability and expiry privately; a documented requirement is not proof of credential readiness.

Also require a scoped AWS operator identity outside the devbox, fixture GitHub App or fine-grained-token access, budget and cleanup custody. The first-release compute qualification target is AWS. Initial subscription consent and later reauthentication may require owner action. No interactive personal login is a shared CI credential. Missing requirements block release rather than remove a supported cell.

### AWS setup and operator credentials

Setup follows one lifecycle ([quickstart](../handbook/aws-quickstart.md#3-set-up-a-region-pylot-devbox-init)): a temporary administrator runs `pylot devbox init`, init creates the operator and checks it with the operator's own key, then deactivates the administrator's key and proves AWS rejects it. No recipe, devbox or workload secret holds administrator credentials.

| Credential | Type | Provisioning and renewal | Owner role | Where it lives | Coverage |
|---|---|---|---|---|---|
| Bootstrap administrator | Long-term access key of an IAM user with `AdministratorAccess`. Root keys, SSO and assumed-role sessions are refused before any change | The account owner creates one key per administration task (setup, stack upgrade, stored logins, a new region) in the IAM console; `init --retire-bootstrap-key <id>` deactivates exactly that key once every step passed | AWS account owner | The owner's own AWS profile, for those commands only. Init never stores or prints its secret; AWS errors at these steps show only a known AWS error code and the HTTP status, never reply or credential-provider text | Synthetic-account source tests: identity refusals, exact-key deactivation, fresh-request rejection, uncertain-deactivation reconcile, refusal while any step fails |
| Operator | Long-term access key of the IAM user `<ns>-operator`, which holds only each region's `OperatorPolicy` (no Secrets Manager or IAM actions) | Created once by `init --operator` and reused by later runs and regions. To rotate: delete the key and the profile section, then rerun with a temporary administrator | The operator host's owner | The AWS profile `<ns>-operator` in the shared credentials file (`AWS_SHARED_CREDENTIALS_FILE` honored), mode 0600. Its purpose is running `pylot` on that host | Synthetic-account source tests: one user and key across reruns, no profile replacement, a lost key reported and never duplicated, checks signed with its exact key regardless of the environment |
| Workload values | Recipe secret values | `pylot secrets set KEY --recipe R --file PATH` as the operator, from a temporary owner-only file (`umask 077`) that the operator removes once the set is committed | Operator | Secrets Manager under the stack's workload prefix (`<ns>/workloads/recipes/<recipe>` by default); the operator never reads them directly, and the bucket holds only metadata (catalog, declarations, grants, fingerprints, never values) | Workload secret tests (broker and CLI) and the source run of the [workload secret procedure](../maintainers/validation/workload-secrets-acceptance.md); its live run is not recorded yet |
| Fingerprint key | Random HMAC-SHA-256 key, `<ns>/broker/fingerprint-key` | Generated by the stack and retained like the signing keys. Replacing it starts a new comparison domain: earlier fingerprints become incomparable, never equal or different | Stack (no person handles it) | Secrets Manager; readable by the operator broker only, outside the workload prefix, so no session, build or `pylot secrets` call can deliver or list it | Broker fingerprint tests; the synthesized-policy test; `direct-asm-denied` in the live procedure (not run) |
| Acceptance sentinels | Synthetic values in three secrets: in the namespace outside the workload prefix, outside the namespace, and the old-layout `<ns>/recipes/<recipe>` | Created from private files by a fresh temporary administrator, whose key is then retired; never real organizational or client secrets | AWS account owner | Secrets Manager; ARNs kept in the private evidence | The [live procedure](../maintainers/validation/workload-secrets-acceptance.md) (not run) |

The model logins and GitHub access are platform credentials: only a temporary administrator stores them, through `init`, and the operator cannot configure them through the workload API. The handoff writes one synthetic random value to the `pylot-operator-check` bundle to prove the operator's set and list; it is not a credential. No live AWS acceptance of this lifecycle is recorded yet: the source tests use a synthetic account that checks request signatures, not AWS.

Recipe secrets live only under the workload prefix. The broker reads no other location, with no fallback to the older `<ns>/recipes/<recipe>` layout. Moving existing values is an owner-qualified step before deploying this release ([existing installations](../guides/existing-installation.md#recipe-secrets-move-to-a-new-prefix)); no completed migration is recorded. A devbox whose session was authorized before the broker recorded grants gets no workload secret (`403 grant_unrecorded`); recreate it with `pylot devbox up`.

### Telemetry and export acceptance (issue #39)

The [telemetry acceptance procedure](../maintainers/validation/telemetry-capture-acceptance.md) needs, besides the two model routes above, two scoped AWS operator identities outside the devbox: one with the stack's `OperatorPolicy` only and one that also has the optional `OperatorContextPolicy` (read access to private task context). Owner role: the AWS account owner provisions both (deploy identity for the redeploy; operator identities for the run); neither is an administrator and neither enters a devbox. Test content is generic fixtures only. Maintainer analytics has no credential because it has no recipient; designating one is an owner decision recorded in that document.

## Protected owner provisioning

Claude's secret is `{"claudeOauthToken":"<owner-approved native setup token>"}`. Generate it through the native `claude setup-token` flow and prepare an owner-only JSON file outside the checkout without logging or secret-valued arguments. Provision the file to the existing approved secret location using AWS file input. Renewal/revocation requires the owner; do not rotate a shared dogfood token during qualification.

For Codex, the repository helper starts native device login in a fresh private home with file-backed ChatGPT auth. It neither reads desktop auth nor calls the OAuth refresh endpoint itself:

```sh
umask 077
mkdir -p /absolute/private/native-handoff
node scripts/provision-native-auth.mjs --out /absolute/private/native-handoff/codex-secret.json
# After owner consent and confirmed login exit, with an approved temporary administrator:
aws secretsmanager create-secret --name "$NS/harness/codex" --secret-string file:///absolute/private/native-handoff/codex-secret.json
```

`create-secret` intentionally refuses an existing secret. Updating an existing shared login is a separate owner decision. The handoff shape is `codexAuthJson` (the unchanged genuine native file) plus `codexAuthStreamId` (a fresh opaque UUID tied to that independent login). Never mint a new stream ID to reuse an old login or bypass its writer lock. Do not run the retired native home after handoff; retain/dispose of its protected files under owner custody.

The broker records a non-expiring writer under the existing private locks prefix. A fresh box cannot consume an already owned seed. A successor requires a provider-confirmed terminated predecessor and an IAM-authenticated signed transfer claim. Unknown or suspended ownership holds transfer. Codex refreshes its own login; the runtime awaits process exit, validates the stream/account binding and persists current auth before terminal turn publication. A failed upload blocks recoverability. Storage authorization failures never permit missing-state reseeding.

Auth state remains private and separate from conversation archives. A process/VM crash after native rotation but before an observed durable write may still require owner reauthentication. Deterministic persistence tests establish the supported turn/checkpoint boundary, not arbitrary-crash recovery or actual lifetime acceptance. See [live qualification](../maintainers/first-release-tests.md).

## Operator-triggered native renewal

On a ready, idle **direct Codex** devbox, `pylot devbox auth-renew <id> --wait` requests an exclusive maintenance operation through the existing authenticated runtime endpoint. It sends no native auth material. Fresh devboxes receive an independent operator control capability held only in the root runtime payload and private operator metadata. Only authenticated runtime endpoint requests carry it; app-port forwarding, public status/tags, recipe environment and agent environment never receive it. Existing boxes without the capability cannot use renewal unless the separately configured local runtime bearer authorization succeeds. The runtime runs one unmodified native Codex app-server child, requests `account/read` with `refreshToken: true`, waits for the child to exit and persists the protected native state through the normal single-owner lifecycle before publishing terminal success. Queued/running work or a checkpoint reservation rejects admission. This is not a model turn and supplies no model/tool/test acceptance.

Retain the returned maintenance turn ID. If waiting is interrupted, inspect `pylot devbox turn <id> <turnId> --json` or continue `pylot devbox wait <id> <turnId>` before considering another request; an unknown acknowledgement requires reconciliation rather than an automatic retry. Sanitized proof requires an actually changed access credential, the same bound account/stream and a genuine, non-stale expiry at least as late as before. `expiryAdvanced` and `refreshTokenChanged` are observations: equal provider expiry horizons and retained refresh credentials may accompany a genuine grant. Do not claim rotation unless it was observed. RPC success, a newer generation or changed file metadata alone does not establish renewal.

Qualification additionally requires successful later native model/tool work and successor inheritance of the protected renewed state. A forced grant does not prove behavior at natural access-token expiry; report that observation as unproved when the provider expiry lies beyond the trial. Actual configured short expiry, two restores, conversation/WIP continuity, fixture PR and service checks remain required in each of two short trials per harness.
