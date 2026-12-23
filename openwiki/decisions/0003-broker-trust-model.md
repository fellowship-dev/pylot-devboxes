---
type: decision
title: "ADR 0003: Broker trust model"
---
# ADR 0003: Broker trust model

Status: accepted (2026-10-11); amended 2026-10-12 (token split, in-VM credential proxy, fine-grained token mode); amended 2026-10-17 (signed access mode, first-release direct profile; the pre-public tracker issue on proxy-session credential retrieval, resolved in v2.2.0); amended 2026-10-24 (Git LFS batch and lock-verify through the proxy); amended 2026-11-23 (operator handoff: no standing administrator); superseded in part for Codex: a direct Codex devbox receives the whole `auth.json`, refresh token included, so "Direct mode never hands out the refresh token" below no longer holds for Codex. For what holds today see [which credentials enter the VM](../reference/credential-support.md#which-credentials-enter-the-vm). Note added 2026-12-23; the record below is unchanged.

![Credentials and proxying](../../docs/diagrams/credentials.png)

## Context
A devbox needs to reach GitHub, model APIs and recipe secrets. GitHub App tokens expire after 1 hour, while a devbox lives up to 8. Codex rotates its ChatGPT refresh token every time it is used, so two holders of the same login knock each other out. Anything placed inside a VM is readable by a prompt-injected agent.

## Decision
The **broker** is the one always-on component. It is a stateless Lambda with two Function URLs:

| URL | Auth | Can do |
|---|---|---|
| operator | AWS_IAM (SigV4) | `POST /v1/sessions`: mint a session token |
| devbox | `Bearer <session token>` | git tokens, recipe env, presigned persistence URLs, pull requests, telemetry (scope `full`); LLM proxy with response streaming (scope `full` or `llm`) |

- **Session tokens, split by scope.** Each token is an HS256 JWT carrying a `kid` in its header. Its claims are the devbox id, recipe, repos, harness, secret names, the devbox ids it may restore from, a `scope`, and an expiry equal to the lifetime cap. `POST /v1/sessions` mints two with the same claims: `sessionToken` (scope `full`) and `llmToken` (scope `llm`). They are the only secrets the VM receives.
- **The agent holds only the `llm` token.** The runtime (root) keeps the `full` token in memory and never writes it to a file or an environment the agent (user `devbox`) can read. The harness CLI gets the `llm` token, which the broker accepts on `/v1/llm/*` and refuses (403) everywhere else. A prompt-injected agent can therefore spend model calls for its own devbox, but cannot mint GitHub tokens, read recipe secrets, presign persistence URLs or report telemetry.
- **Model credentials never enter the VM.** The harness CLIs point at `/v1/llm/{anthropic|openai|chatgpt}` and authenticate with the `llm` token. The broker strips client auth headers, injects the real credential and streams the response back. Anthropic OAuth tokens get the required `anthropic-beta` marker. A session can only reach its own harness's routes.
- **Codex, single writer.** The broker owns one ChatGPT login. It refreshes the login when the access token is within 5 minutes of expiry, under an S3 lock (`If-None-Match: "*"`; a stale lock is broken by ETag). It writes the rotated tokens to Secrets Manager before using them. Direct mode never hands out the refresh token.
- **GitHub.** `POST /v1/credentials/git {repo}` mints one installation token per owner, scoped to that owner's claimed repos with contents and pull-request write access. Without a configured App, the broker uses the operator's fine-grained personal access token (`<ns>/github-token`, optional `repos` allowlist on top of the claims; the App wins when both exist). Commit authorship comes from the recipe, not the App. `POST /v1/github/pulls {repo, head, …}` opens a pull request with that same token inside the broker (the Open-Inspect pattern).
- **In-VM credential proxy.** The runtime runs a reverse proxy on `127.0.0.1` (random port) inside its root process. git is pointed at it (`url.<proxy>/github.com/.insteadOf` for https and ssh remotes); for claimed repos it forwards git smart HTTP, and the Git LFS batch and lock-verify APIs (`info/lfs/objects/batch`, `info/lfs/locks/verify`, POST only), to github.com with `Authorization: Basic x-access-token:<token>`, caching the token per owner until 5 minutes before expiry. LFS object transfers do not pass through the proxy: the batch answer gives git-lfs pre-signed hrefs on GitHub's storage hosts with their own short-lived headers, and git-lfs calls them directly, so the installation token is only ever sent to github.com. Those hrefs and headers are short-lived credentials the agent can read (see Consequences). `devbox-pr` posts to the proxy, which relays to `/v1/github/pulls` with the `full` token. So neither an App installation token nor the PAT is ever readable by the agent. The recipe's legacy `github: helper` restores the old credential-helper flow, in which the agent's git (and so the agent) can read the token.
- **Recipe secrets.** These are returned only for the claimed names, and only to the runtime (`full` scope). Each secret's visibility comes from the recipe: `env` secrets are exported to hooks, services and the agent; `proxy: {host, header?, scheme?, baseUrlEnv}` secrets stay in the proxy, which injects them into requests to that host, and the agent gets only `<baseUrlEnv>=<proxy>/s/<NAME>` (ADR 0005, step v1.5).
- **Persistence.** The VM has no S3 permissions. It asks the broker for 15-minute presigned URLs: `put` only for its own id, `get` for its own id or the devbox it restores from.
- **Revocation.** Tokens expire with the devbox. Rotating the signing key revokes every outstanding session.

## Amendment 2026-10-17: signed access mode

The proxy/direct choice is a broker-enforced permission, not a client convention.

- **The access mode is a signed claim.** `harnessAccess` (`proxy` or `direct`) is set from the operator's IAM-authenticated `POST /v1/sessions` request and signed into both tokens. A token without the claim verifies as `proxy`; any other value is refused.
- **Only `direct` may fetch raw model credentials.** `POST /v1/credentials/harness` checks the claim before reading the body, so a `proxy` session gets 403 whatever harness or body it sends. That holds on the buffered and the streaming entrypoint, which share one handler. Protected native auth persistence (`/v1/persist` with `object: "auth"`) is likewise `direct`-only.
- **Nothing broadens access later.** Each session gets exactly what its own creation request signed. `restoreFrom` grants read access to the predecessor's persisted state, not its access mode, and the CLI refuses to restore a predecessor whose recorded route is not `direct`. Suspend/resume keeps the same tokens.
- **First-release profile.** The broker currently mints `direct` sessions only (`proxy` or an omitted mode is a 400 at creation), and the LLM proxy routes answer 403. So the "Model credentials never enter the VM" decision above describes the deferred proxy mode, not the shipped one. In the shipped direct mode, the native credential is intentionally inside the VM (see "What enters the VM" below). Re-enabling proxy mode needs no new trust rule: proxy sessions already cannot fetch credentials.

### What enters the VM

| Credential | Enters the VM? | Readable by the agent? |
|---|---|---|
| `full` session token | Yes, root runtime memory | No |
| `llm` session token | Yes, harness | Yes. Usable only on `/v1/llm/*`, which is closed in the first release |
| Claude `claudeOauthToken` (direct only) | Yes | Yes, intentionally: native Claude Code needs it |
| Codex native `auth.json` seed (direct only, first holder of a stream) | Yes | Yes, intentionally: native Codex owns its refresh. Successors receive only the stream identity and restore protected auth from persistence |
| `anthropicApiKey`, `openaiApiKey` and other broker-held API keys | Never: `/v1/credentials/harness` does not return them | — |
| Any model credential for a `proxy` session | Never: 403 | — |
| GitHub App token or PAT | Root credential proxy only (the legacy `github: helper` mode excepted) | No |
| Git LFS per-object transfer credentials (GitHub-minted pre-signed URLs and `RemoteAuth` headers in the batch answer) | Yes, git-lfs | Yes, until they expire (about 15 minutes); GitHub scopes them per object (scope not independently verified) |
| Recipe `env` secrets | Yes | Yes, by design |
| Recipe `proxy` secrets | Root credential proxy only | No |

The broker never logs credential values. Rejections log the route, status and error code. Telemetry turn records mask credential-shaped strings. No receipt carries a credential.

## Amendment 2026-11-23: operator handoff

Administrator credentials are a setup tool, never an operating one. The broker trusts the operator's recipe choice within the workload prefix, so an administrator key delivered through a recipe would reach any devbox of that recipe; no supported path stores one there.

- **Three AWS identities.** A temporary administrator (an IAM user's long-term key) deploys the stack and stores the platform credentials (model logins, GitHub). The operator, the IAM user `<ns>-operator` with each region's `OperatorPolicy`, runs everything else: devboxes, builds, recipe declarations and recipe secrets through the operator URL. Devboxes get no AWS credentials.
- **The handoff is part of init.** `init --operator` creates or reuses the operator and writes its key to the AWS profile of the same name (mode 0600), then checks it with a client signed with that key alone, never the environment: its IAM identity and account, the operator URL, a recipe sync, a set and list of a synthetic value, and `AccessDenied` on direct reads of a platform secret and of the workload bundle. `--retire-bootstrap-key <id>` then deactivates exactly the key the run was started with, captured before any change, and only when every step passed; it reports the key inactive only after a fresh request signed with it is rejected and the operator still works. Root, SSO and assumed-role sessions are refused before any change. Ordinary init runs never touch IAM.
- **Later administration needs a fresh temporary key**, created by the account owner and retired the same way. The operator cannot write platform secrets or change IAM, so it cannot restore an administrator.
- **Selection is explicit.** A process cannot change its parent shell's environment, and the SDKs prefer keys in `AWS_ACCESS_KEY_ID` when `AWS_PROFILE` is unset. The documented next command unsets those variables and selects `AWS_PROFILE=<ns>-operator`; a rejected key in the environment gets that instruction.

## Consequences
- Long-lived secrets live only in Secrets Manager and are readable only by the broker's roles. The VM's execution role can only write logs.
- Inside the VM, the boundary between the root runtime and the `devbox` user protects the `full` token, GitHub tokens and proxied secrets. Anything on the VM can still use the proxy, which grants exactly the devbox's claims (push to claimed repos, call a proxied secret's host); it prevents reading and exfiltrating the credentials, not using them. Git LFS batch and lock-verify are scoped by the same claims and token as push and fetch, but the batch answer, which the agent reads, carries short-lived transfer credentials of GitHub's own (pre-signed storage URLs and headers, a `RemoteAuth` header for verify, about 15 minutes). An agent can copy those out within their expiry, exactly as it can already push or fetch the repo through the proxy; the installation token itself still never leaves the proxy. A guest kernel escape defeats it, as it does the v2 gateway.
- `env` secrets remain readable by the agent by design; mark secrets `proxy` where the client can take a base URL.
- The broker sits in the hot path of every model call. It is a streaming Lambda with a 15-minute per-request cap, and it has no retry or failover chains by design.
- The ChatGPT proxy route is experimental until it is verified against the Codex CLI.
