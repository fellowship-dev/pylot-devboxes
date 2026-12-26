---
type: reference
title: "Credential requirements and support decisions"
description: Where the model login lives on each provider, whether the guest can use it, and what the operator can limit or revoke.
---
# Credential requirements and support decisions

This page is the one statement of where the model login lives, whether the guest can use it and what the operator can limit or revoke. Other pages link here. The **guest** is everything inside a devbox: the checked-out code, the coding agent and every process they start. The **model login** is the Claude setup token or the ChatGPT login that Claude Code or Codex signs in with.

## Can the guest use the model login

Yes, on every route that signs the agent in with a subscription login. The login itself is delivered into the devbox. The guest can use it, and nothing stops the guest from reading and copying it. Only the scoped grant on Cloudflare keeps the credential outside the devbox, and it uses an Anthropic API key, not a subscription.

| Route | Where the login is stored | What reaches the devbox | Guest can use it | Guest can read it |
|---|---|---|---|---|
| AWS, Claude Code | Secrets Manager, `<ns>/harness/claude` | The setup token, in the environment of the Claude Code process | Yes | Yes |
| AWS, Codex | Secrets Manager, `<ns>/harness/codex`. The refreshed copy is in the stack's bucket | The whole `auth.json`, refresh token included, as `~/.codex/auth.json` | Yes | Yes |
| Cloudflare, Claude Code, direct (the default) | Worker secret `CLAUDE_DEVBOX_OAUTH` | The same setup token, the same way | Yes | Yes |
| Cloudflare, Claude Code, [scoped grant](#the-scoped-grant-on-cloudflare) (experiment) | Worker secret `PYLOT_ANTHROPIC_API_KEY`, an API key | A bearer made for that one devbox. The key stays in the Worker | Only through the Worker, within the grant's model and limits | No |
| Cloudflare, Codex (experiment) | A custody service the operator supplies | The whole `auth.json` | Yes | Yes |
| Fly Sprites, host prompt | The operator machine's own Claude Code login | Nothing. Claude Code runs on the operator machine | No | No |
| Fly Sprites, guest turns (opt-in) | Inside the fork, where the operator signed in | It is already there | Yes | Yes |
| Local Microsandbox | No model login is qualified | It runs the same runtime as AWS, so a direct session would deliver the login the same way | Not qualified | Not qualified |

Give a devbox a subscription login only for code and tasks you would trust with that login. The sections below give the detail, then [what you can limit or revoke](#what-the-operator-can-limit-or-revoke) and [what is not implemented](#what-is-not-implemented).

## Which credentials enter the VM

This section covers AWS. The broker creates `direct` sessions only. A session request that asks for `proxy`, or names no mode, is refused with 400, and the model proxy routes under `/v1/llm/` answer 403. So no AWS route keeps the model login outside the VM. The broker never returns a stored API key, and `init` rejects an Anthropic API key.

Only a session whose operator-signed claim says `harnessAccess: "direct"` can fetch a model credential. Any other session gets 403 from `/v1/credentials/harness`, whatever harness or body it sends. A session can fetch the login of its own harness only.

- **Claude Code.** The root runtime fetches `claudeOauthToken` when the devbox boots, keeps it in memory and passes it to Claude Code as `CLAUDE_CODE_OAUTH_TOKEN`. Pylot writes it to no file. Hooks, services and `pylot devbox exec` start without it. Hooks and `pylot devbox exec` run as the agent's user, and service start commands run as root, so that is not a boundary.
- **Codex.** The first devbox of a login receives the stored `auth.json` unchanged, refresh token included. The runtime writes it to `~/.codex/auth.json`, owned by the agent's user, and Codex refreshes it there. After each turn the runtime saves the current file to `sessions/<devbox id>/auth.json` in the stack's bucket. A successor started with `--restore-from` gets that saved file. Once a devbox has taken the login, an unrelated new devbox is refused with 409, so one login serves one chain of devboxes. The broker does not refresh this login and does not write it back to Secrets Manager.

In a devbox whose runtime is 2.19.0 or newer, Pylot removes session tokens, recipe secrets and the model login (for Codex, each token inside `auth.json`, also after a refresh) from its boot and rerun failure records by exact value for values of at least six characters. It filters hook and readiness commands before quoting or shortening them, and failed command output before taking the tail. Older runtimes can expose a model login or leave fragments of session tokens and recipe secrets where commands or output were cut. That includes 2.8.0, which a Cloudflare Worker without `PYLOT_RUNTIME_SHA256` installs. Trace and debug capture filter token-shaped strings on a best-effort basis. Turn output and the conversation archive are kept as written, so a login the guest prints can appear there.

The agent cannot read the `full` session token, which stays in the root runtime's memory, or GitHub tokens and recipe `proxy` secrets, which stay in the root credential proxy. The legacy `github: helper` mode is the exception for GitHub. Recipe `env` secrets reach the agent by design. Full table: [ADR 0003](../decisions/0003-broker-trust-model.md#what-enters-the-vm).

## Cloudflare

A Claude recipe is direct unless it has an `inference` field. In direct mode the Worker returns the setup token to that devbox's runtime session, and the runtime handles it as on AWS. The Worker answers only while the box is running and inside its lease. Every direct Claude recipe on a Worker uses the same token. Setup is in the [Cloudflare handbook](../handbook/cloudflare.md#recipes-and-credentials).

### The scoped grant on Cloudflare

An `inference` field switches a Claude recipe to an Anthropic API key that the Worker holds. The guest gets a random bearer made for that devbox. The Worker accepts it on the Messages and token-count routes of that box only, and only for the model the recipe names. It stops accepting it when the request limit or the requested-output limit is used up, when the lease ends, when the box stops or when the operator revokes the grant. It refuses provider-side tools, MCP servers and file references. A box with a grant does not receive the subscription token.

The limits count requests and requested output tokens. They are not an input-token or dollar limit. This route is an experiment: see [scoped Claude inference](../handbook/cloudflare.md#scoped-claude-inference-source-experiment) and [inference reservations](cloudflare-inference.md).

### Codex on Cloudflare

Codex is an experiment that needs a custody service the operator supplies. This repository ships the Worker's client for it and no service. The Worker passes on the whole `auth.json` the service returns. Handing it out only once is the service's job. The runtime uploads the refreshed file to a URL the service signs. See [Codex custody](../handbook/cloudflare-codex.md#experimental-codex-profile).

## Fly Sprites and Microsandbox

- **Sprites host prompt.** Claude Code runs on the operator machine with its built-in tools off. Its one tool runs probe commands that the operator fixed in the profile, and their output goes to the model. The guest never holds a login.
- **Sprites guest turns.** The operator signs in inside the fork, in a directory owned by the guest user. Pylot does not store or deliver that login. See [guest turns](../handbook/sprites-guest.md).
- **Microsandbox.** No model login is qualified there.

## What the operator can limit or revoke

Pylot cannot take back a login the guest has already copied, and it has no command that revokes a login at Anthropic or OpenAI. Do that with the provider, then store a new login.

| Route | Limit | Stop or replace |
|---|---|---|
| AWS | Store only the logins devboxes should use. A harness with no stored login fails at boot. A session token expires with the devbox lifetime, at most 8 hours, and the broker refuses it afterwards | `pylot devbox down <id>` ends the VM. `pylot devbox init --claude --overwrite` or `--codex --overwrite`, run by a temporary administrator, replaces the stored login for later devboxes. Neither invalidates a copy. Replacing the keys in `<ns>/broker/signing-keys` invalidates every outstanding session token. No command does that |
| Cloudflare, direct | Set `leaseSeconds` per recipe, 120 to 3,600 seconds. Use a separate Worker for a separate trust boundary, because one Worker has one Claude token. On the same account, [change `name` in `wrangler.json`](../handbook/cloudflare.md#first-devbox-on-cloudflare) for the second Worker | `pylot devbox --provider cloudflare down <id>` stops the box and drops its session. `wrangler secret delete CLAUDE_DEVBOX_OAUTH` stops new direct Claude boxes, and `wrangler secret put` replaces the token. A running box keeps what it was given |
| Cloudflare, scoped grant | The model, `maxRequests` and `maxOutputTokens` in the recipe, and the lease | `pylot devbox --provider cloudflare revoke-inference <id>` blocks new calls without stopping the box. `inference-receipt <full id>` reads the grant state and what is reserved |
| Sprites, guest turns | None in Pylot | Remove the fork, and sign the login out with the provider |

## What is not implemented

- **A proxy that keeps a subscription login outside the devbox.** The AWS broker has the routes and answers 403 on them. The Codex harness accepts direct access only.
- **An egress gateway or network allowlist.** [ADR 0005](../decisions/0005-egress-gateway.md) describes one and it is not built. A guest can send what it can read to any host it can reach.
- **A subscription login scoped to one devbox, one repository or a spending limit.** The scoped grant does this for an API key, on Cloudflare only.
- **Revoking a login at the model provider.**
- **An API key as the model login on AWS.**

## Suspend, teardown and images

- **AWS suspend** keeps the VM's memory and disk, so a suspended devbox keeps the login it has. Termination discards both.
- **AWS archives.** The session archive holds the harness's conversation directories only. Pylot writes the Claude token to no archive. The Codex `auth.json` is kept apart from it, as described above. The saved Codex `auth.json`, refresh token included, stays in the bucket after the devbox is terminated, until the `sessions/` rule expires it (30 days by default). `down` and `init --codex --overwrite` do not delete it.
- **AWS image builds** run without a broker session, so a build fetches no model login. A Codex devbox refuses to start on an image that already contains `~/.codex/auth.json`.
- **Cloudflare** has no suspend. Stopping a box destroys its container and drops its session. Snapshots are limited to `fixture` recipes, which get a synthetic credential and cannot run a model turn.

## Supported logins

Pylot supports **a Claude subscription and a ChatGPT login only**, through user-owned native Claude Code and Codex authentication. On AWS, API-key and proxy-model routes are refused; the only proxy route is the [scoped grant on Cloudflare](#the-scoped-grant-on-cloudflare). Deferred OpenCode source is excluded from the launch selection and runtime bundle. No API key is a launch prerequisite or an allowed test fallback. This is the support contract, not evidence that provisioning, renewal or live acceptance already pass.

| Harness | Credential | Required evidence |
|---|---|---|
| Claude Code | Owner's Claude subscription via supported native setup-token/sign-in | Actual model/tool work, continued session, native suspension, two restores and documented renewal/revocation handling |
| Codex | Owner's ChatGPT login via supported native managed auth | Actual model/tool work, native refresh with durable writeback, continued session, suspension and two restores |

AWS MicroVMs do not provide an interactive shell. The runtime preserves genuine native auth and protects refreshed state separately from sessions; a genuine native renewal grant, durable writeback and successor acceptance remain mandatory. Natural expiry is recorded separately and is not inferred from a forced grant.

API keys for both native harnesses are follow-up issue 6. OpenCode is later issue 5, dependent on issue 9. Each new supported combination adds real tests and credential requirements.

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

For Codex, `pylot devbox init --region <region> --codex` does this with the installed CLI. The repository helper below needs a source checkout; the CLI does not ship it. It starts native device login in a fresh private home with file-backed ChatGPT auth. It neither reads desktop auth nor calls the OAuth refresh endpoint itself:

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
