---
type: guide
title: "Installing pylot-devboxes (for coding agents)"
sources:
  - resource: repo://packages/cli/src/trial.ts
  - resource: repo://packages/cli/src/doctor.ts
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/cli/src/init.ts
  - resource: repo://.github/workflows/ci.yml
  - resource: repo://.github/workflows/publish.yml
---
# Installing pylot-devboxes (for coding agents)

> Published 2.26.0 enables AWS execution metadata by default. To decline, run `pylot devbox config set telemetry false` and check `pylot devbox capture` before booting. AWS execution metadata defaults to off in Pylot 2.27.0 and later. An explicit setting carries forward when upgrading.

This page is for an AI coding agent (Claude Code, Codex or similar) that a
person asked to install Pylot, starting with nothing: no cloud account set
up, no clone of this repository and no contact with a maintainer. A person
can follow it too.

Work from the top. The first two commands need Node.js 22 or newer and
nothing else. Everything after them needs the person.

| Stage | Needs | Changes |
|---|---|---|
| [Replay a task](#replay-a-task-without-an-account) | Node.js 22 or newer | nothing |
| [Check this machine](#check-this-machine) | the same | nothing |
| [Ask the person first](#ask-the-person-first) | the person's answers | nothing |
| [Choose where the work runs](#choose-where-the-work-runs) | their cloud account and approval | cloud resources, a stored model login, cost |

Maintainers checking a candidate before it is published use
[the staged candidate procedure](../maintainers/releasing.md#install-a-staged-cloudflare-candidate)
instead.

## npm and the GitHub release

`pylot-cli@2.26.0` on npm is the same tarball as the
`pylot-cli-2.26.0.tgz` asset of the `v2.26.0` GitHub release. The `npx`
commands below and the provider install steps fetch it from npm.
You can also [verify and install the GitHub release asset](#verify-the-download-before-installing).

## Replay a task without an account

Run this in any directory. `npx` fetches the package from npm.

```sh
node -v     # needs v22 or newer
npx --yes pylot-cli@2.26.0 try
```

The command replays a patch an agent made to a public repository and checks
the result before and after the change. There is no login, global install
or model call, and no file in the current directory changes. Success is
exit code 0 and output that begins like this.

```text
Local replay of a real OpenSEO edit. No cloud or model calls.

Task: Fix the report label for seo-url-api.
Before: SEO url api (incorrect)
After:  SEO URL API (passed)
```

The patch follows, then `Your checkout is unchanged.` Add `--json` to get
the result and the patch as JSON.

The replay ends with `Check your setup for live tasks:` and the next
command.

## Check this machine

```sh
npx --yes pylot-cli@2.26.0 doctor
```

The check runs locally. It contacts no provider and tests no credentials.
It exits 0 when Node.js is 22 or newer and 1 otherwise. The first two
lines of a pass look like this, with your Node.js version.

```text
Local checks only. Accounts and credentials have not been verified.
Replay: ready (Node v22.12.0)
```

The remaining lines report npm, the AWS settings and CLI, the Cloudflare
profile and deployment tools, the experimental providers, and a `Next:`
action. On a machine with no Pylot setup, `absent` and `missing` are the
expected values: the provider route adds those pieces. Add `--json` for
the same checks as JSON. Show the person the output before going on.

## Verify the download before installing

The GitHub release publishes a `SHA256SUMS` file next to the tarball. To
check the tarball before installing it, download both into an empty directory.

```sh
base=https://github.com/fellowship-dev/pylot-devboxes/releases/download/v2.26.0
curl -fsSLO "$base/pylot-cli-2.26.0.tgz"
curl -fsSLO "$base/SHA256SUMS"
sha256sum -c SHA256SUMS     # macOS: shasum -a 256 -c SHA256SUMS
```

Expect `pylot-cli-2.26.0.tgz: OK`. Then replace `pylot-cli@2.26.0` in the
`npm install` command with the local tarball's absolute path. After
installation, the CLI in that prefix reports `2.26.0` with `--version`.

## Ask the person first

Stop before each of these, say what will happen, in which account and at
what cost, and wait for a yes. An earlier yes does not cover a later step.

- **Provider, account, region and repositories.** Never guess what they
  would choose.
- **Signing in to Cloudflare.** `wrangler login` opens the person's browser,
  and they approve there. They also confirm which account ID from
  `wrangler whoami` to use, and that the account has a `workers.dev`
  subdomain ([Cloudflare setup](cloudflare.md#setup), step 2).
- **Creating cloud resources.** On Cloudflare, `wrangler deploy` creates a
  Worker that uses paid Containers. On AWS, `pylot devbox init --deploy`
  creates the stack, which [costs a few dollars a month](aws-quickstart.md#cost)
  even with no devbox running. Its `--yes` approves IAM changes: pass it only
  when the person tells you to
  ([step 3](#3-deploy-the-stack-path-b-only)).
- **Creating an IAM user and access key.** On AWS,
  `pylot devbox init --operator` creates (or reuses) the IAM user
  `pylot-devboxes-operator` with the stack's operator policy and an access
  key, saved in the AWS profile of the same name
  ([step 6](#6-hand-off-to-the-operator-then-configure-the-cli)).
- **GitHub access.** On AWS, `init --github` creates a GitHub App on the
  person's account or organization and stores it, and
  `init --github-token-file` stores a token they made
  ([step 5c](#5c-github-access)).
- **Storing a model login.** A devbox that runs a model turn uses a Claude
  or Codex login that the person creates in their own terminal and browser
  and that setup stores in their cloud account. Tell them which login, where
  it is stored, which devboxes can use it, and that the code and agent inside
  those devboxes [can use and read it](../reference/credential-support.md#can-the-guest-use-the-model-login),
  before the step that stores it:
  step 3 of [Cloudflare setup](cloudflare.md#setup), or
  [step 5](#5-harness-and-github-credentials-path-b-only-bootstrap-profile)
  on AWS.
- **Spending.** Starting a devbox costs money until it stops.
  `try --live --yes` starts a paid Cloudflare task, and `--yes` is the
  authorization for that one task: never add it on your own. Rates are in
  [Cloudflare usage and costs](cloudflare.md#usage-and-costs) and in
  [step 10](#10-first-devbox) for AWS.
- **Replacing something that exists.** A stored credential (`--overwrite`),
  an existing copy of a skill (`--force`) or the operator secret of a
  Worker other people use.

Keep secrets out of chat on every route. The
[rules for the agent](#set-up-aws) say how a secret reaches a command
without you reading it and what to do when a step fails.

## Choose where the work runs

Ask the person which route they want, then follow that one page.

- **Cloudflare.** Follow
  [First devbox on Cloudflare](cloudflare.md#first-devbox-on-cloudflare).
  It lists the account, tools, limits and cost before the first deploy,
  installs the release, then starts and stops one box. It needs no clone,
  and no model login for the first box. It needs the Workers Paid plan: a Workers Free account cannot run a devbox. Stop before deployment until the
  owner confirms the account and approves paid Containers. A teammate
  joining a Worker that already exists skips deployment and uses the
  second-machine instructions in [Cloudflare setup](cloudflare.md#setup).
- **AWS.** Continue at [Set up AWS](#set-up-aws) below. It follows the
  [AWS quickstart](aws-quickstart.md) step by step and marks where the
  person must act. A fresh setup needs their AWS account and a GitHub App
  or token.
- **Sprites and local Microsandbox** are experiments. Use them only when
  the person asks, from [provider support](../reference/providers.md).

On Cloudflare and on AWS alike, a devbox that runs a model turn receives the
person's login and its guest can use and read it. Use a project the person
trusts with that login
([where the model login lives](../reference/credential-support.md)).

The MCP server and the registration steps under [Set up AWS](#set-up-aws)
control AWS devboxes. On Cloudflare, operate through the CLI commands in
[Use it](cloudflare.md#use-it).

## Set up AWS

These steps set up AWS Lambda MicroVM devboxes in the person's own account, or connect to a stack their team already deployed. Work through them in order.

**Rules for the agent:**

- Steps marked **HUMAN STEP** need the person. Stop, tell them exactly what to do, and wait for them to say it is done. Never guess what they would choose (AWS account, region, GitHub owner, repositories).
- Never ask for a secret in chat, never put one in a command argument, and never print one. The person writes secrets to private files and you pass the path (`--claude-token-file`, `--github-token-file`) or redirect the file (`wrangler secret put NAME < file`); never `cat` them. Don't use the CLI's hidden-prompt input: your shell has no terminal for it. Without a terminal, `pylot devbox init` never prompts: it only does the steps whose flags you pass.
- Before anything that creates or changes AWS resources (`init --deploy`, stored credentials, quota requests), say what will happen and get a yes.
- If a step fails, read its error, look under **If it fails**, and report to the person with the exact message before trying something else.
- Checks are safe to re-run. Steps that create something say what to do when it already exists.

## 0. Decide the path

Ask the person which one applies:

- **A. The stack is already deployed** (someone on their team set it up and gave them an operator AWS profile). Do steps 1, 2, then 6 onward.
- **B. Fresh setup in their own AWS account.** Do every step.

## 1. Check prerequisites and pick the account

```sh
node -v                          # needs v22 or newer
aws --version                    # AWS CLI v2
aws sts get-caller-identity      # which AWS identity is active
```

**HUMAN STEP:** confirm with the person that the identity shown is the AWS account they want, which AWS profile to use, and which region (it must have Lambda MicroVMs; `us-east-1` is the tested one). For path B the profile is a temporary administrator: an IAM user with `AdministratorAccess` and one access key, which the person saves in their own terminal with `aws configure --profile pylot-bootstrap` (never in chat, never root keys, not an SSO or assumed-role session). Step 6 deactivates that key. If they want Codex devboxes, the `codex` CLI must be installed too (step 5b). Then set both for every later command in this shell:

```sh
export AWS_PROFILE=<profile> AWS_REGION=<region>
```

## 2. Install the CLI

Follow [Quickstart: install the CLI](aws-quickstart.md#2-install-the-cli). Release `2.9.0` and newer include the workload-secret and operator-handoff commands used below. Check [provider compatibility](../reference/providers.md#aws-package-and-source-builds) before upgrading an existing AWS installation.

Verify `pylot secrets --help` and `pylot devbox init --help` include `list`, `set`, `--operator` and `--retire-bootstrap-key`. If `pylot` is not found, the install step's `$prefix/bin` is not on `PATH` in this shell: repeat its `export PATH` line.

Path B: run the checklist once, from the directory where the person keeps recipes (`recipesDir`, default `./recipes`; an empty directory is fine). It lists what is missing, each with the command that fixes it. Before the stack exists it changes nothing. Once the stack exists, the same command also writes the config file and registers the recipes in `recipesDir`, replacing the registered set; `--dry-run` prevents both:

```sh
mkdir -p recipes
pylot devbox init --region <region>
```

## 3. Deploy the stack (path B only)

The stack ships inside the generated CLI package; the operator host needs no clone. `init --deploy` bootstraps CDK in the region if it has never been bootstrapped, then deploys with a pinned aws-cdk through `npx`. The first deployment takes a few minutes: run it with a long timeout or in the background.

**HUMAN STEP:** tell the person what will be created (two Lambdas, an S3 bucket, IAM roles, an operator policy, three secrets) and that the IAM changes need their approval, in one of two ways:

- they run `pylot devbox init --region <region> --deploy` in their own terminal, where CDK shows the IAM changes and asks; or
- they tell you to approve on their behalf, and you add `--yes`. Ask first; never pass `--yes` on your own.

```sh
pylot devbox init --region <region> --deploy --yes    # only after the person said yes
```

Expect `✓ stack` and a config file written. The `operator policy` line prints the policy ARN; step 6 creates the operator with it.

**If it fails:** `IAM changes need approval` → you ran without a terminal and without `--yes`; see above. Region has no Lambda MicroVMs → pick another region with the person.

**Alternative, a custom namespace.** The bundled stack only deploys the default namespace `pylot-devboxes`. For another one, deploy from a clone:

```sh
git clone https://github.com/fellowship-dev/pylot-devboxes ~/pylot-devboxes
cd ~/pylot-devboxes && npm install && npm run build
cd packages/infra
npx cdk bootstrap                         # once per account and region
npx cdk diff -c namespace=<ns>            # show the person what will be created, get approval
npx cdk deploy -c namespace=<ns>
```

Then pass `--namespace <ns>` to every `init` below.

## 4. Raise the MicroVM memory quota (path B, strongly recommended)

AWS caps the total baseline memory of a region's MicroVMs, running and suspended. New accounts can get far less than AWS's default; at a few GB, two devboxes fill the region. The `init` checklist warns under 16 GB and prints the request command. To check by hand:

```sh
aws service-quotas get-service-quota --service-code lambda --quota-code L-CD1C0CC4 --query Quota.Value
aws service-quotas get-aws-default-service-quota --service-code lambda --quota-code L-CD1C0CC4 --query Quota.Value
```

Both are in GB. If the first is lower than the person needs (about 4 GB per devbox alive at once), **HUMAN STEP:** ask how much to request, then:

```sh
aws service-quotas request-service-quota-increase --service-code lambda --quota-code L-CD1C0CC4 --desired-value <GB>
```

If AWS rejects the request because the value is not above the default, the account has a reduced limit. **HUMAN STEP:** the person opens a free *Service limit increase* support case at https://support.console.aws.amazon.com/support/home#/case/create (Lambda, "Max allocated ARM_64 MicroVM memory", each region) asking for the default, and tracks it at https://support.console.aws.amazon.com/support/home#/case/history.

This does not block the rest of setup.

## 5. Harness and GitHub credentials (path B only, bootstrap profile)

Each credential is stored once per region: every region has its own stack and secrets. If `init` says a credential is `already set`, stop and ask the person whether to keep it or replace it (rerun the same step with `--overwrite`).

### 5a. Claude subscription token

**HUMAN STEP:** the person runs `claude setup-token` in their own terminal (it opens a browser to approve) and saves the token it prints, alone on one line, into a private file outside any repository. They tell you the file's absolute path. Then:

```sh
chmod 600 /absolute/path/claude-token.txt
pylot devbox init --region <region> --claude-token-file /absolute/path/claude-token.txt
```

`init` checks the format (`sk-ant-oat…`) without printing it and rejects Anthropic API keys, which are not supported yet.

### 5b. Codex (ChatGPT login), optional

Skip unless the person wants Codex inside devboxes. `init --codex` makes a dedicated device login in a private temporary home (never the person's desktop login), stores it, and deletes the temporary copy. It waits for the person, so run it with a long timeout or in the background:

```sh
pylot devbox init --region <region> --codex
```

**HUMAN STEP:** the command prints a link and a code. Relay both to the person, wait while they approve in the browser, and wait for `✓ Codex login`.

A second region needs its own `--codex` login there. Never copy one login to two regions: each devbox refreshes it, and two stores of one login invalidate each other. To replace a stored login, the person first downs every Codex devbox in that region (a live box writes its refreshed old login back), then rerun with `--overwrite`.

Details: [credential support](../reference/credential-support.md).

### 5c. GitHub access

Recommended, a GitHub App. `init --github` waits up to 10 minutes for the browser, longer than most agent shell timeouts: run it in the background or with a long timeout.

```sh
pylot devbox init --region <region> --github                     # App on the person's account
pylot devbox init --region <region> --github --github-org <org>  # App owned by an organization
```

**HUMAN STEP:** the command opens GitHub in the browser with the App pre-filled. The person clicks *Create GitHub App*, then installs it on the repositories their devboxes will use. It must be finished in a browser on the same machine within 10 minutes.

Alternative for trying things out, a fine-grained token. **HUMAN STEP:** the person creates one at <https://github.com/settings/personal-access-tokens/new> (only the needed repositories, Contents and Pull requests read/write, short expiry) and saves it to a private file outside any repository. Then:

```sh
chmod 600 /absolute/path/github-token.txt
pylot devbox init --region <region> --github-token-file /absolute/path/github-token.txt
```

After verification, have the owner remove the temporary file when they are
ready.

## 6. Hand off to the operator, then configure the CLI

Path B, still with the bootstrap profile: create the operator and check it.

```sh
pylot devbox init --region <region> --operator
```

Expect `✓ bootstrap identity` (the bootstrap user's ARN and access key id), `✓ AWS profile pylot-devboxes-operator` (the IAM user `pylot-devboxes-operator` with the stack's `OperatorPolicy`, its key written to `~/.aws/credentials` only), `✓ operator check`, and `! bootstrap key <key id>  still active` with the exact command that retires it. Every ✗ comes with a next action: follow it and rerun; reruns reuse the operator user and profile.

**HUMAN STEP:** tell the person the bootstrap key id and ARN from the `bootstrap identity` line, and that the next command deactivates that key, so later administration needs a new key. Before that, confirm they have an independent way back into the account that can create a fresh administrator access key (the AWS console as the account owner, or an SSO or console administrator). On yes:

```sh
pylot devbox init --region <region> --operator --retire-bootstrap-key <key id>
```

Expect `✓ bootstrap key <key id>  inactive: AWS rejects it, and the operator still works`. It deactivates nothing while any step fails.

Then (both paths) switch to the operator and confirm, from the directory where the person keeps recipes: `init` registers what it finds in `recipesDir`. Keys left in `AWS_ACCESS_KEY_ID` are used whenever `AWS_PROFILE` is unset, so unset them (in every command, if your shell does not keep state):

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=<operator-profile>  # path B: pylot-devboxes-operator
pylot devbox init --region <region>    # ✓ AWS credentials shows the operator; it cannot read the platform secrets and says so, which is fine
pylot devbox config                    # prints the effective config and where each value came from
pylot devbox ls                        # an empty list is a pass
```

Path B, **HUMAN STEP:** the person removes the `pylot-bootstrap` profile from `~/.aws/credentials` (its key no longer works) and may delete the bootstrap user's key or the user in the IAM console. Never store an administrator key in a recipe or a devbox.

## 7. Install the agent skills and register the MCP server

Choose each integration separately. Preview its destination first. Skills are local instructions. MCP registers a local process with access to the launching user's credentials, files and configured service. Commands can create billable resources. See [AWS data handling](../guides/telemetry-capture.md) and [Cloudflare reporting](cloudflare.md#private-skill-telemetry). Neither installation requires a scheduled job or a hook.

```sh
pylot skills install --target claude --dry-run    # or: --target codex
pylot skills install --target claude
pylot mcp install claude-code --dry-run           # or: codex
pylot mcp install claude-code
```

This installs two skills (`pylot-cli` operates devboxes, `devbox-recipe` writes recipes), the copies that shipped with the installed CLI, and the `pylot` MCP server. If `skills install` refuses because a copy already exists (an earlier `npx skills` or hand-made copy), show the person its message and ask before rerunning with `--force`; the old copy is moved to a backup, not deleted. Claude Code users may install the skills as a plugin instead (`claude plugin marketplace add fellowship-dev/pylot-devboxes`, then `claude plugin install pylot@pylot-devboxes`); use one route, not both. `npx skills add fellowship-dev/pylot-devboxes -g -a claude-code -s '*' -y` also works and tracks the repository instead of the installed CLI.

### Update and remove local integrations

Installing a new CLI does not copy skills again. Preview and repeat the selected skills command to update. Inspect local edits before allowing replacement. MCP can follow an executable replaced at the same path. To change the registered path, preview `pylot mcp install <client> --update --dry-run` and repeat without `--dry-run` only on approval. Marketplace and third-party installers have their own update settings. Use a reviewed pinned CLI for manual updates.

Stop owned boxes first. Close the client. Remove only the installed `pylot-cli` and `devbox-recipe` directories from the paths shown by the installer (normally `~/.claude/skills` or shared `~/.agents/skills`). Preserve edits and restore previous copies from backups if needed. For plugin installs uninstall the plugin in its host instead. Remove only `mcpServers.pylot` from Claude's `~/.claude.json` or the `mcp_servers.pylot` table and its subtables from Codex's `~/.codex/config.toml`. Honor custom config directories. Keep other registrations. Restart and verify the entries are gone. When no other client needs it, uninstall the CLI in the same npm prefix used for installation. For the AWS quickstart use `npm uninstall -g --prefix "$HOME/.local/share/pylot-aws" pylot-cli`. For the Cloudflare quickstart use `npm uninstall -g --prefix "$HOME/.local/share/pylot-preview" pylot-cli`. Omit the prefix only for a default global install.

For Cloudflare, first inspect `~/.local/bin/pylot` and `~/.local/bin/pylot-cloudflare`. Remove only the selector marked “Pylot Cloudflare provider launcher” and the companion link pointing inside `~/.local/share/pylot-cloudflare`. Restore any prior launcher. Remove the unused copied companion directory and upstream link there after checking other consumers. Clear shell overrides and refresh the shell command cache. The operator profile and binding in `~/.config/pylot-cloudflare` remain sensitive. Arrange operator revocation before deleting the last working copy. Local config, backups and provider records remain until separately removed.

Skip to step 10 for CLI-only setups. For skills alone, reload the client and skip the remaining MCP instructions through step 9.

**HUMAN STEP:** the client must be restarted, which ends this session. The MCP server uses the AWS identity of the shell that starts the client, and `install` does not record one. Before restarting, tell the person:

- Start the client from a shell where the operator identity is active: `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=<operator-profile>` first. A client started from a desktop launcher does not see that shell: bind the profile in its `pylot` entry instead ([MCP: AWS profile](../guides/mcp.md#aws-profile-for-the-server)).

- For Claude Code, they can start it with turn-end pushes enabled: `claude --dangerously-load-development-channels server:pylot`. Optional; without it the agent uses `wait`, which also works.
- Resume using the same reviewed copy of this guide. Skip steps 8 and 9 unless the person chose MCP.

## 8. Check the registration

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=<operator-profile> AWS_REGION=<region>    # from the resume prompt
pylot mcp doctor claude-code --read-call                    # or: codex
```

Expect every layer to pass: registration, executable, startup, protocol, tools, and the `ls` read call. If the tools are missing in Claude Code, check `claude mcp list` for a `local` or `.mcp.json` entry named `pylot` that shadows the user-scope one.

## 9. Verify wake-ups

Skip this optional check unless the person requested wake-ups. Call the MCP tool `wake_check` with `mode: "wait"`. Its result should come back, in Claude Code as a background-task notification after about 130 seconds. If the person used the channel flag, also call it with `mode: "push"` and end your turn: a "channel push reached this session" message should arrive about 30 seconds later.

## 10. First devbox

A devbox needs a recipe describing the person's repository. **HUMAN STEP:** ask which repository, and where they keep recipes (`pylot devbox config` shows `recipesDir`; default `./recipes` relative to where `pylot` runs). On a shared installation, use the team's complete canonical recipes directory: sync replaces its declaration snapshot, including dormant recipes. Write the recipe with them, using `devbox-recipe` if installed, then:

```sh
pylot devbox recipe validate <recipesDir>/<name>.yaml
pylot devbox recipe sync
pylot devbox build <name> --wait
```

**HUMAN STEP:** before `up`, tell the person that a running devbox costs roughly $0.13 per hour at 2 GB and $0.25 per hour at 4 GB, and that `down` stops the cost. Then:

```sh
id=$(pylot devbox up <name> --wait)
pylot devbox prompt $id "run the test suite and summarize failures" --wait
pylot devbox down $id
```

## Done

Report to the person: CLI version, region, which harness credentials exist, GitHub mode (App or token), quota value and any pending increase, MCP doctor result if selected, `wake_check` results if selected and the first devbox's outcome.

## Updating

Use the same verified installation path as in [step 2](#2-install-the-cli).
For source-only commands, build and install the updated source package before
updating the client registration. Only run the commands for the integrations the person already chose and wants updated.

```sh
pylot mcp install claude-code --update --dry-run   # or: codex; shows what changes in the registration
pylot mcp install claude-code --update             # brings the registration up to this version
pylot skills install --target claude               # or: --target codex; updates pylot's own unedited copies
```

Then restart the client. Each CLI release bundles its stack, and the `init` checklist says when the deployed one is older. Upgrading it, adding or replacing a stored login, or a new region needs a fresh temporary administrator. **HUMAN STEP:** the person creates a new access key for the bootstrap user and saves it in the `pylot-bootstrap` profile, and approves the upgrade as in step 3. Then, in every region:

```sh
AWS_PROFILE=pylot-bootstrap pylot devbox init --region <region> --deploy --yes --operator   # prints the new key id and the retire command
AWS_PROFILE=pylot-bootstrap pylot devbox init --region <region> --operator --retire-bootstrap-key <new key id>
```

A custom namespace: pull the clone, rebuild, `cdk diff`, get approval, `cdk deploy -c namespace=<ns>`, then the same `--operator` commands with `--namespace <ns>`.

## Uninstalling

For client removal alone, follow [local removal](#update-and-remove-local-integrations) and stop there. The remaining steps destroy shared infrastructure.

The operator cannot delete the stack: it takes a temporary administrator. **HUMAN STEP:** the person approves the deletion, creates a new access key for the bootstrap user and saves it in the `pylot-bootstrap` profile, as for [updating](#updating). They delete that key afterwards.

1. As the operator, `down` every live devbox. Step 3 takes the operator's access away.

   ```sh
   pylot devbox ls
   ```

2. As the administrator, print the ARNs of the stack's policies (operator, debug and context). Do this and the next steps in each region.

   ```sh
   aws --profile pylot-bootstrap --region <region> cloudformation describe-stacks --stack-name pylot-devboxes --query "Stacks[0].Outputs[?contains(OutputKey, 'PolicyArn')].OutputValue" --output text
   ```

3. For each ARN, list who holds the policy and detach it from every one. AWS [refuses to delete an attached policy](https://docs.aws.amazon.com/IAM/latest/APIReference/API_DeletePolicy.html), so the stack deletion would fail. For a role that IAM Identity Center manages, remove the policy from its permission set instead.

   ```sh
   aws --profile pylot-bootstrap iam list-entities-for-policy --policy-arn <arn>
   aws --profile pylot-bootstrap iam detach-user-policy --policy-arn <arn> --user-name <name>     # a user
   aws --profile pylot-bootstrap iam detach-role-policy --policy-arn <arn> --role-name <name>     # a role
   aws --profile pylot-bootstrap iam detach-group-policy --policy-arn <arn> --group-name <name>   # a group
   ```

4. Delete the stack and wait. A clone can run `npx cdk destroy -c namespace=<ns>` in `packages/infra` instead.

   ```sh
   aws --profile pylot-bootstrap --region <region> cloudformation delete-stack --stack-name pylot-devboxes
   aws --profile pylot-bootstrap --region <region> cloudformation wait stack-delete-complete --stack-name pylot-devboxes
   ```

The bucket and the stack's three secrets (`<ns>/broker/signing-keys`, `<ns>/broker/fingerprint-key`, and `<ns>/github-app`, which holds the App's private key) are retained by design; delete them by hand if wanted. Secrets the person created (`<ns>/harness/*`, `<ns>/github-token`, `<ns>/workloads/recipes/*`) are not stack resources either, nor are the IAM users `<ns>-operator` and the bootstrap user. Remove the `pylot` entry from `~/.claude.json` or `~/.codex/config.toml`, keeping the backup `install` wrote.
