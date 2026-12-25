---
name: devbox-recipe
description: Write, convert or repair a pylot-devboxes recipe for the AWS route (a YAML file) so a coding agent can boot a repo, run its app and tests, and push work. Use when asked to "set up a devbox", "write a recipe", go from "devcontainer to devbox" (or from a Codex / Claude Code cloud setup script), or "make this repo agent-ready". Agent-agnostic; works for Claude Code and Codex in the first-release profile. Cloudflare recipes are a different format that this skill does not cover.
metadata:
  version: 2.17.0
---

# Devbox recipe

A devbox is done when an agent, starting cold, can **run the app, run the test
suite and push a branch** without asking anyone for anything. Booting is not
done. Write the recipe against that bar and prove it with the checklist at the end.

**AWS recipes only.** This skill describes the YAML recipe the AWS client
builds and boots. A Cloudflare recipe is a JSON entry in the Worker's
`PYLOT_CONFIG` with its own fields (`kind`, `profile`, `repo`, a 40-character
`ref`, `leaseSeconds`, `previewPort`, `secrets` as `RECIPE_*` bindings) and no
Dockerfile, services or hooks: nothing below applies to it. See
[Recipes and credentials](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/handbook/cloudflare.md#recipes-and-credentials).

Fields: `RecipeSchema` in [`packages/core/src/recipe.ts`](https://github.com/fellowship-dev/pylot-devboxes/blob/main/packages/core/src/recipe.ts) wins over this skill.
Always finish with `pylot devbox recipe validate <file>`.

## Lifecycle you are writing for

```
image build ── Dockerfile (system packages only: no repos, no secrets)
   │           source: bake → repos archived in, services started, bake.script runs,
   │                          snapshot taken (running processes + data included)
boot ───────── credentials → clone (or fast-forward baked repos) → services
               → hooks.setup (first boot; clone only) → hooks.start
               → hooks.ready (readiness check, retried; only if configured) → ready
resume ─────── native: same VM, processes intact → hooks.start
               past the lifetime cap: fresh devbox, WIP branch + agent session restored,
               database rows NOT restored
```

Hooks and the agent run as the unprivileged `devbox` user (uid 1000); service
start commands run as root, before the hooks. **A baked image skips the setup
hook**, so per-boot secret work goes in the start hook. Everything shares one
boot time budget.

## Procedure

1. **Inspect the repo.** `.devcontainer/`, `docker-compose*.yml`, `Procfile*`,
   `bin/setup`, `Makefile`, version files, lockfiles, `AGENTS.md`/`CLAUDE.md`, any
   cloud setup script, and CI workflows: CI is the most honest list of what tests
   need (DB, browsers, env flags); the devcontainer lists system packages.
2. **Pick the base image.** Official language image on Debian, matching the
   repo's pinned version: `node:22-bookworm-slim`,
   `python:3.12-slim-bookworm`. It must be glibc (no Alpine) and arm64-capable.
   Pin the patch version the repo uses.
3. **List services.** Only what the app or tests need locally: usually
   `postgres`, `redis`. Their binaries go in the image; the `services` list only
   starts them. Third-party APIs are not services.
4. **List secrets by name, and choose each one's visibility.** Read the code and
   config for what must be real (decrypt keys, test-mode API keys, private
   registry tokens). Put names in `secrets`; values live in the broker, set by
   the operator from a private file (`pylot secrets set KEY --recipe <name> --file <path>`).
   Everything else is plain `env`. A secret sent as a header to one HTTP API
   whose base URL the app can change (Stripe, OpenAI-compatible, internal APIs)
   should be `proxy`: the agent then never sees the value, only a local base
   URL. Keep `env` for anything the code must hold itself (decrypt keys,
   database URLs, signing secrets, registry tokens).
5. **Choose clone vs bake.**
   - `clone` (default): fresh code every boot, slower. Use when setup needs
     secrets, or the schema changes often.
   - `bake`: schema load + seed run at build and land in the snapshot; boot avoids repeating that work. Use when the seed is slow and needs no secrets. Rebuild whenever the
     lockfile or schema changes.
6. **Write hooks** in the first repo: `.devbox/setup.sh` (once), `.devbox/start.sh`
   (every boot and resume), and `.devbox/bake.sh` for bake. All idempotent.
7. **Set env and ports.** Allow the devbox host in the framework's host
   allowlist via `${DEVBOX_HOST_SUFFIX}`; list the app port in `ports`.
8. **Set `git.author`** to the identity the repo's owner requires for commits.
9. **Verify** with the checklist. Record the phase timings from `logs`.

## Recipe template

```yaml
# recipes/web.yaml (name must match the file name)
name: web
description: Web app with Postgres and Redis
repos:
  - repo: example-org/web          # first repo = where hooks run
    # clone: { sparse: [app, config] } # see "Cloning large repos"
  # - repo: example-org/private-lib  # private git deps must be claimed here
  #   path: private-lib
image:
  dockerfile: web.Dockerfile       # relative to this recipe; wins over base/steps
  # base: node:22-bookworm-slim
  # steps: ["RUN apt-get update && apt-get install -y --no-install-recommends libpq-dev"]
source: clone                      # or bake
# bake: { script: .devbox/bake.sh, secrets: false }
services: [postgres, redis]
env:
  NODE_ENV: development
  PGHOST: localhost                # trust auth on loopback; see Dockerfile
  PGUSER: postgres
  APP_ALLOWED_HOSTS: ${DEVBOX_HOST_SUFFIX}
ports: [3000]
hooks:
  setup: .devbox/setup.sh
  start: .devbox/start.sh
  ready: .devbox/ready.sh          # exit 0 = app healthy; retried until readyTimeoutSeconds (default 120)
  # readyRun: curl -fsS http://localhost:3000/health   # inline alternative (also setupRun, startRun)
secrets:                           # or a plain list of names, all env: [CONFIG_DECRYPT_KEY]
  CONFIG_DECRYPT_KEY: env          # exported to hooks, services and the agent
  PAYMENTS_TEST_KEY:               # never leaves the runtime's credential proxy
    proxy:
      host: api.stripe.com         # https only; no scheme, no path
      baseUrlEnv: STRIPE_API_BASE  # = http://127.0.0.1:<port>/s/PAYMENTS_TEST_KEY
      # header: x-api-key          # default authorization
      # scheme: ""                 # default Bearer for authorization, none otherwise
# github: proxy                    # default; helper = legacy, the agent can read the token
harness:
  default: claude                # claude | codex
  # install: [claude, codex]     # CLIs baked into the image; default: `default` plus any harness named in models/versions/codexBackend
git:
  author: { name: Example Bot, email: bot@example.com }
resources: { vcpu: 2, memoryMiB: 2048 }   # start small (see Disk budget); diskGiB defaults to 8
idleSuspendSeconds: 900
```

`diskGiB` defaults to 8; see [Disk budget](#disk-budget) before raising it.

`harness.install` lists the harness CLIs the image carries. Left out, it is
`harness.default` plus any harness named in `harness.models` or
`harness.versions` (an explicitly written `codexBackend` also names codex), so a plain Claude recipe gets a Claude-only image (about
389 MB smaller than one with Codex; Codex alone is 245 MB smaller). An explicit
list must include every harness the recipe uses. `build` prints the set, and
`up --harness <x>` on a build without `x` exits 2 before booting anything:
name `x` in `install` (or in `models`) and rebuild. Builds made before the set
was recorded count as having both.

## Disk budget

On Lambda MicroVMs, disk follows the memory baseline tier (there is no disk
field), and `diskGiB` (default 8, maximum 32) makes the provider pick the
smallest tier that covers it:

| Baseline `memoryMiB` | Disk |
|---|---|
| 512 / 1024 / 2048 | 8 GB |
| 4096 | 16 GB |
| 8192 | 32 GB |

A larger tier costs more per box and uses more of the account's per-region memory
quota (8 GiB at baseline) (a 4096 box halves concurrency against 2048). Raise
`diskGiB` only when a measured working set needs it, and say why in a recipe
comment. The value applies on the next `build`.

**Pick the smallest memory baseline that works.** The baseline is fixed by the
image at `build` (changing `memoryMiB` needs a rebuild, not a new `up`), and
a VM can burst well above it (the cost table assumes up to 4x). 1–2 GiB
baselines have run Rails, Postgres, Redis and a full RSpec suite. Start
small, raise it only after a measured failure, and remember that every box
counts its baseline against the account's memory quota, so smaller boxes
mean more parallel boxes.

**Measure, don't guess.** Boot, then prompt the agent to run `df -h /` and
`du -xh -d2 /workspace ~ /opt/devbox | sort -rh | head` and report the output.
A Next.js + Strapi app uses about 3 GB at boot: base OS ~0.6 GB, the provider
layer `/opt/devbox` ~0.8 GB, `~/.npm` ~0.2 GB, `node_modules` ~0.75 GB,
`.next` and `.git` under 0.1 GB each. 8 GB is ample for that.

In priority order, when a box runs out of disk:

1. **Large files committed to the repo** are the usual cause. Never commit
   generated artifacts, archives or large binaries: put them in object storage
   and keep a small manifest or hash in git. GitHub warns at 50 MB per file,
   blocks at 100 MB, and repos should stay well under ~1 GB. One repo with
   ~8 GB of committed run archives (≈17 GB full clone) filled a 16 GB box.
2. **Clone less:** a blobless partial clone, a sparse checkout of only the
   paths the task needs, shallow only for throwaway boxes. Set these with the
   repo `clone` options (see Cloning large repos).
3. **Bake lean, in the same step that installs:** `npm ci && npm cache clean
   --force` (~200 MB), `pip install --no-cache-dir`, apt
   `--no-install-recommends` plus `rm -rf /var/lib/apt/lists/*`, remove
   `.next/cache` after `next build`, skip fixtures and outputs the box does not
   need, and use a slim glibc base. `.gitattributes` `export-ignore` keeps paths
   out of the `git archive` bake source.

### Cloning large repos

Every repo is a **blobless partial clone** by default (`clone.filter:
blob:none`): full history and trees, file contents downloaded only when
checked out or read. `git log`, `blame`, `push` and opening PRs work as usual,
and checkpoints and restores are unchanged. Tune it per repo:

```yaml
repos:
  - repo: example-org/monorepo
    clone:
      sparse: [apps/web, packages/ui]   # cone mode: these dirs + files at the root and in their parents
  - repo: example-org/data-heavy
    clone:
      sparse:                          # non-cone: gitignore-style patterns, in order
        patterns: ["/*", "!/.procedure-output/", "/.procedure-output/invocations/"]
  - repo: example-org/ci-only
    clone: { filter: tree:0, depth: 1 }
```

- **Sparse** when the repo holds big generated or archived dirs the agent does
  not need. The clone is `--no-checkout`, then `sparse-checkout set`, then
  `checkout`, so unmatched blobs are never downloaded and never fill the disk.
  Paths outside the checkout survive checkpoints untouched. Prefer cone mode
  (plain directories); use `patterns` only when you must exclude part of a
  directory you otherwise include. If a hook already runs
  `git sparse-checkout`, move its patterns here: in a hook it runs after
  the clone has already downloaded everything.
- **`filter: tree:0`** also defers trees: smallest clone, but history walks
  (`log -- path`, `blame`) fetch a lot. **`filter: none`** is a full clone.
- **`depth`** makes a shallow clone. Only for throwaway or CI-like boxes:
  merge-base, rebase and pushes of branches that need older history break.
- **Bake:** a cone `sparse` list also trims the archive baked into the image;
  `patterns` do not (the image keeps the full tree, boot applies them).

## Dockerfile templates

System packages, language deps that need no secrets, browsers. The provider
appends its own layer (runtime, Node, harness CLIs, `devbox` user); never write it.

```dockerfile
FROM --platform=linux/arm64 node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential git curl ca-certificates pkg-config libpq-dev \
      postgresql postgresql-contrib redis-server \
  && rm -rf /var/lib/apt/lists/*
# The built-in service starts Debian's registered cluster, not a custom PGDATA.
# Trust only local sockets/loopback inside this isolated development VM.
RUN printf 'local all all trust\nhost all all 127.0.0.1/32 trust\nhost all all ::1/128 trust\n' \
      > /etc/postgresql/15/main/pg_hba.conf
# No app dependency install here: repos and lockfiles are absent at image build.
```

- **Node:** `FROM --platform=linux/arm64 node:22-bookworm-slim`; add `git`,
  build tools for native modules; enable `corepack` if the repo pins pnpm/yarn.
- **Python:** `FROM --platform=linux/arm64 python:3.12-slim-bookworm`; add
  `build-essential libpq-dev`; install `uv` or the repo's tool, not the deps.
- **Browser tests:** install the Chromium system libraries here
  (`npx playwright install-deps chromium` emits the list) and the browser itself
  here too, pinned, so no boot downloads a browser.

## Hook templates

The following scripts are **application-owned examples**, not built-in commands.
Create them in the first repository and implement its actual install, database
preparation, migration and process-start operations. `prepare.sh` must prepare
both development and test databases, use repeatable seeds and be idempotent.
`start-app.sh` must keep existing healthy processes, fully detach new processes,
bind the app to `0.0.0.0:3000` and consume `APP_ALLOWED_HOSTS` if the application
needs a host allowlist. This environment variable is an example app convention,
not a framework feature or a runtime-enforced network policy.

`.devbox/setup.sh`, first boot only (recipe secrets are available):

```sh
#!/usr/bin/env bash
set -euo pipefail
bash .devbox/install.sh          # e.g. npm ci against the repo's lockfile
bash .devbox/prepare.sh          # create/migrate development and test DBs; seed safely
```

`.devbox/bake.sh`, build time for `source: bake`: use those app-owned scripts
only when they do not need secrets or write to external systems. Prefer loading
a current schema for a new database over replaying migrations with historical
external side effects. The local provider has no build snapshot and does not
run this bake hook at build time.

`.devbox/start.sh`, every boot and native resume:

```sh
#!/usr/bin/env bash
set -euo pipefail
bash .devbox/prepare.sh          # idempotent; picks up schema changes after a bake
bash .devbox/start-app.sh        # starts only missing app/worker processes; returns
for i in $(seq 1 60); do
  curl -fsS http://localhost:3000/health >/dev/null && exit 0
  sleep 1
done
echo "app did not answer on :3000" >&2
exit 1
```

Implement `/health` in the application or replace it with the app's actual health
route. The start hook must return after confirming liveness; background and
detach long-running processes within `start-app.sh`.

`.devbox/ready.sh`, the readiness check, after the start hook: exit 0 only when
the app really serves (a health route that touches the database catches a
pending migration; a bare port check does not). The runtime retries it every 2 s
until `hooks.readyTimeoutSeconds`; the box is `ready` only once it passes, and
otherwise reports an app failure that stays diagnosable:

```sh
#!/usr/bin/env bash
set -euo pipefail
curl -fsS http://localhost:3000/health >/dev/null
```

Without a readiness check, `status` shows `app: unchecked`: `ready` then only
means the start hook exited 0.

## Verification checklist

Run all of it; report the evidence, not the intent.

Authoring and inspection stay on the CLI: `recipe validate`, `build`, `builds` and `forward`. Booting, prompting, waiting, reading logs, suspend/resume and cleanup follow the `pylot-cli` skill: its MCP tools when your host has them, its CLI commands otherwise. Use that skill for the how; this list says what must be true. Clean up only the devbox ids you booted.

- [ ] `pylot devbox recipe validate recipes/<name>.yaml` exits 0.
- [ ] `pylot devbox recipe sync` registers the recipes directory's secret
      declarations (names only); build and up refuse a recipe whose declaration
      the broker has not registered.
- [ ] `pylot devbox build <name> --wait` succeeds; `builds <name>` lists it. On a
      failure, `build --wait` prints the failed bake step, command, exit code
      and output tail; `builds <name> --logs <version>` has the full output.
- [ ] A devbox booted from the new build reaches `ready` with `app: verified`
      (a readiness check passed); `status` shows each boot phase's duration,
      none near the boot budget. If boot fails, the printed failure names the
      stage, command and log tail; a VM that died before its runtime started
      shows the provider's reason instead (`up --wait` retries "terminated
      before it started" once).
- [ ] App liveness: the health URL answers inside the box, and from outside on
      a listed port without a host-authorization error.
- [ ] Tests: have the agent run a small subset of the real suite (one unit, one
      integration file); read back actual counts and exit code, not its summary.
- [ ] Browser tests, if any: one system/e2e spec passes headless.
- [ ] Git: the agent commits and pushes a scratch branch; author matches `git.author`.
- [ ] PR: the agent runs `devbox-pr create --repo <owner/name> --head <branch>
      --title "..." --draft` and prints a PR URL (the broker opens it; the agent
      holds no GitHub token). Close the scratch PR.
- [ ] Suspend and resume it, then check its status and the health URL again.
- [ ] Terminate the devbox you booted and verify it is gone. Delete the scratch branch.

## Operational constraints

- **arm64.** The MicroVM substrate is arm64. Add the target platform to lockfiles that pin platforms and commit the change.
  Prebuilt binary downloads must be the `aarch64` / `linux-glibc` build; native
  npm/pip modules need build tools. No Alpine: musl breaks gems, wheels, browsers.
- **Host allowlists.** The endpoint host is
  `<uuid>.lambda-microvm.<region>.on.aws`. Dev servers reject it until allowed:
  configure the application's host allowlist from `${DEVBOX_HOST_SUFFIX}` using
  the matching semantics its framework requires. Bind to
  `0.0.0.0`, not `localhost`.
- **Root vs `devbox`.** Postgres refuses root: the built-in service uses
  `runuser -u postgres` and needs an initialised `PGDATA` (Debian: also put
  `/usr/lib/postgresql/<v>/bin` on `PATH`). Connect over `localhost`; Debian's
  socket dir may not exist. Or run a `devbox`-owned cluster from the start hook
  (`initdb -D ~/pgdata`, socket in `/tmp`). Claude Code refuses root.
- **Secrets never go in the image.** No `ENV`/`ARG`/`RUN` with values in the
  Dockerfile. `bake.secrets: true` writes secrets into the snapshot; use it only
  when there is no alternative and say so.
- **Secrets the agent can read.** `env` secrets are environment variables the
  agent can see. Use test-mode keys only; never production keys. `proxy`
  secrets are not readable, but the agent can still *use* them through the
  proxy, so the same rule applies to what they can do. The app must read the
  base URL from `baseUrlEnv` (many SDKs take a base URL option or env var);
  hooks and bake scripts see only that URL, never the value, and a bake has no
  proxy at all. Native model subscription credentials intentionally enter the VM
  for their harness; reusable GitHub tokens remain behind the credential proxy.
- **Private dependencies.** Repos are absent at image build, and git
  authenticates (through the credential proxy) only for repos claimed in
  `repos`, over `https://github.com/` or `git@github.com:` URLs (both are
  rewritten to the proxy). Install private packages in the setup hook (or
  bake), claim private git deps in `repos`, and pass private registry tokens as
  named `env` secrets.
- **Git LFS** goes through the same proxy for claimed repos (fetch, pull and
  push; `git lfs lock` is not supported). Install `git-lfs` in the image and
  run `git lfs install --system` in the Dockerfile; clones then smudge LFS
  files. A baked archive keeps pointer files until `git lfs pull` at boot.
  An `lfs.url` in `.lfsconfig` pointing off github.com bypasses the proxy and
  runs unauthenticated.
- **Database preparation.** Load a current schema for fresh databases; migrate
  existing baked databases in the start hook. Prepare a separate test database.
  Check how your app treats an empty `DATABASE_URL`; unset it if it would override
  the intended local configuration.
- **Seeds and jobs hit real third parties** (payment sandboxes, search indexes)
  with shared dev keys. Prefer a stub/offline flag; else know what the box writes to.
- **Browser downloads at boot** cost minutes per boot; install them in the image.
- **Time budget.** Measure build and boot phases for the actual recipe. Put
  slow, secret-free setup in a bake where supported. Keep setup under the boot
  budget or the box lands in `failed`; no generic timing guarantees apply.
- **Idle and lifetime.** `idleSuspendSeconds` auto-suspends; `maxLifetimeSeconds`
  (≤ 8 h) counts suspended time. Past the cap the database is fresh again, so
  hooks must rebuild state, and work survives only as the pushed WIP branch.
- **Snapshots capture what runs.** Anything alive at build `/ready` (processes,
  data, memory) is in the image. Don't bake anything you would not ship.
- **Authorship.** Commits use `git.author`; the GitHub App (or token) only pushes. Set it
  to whatever identity the repo owner requires.
- **Bake runs without `.git`.** Repos are archived in, so `git checkout`,
  `git describe` and similar fail during a bake. Restore files with the
  package manager or plain copies instead.
- **Boot makes the tree match the recipe ref.** Tracked files that differ are
  reset, and untracked files that are not gitignored are removed (`git clean
  -fd`, never `-x`): later files when the ref is older than the bake, files
  deleted upstream since the bake, and anything the bake wrote outside
  `.gitignore`. Gitignored files (`node_modules`, build caches, decrypted
  config, `log/`, `tmp/`) stay. The clone phase logs a warning naming the
  paths. A tree that already matches is not touched. If a file-watching
  development server sees a reset, it restarts and the port can 502 for
  minutes. Keep bake output in gitignored files, or commit the generated
  files to the repo.
- **Booting a specific or historical commit.** Bake from that commit: set the
  repo's `ref:` to the SHA (or a tag or branch at it), `build --wait`, then
  `up --build <id>`. The image then equals the ref. Do not reuse a newer bake
  and rely on the boot sync to go backwards: dependencies, schema and baked
  data belong to the newer commit, even though the files now match the ref.
  One bake per ref costs a build each (several minutes for a Rails app) and
  counts against the image version quota, so keep refs few or batch them. To
  hide a later solution from the agent, push only the base commit to the repo
  the recipe points at: boot fetches only `ref` and its ancestry, but other
  refs on the remote stay fetchable, so audit turns for `git fetch` or
  `ls-remote` when that matters.
- **Build failures.** Lambda reports a failed bake as "Ready hook check failed
  (HTTP 5xx)"; `build --wait` then reads the build log and prints the bake
  step, command, exit code and redacted output tail, and every bake command's
  output is in `builds <name> --logs <version>`. Still make the bake fail
  early and loudly (`set -euo pipefail`, no `|| true` on seeds).
- **Inline hooks.** Hook paths are files in the first repo; for repos you
  cannot commit to, use `hooks.setupRun`, `hooks.startRun` and
  `hooks.readyRun` (inline bash, run after the file of the same stage), like
  `bake.run`.
- **A failed hook or readiness check is repairable in place.** The box stays
  up with `exec` and `prompt` working; repair it, then `pylot devbox rerun <id>
  <setup|start|ready> --wait` (see the `pylot-cli` skill). Fix the recipe
  afterwards; pylot never resets data or migrates for you.
- **Missing hook = silent no-op.** A wrong `hooks` path is skipped; check `pylot devbox logs <id>`.
- **PRs go through the broker.** There is no `gh` token in the VM, and
  `api.github.com` calls from the agent are unauthenticated. Tell the
  agent (in `AGENTS.md`/`CLAUDE.md` or the prompt) to push its branch and run
  `devbox-pr create --repo owner/name --head <branch> --title "..." [--body-file f]`.
- **No TTY.** Hooks never prompt: pass `-y`, `--no-input`, `CI=1`.
- **Hooks run as `devbox`, not root.** They inherit the image `ENV` (e.g.
  `GEM_HOME`, `BUNDLE_PATH`), but the directories behind it must be writable by
  `devbox`: `chmod -R a+rwX /usr/local/bundle` (or the language's equivalent) in
  the Dockerfile when the bake installs dependencies.
- **Long-running processes in a bake** (app server, workers) must be fully
  detached (`setsid nohup … < /dev/null &`) and the bake should wait for a real
  health check before exiting. They can then be captured in the build snapshot
  where the provider supports snapshots.
- **Credentials pasted with literal `\n`** (PEM keys from `.env` files) are
  normalised by the broker, but check other tools in your hooks for the same.

## Translating an existing setup

| Source | Devbox recipe |
|---|---|
| devcontainer `image` / `build.dockerfile` | `image.base` / `image.dockerfile` (drop `FROM` arch assumptions; add `--platform=linux/arm64`) |
| devcontainer `features` | install the same thing as Dockerfile `RUN` steps (features are not supported) |
| devcontainer `onCreateCommand` / `updateContentCommand` (prebuild-time) | `bake.script` if it needs no secrets, else `hooks.setup` |
| devcontainer `postCreateCommand` | `hooks.setup` |
| devcontainer `postStartCommand` | `hooks.start` |
| devcontainer `postAttachCommand`, `customizations` | drop (no editor attaches) |
| devcontainer `forwardPorts` | `ports` |
| devcontainer `containerEnv` / `remoteEnv` | `env` (values) or `secrets` (names) |
| devcontainer `secrets` (recommended) | `secrets` |
| devcontainer `dockerComposeFile` services | `services` + binaries in the image (no sidecar containers) |
| Codex setup / install script | `hooks.setup`, or `bake.script` when it is cacheable and secret-free |
| Codex maintenance script (legacy) / start skill (current) | `hooks.start` |
| Codex env vars / secrets | `env` / `secrets`. Codex hides secrets from the agent (setup-only, or proxy placeholders); here mark HTTP API keys `proxy`, and use test-mode keys for the `env` rest |
| Codex internet access / allowed domains | not enforced yet (egress allowlist is [ADR 0005](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/decisions/0005-egress-gateway.md)) |
| Claude Code web setup script (root, cached snapshot) | `hooks.setup` or `bake.script`; it runs as `devbox`, not root, so move root-only steps into the Dockerfile |
| Claude Code `SessionStart` hook | keep it in the repo; it runs in a devbox too. It gates on `CLAUDE_CODE_REMOTE`, which a devbox does not set |
| Claude Code network level / network secrets | allowlists are not enforced yet ([ADR 0005](https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/decisions/0005-egress-gateway.md) v2); GitHub and `proxy` recipe secrets are injected outside the agent's reach; native model credentials are held by their harness |
| `AGENTS.md` / `CLAUDE.md` | keep in the repo; the harness reads it. It owns *how to test*; the recipe only makes the environment exist |
