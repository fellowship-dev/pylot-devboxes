---
type: guide
title: "Installing pylot-devboxes (for coding agents)"
sources:
  - resource: repo://packages/providers/cloudflare/install.mjs
  - resource: repo://scripts/pack-check.mjs
  - resource: repo://packages/providers/cloudflare/check-recipe.mjs
  - resource: repo://recipes/cloudflare-public.json
---
# Installing pylot-devboxes (for coding agents)

## Choose a provider

For AWS Lambda MicroVMs, use the procedure below. For Cloudflare, follow
[the source installation](cloudflare.md#setup). Stop before deployment until
the owner confirms the account and approves paid Containers. If you already
have a verified release candidate, you can skip the build as described below.

### Cloudflare from a staged package

For a new owner, confirm Node.js 22+, npm, Wrangler 4.172.1+, a Cloudflare
account with Containers enabled, and approval for the target account and
usage charges before deployment. Get the candidate tarball and its trusted
SHA-256 digest from the maintainer. On Linux, from the download directory
with `archive` set to the tarball filename and `digest` to the expected hash,
run the following in a fresh shell. On macOS substitute `shasum -a 256 -c -`
for `sha256sum -c -`.

```sh
set -e
printf '%s  %s\n' "$digest" "$archive" | sha256sum -c -
prefix="$HOME/.local/share/pylot-candidate"
npm install --global --prefix "$prefix" "./$archive"
export PATH="$HOME/.local/bin:$prefix/bin:$PATH"
cd "$prefix/lib/node_modules/pylot-cli/cloudflare"
test -f wrangler.json
node check-public-recipe.mjs claude-pony
export PYLOT_UPSTREAM="$prefix/bin/pylot"
```

The offline plan shows the public commit, lease and test command. It
should say `"verified":false` until you run the check in a real checkout.
The package includes `cloudflare-public.json` as an example. Deploying the
default Worker does not automatically enable OpenSEO. After setup, check
a ready, unmodified Claude Pony box with
`node check-public-recipe.mjs claude-pony --box "$id"` before delegating.
Use a trusted project for direct login. The guest can use the login itself.

Continue at the deployment command in [Cloudflare setup](cloudflare.md#setup).
Keep secrets out of chat. After importing the binding, verify
`pylot devbox --provider cloudflare recipes`. Use the public Pony recipe
to check lifecycle before enabling model access. An invited teammate with
an existing operator profile should skip deployment and secret import,
run `node install.mjs` without an origin and verify the same recipe listing.
A fresh teammate without an approved profile needs owner provisioning.
Do not replace a shared Worker's operator secret with a newly generated one.

If installation stops, rerun the same command with the original origin.
The bundled installer publishes the profile and binding together. A
`.pending-` directory left after interruption may contain an unused secret.
Keep it private. If the active directory contains only one file, recover
the matching pair from the owner before retrying. A different origin needs
a separate profile. Package CI times cold npm installation, configuration
against a placeholder URL and repeat setup in a clean home. These timings
exclude cloud provisioning, user approvals and the first model turn.

## Set up AWS

This guide is written for an AI coding agent (Claude Code, Codex or similar) that a person asked to set up pylot-devboxes. A person can follow it too. Work through the steps in order.

**Rules for the agent:**

- Steps marked **HUMAN STEP** need the person. Stop, tell them exactly what to do, and wait for them to say it is done. Never guess what they would choose (AWS account, region, GitHub owner, repositories).
- Never ask for a secret in chat, never put one in a command argument, and never print one. The person writes secrets to private files and you pass the path (`--claude-token-file`, `--github-token-file`); never `cat` them. Don't use the CLI's hidden-prompt input: your shell has no terminal for it. Without a terminal, `pylot devbox init` never prompts: it only does the steps whose flags you pass.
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

Follow [Quickstart: install the CLI](aws-quickstart.md#2-install-the-cli). Release `2.9.0` includes the workload-secret and operator-handoff commands used below. Check [provider compatibility](../reference/providers.md#aws-package-and-source-builds) before upgrading an existing AWS installation.

Verify `pylot secrets --help` and `pylot devbox init --help` include `list`, `set`, `--operator` and `--retire-bootstrap-key`. If `pylot` is not found, the npm global bin directory is not on `PATH`: check `npm prefix -g`.

Path B: run the checklist once, from the directory where the person keeps recipes (`recipesDir`, default `./recipes`; an empty directory is fine). It changes nothing and lists what is missing, each with the command that fixes it:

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
git clone https://github.com/fellowship-dev/pylot-devboxes-public ~/pylot-devboxes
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

Then (both paths) switch to the operator and confirm. Keys left in `AWS_ACCESS_KEY_ID` are used whenever `AWS_PROFILE` is unset, so unset them (in every command, if your shell does not keep state):

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=<operator-profile>  # path B: pylot-devboxes-operator
pylot devbox init --region <region>    # ✓ AWS credentials shows the operator; it cannot read the platform secrets and says so, which is fine
pylot devbox config                    # prints the effective config and where each value came from
pylot devbox ls                        # an empty list is a pass
```

Path B, **HUMAN STEP:** the person removes the `pylot-bootstrap` profile from `~/.aws/credentials` (its key no longer works) and may delete the bootstrap user's key or the user in the IAM console. Never store an administrator key in a recipe or a devbox.

## 7. Install the agent skills and register the MCP server

Do both before restarting, so one restart loads everything:

```sh
pylot skills install --target claude --dry-run    # or: --target codex
pylot skills install --target claude
pylot mcp install claude-code --dry-run           # or: codex
pylot mcp install claude-code
```

This installs two skills (`pylot-cli` operates devboxes, `devbox-recipe` writes recipes), the copies that shipped with the installed CLI, and the `pylot` MCP server. If `skills install` refuses because a copy already exists (an earlier `npx skills` or hand-made copy), show the person its message and ask before rerunning with `--force`; the old copy is moved to a backup, not deleted. Claude Code users may install the skills as a plugin instead (`claude plugin marketplace add fellowship-dev/pylot-devboxes-public`, then `claude plugin install pylot@pylot-devboxes`); use one route, not both. `npx skills add fellowship-dev/pylot-devboxes-public -g -a claude-code -s '*' -y` also works and tracks the repository instead of the installed CLI.

**HUMAN STEP:** the client must be restarted, which ends this session. The MCP server uses the AWS identity of the shell that starts the client, and `install` does not record one. Before restarting, tell the person:

- Start the client from a shell where the operator identity is active: `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=<operator-profile>` first. A client started from a desktop launcher does not see that shell: bind the profile in its `pylot` entry instead ([MCP: AWS profile](../guides/mcp.md#aws-profile-for-the-server)).

- For Claude Code, they can start it with turn-end pushes enabled: `claude --dangerously-load-development-channels server:pylot`. Optional; without it the agent uses `wait`, which also works.
- In the new session, paste: *"Continue the pylot-devboxes setup from step 8 of https://raw.githubusercontent.com/fellowship-dev/pylot-devboxes-public/main/openwiki/handbook/agent-install.md. Operator profile: <operator-profile>, region: <region>."*

## 8. Check the registration

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=<operator-profile> AWS_REGION=<region>    # from the resume prompt
pylot mcp doctor claude-code --read-call                    # or: codex
```

Expect every layer to pass: registration, executable, startup, protocol, tools, and the `ls` read call. If the tools are missing in Claude Code, check `claude mcp list` for a `local` or `.mcp.json` entry named `pylot` that shadows the user-scope one.

## 9. Verify wake-ups

Call the MCP tool `wake_check` with `mode: "wait"`. Its result should come back, in Claude Code as a background-task notification after about 130 seconds. If the person used the channel flag, also call it with `mode: "push"` and end your turn: a "channel push reached this session" message should arrive about 30 seconds later.

## 10. First devbox

A devbox needs a recipe describing the person's repository. **HUMAN STEP:** ask which repository, and where they keep recipes (`pylot devbox config` shows `recipesDir`; default `./recipes` relative to where `pylot` runs). On a shared installation, use the team's complete canonical recipes directory: sync replaces its declaration snapshot, including dormant recipes. Use the `devbox-recipe` skill to write the recipe with them, then:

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

Report to the person: CLI version, region, which harness credentials exist, GitHub mode (App or token), quota value and any pending increase, MCP doctor result, `wake_check` results and the first devbox's outcome.

## Updating

Use the same verified installation path as in [step 2](#2-install-the-cli).
For source-only commands, build and install the updated source package before
updating the client registration.

```sh
pylot mcp install claude-code --update --dry-run   # or: codex; shows what changes in the registration
pylot mcp install claude-code --update             # brings the registration up to this version
npx skills update
```

Then restart the client. Each CLI release bundles its stack, and the `init` checklist says when the deployed one is older. Upgrading it, adding or replacing a stored login, or a new region needs a fresh temporary administrator. **HUMAN STEP:** the person creates a new access key for the bootstrap user and saves it in the `pylot-bootstrap` profile, and approves the upgrade as in step 3. Then, in every region:

```sh
AWS_PROFILE=pylot-bootstrap pylot devbox init --region <region> --deploy --yes --operator   # prints the new key id and the retire command
AWS_PROFILE=pylot-bootstrap pylot devbox init --region <region> --operator --retire-bootstrap-key <new key id>
```

A custom namespace: pull the clone, rebuild, `cdk diff`, get approval, `cdk deploy -c namespace=<ns>`, then the same `--operator` commands with `--namespace <ns>`.

## Uninstalling

```sh
pylot devbox ls                      # down every live devbox first
aws cloudformation delete-stack --stack-name pylot-devboxes   # in each region; a clone can run `npx cdk destroy -c namespace=<ns>` instead
```

The bucket and the stack's three secrets (`<ns>/broker/signing-keys`, `<ns>/broker/fingerprint-key`, and `<ns>/github-app`, which holds the App's private key) are retained by design; delete them by hand if wanted. Secrets the person created (`<ns>/harness/*`, `<ns>/github-token`, `<ns>/workloads/recipes/*`) are not stack resources either, nor are the IAM users `<ns>-operator` and the bootstrap user. Remove the `pylot` entry from `~/.claude.json` or `~/.codex/config.toml`, keeping the backup `install` wrote.
