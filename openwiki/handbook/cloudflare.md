---
type: guide
title: "Pylot Cloudflare provider"
description: Install the Cloudflare preview, share one Claude setup token, and operate isolated devboxes.
sources:
  - resource: repo://recipes/cloudflare-public.json
  - resource: repo://scripts/check-public-recipe.mjs
  - resource: repo://packages/providers/cloudflare/provider.mjs
  - resource: repo://packages/providers/cloudflare/preview.test.mjs
  - resource: repo://packages/providers/cloudflare/wrangler.json
  - resource: repo://packages/providers/cloudflare/recipes.mjs
  - resource: repo://packages/providers/cloudflare/worker.mjs
  - resource: repo://packages/providers/cloudflare/inference.mjs
  - resource: repo://packages/providers/cloudflare/install.mjs
  - resource: repo://packages/providers/cloudflare/operators.mjs
  - resource: repo://packages/providers/cloudflare/usage.mjs
  - resource: repo://packages/providers/cloudflare/skills.mjs
  - resource: repo://packages/providers/cloudflare/bakes.mjs
  - resource: repo://packages/providers/cloudflare/boxes.mjs
  - resource: repo://packages/providers/cloudflare/guest.mjs
  - resource: repo://packages/providers/cloudflare/fixture/hook.sh
  - resource: repo://packages/providers/cloudflare/build-cli.mjs
  - resource: repo://packages/providers/cloudflare/cli.mjs
  - resource: repo://packages/providers/cloudflare/push.mjs
  - resource: repo://packages/providers/cloudflare/github-app.mjs
  - resource: repo://packages/core/src/usage-export.ts
  - resource: repo://packages/runtime/src/server.ts
  - resource: repo://packages/runtime/src/exec.ts
---
# Pylot Cloudflare provider

Run several private Pylot devboxes through one `pylot-cloudflare` Worker on
Cloudflare Workers Paid. Every devbox has its own Durable Object, Linux AMD64
Container, filesystem, and expiring runtime session. The default limit is four
concurrent standard-1 Containers with 12-minute leases. Stopping a devbox
releases its slot and its runtime and broker tokens.

See [detached guest turns, safe submission retries, cancellation and experimental Codex custody](cloudflare-codex.md) for the source companion.

## First devbox on Cloudflare

This is the shortest route from an empty account to one devbox started and
stopped. Each step links to the section that explains it.

Check these before you deploy anything.

- **Account.** A Cloudflare account on the Workers Paid plan with Containers,
  and approval to spend on it. [Usage and costs](#usage-and-costs) gives the
  plan fee, the included allowances and the rates after them. **The Workers
  Free plan does not work.** On a free account (tested December 23, 2026,
  Wrangler 4.176.2) `wrangler deploy` uploads the Worker, then stops with
  "… Container application settings were not fully applied. Re-run the same
  `wrangler deploy` command …". The message suggests re-running, but the
  cause is the plan: `wrangler containers list` answers "… Deploying
  containers requires the Workers Paid plan." Upgrade the plan and deploy
  again, or remove the uploaded Worker with
  `wrangler delete --name pylot-cloudflare`.
- **A second Worker on one account.** `wrangler deploy --name …` is not
  enough. On an account that already had a Worker deployed from this file
  (tested December 23, 2026, Wrangler 4.176.2), the deploy stopped three
  times with the same "not fully applied" message as on the free plan. Here
  the cause is the name: Wrangler's log says "An application with the name
  pylot-cloudflare-ponydevbox already exists in this account". The
  container application took its name from `name` in `wrangler.json`, not
  from `--name`. Deploy the second Worker from a copy of the directory
  with `name` changed in its `wrangler.json`.
- **Removing a Worker.** In the same test, `wrangler delete` removed the
  Worker and left its container application, named after the Worker
  (`NAME-ponydevbox`). Find its ID with `wrangler containers list` and
  remove it with `wrangler containers delete ID`. Delete only the
  application named after the Worker you removed: after a failed second
  deploy, the one listed belongs to the first Worker.
- **Tools.** Bash, Node.js 22.19 or newer, npm and Wrangler 4.172.1 or newer
  ([Setup](#setup) step 1 installs it) on the machine you operate from. The
  Worker configuration names no image to build, so Docker is needed only to
  build the source fixture image.
- **No clone.** The release package installed in step 1 carries the Worker,
  the installer and the public recipe file. Only the
  [manual walkthrough](../guides/public-demos.md#before-allocating-anything)
  needs a clone of this repository.
- **No model login for the first box.** The `runtime-probe` recipe below
  runs commands only. A Claude login is needed from step 5 on.
- **Limits.** A default box is one standard-1 Container with a 12-minute
  lease. The lease starts when the box is allocated, nothing extends it, and
  the Worker stops the box when it ends. One full lease uses 0.8 of the
  plan's 25 included GiB-hours of memory. The Worker runs at most four boxes
  at once.

1. Install the CLI and Wrangler with [Setup](#setup) step 1. The Wrangler
   commands below read the Worker name from the `wrangler.json` in the
   package's `cloudflare` directory, so run them there.
2. Sign in, deploy the Worker, install the selector and import the operator
   token with [Setup](#setup) step 2. The installer
   generates the operator token. You do not create one by hand.
3. In the same shell, list the recipes the Worker serves.

   ```sh
   pylot devbox --provider cloudflare recipes
   ```

   A new Worker lists `pony`, `claude-pony` and `runtime-probe`. If `pylot`
   is not found or rejects `--provider`, run `hash -r` in Bash or `rehash`
   in zsh. In a new shell, first repeat the line for a new shell from
   [Setup](#setup) step 1, and use the box ID itself for `$id` below.
4. Start a box, check it and stop it.

   ```sh
   id=$(pylot devbox --provider cloudflare up runtime-probe --wait)
   pylot devbox --provider cloudflare status "$id"
   pylot devbox --provider cloudflare down "$id"
   pylot devbox --provider cloudflare status "$id" --json
   ```

   `up --wait` prints the box ID once the box is ready. It stops waiting
   after three minutes, or up to four if it first had to wait for a free
   slot. A box that started keeps running until `down` or the end of its
   lease. `status` prints the recipe, the state and when
   the lease ends. `down` prints the ID followed by `terminated`. The last
   command should show `"state": "terminated"`. If the wait fails, take the
   ID from the error, or from the `Starting` line that `up` printed first,
   and use it with `status` and `down` if a box may have started.
5. For a model turn, store the Claude token with [Setup](#setup) step 3 and
   continue at [Use it](#use-it) with `claude-pony`. The guest of a direct
   Claude box [can use and read that login](../reference/credential-support.md#can-the-guest-use-the-model-login).
6. For the OpenSEO example and `try --live`,
   [set the recipe map and usage account](#set-the-recipe-map-and-usage-account).

## Setup

Use Node.js 22.19 or newer, npm and Wrangler 4.172.1 or newer for this setup.
Current Wrangler releases refuse an older Node.js.
`pylot-cli` 2.9.0 lacks the Cloudflare companion. **HUMAN STEP** marks what
only the person can do: an agent stops there, says what to do and waits.

1. Install the CLI for your user in Bash.

   ```bash
   prefix="$HOME/.local/share/pylot-preview" &&
   npm install --global --prefix "$prefix" pylot-cli@2.26.0 &&
   export PATH="$HOME/.local/bin:$prefix/bin:$PATH" &&
   export PYLOT_UPSTREAM="$prefix/bin/pylot" &&
   cd "$prefix/lib/node_modules/pylot-cli/cloudflare" &&
   node check-public-recipe.mjs claude-openseo
   ```

   Expect `"evidence":"plan"`. This step creates no cloud resources.
   For the GitHub release, [download with curl and verify the checksum](agent-install.md#verify-the-download-before-installing), then install the local file in place of `pylot-cli@2.26.0`.
   To build from source, run `npm ci && npm run build && npm run pack:cli`
   from the repository root. Replace `pylot-cli@2.26.0` in the block with the
   tarball's absolute path, for example
   `"/absolute/path/to/pylot-devboxes/dist/pylot-cli-2.26.0.tgz"`.
   The selector becomes available after the installer step below.

   Everything below uses the settings of this shell. **In a new shell, repeat
   this line first.** An agent that gets a fresh shell for each command puts
   it before every command.

   ```sh
   prefix="$HOME/.local/share/pylot-preview" && export PATH="$HOME/.local/bin:$prefix/bin:$PATH" PYLOT_UPSTREAM="$prefix/bin/pylot"
   ```

   Run `wrangler` and `node install.mjs`, and only those, in the package's
   directory:

   ```sh
   cd "$prefix/lib/node_modules/pylot-cli/cloudflare"
   ```

   Never put that `cd` before `push` or `git apply`. They work on the current
   directory, so return to your project first.

   If `wrangler --version` fails or prints less than 4.172.1, install Wrangler
   beside the CLI, which needs no administrator rights:

   ```sh
   npm install --global --prefix "$prefix" wrangler@4
   hash -r
   ```

   npm 12 may warn that it blocked the `esbuild` and `workerd` install scripts. With both blocked, `wrangler --version` and `wrangler whoami` still ran (tested December 27, 2026, Wrangler 4.177.0).

2. This step creates a **new Worker**.
   If you already have a Worker, skip this step and use the second-machine instructions below.
   For a second Worker on the same account, see [the prerequisites](#first-devbox-on-cloudflare).

   **HUMAN STEP:** `wrangler login` opens a browser, where the person signs in
   and approves. If their browser is on another machine, use
   `wrangler login --device`. `wrangler whoami` then lists their accounts with
   the ID of each, and the person confirms which one to use. Every
   `wrangler` command from here on needs that ID, `wrangler deploy` included:
   in a new shell, repeat the `export` too.

   ```sh
   wrangler login
   wrangler whoami
   export CLOUDFLARE_ACCOUNT_ID=CONFIRMED_ACCOUNT_ID
   ```

   **HUMAN STEP:** the Worker's URL needs the account's `workers.dev`
   subdomain, and a new account may have none. The person finds or chooses it
   under **Workers & Pages** in the dashboard
   ([Cloudflare's instructions](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)).
   An agent does not deploy until the person confirms that the subdomain
   exists. Without one, `wrangler deploy` asks a person whether to register it.
   When Wrangler detects a coding agent it does not ask: it tries to register
   a subdomain for the whole account, named after `package.json` or the
   current directory.

   Deployment uses paid Containers, so an agent also gets the person's yes to that.
   Replace the example URL with the Worker URL printed by deploy.

   ```sh
   wrangler deploy
   node install.mjs --origin https://pylot-cloudflare.YOUR-SUBDOMAIN.workers.dev
   wrangler secret bulk ~/.config/pylot-cloudflare/operator.json
   ```

   The installer generates one operator token and writes it to an owner-only
   file. The public Worker URL answers only requests with that token or an
   expiring devbox session token. The installer uses an opt-in selector and
   delegates ordinary commands to a `pylot-cli` executable.
   `PYLOT_UPSTREAM`, which step 1 sets, decides which one. Without it, the
   installer tries the package it came in, then the one linked by an earlier
   install, then `PATH`. It prints the version and directory it chose, and
   updates `pylotCliDir` in an existing profile. The 2.11.0 installer does
   neither and starts with the earlier link. If
   your shell cached the previous executable, stay in this shell and run
   `hash -r` in Bash or `rehash` in zsh.

   The selector installed with 2.11.0 or newer accepts `--provider cloudflare` or
   `--provider=cloudflare` anywhere after `devbox` and before a `--`.
   Selectors from 2.10.1 and earlier read it only as the two words right
   after `devbox`, and anywhere else the command goes to your existing Pylot
   and fails there. Rerunning `node install.mjs` replaces an older selector.

   **A second operator machine** gets its own token instead of a copy.
   On that machine, install the CLI as in step 1, sign Wrangler in to the Worker's account,
   install with a host name, then import that one binding from the same
   machine so the token never leaves it:

   ```sh
   node install.mjs --origin https://pylot-cloudflare.YOUR-SUBDOMAIN.workers.dev --operator WORKSTATION
   wrangler secret bulk ~/.config/pylot-cloudflare/operator.json
   ```

   The Worker accepts `DEVBOX_ACCESS` and every `DEVBOX_ACCESS_<NAME>` secret
   holding a 64-character hex token. Revoke one machine with
   `wrangler secret delete DEVBOX_ACCESS_<NAME>`; the others keep working.
   A machine already installed with `DEVBOX_ACCESS` keeps it. To give it a
   named token too, move its `~/.config/pylot-cloudflare` aside, reinstall with
   `--operator`, import the new binding, and delete `DEVBOX_ACCESS` once no
   machine reads it.
3. For Claude Code, the Worker needs a Claude token in the secret
   `CLAUDE_DEVBOX_OAUTH`. **HUMAN STEP:** the person runs `claude setup-token`
   in their own terminal, approves in the browser, and saves the token it
   prints, alone, in a private file outside any repository. An agent passes
   the file on without reading it:

   ```sh
   chmod 600 /absolute/path/claude-token.txt
   wrangler secret put CLAUDE_DEVBOX_OAUTH < /absolute/path/claude-token.txt
   ```

   The person deletes the file once a Claude devbox has answered a prompt.
   They can also skip the file: run `wrangler secret put CLAUDE_DEVBOX_OAUTH`
   in their own terminal and paste the token at the hidden prompt, or add it
   in Worker Settings as a **Secret**. Every direct `claude` recipe uses
   this single binding. The Worker removes pasted line wraps and checks
   the token format before it starts a Claude devbox. Each of those
   devboxes receives the token, and its guest
   [can use and read it](../reference/credential-support.md#can-the-guest-use-the-model-login).

## Upgrade a Worker

An upgrade replaces the Worker's code. Secrets stay, including the operator
tokens. **Plain-text variables do not, unless you pass `--keep-vars`**, and
that includes a `PYLOT_CONFIG` edited on the deployed Worker.

Run these commands in the package's `cloudflare` directory with
`CLOUDFLARE_ACCOUNT_ID` set, as in [Setup](#setup).

**Check the target first.** `name` in `wrangler.json` must be the first part
of the host in your profile's `origin`. A freshly installed package always says
`pylot-cloudflare`, also on a second operator machine. If they differ, correct
`name`, or every command below acts on another Worker. If `origin` is a custom
domain, take the name from the dashboard.

```sh
grep '"name"' wrangler.json
grep '"origin"' "$HOME/.config/pylot-cloudflare/profile.json"
```

1. Save what runs now, before you install anything. The first command prints
   the ID of the deployed version. Use it in the second.

   ```sh
   wrangler deployments status
   wrangler versions view VERSION_ID --json > "$HOME/pylot-worker-before.json"
   chmod 600 "$HOME/pylot-worker-before.json"
   pylot devbox --provider cloudflare recipes > "$HOME/pylot-recipes-before.json"
   cp wrangler.json "$HOME/pylot-wrangler-before.json"
   ```

   Keep the version ID for a rollback. `pylot-worker-before.json` holds the
   plain-text variables and only the names of the secrets. A `PYLOT_CONFIG`
   stored as a secret cannot be read back, so keep the file you loaded it from.
2. Install the new release with [Setup](#setup) step 1, then update the client.
   It keeps its profile and operator token.

   ```sh
   node install.mjs
   diff "$HOME/pylot-wrangler-before.json" wrangler.json
   ```

   The new package brings its own `wrangler.json`. Repeat every edit the `diff`
   shows, `name` first.
3. Let model turns finish (`turns ID` lists them), then deploy.

   ```sh
   wrangler deploy --keep-vars
   ```

   `--keep-vars` keeps the plain-text and JSON variables that `wrangler.json`
   does not set, and no other binding. One added in the dashboard, such as
   `CODEX_CUSTODY`, must be in `wrangler.json` before you deploy.
   `pylot-worker-before.json` lists them all.

   If the Worker was last changed in the dashboard, Wrangler shows what differs.
   It lists your variables as removed even with the flag. In a terminal it then
   asks whether to continue. Without one it deploys at once, so an agent
   compares the bindings first, and gets the person's yes for this step and for
   a rollback.

   **If the Worker was renamed after its first deploy**, its container
   application still has the old name. The deploy then stops with "… Container
   application settings were not fully applied. Re-run the same `wrangler
   deploy` …", and re-running fails the same way. The new code is already
   live. Find the application's name with `wrangler containers list`, set it as
   `"name"` in the `containers` entry of `wrangler.json`, and deploy again.
4. Check the versions and your recipes.

   ```sh
   pylot devbox --provider cloudflare version
   pylot devbox --provider cloudflare recipes | diff "$HOME/pylot-recipes-before.json" -
   ```

   Every recipe should still be there. A newer Worker can add fields to them.
   From 2.14.0, the first start of a box also deletes the entries of boxes that
   stopped more than 90 days ago. Save them before the upgrade if you need them.
   `version` is new in 2.13.0. It prints the client's version and the
   Worker's, and `worker unknown` for a Worker at 2.12.0 or older.
5. To go back, name the version from step 1.

   ```sh
   wrangler rollback VERSION_ID
   ```

   Always give the ID: each `wrangler secret put` also makes a version, so the
   previous one may already hold the new code. A version includes its variables
   and secrets, so a rollback also undoes later changes to them. Without a
   terminal, Wrangler does not stop to ask, even when secrets changed. Delete again
   any operator token you revoked since. A rollback also brings back variables
   lost to a deploy without `--keep-vars`. Cloudflare
   [refuses a rollback](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)
   across a change to `migrations` in `wrangler.json`. That list has been
   the same since 2.10.0.

   **From 2.14.0 or newer back to 2.13.0 or older, stop your boxes first**,
   and stop them again before you return to the newer release. Each side keeps
   its own list of boxes. A box started under the other release keeps running
   until its lease ends, but `ls`, `status` and `down` do not find it, and it
   does not count towards the limit. A box that was running at the upgrade to
   2.14.0 still counts towards the limit after the rollback until `ls` or
   `status` checks it, or its lease ends.

**Boxes that are running.** In our tests a running command and booting boxes
survived a code upload and a settings change. A model turn during an upload
has not been tested.

**Old code for a short while.** After a deploy or a rollback, any command can
still be answered by the previous code, `version` and `recipes` included. About
5 seconds after a rollback in our test, `version` still printed the newer
release. The parts that keep state, which are the registry and each box's own
object, took about a minute in our test and can take up to five by Wrangler's
default. Wait and check again before you act on the answer. During the
upgrade to 2.14.0 or newer, `ls`, `status` and `down` can answer HTTP 500 in
that time, while `up` still starts boxes. Start none for five minutes after the
deploy.

## Private skill telemetry

For client and selector removal see [local removal](agent-install.md#update-and-remove-local-integrations).

Skill reporting is off without an activation time. This is a Worker-wide operator choice, independent of the AWS CLI telemetry flag. Tell users before enabling it. For a deployment with a digest-pinned compatible runtime, set
`PYLOT_SKILL_TELEMETRY_SINCE` to the UTC activation instant with milliseconds.
New Claude and Codex boxes report skill observations and trace summaries to
the existing private registry. Export with the existing operator access:

```sh
pylot-cloudflare devbox export --all --format json --limit 1000 \
  --from 2026-12-21T00:00:00.000Z --to 2026-12-22T00:00:00.000Z --allow-partial
```

The export reports the pre-activation gap and missing finished-turn summaries.
It excludes prompts, responses, tool arguments, results, and private context.
A failed load contributes no use. The registry retains observations after the
box terminates, and retrying a report keeps the same records. To stop, remove
`PYLOT_SKILL_TELEMETRY_SINCE` and redeploy the Worker. This closes report and
export routes. Replace existing boxes to stop attempts from old runtimes.
The operator's registry stores skill names, IDs, outcomes, timestamps and
turn summaries. The 90-day stopped-box inventory limit does not purge these
rows. Skill and usage ledgers have no automatic expiry or per-user erase
command. Arrange deletion with the registry owner before opting in if you
require a deadline. Retiring registry storage affects other users and accounting.
Stopping skill reporting leaves service-side turn accounting in place.
Removing a client neither deletes these records nor stops running boxes.
The client sends requested operations to the configured Worker. The guest
reports to its broker. Nothing goes to the Pylot maintainers unless a person
turns on [usage counts](../reference/usage-counts.md) at a terminal.

## Use it

```sh
pylot devbox --provider cloudflare recipes
id=$(pylot devbox --provider cloudflare up claude-pony --wait)
pylot devbox --provider cloudflare prompt "$id" 'Summarize this repository.'
pylot devbox --provider cloudflare down "$id"
```

The selector installed with 2.11.0 or newer can default to Cloudflare. With
`export PYLOT_DEFAULT_PROVIDER=cloudflare`, a `pylot devbox` command that
names no provider and no `--region` goes to Cloudflare, and one line on
stderr says so. Pass `--region`, or unset the variable, to reach your
existing Pylot. Without the variable nothing changes, and selectors from
2.10.1 and earlier ignore it. Quote the prompt text as one argument; unquoted words
`--provider`, `--region` or `--` are read as options.

Run `ls` to find active boxes or `ls --all` for stopped ones too. Full IDs and
unambiguous prefixes work with `status`, `exec <id> -- <argv...>`, and
`wait <id> <turn-id>`. The `pylot-cloudflare devbox` command accepts the same
verbs. Use `up pony --wait` and `forward <id> 8787` for the standalone app.
Port 8080 forwarding exposes read-only runtime status.

**Run a command on a local project.** With a client at 2.14.0 or newer, one
command does the whole round:

```sh
pylot devbox --provider cloudflare run workspace . -- sh -c 'npm ci && npm test'
```

`workspace` stands for a recipe your Worker has. `run` waits for a free slot,
starts a box from the recipe, copies DIR to
`/workspace/project` by the rules of `push` below, runs the command there and
stops the box. If there is already a `project`, for example the recipe's own
checkout, a client at 2.15.0 or newer tries `/workspace/local-project`. If that
path also exists, the client tries `/workspace/local-project-<devbox-id>`.
The command's output arrives as it is written, stdout and stderr
apart, and its exit code is the exit code of `run`. What `run` itself has to
say goes to stderr.

- **`run` stops its box** after a failure, Ctrl-C, `kill` or a closed terminal
  too. If the stop was not confirmed, stderr says so and names the box. A client
  ended by `kill -9`, or by a second Ctrl-C while it stops the box, may leave
  the box running until its lease ends.
- **Exit codes of its own:** 1 if the box could not start, the copy failed or
  the output could not be written, 124 when the time limit ended the command,
  129, 130 or 143 after a hangup, Ctrl-C or `kill`, and 141 when the reader of
  its output closed the pipe.
- **`--seconds N`** limits the command: 600 unless given, 3600 at most, and
  never past the lease. A client at 2.15.0 or newer ends it 15 seconds before
  the lease does, and stderr says so if that leaves less. Starting the box and copying are not counted.
- **Files made in the box are lost** unless `--pull SOURCE:DEST` (a client at 2.16.0 or
  newer) names them, for example
  `--pull test-results:/tmp/results-1`. SOURCE is relative to the project in the
  box and cannot contain a colon. DEST is a path here that must not exist yet, which is checked before a box
  starts. The copy follows the rules of `pull` below and is made after the
  command ended by itself or at its time limit. After a signal, or if the output was lost for good, no copy starts;
  one that was complete at that moment stays. Repeat the option for more. If a copy fails, stderr says so, the others are still made,
  and the exit code is the command's, or 1 if the command worked. The command
  then has to end 60 seconds before the lease does, not 15.
- **`--keep`** (a client at 2.15.0 or newer) leaves the box running when the
  command itself exits with a code other than 0 or reaches its time limit, or
  when a `--pull` failed and the box still runs. stderr then has the box ID, the seconds left on the lease, and the `exec` and
  `down` commands. The exit code stays the command's. After a command
  that worked and its copies, a signal, a reader that closed the pipe, or a failure before the
  command ran, the box is stopped as usual.
- `--label`, `--ref` and `--commit` work as in `up` and `push`.

**Ctrl-C** on `exec`, `prompt` or `wait` ends only the client. The turn goes on
in the box. A client at 2.15.0 or newer says so and prints the `wait` and
`cancel` commands for it, and its `cancel` waits up to 10 seconds for the turn
to end before it prints the turn's status.

If the connection drops while a command runs, `run`, `exec`, `prompt` and
`wait` open the stream again up to three times and go on where it stopped. A
client at 2.15.0 or newer also does so after an HTTP 5xx.

**Copy local files in.** With a client at 2.12.0 or newer, `push` copies a
file or a directory from your machine into a ready box, on any runtime recipe
and with no Worker change. Use it for uncommitted work, or for a private
repository the box has no credential for.

```sh
cd /path/to/your/project
pylot devbox --provider cloudflare push "$id" . /workspace/mine
pylot devbox --provider cloudflare exec "$id" -- sh -c 'cd /workspace/mine && npm test'
```

- **What is sent.** Inside a git repository: tracked files as they are on
  disk, plus untracked files git does not ignore. Ignored files stay out, and
  so does `.git`. A tracked `.env` is sent. Outside a repository:
  everything, unless the directory itself or an entry has a name that may be private, in upper or lower
  case: `.env` (or `.env.*`, except names that end in `.example`, `.sample` or
  `.template`), `.git`, `.ssh`, `.aws`, `.gnupg`, `.claude`, `.codex`,
  `.netrc`, `.npmrc`, `.git-credentials`, `.pgpass`, `application.yml`,
  `master.key`, `credentials.json`, `id_rsa`, `id_ed25519`, `id_ecdsa`,
  `.pypirc`, `.docker`, `.kube` or `.envrc`.
  Clients before 2.20.0 miss the last five names and the source directory's
  own name. For both `run` and `push`, use a clean directory or review
  `git ls-files` and `git status --short --untracked-files=all` in a repository before sending.
  On refusal nothing is sent, and the refusal names up to 20 of them and counts the
  rest. Only the name decides, so an `.npmrc` that just sets a registry is
  refused too. A client older than 2.18.0 refuses only `.env`, `.git`, `.ssh`,
  `.aws` and `.netrc`, in lower case; one older than 2.17.0 also names only the
  first, and excepts only `.env.example` and `.env.sample`. A single file named as SOURCE is always sent: push the rest from
  a directory without it, then that file by itself. Links stay links, executable
  bits are kept, and empty directories arrive only from outside a repository.
  A repository nested in SOURCE is sent too, under its own ignore rules.
- **`--ref REF`** sends the files of a commit instead, below SOURCE and
  without the changes on disk. Submodules arrive as empty directories, and
  files kept in Git LFS as their pointers.
- **`--commit`** makes DEST a git repository with one commit, for tools that
  need one and for getting the changes back out: the
  [pylot-cli skill](../../skills/pylot-cli/SKILL.md) has the command.
- **DEST** is the path the copy gets. A relative path starts at the recipe's
  checkout, `/workspace/<repository>`. Use the absolute guest path printed
  after `Sent … to` when opening that copy with `exec` or fetching it with
  `pull`, even if your command changes directories. An existing path
  requires `--replace`.
- **`push ID SOURCE DEST --replace`** updates a regular file. With a client at
  2.23.0 or newer, it also replaces a directory with the complete new tree.
  SOURCE and DEST must be the same type
  when DEST exists. For files, the new file takes over in one rename and gets
  SOURCE's executable bit. For directories, the client moves the previous
  tree to a sibling backup before installing the new tree. The old tree,
  including files absent from SOURCE, remains at the printed backup path.
  Git in the checkout ignores it. Every replacement keeps one more backup
  until the box stops, and each takes disk space. When you no longer need one,
  remove the `.pylot-push-<id>-previous` directory in the printed path:
  `exec ID -- rm -rf <path up to and including that directory>`.
  DEST can be briefly absent between the two renames. The checkout itself
  and its ancestors cannot be replaced as directories. A link at DEST is
  left alone. Clients from 2.14.0 through 2.22.0 support file replacement only.
- **Limits.** With a client at 2.23.0 or newer, `push`, `run`, and `pull`
  allow up to 100 MiB of file contents, 32 MiB of file metadata, and 133 MiB
  compressed per transfer. The client sends the compressed archive in parts
  of up to 720 KiB before base64 encoding. Push requires enough time on the
  lease to send all parts.
- **Failure.** The client verifies the transferred size and SHA-256 before
  installing a complete copy at DEST. On failure the client exits 1 and tries
  to remove temporary transfer files. If it cannot confirm the final step,
  it says to check DEST before retrying. From 2.23.1, it also gives the paths
  where temporary `.pylot-push-<uuid>-work` or `.pylot-push-<uuid>-failed`
  entries may remain until the devbox stops. If cleanup fails, the warning
  also names the staging directory. If the client confirms that the copy was
  installed before cleanup failed, it says DEST has the new copy. For
  directory replacement the client also gives the backup path.
  While the connection fails, or a step is not accepted within 60 seconds, its
  request is sent up to three times. That is safe for the last step too: one
  copy does the work and the others wait for it. Ctrl-C stops the push at once
  and then takes up to about 25 seconds to remove the temporary files.

**Copy files out.** With a client at 2.15.0 or newer, `pull` brings a file or a
directory from a ready box to your machine: a report, a build, a screenshot.

```sh
pylot devbox --provider cloudflare pull "$id" /workspace/mine/coverage ./coverage
```

- **What is sent.** Everything below SOURCE, ignored files included, with links
  and executable bits. A `.git` is left out and a line on stderr says so,
  because a repository's configuration can run commands on your machine. A bare
  repository has no `.git` and is refused for the same reason. Bring
  commits back as a patch or a `git bundle`. A relative SOURCE starts at the
  recipe's checkout.
- **DEST** is the name the copy gets. It must not exist, but `--replace` lets
  one file take the place of a file. It appears only after the size and SHA-256
  of all that arrived match. A pull that fails leaves it as it was and exits 1.
- **What a box cannot do.** The client does not trust the list of files it
  receives. A name outside DEST, or a link that leads out of SOURCE, ends the
  pull and nothing is kept. An absolute link counts as leading out, also when
  it points into SOURCE. The content is still whatever the box made: look at a
  file before you run it.
- **Limits** match `push` at 100 MiB of file contents, 32 MiB of file metadata,
  and 133 MiB compressed. Name a smaller directory if there is more.

Do not redirect `exec ID -- cat FILE` for a binary file: command output is
UTF-8 text, so the copy is damaged. A client at 2.15.0 or newer warns about it.

The bytes travel as arguments or output of ordinary commands. The runtime keeps
the last 50 finished command records. A 28.5 MiB compressed archive takes 41
part commands, plus setup and completion, so read any earlier command results
you need before sending a large transfer. `turns` shortens long command text.

**Help and version.** Since 2.12.0, `--help` or `-h` after any command prints
the command list, exits 0 and needs no profile or Worker. Everything after a
`--` belongs to the guest command. After `prompt`, `submit` and `submit-once`
the flag is read only as the first word; later it is prompt text.
`pylot-cloudflare --version` prints the version of the package the client was
installed from. A package built with `npm run pack:cli` carries the last
release's number even when its code is newer. Only a client installed directly
from a source checkout says there is none. Since 2.13.0,
`pylot devbox --provider cloudflare version` also asks the Worker for its
version. See [Upgrade a Worker](#upgrade-a-worker).
`list` is the same as `ls`.

**Who started a box.** `ls --json` and `status <id> --json` return
`operator`, the token that started the box: `default` for `DEVBOX_ACCESS`, or
the `<NAME>` of `DEVBOX_ACCESS_<NAME>`. To tell apart boxes started with the
same token, add a label: `up claude-pony --label run-42`. It takes 1 to 160
letters, digits and `_ . : @ + -`, starting with a letter, digit or
underscore, and comes back as `label`. Without `--json`, the line of a
labelled box shows `label run-42`. Every operator can read both fields, so
put nothing private in a label. This is attribution, not access: any operator
token can still stop any box. Both fields need a Worker at 2.12.0 or newer,
and boxes started before it was deployed have neither. With an older Worker,
`up --label` starts the box and says on stderr that the label was not recorded.

**When the token is refused.** The Worker answers 404 to a token it does not
know, as it does for an unknown address. Since 2.12.0, the client then says
that the Worker did not accept the token, or that the origin is wrong, and
names the local bindings file to check. `No Cloudflare devbox matches that ID`
means the token was accepted. A `DEVBOX_ACCESS_<NAME>` secret that is not 64
lowercase hex characters counts as unknown. Up to 2.11.0, the same cause reads
as `HTTP 404`, or as an unknown ID. `usage`, `export`, `lifecycle`,
`inference-receipt`, `recipes --secrets` and the baked-image commands (`build`,
`builds`, `verify`, `promote`, `rollback`) keep their own errors for a refused
token. To test the token, run `ls`.

**When the connection drops.** Since 2.12.0, a request that only reads (`ls`,
`status`, `recipes`, `usage` and the like, and the status check before `exec`)
is sent up to three times while the connection fails or the Worker answers
with a 5xx error. After the last try, a 5xx error keeps its HTTP status. A
failed connection reads "The connection to the Worker failed" with the code,
such as `ETIMEDOUT`: look at your own network first. `up`, `down` and `push`
repeat their requests the same way, but only when the connection fails: a
repeated `up` finds the box that was started under its ID, and a repeated
`down` changes nothing. `build`, `promote`, `rollback` and the commands that
reach the runtime (`exec`, `prompt`, `submit`, `submit-exec`, `turns`, `wait`,
`cancel`) send their own request once. Those to the runtime fail with the code
and the box: "fetch failed (ECONNRESET). Devbox ID: ...". `turns` and `wait`
only read, so repeat them. Before repeating another, check the box. A 4xx error
is final at once except for the capacity conflict described below.
If `exec`, `prompt` or `wait` receives HTTP 404 for a turn, it may have run even if
`turns` does not list it. A stopped box lists only turns that had ended, and
a running box keeps the last 50 commands. Check the turn's effects before
submitting it again.

**While a box boots.** Since 2.12.0, `exec` and the other commands that
need a ready box wait for one that is booting: 180 seconds by default, never
past its lease. Set `PYLOT_CLOUDFLARE_WAIT_SECONDS` (0 to 3600) to change
the limit, also for `up --wait`; 0 checks once. In any other state they fail
at once and name it. When `up --wait` fails, the error says whether the box
still runs; add `--down-on-failure` to have it stopped. Up to 2.11.0, these
commands fail at once on a booting box.

**When every slot is taken.** `up` and `run` wait for a free slot for up to
180 seconds by default.
`PYLOT_CLOUDFLARE_WAIT_SECONDS` sets the limit (0 to 3600, 0 checks once).
The client reports the wait on stderr, shows when the next lease ends if
available, and asks again every five seconds or when the limit is reached.
There is no queue. The first request after a slot is freed gets it.

Plain `up` prints the box ID as soon as the Worker allocates it. Add `--wait`
to wait for readiness. If a slot opens late, the box gets up to 60 more
seconds to boot. Pass `--no-wait-for-slot` to `up` to fail immediately when
the Worker is full. Combine it with `--wait` to wait for readiness after an
immediate allocation. Plain `up` waits for a slot from 2.23.0 onward. On older
clients, plain `up` fails immediately when the Worker is full and rejects
`--no-wait-for-slot`.

If the slot wait expires, the error says that no box was started and to try
again when a slot is free. Ctrl-C ends the wait for a slot, and the error says
whether a box was started.

**Why a box ended.** `ls --all --json` and `status <id> --json` return
`readyAt` or `failedAt` for the first time a status check saw the box ready
or failed, on every recipe. A stopped box also has `stoppedAt` and
`endReason`: `operator_stop` (`down`), `lease_expired`, `container_exited`
(the container was found gone before the lease ended) or `start_failed` (the
container could not be started). The first cause is kept. For
`container_exited`, `stoppedAt` is when the exit was seen by `status`, `ls`
or `down`, not when it happened; an exit nobody saw before the lease ended
is recorded as `lease_expired`. If the container exited during boot on a
Worker at 2.12.0 or newer, `failure` names the stage: `system-packages`,
`root-setup` or `runtime-install`. Boxes stopped by a Worker older than 2.11.0 have no `endReason`. Without `--json`, a stopped box's line ends with
`ended <reason>`.

**Background work.** Set `leaseSeconds` on the recipe (120–3600 seconds).
The lease starts at allocation and includes startup and idle time. The source
Worker restores the remaining inactivity timeout when Cloudflare recreates
the Durable Object around a running container. No request extends the lease.
Check `remainingSeconds` with `status --json` or `ls --json` on a matching
Worker. Older versions may show only `expiresAt`.

**Command output.** On a client at 2.13.0 or newer, `exec` and `wait` pass a
command's UTF-8 output on unchanged: stdout to stdout and stderr to stderr.
`exec` starts in the recipe's checkout, so `exec "$id" -- git diff > my.patch`
gives a patch that applies. Up to 2.12.0 both went to stdout, and every chunk
of output had its trailing blank space replaced by one line break. Encode
binary files and text in any other encoding, for example with `base64`. The
runtime keeps the first 1 MiB of a command's output, stdout and stderr
together. It drops the rest without changing the exit code, and a newer client
then prints a `warning:` line on stderr. Check for that line before you use a
saved file. When a command runs into its time limit, `exec` and `wait` exit
with 124 on a client at 2.14.0 or newer, and with 1 on an older one. A client
at 2.15.0 or newer then also prints the `submit-exec` form for a longer command
after an `exec`.

**Long commands.** The runtime cleans up the process group when an exec
turn finishes. A shell that backgrounds a build and exits will lose that
build even if the box is healthy. If the build still held the command's output,
a client at 2.13.0 or newer prints a `warning:` line about it. If its output was
redirected, only a runtime at 2.16.0 or newer names it in such a line. A Worker
without `PYLOT_RUNTIME_SHA256` runs 2.8.0 in its boxes, which reports nothing.
No runtime ends or names a process in a process group of its own (`setsid`, `timeout`). With the source companion, submit the
foreground command as a tracked turn instead. Give it a timeout in whole
seconds within the remaining lease. The CLI exits with a turn ID.
The default `runtime-probe` recipe in this example has a 720-second lease.
Check that at least 650 seconds remain after setup.

**Commands need no model login.** `claude-pony` is only needed for model
turns. To run commands, use `runtime-probe`: the same checkout, boot script,
default instance type and default lease, and it starts without the Worker's
Claude token. It holds a placeholder login instead, refuses `prompt` and
`submit`, and reports no model usage or skill telemetry. If your recipe map
has replaced the default one, any recipe whose `profile` is `fixture` in
`recipes` works this way on its own repository.

```sh
id=$(pylot devbox --provider cloudflare up runtime-probe --wait) || exit 1
pylot devbox --provider cloudflare status "$id"
turn=$(pylot devbox --provider cloudflare submit-exec "$id" 650 -- sh -c 'for i in $(seq 1 60); do sleep 10; date +%s; done')
# Reconnect later from the same operator profile.
pylot devbox --provider cloudflare wait "$id" "$turn"
pylot devbox --provider cloudflare down "$id"
```

`wait` follows output from the start until the turn ends or the lease expires.
It has no `--timeout` option. Ctrl-C stops the client and leaves the turn running.
Find its ID with `pylot devbox --provider cloudflare turns "$id"` and run the
same `wait` command again to reconnect. Use
`cancel` to stop a tracked command. The ordinary `exec` default stays at
60 seconds. Neither mode extends the box lifetime.

**After a stop.** With the 2.21.0 client, Worker and runtime, run
`pylot devbox --provider cloudflare turns "$id"` again after `down`.
While the box runs you get the usual array. After a successful snapshot
you get an object with `devboxId`, `contentFree: true` and a `turns` array.
Each entry has an `id`, `kind` (`model` or `exec`), `status` and `finishedAt`.
A turn cancelled in the queue has no `startedAt`. Check `exitCode` for
commands, even when status is `done`. Failures can carry an `errorClass`
and cancellations can carry `abortReason` and `abortPhase`. Read output
before stopping. The snapshot excludes prompts, commands, paths, results,
error text and session IDs.

On an operator stop or lease alarm the Worker gives a running runtime two
seconds to return at most 64 KiB. It takes the newest 100 finished model
and command records by creation time, from those still in memory. The
runtime evicts older finished commands above 50 command records. Running,
queued and maintenance work is omitted. A turn finishing during shutdown
can be missed. An empty list means no finished records were captured.

The registry serves one box per request to this Worker's operators for
24 hours after the stop. A new box claim prunes expired snapshots. The
guest broker and preview cannot read them. Operator tokens share deployment
access. An older client cannot retrieve a snapshot. An older Worker or
runtime, abrupt container loss, a failed read or expiry can leave none.
Then `turns` exits 1 and points to
[`usage --turns`](#export-model-turns-from-a-source-build) for model records
if accounting is enabled. Commands never enter that export.

**Preview limitation.** Operators reported early stops without client traffic.
One ten-minute unattended run on a 12-minute lease has since
[passed](../evidence/2026-12-21-cloudflare-idle-stop.md); longer leases are
untested. Verify your own job on your deployed version before relying on
background work.

## Private app previews (source build)

Use a matching Worker and companion from source. Add `"previewPort": 3000`
to a runtime recipe in `PYLOT_CONFIG` before deployment. Choose one
application port between 1024 and 65535, excluding 8080. Keep 8080 for
read-only status. Add `"browser": "chromium"` to an unbaked runtime recipe
to install Debian Chromium, fontconfig, Liberation, Noto Core and Noto CJK fonts
at startup. This takes time out of the lease. The two options work independently.

For example, after starting your project's HTTP server inside the guest on
`0.0.0.0:3000`, run the following on the operator machine.

```sh
pylot devbox --provider cloudflare status "$id" --json
pylot devbox --provider cloudflare forward "$id" 3000
```

Confirm `previewPort` in the status response. Open the printed loopback URL
in a separate browser profile per box. The CLI authenticates to the Worker.
Your application still owns its login. Cookies can span localhost ports, and
other processes on the operator machine can reach the local listener.
Keep it private and stop it with Ctrl-C. The Worker reserves `/__devbox/`
and `/__broker/`. Use relative redirects. Custom domains and WebSocket
development servers have not been qualified.

For guest screenshots, point the project's browser driver at
`/usr/bin/chromium` and check fonts with `fc-match "Liberation Sans"`.
The [browser test](../../packages/providers/cloudflare/preview.test.mjs)
uses two real Chromium contexts with synthetic login cookies and checks
actual Latin and CJK glyphs. It simulates Cloudflare routing locally in CI.
Run the same login and font checks on a deployed recipe before adopting it.

## Recipes and credentials

The Worker uses the defaults in [recipes.mjs](../../packages/providers/cloudflare/recipes.mjs). Set a JSON binding
named `PYLOT_CONFIG` on the Worker to override them, as shown in
[Set the recipe map and usage account](#set-the-recipe-map-and-usage-account). Declare the whole recipe
map. Pin public GitHub repositories to a full commit SHA. The demo builds a
Pony checkout using its self-host script. A runtime recipe uses the pinned
Pylot and Claude Code releases. The client reads the recipe list from the
Worker so a configuration change needs no client reinstall.
For a longer build, set `leaseSeconds` on that recipe. The supported range
is 120 through 3,600 seconds. Other recipes continue to use the Worker default.
On a Worker at 2.12.0 or newer, `recipes` lists the `leaseSeconds` each recipe
gets, so you can check that a job fits before starting a box. Startup time
comes out of it. With a client at 2.15.0 or newer, `recipes --names` prints one
line per recipe instead of the JSON: name, profile, lease in whole minutes, and
`browser` if it has one.
On December 24, 2026, single boxes on a Worker at 2.13.0 or newer were ready
after about 14 seconds with the `fixture` profile and about 30 with `claude`.
A `fixture` box took 46 before. `rootSetup` and `setup` add their own time.
For memory-heavy builds, `instanceType` selects a named type from
`standard-1` through `standard-4`. Recipes without an override use
`standard-1`. Larger instances draw more from the account's shared allowances.

| Profile | Supported workload | Credential |
| --- | --- | --- |
| `none` | `kind: "pony"` | Starts the isolated app with generated fixture keys |
| `claude` | `kind: "runtime"` | Direct OAuth by default, or the experimental scoped grant below |
| `fixture` | `kind: "runtime"` | Synthetic credential for operator exec tests. Model turns are denied. On a Worker at 2.13.0 or newer the agent's CLI is not installed, so the box is ready sooner. |

Each operator token controls all devboxes on this Worker. The Worker only
hands the Claude credential, the `CLAUDE_DEVBOX_OAUTH` secret, to the runtime
session of a recipe explicitly selecting direct `claude`. Each session is tied
to its devbox ID and lease. The guest of that devbox can use and read the
credential. [Where the model login lives](../reference/credential-support.md)
says what you can limit or revoke. Use a separate deployment for separate
owner or client trust boundaries.

Workspaces are ephemeral. The AWS provider guide covers image builds and
checkpoint recovery.

### Set the recipe map and usage account

Pylot has no command that sets `PYLOT_CONFIG` or `PYLOT_USAGE_ACCOUNT`, and
the packaged `wrangler.json` declares neither. The Worker reads two bindings
by those names, and you set them with Wrangler.

| Binding | Value the Worker accepts |
| --- | --- |
| `PYLOT_CONFIG` | JSON text, or a JSON object, with a `recipes` map of 1 to 100 entries and optional `maxConcurrent` (1 to 16), `leaseSeconds` and `templates` |
| `PYLOT_USAGE_ACCOUNT` | One label of up to 160 letters, digits and `_ . : @ + -`, starting with a letter, digit or underscore |

Store both as Worker secrets, the binding type this page already uses for
the operator token. A secret stays on the Worker across later
`wrangler deploy` runs. A plain-text variable is deleted by them unless you
[keep it](#upgrade-a-worker). Run these in the package's `cloudflare` directory
from [Setup](#setup) step 1, with `CLOUDFLARE_ACCOUNT_ID` set as before.
The first command loads the [public recipe file](../../recipes/cloudflare-public.json),
which the package ships beside the Worker.

```sh
wrangler secret put PYLOT_CONFIG < cloudflare-public.json
printf %s preview | wrangler secret put PYLOT_USAGE_ACCOUNT
```

`PYLOT_CONFIG` replaces the whole default map. After the first command the
Worker serves the four public recipes, runs two boxes at once, and no
longer lists `pony` or `runtime-probe`. To keep other recipes, merge the
entries you want into your own JSON file and load that file instead. Keep
the file under Cloudflare's 5 KB limit per variable.

On a Worker at 2.13.0 or newer, a longer map continues in `PYLOT_CONFIG_2` to
`PYLOT_CONFIG_9`, set the same way. They hold `recipes` and `templates` only.
A name may appear once in all of them, and a recipe may use a template from
any of them. Without `PYLOT_CONFIG`, they add to the default map, so one
extra recipe does not have to repeat the others. A repeated name or an
invalid part makes `recipes` and `up` fail until you correct it. Boxes that
are already running still answer `status`, `exec` and `down`.

Choose the account label once. After the first Claude prompt records usage,
a missing or changed label blocks new prompts, as described under
[Export model turns from a source build](#export-model-turns-from-a-source-build).

Check the result from the operator machine.

```sh
pylot devbox --provider cloudflare recipes
id=$(pylot devbox --provider cloudflare up claude-openseo --wait)
pylot devbox --provider cloudflare down "$id"
```

`recipes` should list `claude-openseo`. `up` answers
`Model budgets require durable usage` when the account label is missing or
malformed, and names `CLAUDE_DEVBOX_OAUTH` when the Claude token from
[Setup](#setup) step 3 is absent. A `PYLOT_CONFIG` the Worker cannot parse
makes `recipes` and `up` fail. Load a corrected file to recover. The check
starts a billable box and sends no model turn.

### Scoped Claude inference (source experiment)

For an isolated API-billed deployment, add an `inference` field to a
`claude` runtime recipe. Supply an exact supported model identifier in place
of the placeholder. The example reserves at most 16 calls and 131072
requested output tokens over the whole devbox lifetime.

```json
{"inference":{"model":"claude-example","maxRequests":16,"maxOutputTokens":131072}}
```

Set the Worker secret `PYLOT_ANTHROPIC_API_KEY`, configure durable usage
and pin a matching proxy-capable runtime with `PYLOT_RUNTIME_SHA256`.
An older runtime may reject the boot. The guest gets a box-specific bearer
for Messages and token counts. The Worker holds the API key and refuses
native OAuth delivery even if another recipe uses it. Run `pylot devbox --provider cloudflare revoke-inference ID` to block
new calls without stopping the box. Already admitted requests may finish. A count or failed
upstream attempt still costs a request. Limits cover requested output, not
input charges or a dollar cap. Requests above 4 MiB, provider-hosted tools,
file references and external MCP integrations are unsupported.

Verify a real edit, follow-up, revocation and accounting in isolation before
routing work here. Subscription credentials cannot replace an API key.

### Private repositories and recipe secrets

A `runtime` recipe can name Worker secrets. Each name must start with
`RECIPE_`, so a recipe cannot read the operator, bake, Claude or GitHub App
bindings.

```json
"site": {
  "repo": "example-org/private-site", "ref": "<40-character commit>",
  "kind": "runtime", "profile": "claude", "githubApp": true,
  "secrets": { "DEPLOY_TOKEN": "RECIPE_SITE_DEPLOY" },
  "rootSetup": "apt-get install -y -qq --no-install-recommends python3 make g++"
}
```

- `githubApp: true` checks out a private `repo` with a GitHub App installed
  on its owner. Set the Worker variable `GITHUB_APP_ID` as a string and the secret
  `GITHUB_APP_PRIVATE_KEY` (the App's PEM key, PKCS#1 as GitHub issues it or
  PKCS#8). When git asks the runtime's credential helper, the Worker mints an
  installation token for that one repository with contents and pull-request
  write and metadata read. It reuses the token until five minutes before its
  hour expires and discards it when the devbox stops. The same token opens
  pull requests through the runtime's `devbox-pr` route, against the
  repository's default branch unless a base is given. The agent can read
  it, as in AWS `helper` mode.
- `secrets` maps environment names to Worker secrets. `exec` and the agent
  see them. The runtime redacts their values from its logs.
- `rootSetup` is POSIX shell that runs as root before the runtime installs.
  Use it for system packages and command-line tools. Treat it as trusted
  operator code: it can reach this devbox's broker session, so pin every
  installer version it fetches.

Each variable is limited to about 5 KB. For many similar recipes, put shared
fields in a top-level `templates` map and name one with `"template"` in each
recipe; the recipe's own fields win:

```json
{ "templates": { "site": { "kind": "runtime", "profile": "claude", "githubApp": true } },
  "recipes": { "site-a": { "template": "site", "repo": "example-org/site-a", "ref": "<commit>" } } }
```

A recipe does not have to name your project. This one starts from an almost
empty public repository, and `push` brings in the project you are working on:

```json
{ "recipes": { "workspace": { "kind": "runtime", "profile": "claude", "leaseSeconds": 2400,
  "repo": "octocat/Hello-World", "ref": "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d",
  "rootSetup": "apt-get install -y -qq --no-install-recommends python3 curl jq ripgrep make unzip && git config --system user.name \"Pylot devbox\" && git config --system user.email devbox@localhost" } } }
```

```sh
id=$(pylot devbox --provider cloudflare up workspace)
pylot devbox --provider cloudflare push "$id" . app --commit
pylot devbox --provider cloudflare prompt "$id" 'Work in app/. It is its own git repository, so run git there. Fix the failing test and show the diff.'
```

`app` lands inside the agent's working directory, so the agent can work there
and finds the project's own `CLAUDE.md`. The two `git config` commands give
the agent an identity, without which `git commit` fails.

Take the result out before the lease ends: use the command under "The changes
back out" in the [pylot-cli skill](../../skills/pylot-cli/SKILL.md), with
`cd app` in place of `cd /workspace/mine`.

Set each value with `wrangler secret put RECIPE_SITE_DEPLOY`, one secret at a
time. `up` refuses a recipe with a missing secret or App binding and names the
absent bindings. A Worker secret serves every recipe that names it. Use a separate
Worker for a separate owner or client trust boundary.

With a matching source Worker and companion, check the example recipe
before starting a devbox.

```sh
pylot devbox --provider cloudflare recipes --secrets site
```

The command uses the operator's read-only recipe request. It prints JSON
with the recipe name, a `bindings` map from each declared Worker binding
name to a boolean, and `ready`. Exit 0 means every workload and GitHub App
binding has a nonempty string, including the case of no required bindings.
Exit 1 means a binding is missing or the request failed. This check does
not verify GitHub permissions, key validity or model login.

Rotation changes subsequent broker reads. The runtime loads environment
variables during startup. Restart with a fresh devbox to consume changed
values and stop old boxes to retire their copies. Removing a binding
cannot revoke a value already delivered to a process.

If you rename an existing Worker, keep its container application's name: see
step 3 of [Upgrade a Worker](#upgrade-a-worker). The rename can preserve the
secrets and the Durable Object namespace.


## Export model turns from a source build

This requires the matching source Worker and companion, including
`usage.mjs`. The older 0.4.0 archive predates the export. The operator
enables accounting with a stable Worker binding
`PYLOT_USAGE_ACCOUNT` such as `preview`, a label that is not sensitive and is
stored as a secret so deploys keep it, set with the
[command above](#set-the-recipe-map-and-usage-account). Use a separate registry for each
account. Preserve that variable on every Wrangler deployment. Once the
registry has activated, a missing, invalid or changed alias blocks new
Claude prompts before they reach the Container. Restore the original
binding and retry any interrupted stop to close pending usage records.
An unconfigured preview that has never activated can still run without
accounting. The Worker keeps metadata and context capture off.

Read once at activation to establish the earliest covered instant. Query
again after a Claude prompt, including after `down`. Supply timestamps with
time zones. The start is inclusive, the end exclusive, by turn finish.

```sh
pylot-cloudflare devbox usage --turns --account preview \
  --since 2026-12-18T00:00:00Z --until 2026-12-19T00:00:00Z --json
```

The operator token reads this Worker's `pylot.usage.v1` records in namespace
`pylot-cloudflare`, region `global`. SQLite in the registry Durable Object
retains them beyond Container teardown and recent-box list eviction. There
is no automatic expiry. A devbox session may submit only its own turns.
Exact retries count once. Conflicting totals leave a gap. Unknown token
counts and harness cost estimates remain null. A cancelled turn carries
`abortReason` and `abortPhase`, as described under
[cancel a turn](cloudflare-codex.md#retry-a-submission-or-cancel-a-turn), if its
box ran a runtime newer than 2.18.0. Operator exec and app-only
recipes have no model turns. Infrastructure charges require separate meters.

Check `complete`, `retainedFrom` and `gaps` before aggregating. Earlier
windows are unsupported. Future windows or exports exceeding 2,000 entries
are partial. Split large intervals and retry. A prompt without a durable
report appears as missing, then interrupted after shutdown or expiry.
From Worker 2.21.0, an interrupted gap can include the observed box
`endReason` (`operator_stop`, `lease_expired`, `container_exited` or
`start_failed`). It describes the box. It does not establish why delivery
failed. If the container was already gone when first seen after expiry,
status can display `lease_expired` while the gap omits the cause. Older
gaps remain valid.
The pinned 2.8.0 runtime sends reports asynchronously, so immediate teardown
can interrupt delivery. The Worker passes `DEVBOX_DURABLE_USAGE=1` when
accounting is enabled, but the pinned runtime does not implement that flag.
Waiting for durable storage requires a new runtime release and a pin update. Verify delivery with an actual
post-teardown read before relying on a deployment's coverage.

## Usage and costs

The [Cloudflare Containers price sheet](https://developers.cloudflare.com/containers/platform/pricing/)
lists the shared allowances on the $5/month Workers Paid plan: 25 GiB-hours of memory, 375
vCPU-minutes, and 200 GB-hours of disk per billing month. Cloudflare charges
for provisioned memory and disk while a Container runs, and meters active
CPU. The included usage is account-wide. Once each allowance is used, a standard-1 Container
adds about $0.038 per running hour for memory and disk, plus up to $0.036
per hour at full CPU utilization. Worker, Durable Object, and network
egress usage have their own allowances and rates.

A standard-1 Container has 4 GiB of memory, so memory reaches the included
limit after 6 hours 15 minutes of total standard-1 runtime if this is the
account's only Containers usage. Two boxes running for 30 minutes consume
one Container-hour together. Use the actual Container application's usage,
where the dashboard supplies it, to check what remains in the plan.

For a trial, record the devbox ID, recipe, time to readiness, start and
stop times, and task result. Sum the Container-hours across all boxes.
Compare with the provider's memory, CPU, and disk usage and record any
observed overage separately from the plan fee. If the plan only exposes
account-wide usage, label it that way.

## What the preview release verified

Version 0.4.0 ran Pony and two Claude devboxes on one Worker at the same
time. Both Claude turns completed using one setup token and their own
runtime sessions. A file written by one Container was absent in the other.
Stopping one left the other ready; all three later reported termination.


### Private runtime acceptance

For a private operator rollout with no registry publication, stage the
verified release artifact as an unbundled Data module named runtime.tgz
next to worker.mjs. Add an exact Data rule for that file and configure
PYLOT_RUNTIME_SHA256 with its 64 lowercase hexadecimal checksum. Do not
commit the archive. The Container fetches it through its existing scoped
broker during boot and checks the digest before installation. A missing
archive or digest mismatch stops that boot. Keep the package and digest
together through rollback. Never give a runtime newer than 2.18.0 to a Worker
at 2.18.0 or older. That Worker refuses the report of every cancelled turn,
with or without a reason, and the usage export shows a gap in its place. Upload
the Worker's modules first or in the same upload. Before a rollback to such a
Worker, stop the boxes that run the newer runtime. With the setting absent the
original public pin remains in use. Verify the installed version inside a
runtime probe.

## Experimental fixture snapshots

The source preview operator flow is `pylot-cloudflare devbox build rails --check`,
`build rails --wait`, `builds rails`, then `promote rails BUILD_UUID`.
Use `up rails --build BUILD_UUID` for an explicit verified release or
`up rails` for the active one. Use `rollback rails PREVIOUS_UUID` to move
the default back and launch a fresh box to verify it. Existing boxes stay pinned.
Only the synthetic fixture qualifies. This feature requires a separate operator
secret and an isolated deployment. No default recipe opts in.

Use the companion installer and Worker from the same checkout. Use a clean
operator profile and a separate Worker with durable_object scheduling (on the same account, with a different `name` in `wrangler.json`). Bind
PYLOT_USAGE_ACCOUNT to the approved account alias, stage the private runtime
as described above, and provision BAKE_ACCESS as a separate random 64-character
lowercase hex Worker secret. Supply that value only to the operator companion
as PYLOT_CLOUDFLARE_BAKE_ACCESS. Keep DEVBOX_ACCESS distinct. The operator
secret stays out of the guest. No account or scheduler is provisioned here.

From packages/providers/cloudflare use the fixture directory as the only
Docker build context. Use the full Git commit of the reviewed checkout as
FIXTURE_REVISION and record the registry digest of the resulting AMD64 image.

```sh
docker build --platform linux/amd64 -f Fixture.Dockerfile \
  --build-arg FIXTURE_REVISION="$(git rev-parse HEAD)" -t fixture:trial fixture
```

After authorized registry publication, configure PYLOT_CONFIG with the
following shape. Replace the placeholders with the actual namespace,
application, full commit, 32-character account ID and 64-character digest.
Use a new deployment and profile for a different image, runtime or revision.
Keep the old deployment available for switching back until acceptance.

```json
{
  "maxConcurrent": 4,
  "leaseSeconds": 2100,
  "recipes": {
    "rails": {
      "kind": "runtime", "profile": "fixture", "instanceType": "standard-4",
      "repo": "fellowship-dev/prancing-pony",
      "ref": "3c64291c840a23b3e6f05877d71bebfd2b46b7a0",
      "bake": {
        "namespace": "sandbox", "application": "trial",
        "revision": "<commit>",
        "image": "registry.cloudflare.com/<account>/fixture@sha256:<digest>"
      }
    }
  }
}
```

The pinned public checkout supplies the standard runtime probe. The Rails app
lives in /opt/fixture. The builder prepares only synthetic data and checks disk
before capture. Two fresh containers walk the app and check isolation. A
verified build becomes selectable after both stop. An ordinary launch starts
the runtime and Rails services with fresh credentials. Check the release with
`pylot-cloudflare devbox exec ID -- bash /opt/fixture/hook.sh walk`, export
`builds rails` and `ls --all --json`, then stop it with `down ID`. Repeat
for the previous compatible UUID before relying on rollback.

Rebuild the fixture image for the restart hook. It requires Python 3 and
Linux pidfd support. The capture audit skips the secondary process tree at
`/run/cloudchamber/proc` only when the filesystem reports procfs. An ordinary
directory there receives the full scan.

After editing `app.rb` on a running consumer with at least five minutes left, use
`pylot-cloudflare devbox exec ID -- bash /opt/fixture/hook.sh restart-walk`.
This terminal check restarts services, runs the browser walk and stops the
services inside one exec. Collect the result and tear down the box.
Restart checks every other pinned input.
Fresh starts still check the full manifest. Shutdown checks the fixture
directory, user, process start time and log file before signalling through
a process descriptor. Only a stalled Puma receives KILL after 15 seconds.

Check mode reads the registry only. It uses a conservative 30-day deadline
from capture, with a three-day refresh window. A stored handle does not prove
that Cloudflare can still restore it. If a live restore fails, reconcile the
exact provider inventory and use `build rails --refresh --wait` to force a new
candidate. Quarantined captures require manual reconciliation. Never infer
ownership from time alone. Cleanup candidates are a preview only. Preserve
active, previous and running references. A deployment holds 32 receipts and
each build reserves two concurrent slots. These limits do not meter dollars.
Reconcile provider charges separately. No automatic deletion or daily job runs.

With a separate budget for live verification, run
`pylot-cloudflare devbox verify rails`. It starts real pinned consumers for
the active and previous releases, checks browser-backed readiness and stops
each box before continuing. A lost acknowledgement, changed generation or
unconfirmed teardown fails verification. Use the returned IDs to reconcile.

`pylot-cloudflare devbox lifecycle rails` returns JSON Lines for baked
consumers in the box inventory. The inventory keeps a box for 90 days after it
stopped, so save older history before then. A Worker at 2.13.0 or older keeps
only the last 200 boxes. Join on provider, account, namespace, application,
recipe, build ID and box ID. Readiness records the first successful status observation.
Unobserved launches stay distinct from failures. Use the existing usage
export for model turns. Synthetic walks have no model charges recorded.

## Two public repository checks

From the root of a [clone of this repository](../guides/public-demos.md#before-allocating-anything), preview a recipe without starting a container. See the [public demos](../guides/public-demos.md) for tasks, checks and teardown.

```sh
node scripts/check-public-recipe.mjs claude-pony
node scripts/check-public-recipe.mjs openseo-maintenance
node scripts/check-public-recipe.mjs claude-openseo
node scripts/check-public-recipe.mjs pony-browser
```

The public recipe file is a standalone example. Merge individual entries
into the operator configuration to preserve other recipes. Use `openseo-maintenance` for a command-only check.
The two Claude profiles require a dedicated login, which
[the guest can use and read](../reference/credential-support.md#can-the-guest-use-the-model-login). The optional
`claude-openseo` recipe also requires durable usage accounting. It allows
three turns and stops subsequent prompts at 100 cents of reported cost.
One turn can exceed the threshold. Both OpenSEO profiles check the same
revision and gateway suite before edits.

Use `--box UUID` for an existing ready Cloudflare box. The checker requires
the exact recipe, profile, lease ceiling, origin, revision and a clean
checkout before running the tests. It does not allocate or stop the box.
Run it before editing. Use `--checkout` from a separate clean clone for
the same Git and test checks in CI. Both checks use Node 24 and need no
project install. The result prints test totals and the pinned revision.

## Limit model turns per box

Set `"turnBudget": {"maxTurns": 3, "stopAtCents": 10}` on a Claude or
Codex runtime recipe with durable usage enabled. This admits up to three
model turns. At ten US cents of reported model cost the Worker refuses
the next prompt. Pending, missing or conflicting prices block another
submission. A definite rejection releases the reservation.

Codex needs a runtime that reports per-turn counters with
`usageBasis: "delta-v1"`. A token count alone cannot establish a price.
If a turn reports tokens without a dollar cost, the ledger retains those
counts and the Worker blocks the next budgeted prompt on that box.

The threshold is checked between turns. One turn can exceed it. It covers
prompt submissions on that box only. It cannot limit exec commands, charge
a subscription, total other boxes or cap infrastructure bills. Keep the
container lease, concurrency limit and provider billing controls in place.
