---
type: reference
title: "@pylot-devboxes/broker"
---
# @pylot-devboxes/broker

The only always-on component of pylot-devboxes. A devbox's runtime holds a short-lived **session token** (and hands its harness a weaker, LLM-only one); the broker turns it into scoped access: GitHub tokens, recipe secrets, presigned persistence URLs, and an deferred **LLM proxy**; the first-release native harness intentionally holds its model credential. Design: [ADR 0003](../../decisions/0003-broker-trust-model.md).

> Status: dry build. Unit-tested; **not yet executed against a live account**.

## Routes

Types live in [`@pylot-devboxes/core`](../../../packages/core/src/broker-api.ts) (`BROKER_ROUTES`).

| Function | Route | Auth | Body → response |
|---|---|---|---|
| operator | `POST /v1/sessions` | SigV4 (IAM) | `CreateSessionRequest` → `201 CreateSessionResponse` |
| operator | `GET /v1/version` | SigV4 (IAM) | → `BrokerVersionResponse` (`apiVersion`, `features`, `minClientApi`) |
| operator | `POST /v1/workload-secrets/list` | SigV4 (IAM) | `WorkloadSecretListRequest` (`{recipe?, key?}`) → `WorkloadSecretListResponse`: metadata and fingerprints only. Feature `workload-secret-management`. |
| operator | `POST /v1/workload-secrets/set` | SigV4 (IAM) | `WorkloadSecretSetRequest` (`{recipe, key, operationId, value}`) → `200`/`202 WorkloadSecretSetResponse`, never the value |
| operator | `POST /v1/workload-secrets/declarations` | SigV4 (IAM) | `{}` → `WorkloadDeclarationsResponse`: the registered recipe declaration snapshot. Feature `workload-secret-declarations`. |
| operator | `POST /v1/workload-secrets/declarations/sync` | SigV4 (IAM) | `WorkloadDeclarationsSyncRequest` (`{expectedRevision, recipes}`) → `WorkloadDeclarationsSyncResponse` (added and removed references); `409 declarations_conflict` at any other revision |
| operator | `POST /v1/workload-secrets/builds` | SigV4 (IAM) | `WorkloadBuildRequest` (`{recipe, declaration, artifactId, targetRegion?}`) → `WorkloadBuildResponse`; `409 declaration_stale`, `409 workload_bundle_missing` |
| devbox | `POST /v1/credentials/git` | session (`full`) | `{repo}` → `GitCredentialResponse` |
| devbox | `POST /v1/credentials/env` | session (`full`) | `{names?}` → `{env}` (claimed names only) |
| devbox | `POST /v1/credentials/harness` | session (`full`) with signed `harnessAccess: "direct"` | → `HarnessCredentialResponse`; 403 for a `proxy` session (or one without the claim), whatever the body |
| devbox | `POST /v1/persist` | session (`full`) | `PersistUrlRequest` → `PersistUrlResponse` |
| devbox | `POST /v1/github/pulls` | session (`full`) | `PullRequestRequest` → `{number, url, existing?}` |
| devbox | `POST /v1/telemetry/turn` | session (`full`) | `TurnRecord` → `{stored, key?}` (own devbox only) |
| devbox | `POST /v1/telemetry/context` | session (`full`) | private context bundle (`pylot.context.v1`) → `{stored, key?}` (own devbox only); stored create-only under `context/<day>/<devboxId>/<turnId>.json`, never handed to a telemetry sink. Feature `telemetry-context`; an older broker answers 404 and the runtime reports `broker_unsupported`. |
| devbox | `POST /v1/telemetry/debug` | session (`full`) whose signed capture grant names debug tools and an end time | targeted debug excerpts (tool input and output) → `{stored, key?}` (own devbox only); stored create-only under `debug/`, never handed to a telemetry sink. `403` without the grant, past its end time, or for a tool the grant does not name. |
| devbox | `* /v1/llm/{anthropic,openai,chatgpt}/…` | session (`full` or `llm`) | proxied upstream, streamed |

Session auth is `Authorization: Bearer <token>`; LLM routes also accept `x-api-key: <token>`, because some clients only send that. `POST /v1/sessions` returns two tokens with the same claims and expiry: `sessionToken` (scope `full`, kept in the runtime's memory) and `llmToken` (scope `llm`, the only token the harness and so the agent gets). An `llm` token is `403` on every JSON route; a token without a valid `scope` does not verify (`401`).

## Version skew

The CLI reads `GET /v1/version` in `init` and before `up`. A broker that is older and lacks an API level or feature the CLI needs stops `up` with "redeploy the stack (`cdk deploy`)"; compatible skew is silent. A broker from before this route answers `404`, which the CLI treats as a soft warning, never a refusal. Session requests carry the CLI's `clientApi` and `clientVersion` (older brokers ignore them), so a skew-caused rejection comes back as `400 client_incompatible` with which side to upgrade. Bump `BROKER_API_VERSION` and add a feature name in core when the CLI starts needing something new; the broker serves core's `BROKER_ROUTES` and `BROKER_FEATURES` directly.

## Trust model

- **Two functions.** `operator` (Function URL `AWS_IAM`, buffered) mints sessions, reports its version and serves the workload-secret routes, and also requires the IAM authorizer context. `devbox` (Function URL `NONE`, `RESPONSE_STREAM`) serves everything else. The public URL cannot mint sessions, and each role reads only what its mode needs.
- **Session tokens.** HS256 JWTs (`node:crypto`), algorithm pinned, 30 s skew. Claims: `sub` (devbox id), `recipe`, `repos`, `harness`, `secrets`, `restore` (own id plus `restoreFrom`), `scope` (`full`|`llm`), `iat`, `exp`. The header's `kid` is a fingerprint of the signing key, so tokens keep verifying when `current` moves to `previous`.
- **Claims are enforced per route.** Git covers only claimed repos; env only claimed names; harness and LLM routes only the claimed harness (a Codex session gets 403 on `/v1/llm/anthropic`); persistence `put` only for `sub`, `get` for any id in `restore`.
- **Secret names at session creation** must exist in the recipe's bundle. Repos are trusted operator input.
- **Access mode is signed.** `harnessAccess` comes from the operator's `POST /v1/sessions` request and is signed into both tokens. A token without it is `proxy`. The first-release broker mints `direct` only. See [ADR 0003, amendment 2026-10-17](../../decisions/0003-broker-trust-model.md#amendment-2026-10-17-signed-access-mode) for which credentials may enter the VM.
- **No secret in logs.** Logging goes through a redactor that drops sensitive keys and credential-shaped values. Request/response bodies and headers are never logged.
- **Revocation** is key rotation: dropping `previous` invalidates every session it signed.

## Git

`{repo}` must be in the claims. The only caller is the runtime's in-VM credential proxy, which injects the token into git's requests so the agent never holds it ([runtime README](runtime.md#credential-proxy)).

- **GitHub App** (preferred, `<ns>/github-app`): one installation token for that repo's **owner**, restricted to all claimed repos of that owner (`contents:write`, `pull_requests:write`, `metadata:read`), returned with those repos.
- **Fine-grained token** (`<ns>/github-token`, `{"token": "github_pat_…", "repos"?: ["owner/name", …]}`): used when the App secret is missing or still the deploy placeholder. Claims are still enforced, and the optional `repos` allowlist on top (403 outside it). The response carries the PAT with a nominal `expiresAt` of now + 1 h, so the proxy re-asks hourly. Give the PAT only `Contents: read and write`, `Pull requests: read and write` and `Metadata: read` on the repos devboxes need. It never reaches the VM's agent: only the proxy (root, in memory) sees it, and only on the wire to github.com.

Tokens are cached per (session, owner) in the warm Lambda until 5 minutes before expiry. When both secrets are configured the App wins.

## Pull requests

`/v1/github/pulls {repo, head, base?, title, body?, draft?}` follows the Open-Inspect pattern: the broker, not the agent, talks to GitHub. `repo` must be in the claims and `head` a plain branch name (no `refs/`, no `..`, no leading `-`). The broker reuses the per-owner token (App or PAT), defaults `base` to the repo's default branch (`GET /repos/{o}/{r}`) and calls `POST /repos/{o}/{r}/pulls`. If GitHub answers 422 and an open PR for `owner:head` exists, that PR is returned with `existing: true`. Errors: `404 github_not_found`, `422 github_rejected` (branch not pushed, nothing to compare), `502 github_auth_failed` (the App or token lacks `pull_requests: write`). The token is never in the response or logs.

## Persistence

`/v1/persist` returns a 15-minute presigned S3 URL (`PutObject` or `GetObject`) for `sessions/<devboxId>/session.tgz` or `state.json`. VMs have no S3 permissions; the URL is their only path to the bucket.

## LLM proxy

The first-release profile accepts native direct subscription sessions only. The deferred proxy implementation below is not selectable or a support claim; native sessions cannot use it to refresh their dedicated login.

| Route | Harness | Upstream | Injected |
|---|---|---|---|
| `/v1/llm/anthropic/*` | claude | `https://api.anthropic.com/*` | API key → `x-api-key`; else OAuth setup token → `authorization: Bearer`, plus `oauth-2025-04-20` appended to the client's `anthropic-beta` (comma-joined, deduped) |
| `/v1/llm/openai/*` | codex | `https://api.openai.com/v1/*` | `authorization: Bearer <openaiApiKey>` |
| `/v1/llm/chatgpt/*` **EXPERIMENTAL** | codex | `https://chatgpt.com/backend-api/codex/*` | `authorization: Bearer <access_token>`, `chatgpt-account-id` from the broker-held Codex login |

- **Scrubbed from requests:** `authorization`, `x-api-key`, `host`, `content-length`, `connection`, `transfer-encoding`, `expect`, `accept-encoding`, `cookie`, `x-amz-*`, `x-amzn-*`, `x-forwarded-*` and other hop-by-hop headers. The broker asks upstream for `accept-encoding: identity`.
- **Responses** pass through as is: status, headers (minus hop-by-hop, `content-length`, `content-encoding`, `set-cookie`) and body bytes, chunk by chunk.
- **Out of scope:** retries, failover and model rewriting. Upstream errors (429, 529, …) reach the CLI unchanged; its own retry logic applies.
- One log line per request: devbox id, route, status, duration.
- Path traversal out of the provider base (`..`, `%2e`, `%2f`) is a 404.

The `chatgpt` route uses ChatGPT's private Codex backend, which has no public contract and may change without notice.

## Telemetry

The broker is the meter ([ADR 0008](../../decisions/0008-telemetry.md), sink contract in [packages/telemetry](../../../packages/telemetry)).

- **Usage.** On generation routes (`/v1/messages`, `/responses`, `/chat/completions`), the proxy writes each upstream chunk to the VM first and then gives it to a bounded parser ([`usage.ts`](../../../packages/broker/src/usage.ts)). It reads Anthropic `message_start`/`message_delta` usage, OpenAI Responses `response.completed` usage (also on the ChatGPT route) and Chat Completions usage, from streams and from JSON bodies. Parse errors and oversize lines are ignored. After the response has ended, one `UsageRecord` goes to the sinks with model, tokens (input uncached, cache read/write, output), status and duration. `costUsd` is set only when `TELEMETRY_PRICES` has the model.
- **Turn correlation.** If a request carries `x-devbox-turn-id: <id>`, the record gets `turnId`. The header is never forwarded upstream.
- **Turns.** `POST /v1/telemetry/turn` takes the runtime's `TurnRecord`. `devboxId` must equal the session's devbox (`403` otherwise); `recipe` and `harness` are taken from the claims, not the body. The record is content-free: a prompt, error text or session id sent by an older runtime is dropped, only a known `errorClass`, `abortReason` and `abortPhase` and a plain model id are kept. The record is written to `usage/<YYYY-MM-DD>/<devboxId>/<turnId>.json` (UTC day by broker clock) with `If-None-Match: *`. A replay returns `{stored: false}`, never overwrites and is not re-sent to sinks. Then it is fanned out.
- **Sinks.** `TELEMETRY_SINKS` (comma list, default `log`; `none` disables) picks packages from the registry in [`telemetry.ts`](../../../packages/broker/src/telemetry.ts). Each sink loads lazily and gets `TELEMETRY_<SINK>_*` as config and `<ns>/telemetry/<sink>` as its secret. Every call is isolated with a 2 s timeout. Failures are logged as `telemetry.sink_failed` and never fail a request.

## Codex native login custody

The first-release broker hands a genuine owner-approved login to one native writer. It never refreshes that native login or strips its refresh token. The secret includes `codexAuthJson` and `codexAuthStreamId`; see [protected provisioning](../credential-support.md#protected-owner-provisioning).

A conditional persistent object under `locks/native-codex/` binds the dedicated stream to one devbox; it has no stale-time takeover. The IAM-authenticated operator can sign a transfer only after provider confirmation that the predecessor is terminated. Concurrent owners and unknown predecessors reject. Auth snapshots live separately from session archives and fail closed on invalid account/stream/generation or storage errors.

The older central refresher and proxy modules are deferred source, not a first-release credential path. The 60-second refresh-call mutex is not used as a native writer lifetime lock.

## Workload secret management

The operator URL manages the recipe bundles (`<workload prefix><recipe>`, one JSON object per recipe) without returning values. Bodies are bounded, decoded as exact UTF-8 and checked against the core schemas before anything is read; a request names a recipe and a key, never a prefix, ARN, account or region.

- **List** is read-only. No selector lists every bundle the broker knows (catalog, declarations, assignments, artifacts); `key` alone lists that key in each of them; `recipe` lists that bundle, known or not. There is no `ListSecrets`: an out-of-band bundle is listed only when named. Rows carry the current version, a fingerprint, per-key dates, `index` (`current`, `stale`, `unindexed`), `stored` and `declared`; a declared or referenced key the bundle lacks is a `missing` row. Only workload secret keys (environment variable names, at most 128 characters) with text values are stored rows; anything else in a bundle is never echoed, since key text can carry a value: the bundle reports `unlisted` counts of invalid keys, non-text values and duplicated keys (listed with the last value, as delivered). The response also carries the assignment, artifact and delivery records of the listed recipes, each source's coverage (`incomplete` when a record cannot be read, never empty), and the declaration snapshot's revision and provenance. The broker gives no usage verdict: it cannot see devboxes or images, so the CLI computes it with the provider's inventory.
- **Declarations.** `pylot devbox recipe sync` publishes the whole recipes directory (secret names, visibility and whether a bake copies them; never values) as `workload-secrets/declarations.json`, replacing it only at the revision it read. Dropping a reference deletes no secret, and the recipe's bundle stays in the catalog. Sessions (`/v1/sessions`) and builds (`/v1/workload-secrets/builds`) are granted only for a recipe whose declaration matches: `409 declaration_stale` names the sync.
- **Assignments, artifacts, deliveries.** Before it signs a session's tokens the broker records its grant under the session's identity (`workload-secrets/assignments/<devbox>/<iat>.json`: recipe, original names, expiry, the version the names were checked against); a session it cannot record is refused. The devbox broker delivers workload names only to a token whose grant is on record and matches its claims, checked before any workload read: a token signed before grants were recorded gets `403 grant_unrecorded` (recreate the devbox). A build whose image will hold secrets is recorded under `workload-secrets/artifacts/` with the region it is built in (`targetRegion`, required then) and the bundle's current version, which the bake then reads exactly; with no current version the build is refused (`409 workload_bundle_missing`), so nothing is baked unpinned, and a bake without a pinned version refuses to read. An artifact counts as removed only when a complete build listing of its own region shows its build removed (and none retained). Absence is not removal: a prepared build may not be listed yet, and a provider drops deleted images, so an unlisted artifact, like an unconfigured, unreadable or unrecorded region, leaves it unknown. A microsandbox build prepares nothing (its images never hold recipe secrets). Each delivery advances one record per devbox, version and names (`workload-secrets/deliveries/`: first and last delivery, count) on its ETag; a failed record write is logged and does not block the delivery, so the last delivery is a lower bound. List and set never advance it. None is ever rewritten by a later declaration, and none holds a value.
- **No metadata store, no grant.** Without `BUCKET_NAME` the operator broker creates no session (`503 not_configured`), the devbox broker delivers no workload secret, and `/v1/version` does not list `workload-secret-management` or `workload-secret-declarations`, so the CLI asks for a redeploy.
- **Fingerprints** are full HMAC-SHA-256 under `<ns>/broker/fingerprint-key` over a purpose label and the exact value bytes, never the recipe or key name, so equal values compare equal across bundles. They compare only within one `domain` (one key); different domains are incomparable.
- **Dates.** `createdAt` and `changedAt` come only from accepted writes: the provider's creation time of the version that carried the write (when it was staged or created, which can precede its promotion to current), however late it was indexed; `null` is unknown (the provider gave no date, the key predates the catalog, or it changed outside the broker). `firstObservedAt` is when the catalog first recorded the key. The bundle's provider dates describe the whole bundle.
- **Set** rewrites one key in the current version's exact text (other entries keep their bytes). It stages the result as version `<operationId>` under the fixed label `PYLOT_CANDIDATE`, then moves `AWSCURRENT` to it only while `AWSCURRENT` is still on the version it read. A first set creates the bundle create-if-absent. A stale writer never overwrites a concurrent one. It gets `409 workload_secret_conflict` only when the refusal is provable: the bundle had moved off its base before any promotion of the operation was sent (recorded first, conditionally, in the operation record), or the first create sent for the operation was refused by a single-attempt request (no SDK retry, so the refusal answers that request). Once a promotion was sent, a refusal answer (for example from an SDK retry of a request that already committed) proves nothing, so the outcome comes from provider state alone. Retry an ambiguous outcome with the same `operationId`, which keeps its base and settles from provider state: `committed` (accepted and indexed at `versionId`; a later write may have replaced it since, so list shows what is current), `superseded` (committed, already replaced when it settled), `index_pending` (`202`, accepted by the provider, catalog not updated yet) or `unconfirmed` (`202`, not provable either way). The broker never retries with a new operation itself. An existing provider version with the operation's id counts as the operation's own only when its exact text matches the recorded candidate (an HMAC of the whole bundle text it writes); another text holding the id (a version written outside the broker, such as one listed by version id) makes the operation `409 operation_id_reused`, and that version is never promoted.
- **Provenance.** Before an operation settles or indexes, it marks its unsettled ancestors (the broker operations its version was built on) as superseded in their operation records, oldest first. It indexes only if, inside its conditional catalog write, its own record is unmarked, the provider shows its version current, and the version the catalog indexed is proven older: the catalog's revision is still the one the operation recorded before its first provider write, or the indexed version is one of its broker ancestors (operation records whose versions are their exact candidates). A gap written outside the broker cannot be ordered, so an older operation behind it stays `index_pending`; a new write on top of the known catalog still indexes. A marked or `AWSPREVIOUS` operation only leaves the pending list. Anything else (a stale read, or writes outside the broker) stays `index_pending` with the catalog untouched. Provider creation dates never order versions.
- **Not a transaction.** The catalog and the operation records (`workload-secrets/operations/<id>.json`, identity, base version and fingerprints only) are written around the provider write, so an interruption leaves a pending, repairable state rather than a false success. Workload bundles are read uncached on every request, so no container's cache serves an older bundle; what a read sees follows Secrets Manager's own read consistency.

## Secrets layout

Platform secrets are under `<ns>` (`SECRET_PREFIX`, default `pylot-devboxes`), workload bundles under the stack's workload prefix; values are JSON.

| Name | Shape | Created by |
|---|---|---|
| `<ns>/broker/signing-keys` | `{"current": "<≥32 chars>", "previous"?: "…"}` | stack (generated) |
| `<ns>/broker/fingerprint-key` | `{"key": "<≥32 random chars>"}`; operator broker only, never a workload. Replacing it starts a new comparison domain | stack (generated) |
| `<ns>/github-app` | `{"appId", "privateKey"}` | stack as a `REPLACE_ME` placeholder the broker refuses |
| `<ns>/github-token` | `{"token": "github_pat_…", "repos"?: ["owner/name"]}`; used only while `github-app` is missing or the placeholder | a temporary administrator through `init` (optional) |
| `<ns>/harness/claude` | `{"anthropicApiKey"?, "claudeOauthToken"?}` | a temporary administrator through `init` |
| `<ns>/harness/codex` | `{"openaiApiKey"?, "codexAuthJson"?, "codexAuthStreamId"?}` (Codex refreshes it in the devbox; the broker does not rewrite it) | a temporary administrator through `init` |
| `<workload prefix><recipe>` (`WORKLOAD_SECRET_PREFIX`, default `<ns>/workloads/recipes/`) | `{"ENV_NAME": "value", …}`; `/v1/credentials/env` returns every claimed name to the runtime, which exports `env` ones and keeps proxied ones for its credential proxy | the operator, through `POST /v1/workload-secrets/set` (`pylot secrets set`) |
| `<ns>/telemetry/<sink>` | sink settings, e.g. otlp `{"endpoint", "headers": {…}}` (optional) | a temporary administrator |

Platform secrets are cached for 60 s in the warm Lambda; workload bundles and the Codex refresh path always read uncached. To rotate the signing key, move `current` to `previous` and write a new `current`.

## Errors

Always `{"error": {"code", "message"}}`: `400 bad_request`, `400 bundle_too_large`, `400 client_incompatible`, `401 unauthorized`, `403 forbidden`, `404 not_found`, `405 method_not_allowed`, `409 github_app_not_installed`, `404 github_not_found`, `422/429/502 github_*`, `502 upstream_unreachable`, `502 codex_refresh_failed`, `503 not_configured`, `503 codex_login_required`, `503 codex_refresh_busy`, `409 workload_secret_conflict`, `409 operation_id_reused`, `422 workload_bundle_invalid`, `503 catalog_contended`, `503 operation_contended`, `503 lineage_unsettled`, `409 declaration_stale`, `409 declarations_conflict`, `403 grant_unrecorded`, `503 assignment_unrecorded`, `409 workload_bundle_missing`, `409 native_auth_owned`, `503 native_auth_invalid`, `503 delivery_contended`, `500 internal`. Messages never contain secret values; provider errors keep only the operation, error name and status.

## Environment

`BROKER_MODE` (`operator`|`devbox`), `SECRET_PREFIX`, `WORKLOAD_SECRET_PREFIX` (default `<SECRET_PREFIX>/workloads/recipes/`), `BUCKET_NAME` (devbox: presigning and the refresh lock; operator: the workload secret catalog), `MAX_SESSION_TTL_SECONDS` (default 28800), `SECRET_CACHE_TTL_MS` (default 60000). Telemetry (devbox): `TELEMETRY_SINKS` (default `log`), `TELEMETRY_<SINK>_<KEY>` (per-sink config), `TELEMETRY_PRICES` (JSON `{"<model or prefix>": {"input", "output", "cacheRead"?, "cacheWrite"?}}`, USD per million tokens; the longest prefix wins and missing cache prices fall back to `input`).

## Packaging

Entries: `dist/lambda.handler` (operator) and `dist/lambda.streamHandler` (devbox, wrapped with `awslambda.streamifyResponse`). The core proxy is `proxy(req, deps, sink)` and is tested without Lambda. `dist/` imports only `node:*`, AWS SDK v3 clients the Node.js 22 runtime provides, and the telemetry sink packages. The infra stack stages those sinks under `node_modules/` in the asset (`stageBrokerCode`), so they must have no runtime dependencies. Imports from core are type-only. The S3 presigner is loaded lazily, on the first `/v1/persist` call.
