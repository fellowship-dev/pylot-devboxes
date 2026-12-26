---
type: reference
title: "@pylot-devboxes/runtime"
sources:
  - resource: repo://packages/runtime/src/session-usage.ts
  - resource: repo://packages/runtime/src/turns.ts
---
# @pylot-devboxes/runtime

The in-VM supervisor. It runs as the image's `CMD` (`node /opt/devbox/runtime/main.js`, a shim over `dist/main.js`, behind an init such as `tini` as PID 1 so orphans are reaped; the runtime logs an error when it finds itself PID 1) inside an AWS Lambda MicroVM or a local microVM. It boots the devbox from a `BootPayload`, serves the runtime API on `RUNTIME_PORT` (8080), drives one harness one turn at a time, and checkpoints work so a devbox can be restored after the lifetime cap.

Every side effect goes through injected interfaces (`Exec`, `Fs`, `ObjectStore`, the broker client, `AgentHarness`, timers), so the unit tests run without the network, git, processes or real CLIs.

| Module | Role |
|---|---|
| `supervisor.ts` | Boot phases, boot budget, readiness check, failure records, rerun, per-turn harness access |
| `diagnosis.ts` | Failure evidence: redaction, output tails, stage errors |
| `agent.ts` | Non-root agent user, harness construction |
| `broker-client.ts` | `BROKER_ROUTES` calls with the full-scope session token |
| `credential-proxy.ts` | In-VM credential proxy on 127.0.0.1: git smart HTTP to GitHub, proxied recipe secrets, the broker's pulls route |
| `git-credential-helper.ts`, `bin/git-credential-devbox.ts` | Legacy `github: helper` only: git credential helper backed by the proxy |
| `devbox-pr.ts`, `bin/devbox-pr.ts` | `devbox-pr create`: open a PR through the proxy and the broker |
| `services.ts` | Service name → start command table |
| `bake.ts`, `aws.ts` | Image-build bake; SigV4 Secrets Manager read for `bake.secrets` |
| `turns.ts` | FIFO turn queue, session continuity, abort, event fan-out |
| `session-usage.ts` | Per-turn Codex token counts and Claude Code cost from cumulative session totals. |
| `persist.ts`, `store.ts` | WIP branch push; session archive through presigned URLs |
| `runtime.ts` | Ties boot, turns and persistence together; idle checkpoints |
| `hooks.ts` | Lambda MicroVM lifecycle hooks: the only substrate-specific code |
| `server.ts` | `node:http` API, SSE, JSON errors, 1 MiB body limit |
| `main.ts` | Entry point; wires the real implementations. Tests never import it. |

## Boot phases

`waiting → credentials → clone → services → start-hook → [ready-check] → ready`, or `failed` with `error: "<phase>: <reason>"` and a `failure` record (see [Failures and rerun](#failures-and-rerun)). `ready-check` appears only when the recipe has a readiness check. `GET /v1/status` returns `RuntimeStatus`: the current phase and a `phases` array of `PhaseTiming` (`startedAt`, `finishedAt`, and `error` on the phase that failed). Until a payload arrives the phase is `waiting`, with HTTP 200. Two extra fields may appear: `warnings` (also on the phase entry they came from, e.g. a baked repo reset) and `bake` (see Bake mode).

**Recipe env.** `BootPayload.env` is expanded with `expandEnv` from core: `DEVBOX_ID` (the payload's), `DEVBOX_HOST_SUFFIX` (`payload.hostSuffix`) and `DEVBOX_HOST` (only if the payload carries a `host`; unknown names expand to `""`). The result goes into the environment of services, hooks and the harness: base env, then recipe env, then the recipe's `env` secrets, then `DEVBOX_PROXY_URL` and one `<baseUrlEnv>` per proxied secret, then `HOME`. Harnesses strip their credential and endpoint variables from it, so a recipe cannot redirect the model. git never gets it. Example: `APP_DEVELOPMENT_HOSTS: "${DEVBOX_HOST_SUFFIX}"`.

1. **credentials.** Creates `/run/devbox` (0700, agent-owned scratch for checkpoints; no credentials). Fetches the claimed recipe secrets from the broker and splits them by `BootPayload.secrets`: `env` ones go into the environment, proxied ones only into the credential proxy, which starts on `127.0.0.1:<random port>`. Writes the proxy URL (not a secret) to `~/.config/devbox/proxy-url`, prepares harness access once to fail early, and sets git's global `user.name`/`user.email` from `gitAuthor`. With `github: proxy` (default) it adds `url.<proxy>/github.com/.insteadOf` for `https://github.com/`, `git@github.com:` and `ssh://git@github.com/`; with the legacy `github: helper`, `credential.https://github.com.helper` and `useHttpPath=true` instead.
2. **clone.** With `source: "bake"` the repos are already in the image: per repo, `origin` is set to `https://github.com/<owner>/<repo>.git`, `git fetch origin <ref or HEAD>`, then `git merge --ff-only FETCH_HEAD`. If that fails (diverged history, or bake edits to tracked files in the way), `git reset --hard FETCH_HEAD` and a warning. A bare archive (no `.git`, as the CLI ships it) is `git init`ed, given `origin`, fetched and its index set to the ref without touching files; if tracked files then differ, it is reset to the ref with a warning. Otherwise, per repo: `git clone --filter=blob:none [--depth N] [--branch ref] -- https://github.com/<owner>/<repo>.git /workspace/<path>`, shaped by the repo's `clone` options. The default is a blobless partial clone: full history and trees, file contents fetched on demand through the same proxy; `clone.filter: tree:0` or `none` (a legacy full clone) change that, `clone.depth` makes it shallow. With `clone.sparse` the clone is `--no-checkout`, then `git sparse-checkout set --cone -- <dirs>` (a directory list) or `--no-cone -- <patterns>`, then `git checkout`, so only matching blobs are ever downloaded. A 40-hex `ref` is cloned `--no-checkout`, fetched by SHA (`--depth N` when set) and checked out detached. The baked fast-forward uses the same `--filter`/`--depth` on its fetch and applies `sparse` after setting the index. The token is added by the credential proxy (or, in helper mode, comes from the helper), never from the URL or `.git/config`. With `restoreFrom`, a repo that has `devbox/<restoreFrom>` on its remote is checked out on that branch, the harness session archive is unpacked into the agent's home, and its saved session id seeds the turn queue so the next turn resumes the conversation.
3. **services.** Each recipe service runs `sh -c <start>` as root, with the same environment as hooks (recipe env and `env` secrets; proxied secrets only as base URLs). Every start command checks first, so services already running from a bake snapshot are left alone. Defaults: `postgres`/`postgresql` and `redis` (`redis-cli ping || redis-server --daemonize yes`). Postgres is distro-aware: with `pg_ctlcluster` (Debian/Ubuntu) it starts every non-running cluster `pg_lsclusters` lists; otherwise `pg_ctl -D ${PGDATA:-/var/lib/pgsql/data}` (Amazon Linux), via `runuser -u postgres` as root. As root it then creates a `devbox` superuser role if missing, so apps and hooks (which run as `devbox`) can use the default socket. `config.services` adds or overrides entries; an unknown name fails the boot.
4. **start-hook.** Runs `bash <first repo>/<setupHook>` then `bash -ec <setupRun>` once per VM (never for `source: "bake"`: the bake script replaced it), then `bash <first repo>/<startHook>` and `bash -ec <startRun>`. A missing file is skipped; the inline forms (recipe `hooks.setupRun`/`startRun`) serve repos you cannot add files to. After the setup hook succeeds, the runtime writes `/var/lib/devbox/setup-done` (`DEVBOX_STATE_DIR`), so a reboot of the same disk skips it, while a restored devbox (a fresh VM) runs it again.
5. **ready-check** (only with `readyHook` present or `readyRun`). Runs `bash <first repo>/<readyHook>` then `bash -ec <readyRun>`, as the agent user with the hook environment, until both exit 0: every 2 s, each attempt capped at 60 s, for `readyTimeoutSeconds` (default 120). Then `app: "verified"` and phase `ready`; otherwise the boot fails as an app failure. Without a check, `app: "unchecked"`: `ready` then means the start hook exited 0, not that the application answers.

The whole boot runs under one budget (default 20 minutes, `DEVBOX_BOOT_BUDGET_SECONDS`). When it runs out, the in-flight command is aborted and the boot fails as `boot budget of Ns exceeded during <phase>`.

## Failures and rerun

A failed boot keeps a `BootFailure` in `GET /v1/status` (`failure`) and logs it as `boot failed`: `kind` (`control` for the credentials phase: broker, harness access, proxy; `setup` for clone, services, the setup and start hooks; `app` for the readiness check), `stage` (`credentials`, `clone`, `services`, `setup-hook`, `start-hook`, `ready-check`), `message`, `command` (as run; a boot budget timeout still names the command that was running), `exitCode`, `logTail` (the last 4 KB of the command's stdout then stderr), `identity` (recipe, the payload's `build.buildId`/`imageRef`, each repo's ref and the commit it was at) and `diagnosable`. Messages and tails are redacted: the claimed secret values, the session, LLM and control tokens, and token-shaped strings (GitHub, OpenAI, Slack, AWS key ids, JWTs, `Authorization:` values, URL credentials) become `[redacted]`. This is best effort: values under 6 characters, and secrets printed encoded (base64, URL-encoded), split or transformed, are not caught. The `boot aborted` and `start hook on resume failed` log lines are redacted the same way. `failure` is the first failure; it stays after a successful rerun.

`diagnosable` is true when the repos are in place and the control runtime came up: a failure in services, the hooks or the readiness check. Then the turn queue starts anyway, so `prompt` and `exec` keep working while the phase is `failed`. A credentials or clone failure is not diagnosable: `prompt` and `exec` answer 409 saying why.

`POST /v1/rerun` `{"stage": "setup"|"start"|"ready"}` (operator control, like exec; capability `rerun`) reruns in place, in the background: `setup` and `start` start the services again (each start command checks first; services always run as root with the fixed system `PATH` `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` and `HOME=/root`, at boot too, so nothing the agent can write shadows a command root runs), `setup` reruns the setup hook even when its marker exists (not for a baked image), both run the start hook, and every stage ends with the readiness check. The phase moves at once (`start-hook` or `ready-check`), then to `ready` or `failed`; `rerun` in status holds `{stage, state: running|succeeded|failed, startedAt, finishedAt, failure?}`. While it runs the box is `busy`: checkpoints (`POST /v1/persist` answers 409, idle checkpoints wait) and the suspend and terminate hooks (409) are refused until it ends. Refused with 409 while the boot runs, before the repos were in place, during a checkpoint, auth renewal or lifecycle stop, or while another rerun runs. Each hook keeps its own timeout; the boot budget does not apply. Nothing resets data or applies migrations: the operator repairs, the rerun verifies.

## Bake mode

ADR 0007. The provider writes `/opt/devbox/recipe.json` (`DEVBOX_RECIPE_FILE`, no secrets), places the repos at `/workspace/<path>` owned by `devbox`, and sets `DEVBOX_BAKE=1` on the image. When the runtime starts with `DEVBOX_BAKE=1` and no `DEVBOX_BOOT_PAYLOAD`, it bakes in the background:

1. **secrets** (only with `bake.secrets` and at least one `env` secret): reads `DEVBOX_BAKE_SECRET_ID` from Secrets Manager. The secret is the broker's recipe bundle, `{"ENV_NAME": "value"}`; only the recipe's `env` names are kept (proxied secrets never reach a bake script, and there is no proxy at build time) and a missing one fails the bake.
2. **services**: the same service table as boot.
3. **script**: `bash <first repo>/<bake.script>` as `devbox`, cwd the first repo, then `bash -ec <bake.run>`. A configured script that does not exist fails the bake. Each command's output goes to the build log as `bake output` lines (`command`, `stream`, `part`/`parts`, `text`; redacted, the last 256 KiB per stream) and a `bake command finished` line with its exit code, success or not, and `bake.outputTail` keeps the last 4 KB. That output stays in the build's CloudWatch log for the log group's retention, also after a successful build.

Environment: base env, recipe env expanded with `DEVBOX_ID=bake` (and `DEVBOX_HOST_SUFFIX` from the image env, if set), then the secrets. On success the runtime writes `/var/lib/devbox/baked.json`. The bake runs under `DEVBOX_BAKE_BUDGET_SECONDS` (default 3300, below the 3600 s `/ready` maximum). `BootPhase` is fixed by core, so while baking `GET /v1/status` stays `waiting` and carries `bake: {state: "baking"|"baked"|"failed", recipe, steps: [{step: "secrets"|"services"|"script", startedAt, finishedAt?, error?}], error?}`. A failed bake reports phase `failed` with `error: "bake <step>: <reason>"`, and `bake.failure` (`step`, `command`, `exitCode`, redacted `logTail`) in status, in the `/ready` 500 body and in the `bake failed` log line, where `pylot devbox build --wait` finds it. A devbox booted from the image keeps `bake` (state `baked`) in its status.

**AWS credentials for the secret read.** No SDK: `aws.ts` signs `GetSecretValue` with SigV4 (`node:crypto`; tested against the AWS SigV4 test-suite vector, the documented IAM example and the AWS SDK signer). Credentials come from the default chain in SDK order: `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`/`AWS_SESSION_TOKEN`; the container endpoint (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` on 169.254.170.2, or `AWS_CONTAINER_CREDENTIALS_FULL_URI` restricted to https or link-local/loopback hosts, with `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` or `AWS_CONTAINER_AUTHORIZATION_TOKEN`); then IMDSv2. The Lambda MicroVM docs say only that `/ready` and `/validate` run under the build role; they do not name the mechanism. The M0 validation showed the default chain works with the execution role. Region: `AWS_REGION`, `AWS_DEFAULT_REGION`, or the secret ARN. Errors carry the secret id, HTTP status and AWS error type, never the body.

The secrets reach the services and bake script environments, and so the image snapshot (ADR 0007: opt-in). The build role's credentials are never written to disk or passed to child processes; they may linger in the snapshot's heap until garbage-collected, and expire on their own.

## The agent user

Claude Code refuses `--dangerously-skip-permissions` as root. When the runtime runs as root, it resolves the image's `devbox` user (`id -u devbox`, `id -g devbox`) and:

- spawns the harness CLI with that uid/gid and `HOME=/home/devbox`;
- runs git (configuration, clone, checkpoints), the setup and start hooks, and the session-archive `tar` as that user, so the workspace and session files are theirs and git never sees "dubious ownership";
- creates `/workspace` and `/run/devbox` owned by that user, and writes the harness files and `~/.config/devbox/proxy-url` with that owner.

Services still run as root, with a fixed system `PATH` and `HOME=/root`. When the runtime is not root, everything runs as the runtime's own user.

## API

The routes are `RUNTIME_ROUTES` in `@pylot-devboxes/core`. Errors are JSON `{"error": "..."}`.

| Route | Result |
|---|---|
| `GET status` | `RuntimeStatus`, always 200 |
| `POST prompt` | `PromptRequest` → 202 `PromptResponse`. 409 until `ready` (or a diagnosable failure); 400 for an empty prompt or a `cwd` that is not a repo path |
| `POST renewAuth` | Codex with native direct access only: queues a maintenance turn of kind `auth-renew` → 202 `PromptResponse`. Needs `X-pylot-runtime-control` (403 without it) and an empty body (400 otherwise). 409 on another harness, while a turn or checkpoint runs, or before `ready` |
| `GET turns` | `{turns: TurnSummary[]}` |
| `GET turn(id)` | The full `Turn` with its events |
| `GET events(id)` | SSE `TurnStream`: replays past events as `id: <index>` / `data: <HarnessEvent>`, streams live ones, honours `Last-Event-ID`, ends with `event: end` / `data: <TurnEnd>`. `: keep-alive` every 15 s |
| `GET stream` | SSE `DevboxStream`, every turn and exec of the devbox (capability `stream`): `id: <seq>` / `data: <StreamFrame>` for each `turn.start`, `turn.event` (`index`, `event`) and `turn.end` (`status`, `error?`), each with `seq`, `at` (server time), `turnId` and `kind` (`exec`, `auth-renew`; absent for agent turns). With `Last-Event-ID` it replays every held frame after that seq; without, only the frames of turns still running or queued. The replay ring holds the latest 4096 frames and at most 4 MiB; a resume id it no longer holds gets `event: gap` / `data: {after, oldest, turnIds}` first, naming the turns to read back through `turn(id)`. `event: idle` / `data: {seq}` follows the replay and every drain while nothing runs or is queued. The stream never ends by itself: an open stream (keep-alives included) keeps a Lambda MicroVM awake, so clients close it on `idle`. `: keep-alive` every 15 s |
| `POST abort(id)` | Aborts a queued or running turn; `{turnId, status}`. The body is optional: `AbortRequest` (`reason?`: `caller_cancel`, `superseded`, `client_timeout`, `operator_stop` or `other`). 400 for another reason, and the turn goes on. The ended turn has `abortReason` (`unspecified` when no reason was given) and `abortPhase` (`queued` or `running`); the first abort of a turn sets both. An exec needs `X-pylot-runtime-control` (403 without it) |
| `POST persist` | Manual checkpoint: `PersistResult`, 200 or 502 if any part failed, 409 before the repos are cloned |
| `POST rerun` | `RerunRequest` (`stage`: `setup`, `start` or `ready`) → 202 `RerunStatus`. Needs `X-pylot-runtime-control` (403 without it); 400 for another stage; 409 as described in [Failures and rerun](#failures-and-rerun) |
| `POST exec` | Operator command (`ExecRequest`: `argv`, `cwd?`, `timeoutSeconds?` 1–3600, default 600) → 202 `PromptResponse` whose `turnId` is the exec id. Needs `X-pylot-runtime-control`; 403 without it. 409 before ready (a diagnosable boot failure counts as ready for exec), during a checkpoint, auth renewal or lifecycle stop, and on a runtime that shares the agent's uid. See [Exec](#exec) |

**Auth.** On Lambda, the MicroVM endpoint proxy authenticates callers; the runtime refuses prompts until the boot is ready. When `RUNTIME_API_TOKEN` is set (local provider), every route, hooks included, requires `Authorization: Bearer <token>`, compared in constant time.

## Exec

`POST exec` runs a command for the operator (`pylot devbox exec`), outside the agent and with no model. It lives in its own registry beside the turn queue: it starts at once even while an agent turn runs, never counts toward `busy` (so checkpoints still run), and never touches the harness session id.

- **Record.** Each exec is a `Turn` with `kind: "exec"` and prompt `$ <command>`, listed, read and streamed through the turn routes: `tool_use` (`name: "exec"`, input `argv`, `cwd`, `timeoutSeconds`), one `tool_result` per output chunk (`name: "stdout"` or `"stderr"`), a `warning` once output passes 1 MiB (the rest is dropped), when a background process held the output open after the program exited, or when one with its output redirected was still running then and was killed (Linux only; the message names up to five programs), then `done` with the exit code. Status `done` means the command exited (any code; 127 when the program is missing); `failed` means it timed out (`done` exit 124); `aborted` means `abort` (operator control header required) or a lifecycle stop (exit 130). The finished record carries `exec: {exitCode?, timedOut?, truncated, durationMs}`.
- **Process.** `argv` is spawned directly (no shell unless `argv` is `sh -c ...`), with no stdin, in its own process group, as the agent user, in the chosen repo. A timeout or abort sends the group SIGTERM, then SIGKILL after 5 s.
- **Environment.** The hook environment, which is what the agent's own tools see: base env, recipe env, `env` secrets, `DEVBOX_PROXY_URL` and the proxied base URLs, `HOME`. Never the harness login, `sessionToken`, `llmToken`, the control token or a proxied secret value. `PATH` is the image's, reduced to absolute entries.
- **Availability.** The runtime advertises the `exec` capability on `GET status` only when it runs as a different uid than the agent (a root runtime with a non-root agent user); otherwise exec answers 409.
- **Lifecycle.** A `terminate` hook kills running execs at once; a `suspend` hook lets them finish for up to 10 s, then kills them. Both happen before the hook's checkpoint and only for an admitted hook caller. A new exec is refused meanwhile.
- **Audit.** One log line per exec (`msg: "exec"`): exec id, SHA-256 and byte length of the command line, status, exit code and duration. Never the arguments or output. Execs never reach turn telemetry or the broker's `usage/` records.
- **Trust.** The command runs as the agent's uid, so the agent could have tampered with what it runs. Its output is diagnostic, never security or acceptance evidence.

## Lifecycle hooks

Lambda sends `POST LIFECYCLE_HOOK_PREFIX/<hook>` (`/aws/lambda-microvms/runtime/v1`) to the hooks port, which must be 8080 with all six hooks enabled. Verified against the [launching guide](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html#microvms-launching-lifecycle-hooks) and [image build hooks](https://docs.aws.amazon.com/lambda/latest/dg/microvms-images.html#microvms-images-build-hooks): `/run` carries `{"microvmId", "runHookPayload": "<string>"}` (16 KB max; ours is the `BootPayload` JSON) and external traffic flows only after it returns 200; `/resume` holds the VM `SUSPENDED` until 200; `/ready` and `/validate` run during the image build.

| Hook | Response |
|---|---|
| `/run` | Parses the envelope (or a bare `BootPayload` from the local provider), starts the boot in the background, returns 200 at once. 400 for a malformed payload; a second `/run` is 200 for the same devbox id and 409 for another |
| `/resume` | Re-runs the start hook (bounded at 60 s), always 200 |
| `/suspend`, `/terminate` | Stop running execs (terminate at once, suspend after up to 10 s), checkpoint, then 200 with `{persisted, result}`; never fails the transition |
| `/ready` | Without a bake: 200 as soon as the server listens, in phase `waiting`. Baking: 503 (Lambda retries until `readyTimeout`), 200 once baked, 500 `{error}` if the bake failed |
| `/validate` | 200 when `git` and `tar` run, else 500 with the reason |

Assumed, because AWS does not document it: `/run` need not block for the whole boot (clients watch `GET status`), and any status other than 200 or 503 is a hook failure. The bare paths (`/run`, ...) exist only for the local provider.

## Harness access

The first-release route is native direct subscription for Claude and Codex. Explicit proxy-model and API-key routes reject; the one exception is Claude's [scoped inference grant](harnesses-claude.md#native-subscription-access).

Claude receives the owner's native subscription token. Codex receives a genuine dedicated native login once; the runtime preserves the native auth file across turns and restores instead of rewriting it from a seed. Changed auth is durably uploaded through a protected channel after the native process exits, including failed turns. Persistence failure fails recoverability. Conversation archives exclude the auth file.

The broker tracks one non-expiring native writer per login stream. An IAM-authenticated operator may authorize successor transfer after verifying the predecessor is terminal; suspended or unknown predecessors cannot transfer. Native refresh belongs to Codex, not the broker. A crash between native token rotation and observed durable write remains a reauthentication risk; no eight-hour continuity claim follows from unit tests.

Environment construction starts from the base environment plus explicit recipe secrets and proxy URLs. Hooks and services never receive the native harness login from the runtime.

## Credential proxy

ADR 0003 and ADR 0005 (the v1.5 step). The runtime (root) listens on `127.0.0.1` at a random port and exports `DEVBOX_PROXY_URL` to hooks, services and the agent. It holds the full-scope session token, the GitHub tokens and the proxied secret values in memory; none of them is written to a file or an environment the agent can read.

| Route | Goes to |
|---|---|
| `GET /github.com/<owner>/<repo>[.git]/info/refs?service=git-{upload,receive}-pack`, `POST …/git-upload-pack`, `POST …/git-receive-pack` | `https://github.com/…` with `Authorization: Basic base64("x-access-token:<token>")` (App installation tokens and fine-grained PATs both work). Claimed repos only (403 otherwise); any other path is 404. |
| `POST /github.com/<owner>/<repo>[.git]/info/lfs/objects/batch`, `POST …/info/lfs/locks/verify` | The Git LFS batch and lock-verify APIs on `https://github.com/…`, same token, same claims, POST only, no query. git-lfs derives its endpoint from the rewritten remote (`<proxy>/github.com/<owner>/<repo>.git/info/lfs`), so it needs no config of its own. The batch answer's transfer hrefs point at GitHub's storage hosts (currently `github-cloud.s3.amazonaws.com`, `github-cloud.githubusercontent.com`, and `lfs.github.com` for verify) and carry their own pre-signed, short-lived headers; git-lfs calls those hosts directly (the VM needs outbound access to them), and the proxy never forwards anything, least of all the token, to them. Those per-object credentials are readable by the agent for their lifetime (about 15 minutes). Other LFS routes (`GET/POST …/locks`, `…/locks/<id>/unlock`, the legacy per-object API) are 404: `git lfs lock` and `lockable` files are not supported (git-lfs warns when it cannot list locks). A repo `.lfsconfig` whose `lfs.url` points off github.com bypasses the proxy and gets no credentials. |
| `POST /broker/v1/github/pulls` | The broker's pulls route with the session token (`devbox-pr`) |
| `/s/<NAME>/<path>` | `https://<host>/<path>` with `<header>: <scheme> <value>` for a recipe secret declared `{proxy: {host, header?, scheme?, baseUrlEnv}}` |
| `POST /git-credential {repo}` | Legacy `github: helper` only: the repo's token as JSON |

The GitHub token comes from `POST /v1/credentials/git {repo}` and is cached per owner until 5 minutes before `expiresAt`; an upstream 401 drops it. Bodies stream both ways without buffering (large pushes), with idle timeouts of 10 minutes for git and 5 for secrets and no total request timeout. The proxy refuses absolute-form request targets, `CONNECT`, upgrades, and any `Host` other than its own listener (no DNS rebinding); it drops the client's `Authorization`, `x-api-key`, `Cookie`, `Proxy-*` and hop-by-hop headers before injecting, and never logs header values. Not covered: Git LFS locking commands (`git lfs lock|unlock|locks`), `api.github.com` REST calls from the agent, and redirects (a renamed repo answers with a `Location` on github.com that git then calls without auth).

Anything on the VM can reach `127.0.0.1`, so the proxy grants exactly what the devbox's claims already allow (push to claimed repos, call the secret's host); what it removes is the agent's ability to read, copy or exfiltrate the credentials themselves.

**Legacy `github: helper`.** git runs `git-credential-devbox get` with `path=owner/name.git` (because of `useHttpPath`); the helper (command prefixed with `DEVBOX_PROXY_URL=…`) asks the proxy's `/git-credential` and prints the token, so in this mode the agent can read a GitHub token. Only `https://github.com` is served; a request without a path fails with a hint to set `credential.useHttpPath`.

## Pull requests

The agent opens pull requests with `devbox-pr` (installed by the provider as `/opt/devbox/bin/devbox-pr`, also linked into `/usr/local/bin`):

```sh
git push -u origin feat/x
devbox-pr create --repo owner/name --head feat/x --title "Add x" [--base main] [--body-file pr.md | --body-file - | --body "..."] [--draft]
```

It prints the PR URL (an existing open PR for the branch is printed with a note on stderr) and exits 2 on usage errors. It posts to the credential proxy (`$DEVBOX_PROXY_URL/broker/v1/github/pulls`, falling back to `~/.config/devbox/proxy-url`), which forwards to the broker's `POST /v1/github/pulls` with the session token; the GitHub token stays in the broker. Broker error messages (never secrets) are shown as is.

## Persistence

`Persister.checkpoint` runs on `/suspend`, `/terminate`, `POST persist`, SIGTERM, and after the queue has been idle for `DEVBOX_IDLE_PERSIST_SECONDS` (default 300; 0 disables it). Concurrent calls share one checkpoint. It never throws; the `PersistResult` goes into the response and `status.lastPersist`.

1. **WIP commit per repo.** A dirty repo gets a commit built against a temporary index under `/run/devbox` (`read-tree HEAD`, or for a sparse repo a copy of its real index so paths outside the checkout keep their skip-worktree bits and stay at `HEAD`; then `add -A`, `write-tree`, `commit-tree -p HEAD -m "devbox checkpoint"`), force-pushed to `devbox/<devboxId>` through the credential proxy like any other git call. The agent's branch, index and working tree are untouched. Partial and sparse clones checkpoint and restore like full ones: the commit holds only local objects, and the push sends only what the remote lacks. A clean repo at its clone commit is skipped; one with new local commits pushes `HEAD`. `branches` lists `owner/name:devbox/<id>` per pushed repo.
2. **Harness session.** The harness's `sessionDirs(home)` are tarred and uploaded as `session`, with `state` (`state.json`: previous harness `sessionId`, `sessionUsage` (the last running totals for the session, with legacy `sessionCostUsd` accepted on restore), pushed commits, and `incomplete`: repo paths whose WIP could not be pushed) next to it. Both go through `POST /v1/persist {op: "put", object}` presigned URLs. Restore asks `{op: "get", object, devboxId: restoreFrom}`; a 404 or 403 download means "nothing saved".

**Incomplete checkpoints.** If a repo's WIP push fails, the checkpoint returns `ok: false` and `state.json` lists that repo in `incomplete`. Restoring from that state (`resume` past the cap, or `up --restore-from`) is refused with `restore source checkpoint is incomplete for <paths>; explicit recovery required`. It never starts that repo fresh, because that would silently drop its work, including work inherited from an earlier devbox. To recover:

- **The source devbox is still alive:** fix the cause (usually the push credential or remote) and run `persist` again. A fully successful checkpoint rewrites `state.json` without `incomplete`, and the restore then works.
- **The source was cut off at the lifetime cap:** its unpushed work is gone with the VM. Either run `up --restore-from <older id>` from the checkpoint it was restored from, accepting the loss of what it never pushed, or salvage by hand: (1) in each repo, `git ls-remote origin 'devbox/*'` to see which of `devbox/<source>` and `devbox/<older>` exist; (2) `up --restore-from <older id>`; (3) in the new devbox, for each repo whose `devbox/<source>` branch exists, `git fetch origin devbox/<source>` and inspect it against the restored checkout (`git diff HEAD FETCH_HEAD`). A branch for a repo listed in `incomplete` dates from an earlier checkpoint, so it may be stale. Then `git checkout -B devbox/<source> FETCH_HEAD` or cherry-pick what you need; (4) `persist` the new devbox.

Only images rebuilt with a runtime that includes this check write and enforce `incomplete`. Older images still drop a failed repo from `commits` without marking it, so rebuild them (`build`) to get the protection.

The VM holds no storage credentials: the broker decides which devbox ids a session may write (its own) and read (itself and `restoreFrom`). Service state such as database rows is not persisted (ADR 0004).

## Security notes

- Two tokens arrive in the run hook body or `DEVBOX_BOOT_PAYLOAD` (deleted from `process.env` after reading). The full-scope `sessionToken` lives only in the runtime's memory (broker client and credential proxy): never in a file, exec arguments, hook, service or harness environments, or logs. The harness gets only `llmToken`, which the broker refuses on every route but `/v1/llm/*`. The tests scan env, exec calls and every written file for the full token.
- GitHub tokens (App installation tokens or the operator's PAT) exist only in the proxy's memory and on the wire to github.com, unless the recipe opts into the legacy `github: helper`. Never in remote URLs, `.git/config`, files or logs.
- Proxied recipe secrets exist only in the proxy's memory; the agent sees `<baseUrlEnv>=<proxy>/s/<NAME>`. `env` secrets are readable by the agent by design.
- The runtime runs as root and the agent as `devbox`, so the agent cannot read the runtime's memory or `/proc/<pid>/environ`. The isolation is one user boundary inside one VM (see ADR 0005 for the enforced v2 gateway). When the runtime is not root (some local setups), the agent runs as the same user and that boundary does not exist; the proxy then only keeps credentials out of the agent's environment and files.
- Presigned URLs and broker response bodies are never logged; errors carry the path or object and the HTTP status only.

## Turn telemetry

When a turn reaches `done`, `failed` or `aborted`, the runtime builds a `TurnRecord` ([`telemetry.ts`](../../../packages/runtime/src/telemetry.ts)). It contains summed usage events (tokens and harness cost when available), status, timing, the model, a coarse `errorClass` and, for an aborted turn, `abortReason` and `abortPhase`. It is cost accounting, on whenever the broker runs, and content-free: never the prompt, the response, the error text or the native session id. The runtime writes it to stdout as `{"telemetry":"turn",…}` (the MicroVM log group) and posts it to the broker's `POST /v1/telemetry/turn`, which stores it under `usage/` and fans it out to the telemetry sinks ([ADR 0008](../../decisions/0008-telemetry.md)). Default reporting is asynchronous. A durable adapter sets DEVBOX_DURABLE_USAGE=1 to wait for storage before exposing terminal status, including aborts before execution. It permits two attempts of two seconds each on transient errors. A delivery failure leaves the harness outcome intact. A queued abort remains queued while delivery is pending, cannot start, and keeps the queue busy until the attempt completes. Codex records carry usageBasis delta-v1 so readers can distinguish earlier unverified counters.

[`TurnQueue`](../../../packages/runtime/src/turns.ts) converts [running totals](../../../packages/runtime/src/session-usage.ts) to deltas before streaming, tracing or storage. The first fresh turn starts at zero. Suspend keeps the baseline in memory and restore reads it from the checkpoint. A lower counter indicates a reset. A resumed field without a prior measurement stays unknown and establishes a baseline for the next turn. A turn without totals breaks continuity so its usage cannot be charged to a later turn.

## Agent traces

When the boot payload enables capture, the runtime builds a tracer ([`trace.ts`](../../../packages/runtime/src/trace.ts); schemas in core: [`trace-v2.ts`](../../../packages/core/src/trace-v2.ts), [`context.ts`](../../../packages/core/src/context.ts), [`capture.ts`](../../../packages/core/src/capture.ts)). Operator-facing description, field tables and the export contract: [telemetry, private context and export](../../guides/telemetry-capture.md). Design: [ADR 0008](../../decisions/0008-telemetry.md), Amendment 2026-10-24.

- **Gating.** `payload.capture` (`{v, metadata, context, debug?, region?}`, always sent by the current CLI) decides; `effectiveCapture` validates it. Legacy `telemetry: true` alone means metadata only; neither means no tracer. `metadata: false` means no tracer whatever else is set (context and debug need it). The boot payload has no analytics field, and the runtime has no code that sends to a maintainer.
- **Trace lines (v2).** One JSON line per event on stdout (the MicroVM log group): `trace.start`, `tool.call`, `tool.result`, `skill.load`, `llm.call`, `capture.status`, `trace.end`. Ordinary tool, skill and recipe names are kept; credential-shaped or path-like names become `(withheld)`. Every line is validated against the strict schema first. No task content is ever written here.
- **Identities.** `eventId` is `<devbox digest>:<turnId>:<seq>` with a gapless `seq` (turn ids can repeat on a restored devbox, so the devbox is part of the id and of `useKey`), so a replay yields the same ids and a gap is a dropped, rejected or unwritten event. `nativeSessionId` is added once the harness reports it (never invented). `continuity` is `new`, `continued` or `restored` (the first turn on the session restored at boot). Tool invocations carry the harness's own tool id and, for a child agent, the parent's (`agentId: child:<id>`). A repeat of an errored call with the same input carries `retryOf`.
- **Skills.** `detectSkillUse` ([`skills.ts`](../../../packages/runtime/src/skills.ts)) recognises, per harness, the Claude `Skill` tool, skill-file reads (`Read`, and read-style `Bash`/`shell` commands naming one `skills/<name>/SKILL.md`), and a typed `/name`. The outcome comes from the matching tool result: `attempted` then `loaded` or `failed`; an attempt still open at the end of the turn is `unknown`. The first `loaded` per agent, session, turn and skill is `counted`; later ones carry `duplicateOf`. On a load the runtime reads the `SKILL.md` it finds under the repositories' and the agent home's `.claude/skills`, `.agents/skills` and `.codex/skills` (bounded to 1 MiB) and records its sha256 and front-matter version (`versionEvidence: file_hash`); otherwise `unavailable`.
- **Accounting.** `llm.call` scope `call` (Claude Code's trace-only `model_call` events, merged by message id) is a `call_breakdown` with an `approximate` duration; scope `turn` (one per harness usage report) is the `turn_total`. `unavailable` lists token fields the harness did not report; `costUsd` is marked `harness_reported`. Sum `turn_total`, never both scopes. `trace.end.llmCalls` counts model calls when there are any, otherwise usage reports. Like `toolCalls`, `toolErrors` and `skillLoads`, it counts what the harness did, including events the cap dropped.
- **Trace-only harness events.** `model_call`, `child_tool_use` and `child_tool_result` (core `isTraceOnlyEvent`) go to `TurnQueue`'s `traceOnly` hook and nowhere else: not `turn.events`, `GET /v1/stream`, the cost record or `onTurnEnd`.
- **Bounded and best effort.** At most 2,000 events per turn (`trace.end` always closes the trace); durations capped at one day; maps and sets bounded. Every step is caught, including a throwing writer, a throwing clock and a throwing context submitter; a failed write is counted in `writeFailures` and leaves a `seq` gap. A trace never fails, blocks or reorders a turn. A queued turn that is aborted gets a `trace.start` and `trace.end` of its own; native auth renewals are not traced.
- **Private context.** With `context` (or `debug`) on, the tracer keeps the turn's request, the last five text replies and, per loaded skill, its description, and at the end builds one bundle (`pylot.context.v1`: bounded, credential-filtered, role/origin/availability/truncation/redaction flags). `DevboxRuntime`'s `contextSubmitter` posts it to the broker's `POST /v1/telemetry/context` with a 10 s bound; `trace.end.context` says `submitted`, `skipped` or `disabled`, and a `capture.status` line (`stored` or `failed` with a reason such as `broker_unsupported`, `timeout`, `submit_error`) follows when the submission settles. Debug capture adds bounded input and output excerpts for the listed tools only until `debug.until`.
- **Images.** The runtime is baked into each image. Capabilities: `telemetry.trace` (any traces) and `telemetry.capture` (v2 and capture settings). The CLI warns on `up --wait` when an image lacks them.
- **Queries.** CloudWatch Logs Insights queries: [CLI README, Telemetry](cli.md#telemetry). Export: `pylot devbox export`.
- **Gaps.** Skill detection is Claude Code (`Skill` tool, file reads, child agents) and Codex (file reads) only. Per-call `llm.call` is Claude Code only. A skill file read through an unrecognised command is not seen. The harness CLI version is not captured. The skill description comes from the file as found when the load completes. None of this has been run live by the tests: see [the acceptance procedure](../../maintainers/validation/telemetry-capture-acceptance.md).

## Configuration (`main.ts`)

| Env | Default |
|---|---|
| `RUNTIME_PORT` | `8080` |
| `RUNTIME_API_TOKEN` | unset (no extra auth) |
| `DEVBOX_BOOT_PAYLOAD` | unset; if set, boot starts immediately (local runs) |
| `DEVBOX_WORKSPACE` | `/workspace` |
| `DEVBOX_RUN_DIR` | `/run/devbox` (agent scratch for checkpoints; holds no credentials) |
| `DEVBOX_STATE_DIR` | `/var/lib/devbox` |
| `DEVBOX_BOOT_BUDGET_SECONDS` | `1200` |
| `DEVBOX_IDLE_PERSIST_SECONDS` | `300` |
| `DEVBOX_CODEX_PROXY_BACKEND` | `openai`; `chatgpt` is experimental |
| `DEVBOX_BAKE`, `DEVBOX_RECIPE_FILE` | unset; `1` bakes `/opt/devbox/recipe.json` at image build |
| `DEVBOX_BAKE_SECRET_ID`, `DEVBOX_HOST_SUFFIX` | unset; the secret for `bake.secrets`, the suffix for bake-time env |
| `DEVBOX_BAKE_BUDGET_SECONDS` | `3300` |
| `DEVBOX_BAKE_SECRET_VERSION` | unset; the pinned version of the `DEVBOX_BAKE_SECRET_ID` secret. A bake that reads the secret fails without it |
| `DEVBOX_DURABLE_USAGE` | unset; `1` makes each turn record wait for the broker to confirm storage |
