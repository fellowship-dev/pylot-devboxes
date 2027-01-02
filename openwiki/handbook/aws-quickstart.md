---
type: guide
title: "Quickstart: zero to first devbox"
---
# Quickstart: zero to first devbox

> Published 2.26.0 enables AWS execution metadata by default. To decline, run `pylot devbox config set telemetry false` and check `pylot devbox capture` before booting. AWS execution metadata defaults to off in Pylot 2.27.0 and later. An explicit setting carries forward when upgrading.

About 20 minutes, most of it waiting for AWS. Prefer to let your coding agent do it? Give it the [agent install guide](agent-install.md); it follows these same steps and stops when it needs you.

You need:

- an AWS account in a region with [Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html) (`us-east-1` is the tested one);
- a temporary administrator for setup: an [IAM user](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_users_create.html) with `AdministratorAccess` and one [access key](https://docs.aws.amazon.com/IAM/latest/UserGuide/access-keys-admin-managed.html), in an AWS profile of its own (`aws configure --profile pylot-bootstrap`). Setup ends by deactivating that key. Never use root access keys;
- an independent way back into the account that can create a fresh administrator access key later (the AWS console as the account owner, or an SSO or console administrator). Setup deactivates the key it runs with, and every later administration task needs a new one;
- Node.js 22+ and the [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html);
- a GitHub account or organization where you can install apps;
- a Claude subscription with Claude Code installed (for Claude Code devboxes) and/or a ChatGPT login with the Codex CLI installed (for Codex devboxes).

The CLI package you install in step 2 includes the stack. You do not need a clone of the repository.

## 1. Identities, on purpose

| Identity | Used for | Permissions |
|---|---|---|
| **Bootstrap** (a temporary administrator IAM user's key; "the deploy identity" in init's messages) | `pylot devbox init` while it deploys the stack, stores the model and GitHub credentials and creates the operator; init deactivates the key at the end | broad, for minutes |
| **Operator** (the AWS profile `pylot-devboxes-operator`, created by init) | every other `pylot` command, including `pylot secrets`, and the MCP server | only the stack's `OperatorPolicy` |
| **Devboxes** | nothing in AWS | none: they hold one short-lived broker session token |

The operator can build images, run, suspend and terminate MicroVMs named `<namespace>-*`, call the broker's operator URL (which includes listing and setting recipe secrets) and use the bucket. It cannot read any secret directly, change IAM or touch the stack. Devboxes never get AWS credentials ([ADR 0003](../decisions/0003-broker-trust-model.md)). No recipe or devbox ever holds administrator credentials.

## 2. Install the CLI

Install the published CLI with Node.js 22 or newer. If your Cloudflare
installation already reports 2.26.0, reuse it. Keep the CLI in its own
prefix so the Cloudflare selector can use `~/.local/bin/pylot`.

```sh
prefix="$HOME/.local/share/pylot-aws"
npm install -g --prefix "$prefix" pylot-cli@2.26.0
export PATH="$HOME/.local/bin:$prefix/bin:$PATH"
pylot --version
pylot secrets --help
pylot devbox init --help
```

For the GitHub release, [download with curl and verify the checksum](agent-install.md#verify-the-download-before-installing), then install the local file in place of `pylot-cli@2.26.0`.

Check that help includes `secrets list`, `secrets set`, `--operator` and
`--retire-bootstrap-key`. For an existing AWS stack, check
[provider compatibility](../reference/providers.md#aws-package-and-source-builds)
before upgrading.

## 3. Set up a region: `pylot devbox init`

With the bootstrap profile, in a terminal, from the directory that holds (or will hold) your recipes. To use a GitHub token instead of the App, read [step 4](#4-github-access) before you answer:

```sh
export AWS_PROFILE=pylot-bootstrap
mkdir -p recipes                     # recipesDir (default ./recipes); empty is fine
pylot devbox init --region us-east-1
```

Init checks everything, then offers each missing piece in order and runs the checklist again with the ones you accept:

```
✓ AWS credentials  arn:aws:iam::111122223333:user/setup-admin (account 111122223333)
✓ Lambda MicroVMs in us-east-1
! MicroVM memory quota  8 GB: about 2 4 GB devboxes at once, running or suspended
✗ stack pylot-devboxes  not found in us-east-1
…
Set up what is missing now? Each step also has its own flag (see --help).
Deploy the pylot-devboxes stack to us-east-1 with this AWS identity (bootstraps CDK there first if needed)? [y/N] y
Store a Claude Code login (runs `claude setup-token`)? [y/N] y
Store a dedicated Codex login (device login in your browser, separate from your desktop login)? [y/N] n
Create a GitHub App for devbox access to your repositories (opens your browser)? [y/N] y
Create the operator AWS profile pylot-devboxes-operator (IAM user pylot-devboxes-operator with the stack's OperatorPolicy), check it with its own key, then deactivate this bootstrap key AKIA… of arn:aws:iam::111122223333:user/setup-admin in account 111122223333? [y/N] y
```

The last step runs after everything else and ends like this:

```
✓ AWS profile pylot-devboxes-operator  created in /home/me/.aws/credentials
✓ operator check  arn:aws:iam::111122223333:user/pylot-devboxes-operator: broker, recipe sync, workload secret set and list; direct Secrets Manager reads denied
✓ bootstrap key AKIA…  inactive: AWS rejects it, and the operator still works
```

Each step, and the flag that runs it on its own:

| Step | Flag | What happens |
|---|---|---|
| Deploy the stack | `--deploy` | Deploys the stack bundled with this CLI through `npx aws-cdk`, bootstrapping CDK in the region first if it has never been used there. CDK shows the IAM changes and asks you to approve them (`--yes` approves them for you). Creates two broker Lambdas, a bucket, the MicroVM roles, the `OperatorPolicy` and the signing-key and GitHub App secrets ([infra README](../reference/packages/infra.md)). Run it again after upgrading the CLI to upgrade the stack. |
| Claude Code login | `--claude` | Runs `claude setup-token` (approve in your browser), then asks you to paste the token it prints, hidden. Stored as `pylot-devboxes/harness/claude`. `--claude-token-file <path>` reads it from a private file instead. |
| Codex login | `--codex` | Runs a Codex device login in a fresh private home: open the link, enter the code. It is a login dedicated to devboxes, never a copy of your desktop `~/.codex/auth.json`. Stored as `pylot-devboxes/harness/codex`, and the temporary home is deleted, so the stored copy is the only one until a devbox receives it. |
| GitHub access | `--github` | See [step 4](#4-github-access). |
| Operator handoff | `--operator`, `--retire-bootstrap-key <key id>` | Creates the IAM user `pylot-devboxes-operator` (once; later runs reuse it) with the region's `OperatorPolicy`, and writes its key to the AWS profile of the same name, mode 0600 (`AWS_SHARED_CREDENTIALS_FILE` is honored). Checks it with that key alone: its identity, the operator URL, a recipe sync, a set and list of a synthetic value in the `pylot-operator-check` bundle, and that it cannot read Secrets Manager directly. With `--retire-bootstrap-key` (the guided question passes it for you), and only when every step passed, it deactivates that key, which must be the one the command runs with, then proves AWS rejects it and the operator still works. Root, SSO and assumed-role sessions are refused before anything changes. |

The agent inside the devbox signs in with your own subscription; API keys are not supported yet. The login is delivered into the devbox, where the guest can use and read it: [where the model login lives](../reference/credential-support.md) says what you can limit or revoke and why the Codex rules exist. Init never prints a credential and never takes one as an argument. An existing credential is only replaced with `--overwrite`.

**Regions are independent.** Each region has its own stack and its own logins, so run init once per region ([second region](../guides/second-region.md)). Give each region its own Codex device login: one login refreshed from two places breaks both.

Re-run `pylot devbox init --region us-east-1` at any time: it shows what is done and what is left. Once the stack exists, it also writes the config file (`~/.config/pylot-devboxes/config.yaml`) and registers the recipes in `recipesDir`, replacing the registered set, so run it where your recipes are. Every ✗ comes with a next action. Without a terminal (CI, agents) or with `--no-input`, it never prompts, and does the rest the same. `--dry-run` writes and registers nothing. Init backs up an existing config and keeps keys it does not manage, such as `recipesDir`.

**Then switch to the operator** in every shell and before starting your coding agent, and check it:

```sh
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
export AWS_PROFILE=pylot-devboxes-operator
pylot devbox init --region us-east-1   # ✓ AWS credentials  arn:aws:iam::111122223333:user/pylot-devboxes-operator
```

Keys left in `AWS_ACCESS_KEY_ID` are used whenever `AWS_PROFILE` is unset, so unset them. The operator rerun cannot read the platform secrets and shows those lines as `!`, by design. `pylot devbox config` shows the effective config and where each value came from. Remove the bootstrap profile from `~/.aws/credentials` (its key no longer works), and delete the key or the whole bootstrap user in the IAM console when you no longer need it. Init never deletes users or keys.

If the handoff stops, init says which step failed and leaves the bootstrap key active. IAM changes reach STS and Lambda within about a minute; init waits that long for each, then stops and asks for a rerun. Fix it and run the same command again: it reuses the operator user and profile instead of creating new ones, and a key whose secret is lost is reported, never duplicated. Without the guided question, run `pylot devbox init --region us-east-1 --operator` first; it prints the exact `--retire-bootstrap-key` command to run once everything passes.

**Later administration** (upgrading the stack with `--deploy`, adding or replacing a login with `--claude`, `--codex` or `--github`, a second region) needs a fresh temporary administrator: create a new access key for the bootstrap user, select it for that one command and retire it in the same run, for example `AWS_PROFILE=pylot-bootstrap pylot devbox init --region us-east-1 --deploy --retire-bootstrap-key <new key id>`. The operator cannot do these: it has no access to the platform secrets or IAM. With SSO or roles instead of IAM users, attach the `OperatorPolicy` (its ARN is in the checklist) to the operator's role or permission set yourself; init does not retire anything then.

### Memory quota

AWS caps the total baseline memory of a region's MicroVMs, **running and suspended**. The default is 1,024 GB in us-east-1, but new accounts can start much lower; at a few GB, two devboxes fill the region and the next `up` is refused. Init shows yours and, when it is under 16 GB, the command to request more (budget about 4 GB per devbox you want alive at once):

```sh
aws service-quotas request-service-quota-increase --region us-east-1 --service-code lambda --quota-code L-CD1C0CC4 --desired-value 64
```

If the console refuses any value at or below 1,024 GB, your account has a reduced limit: open a *Service limit increase* [support case](https://support.console.aws.amazon.com/support/home#/case/create) instead and track it in [case history](https://support.console.aws.amazon.com/support/home#/case/history). You don't have to wait for it to finish the quickstart. Until it is raised, `down` (not `suspend`) frees quota, and a second region with `up --region auto` spreads the load.

**From source, or another namespace.** The bundled stack uses the namespace `pylot-devboxes`. For another namespace, or to deploy your own changes, deploy from a clone and then run init without `--deploy`:

```sh
git clone https://github.com/fellowship-dev/pylot-devboxes && cd pylot-devboxes
npm install && npm run build
cd packages/infra && npx cdk bootstrap && npx cdk deploy -c namespace=<ns>
pylot devbox init --region us-east-1 --namespace <ns>
```

Recipes that list `secrets:` read them from the bundle `pylot-devboxes/workloads/recipes/<recipe>` (the stack's `WorkloadSecretPrefix`). Set each key as the operator from a private file, never an argument: `pylot secrets set KEY --recipe <recipe> --file /absolute/private/value.txt`; `pylot secrets list` shows fingerprints and usage, never values. Shapes: [broker README](../reference/packages/broker.md#secrets-layout).

## 4. GitHub access

Both options **write a platform secret**, so they need the bootstrap key. The guided init in step 3 creates the App before the handoff, and then nothing here is left to do. It never offers the token: answer `n` to the App and to the handoff, run a token command below, then run `pylot devbox init --region us-east-1 --operator` and the `--retire-bootstrap-key` command it prints. After the handoff, either option needs a fresh key (step 3, later administration).

**Recommended: a GitHub App** ([guide](../guides/github-app.md)). Init opens your browser on GitHub with the App pre-filled (Contents and Pull requests read/write, Metadata read, no webhook, private). You click *Create GitHub App*, init stores it, then opens the install page: install the App on the repositories your recipes use. Devboxes get one-hour tokens scoped to their recipe's repos.

```sh
pylot devbox init --region us-east-1 --github                    # App on your account
pylot devbox init --region us-east-1 --github --github-org acme  # App owned by an organization
```

**To try things out: a fine-grained token** ([guide](../guides/github-token.md)). Create it at <https://github.com/settings/personal-access-tokens/new> with *Only select repositories*, *Contents* and *Pull requests* read/write and a short expiry. Paste it at the hidden prompt or pass a private file outside any repository (`chmod 600`, delete it afterwards), never as an argument:

```sh
pylot devbox init --region us-east-1 --github-token                # paste it (hidden) at the prompt
pylot devbox init --region us-east-1 --github-token-file /absolute/private/token.txt --github-repos acme/web,acme/api
```

The token never reaches the agent: the devbox's credential proxy adds it to GitHub requests.

Telemetry: the broker always keeps content-free cost records (tokens, timing, status) for `pylot devbox usage`. Execution metadata (tool and skill names, ids, outcomes, timings, never prompts, paths or repository names) is written to your devboxes' own CloudWatch log groups only after `pylot devbox config set telemetry true`. Set it to false and restart affected boxes to stop capture. Storing task context (requests, responses, skill descriptions) in your own bucket also requires metadata and stays off until you run `pylot devbox config set captureContext true`. Nothing is sent to the Pylot maintainers. `pylot devbox capture` shows what is captured, where it goes and for how long; `pylot devbox export` reads it back after a devbox is gone. Lambda creates the log groups with no expiry; `build` and `up` give a group without one a 30-day retention and keep any retention it already has (`pylot devbox config set logRetentionDays <days>` enforces your value; `0` leaves retention alone). Everything: [telemetry, private context and export](../guides/telemetry-capture.md); queries: [CLI README, Telemetry](../reference/packages/cli.md#telemetry).

## 5. First recipe

A recipe describes repos, image, services, hooks and harness. Write one per repo group in your `recipesDir` (default `./recipes`). The [devbox-recipe skill](../../skills/devbox-recipe/SKILL.md) walks a coding agent through writing and verifying one; the schema is in the [CLI README](../reference/packages/cli.md#recipes).

```yaml
# recipes/web.yaml
name: web
repos:
  - repo: your-org/web
ports: [3000]                     # app ports `forward` may reach
hooks:                            # a missing file is skipped
  setup: .devbox/setup.sh
  start: .devbox/start.sh
harness:
  default: claude
```

Add `image.dockerfile` and `services` when the repo needs them.

```sh
pylot devbox recipe validate recipes/web.yaml
pylot devbox recipe ls                          # shows each recipe's tier and estimated $/h
```

Register the complete recipes directory before building. Sync replaces the registered declaration snapshot, including dormant recipes; on a shared installation, use the team's canonical directory.

```sh
pylot devbox recipe sync
```

## 6. Build, boot, prompt, look, stop

```sh
pylot devbox build web --wait                           # image build; rebuild when the Dockerfile changes
id=$(pylot devbox up web --wait)                        # boots from the latest build, prints the id
pylot devbox prompt $id "run the test suite and summarize failures" --wait
pylot devbox forward $id 3000                           # the app on http://127.0.0.1:3000
pylot devbox status $id
pylot devbox suspend $id                                # stop compute, keep memory and disk; resume later
pylot devbox down $id                                   # stop paying; frees memory quota
```

Success looks like: `up` prints an id within a couple of minutes, `prompt --wait` streams the agent's work and exits 0, `status` shows `ready`. Ids accept unique prefixes. The agent pushes to `devbox/<id>` branches. Next: [Issue to PR, step by step](../reference/packages/cli.md#issue-to-pr-step-by-step).

## 7. Connect your coding agent

Skip this step unless you choose MCP. Preview `pylot mcp install claude-code --dry-run` (or `codex`) first. Skills and wake notifications are separate options. See [local removal](agent-install.md#update-and-remove-local-integrations).

```sh
pylot mcp install claude-code      # or: codex
# restart the client from a shell with the operator identity (AWS_PROFILE) active
pylot mcp doctor claude-code --read-call
```

Only if you want notifications, ask the agent to call `wake_check`. Claude Code users can start it with `--dangerously-load-development-channels server:pylot` so finished turns are pushed to the agent; without it, the agent calls `wait`. Details: [MCP guide](../guides/mcp.md).

## Cost

A 2 GiB devbox costs about $0.13 per running hour and a 4 GiB one about $0.25 (us-east-1 Arm list prices), more only while it bursts. Suspended devboxes cost snapshot storage only. The stack itself costs a few dollars a month, mostly Secrets Manager. See [tiers and cost](../reference/packages/cli.md#tiers-and-cost).

## Tear it down

Follow [Uninstalling](agent-install.md#uninstalling), in its order: `down` every devbox, detach the stack's policies, then delete the stack.

The bucket (it holds session archives) and the stack's three secrets, `broker/signing-keys`, `broker/fingerprint-key` (the key workload secret fingerprints are computed with) and `github-app` (the App's private key), are retained on purpose; delete them by hand if you want them gone. Secrets you created (`harness/*`, `github-token`, `workloads/recipes/*`) are not stack resources: delete them with `aws secretsmanager delete-secret`. Neither are the IAM users `pylot-devboxes-operator` and the bootstrap user: delete them in the IAM console. Uninstall the GitHub App from your account settings.

## When something fails

- `init` says *not found*: wrong `--region` or `--stack`, or the stack is not deployed yet (`pylot devbox init --region <r> --deploy`).
- `✗ bootstrap identity`: the command runs as root, an SSO or assumed-role session, or the operator. Select the temporary administrator IAM user's profile.
- `✗ AWS credentials  InvalidClientTokenId` after the handoff: the shell still selects the retired bootstrap key. `unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=pylot-devboxes-operator`.
- `✗ AWS profile pylot-devboxes-operator  an earlier run started creating an access key … did not record its outcome`: a key creation was interrupted, and its record (`pending-key.pylot-devboxes-operator.json` beside the config file, no secret in it) stops init from creating another. List the user's keys (`aws iam list-access-keys --user-name pylot-devboxes-operator`; a new key can take a moment to appear), delete each one no AWS profile holds, delete the record, then run the same command again.
- `✗ operator check  recipe sync`: the recipes directory is missing or does not parse; create it (`mkdir -p recipes`) or fix the file it names, then run the same command again.
- `init --deploy` stops at the IAM approval when not in a terminal: run it from a terminal, or add `--yes` once you have read what it creates.
- `init --claude` or `--codex` says *already set*: that region already has the login; `--overwrite` replaces it (for Codex, `down` that region's Codex devboxes first).
- `up` is refused with a memory table: the region's MicroVM memory quota is full. `down` a box (suspended boxes count too), or raise the quota ([step 3](#3-set-up-a-region-pylot-devbox-init)).
- The quota page only lets you request **more than** AWS's default (1,024 GB): your account has a reduced value applied, and the console can't lower it back to normal. Open a free *Service limit increase* support case ([create](https://support.console.aws.amazon.com/support/home#/case/create)) for Lambda, quota "Max allocated ARM_64 MicroVM memory", in each region you use; ask for the default and say what you run. Follow it in [case history](https://support.console.aws.amazon.com/support/home#/case/history) and reply quickly when AWS answers.
- `up` fails with `github_app_not_installed`: install the App on every repo in the recipe.
- `503 not_configured` from the broker: no GitHub credential yet; run `pylot devbox init --github` (or `--github-token`).
- `--github` never returns to the terminal: finish on GitHub within 10 minutes, in a browser on the same machine (the callback is `127.0.0.1`).
- `AccessDenied` on `build`/`up`: the operator identity is missing the `OperatorPolicy`.
- The MCP tools don't show up in the client: restart it; then `pylot mcp doctor <client>`. In Claude Code, a `local` or project (`.mcp.json`) entry named `pylot` can shadow the user-scope one.
