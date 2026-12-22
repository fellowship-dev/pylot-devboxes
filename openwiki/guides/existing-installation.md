---
type: guide
title: "Existing installations: moving to the operator handoff"
---
# Existing installations: moving to the operator handoff

Use this when the stack was set up before `pylot devbox init --operator` existed: operators attached the `OperatorPolicy` to identities of their own, and an administrator key may still be in daily use. The handoff ([quickstart](../handbook/aws-quickstart.md#3-set-up-a-region-pylot-devbox-init)) adds an operator; it changes nothing else. Existing identities keep their policies and keys and keep working until you change them.

Run the read-only audit and every IAM change below with a temporary administrator, never from a devbox.

## 1. Audit who holds what

For each region's stack:

```sh
aws cloudformation describe-stacks --region <region> --stack-name pylot-devboxes --query "Stacks[0].Outputs[?OutputKey=='OperatorPolicyArn'].OutputValue" --output text
aws iam list-entities-for-policy --policy-arn <OperatorPolicyArn>      # users, groups and roles holding it
```

Then list, per identity, what uses it: hosts and their AWS profiles, CI jobs, and MCP clients (the `env` of their `pylot` entry, see [MCP: AWS profile](mcp.md#aws-profile-for-the-server)). Check also where any administrator key is stored. A recipe whose secrets include one delivers it to every devbox of that recipe. `pylot secrets list` cannot find those: it shows only bundles registered under this release's workload prefix, never the older `<namespace>/recipes/<recipe>` bundles or any other secret in the account, and the operator has no `ListSecrets`. Audit the old bundles as the temporary administrator, as in [Recipe secrets move to a new prefix](#recipe-secrets-move-to-a-new-prefix).

## Recipe secrets move to a new prefix

A stack from this release reads recipe secrets only from `<namespace>/workloads/recipes/<recipe>` (its `WorkloadSecretPrefix`), with no fallback to the older `<namespace>/recipes/<recipe>`. The operator handoff below moves no value. Deploying this release's stack without moving them first stops every recipe secret from reaching devboxes. Moving them is a prerequisite and a separate workflow for the account owner to qualify; pylot has no command for it, and this guide neither performs nor proves it.

Before deploying, a temporary administrator in the same account:

1. Lists the old bundles' metadata (`aws secretsmanager list-secrets --filters Key=name,Values=<namespace>/recipes/`) and each one's key names without printing values (`aws secretsmanager get-secret-value --secret-id <name> --query SecretString --output text | jq -r 'keys[]'`).
2. Decides per key. A bootstrap or standing administrator key, an infrastructure deployment credential or a platform credential (the model logins, GitHub access) is never imported: it is retired as in step 4. A scoped workload credential, an AWS key included (for example one a backup or upload job uses), is imported only after an audit of its effective permissions, its consumers and its account shows it is scoped to that work, and with its owner's authority. A key whose permissions or consumers are unknown or broad is held, neither imported nor retired, until that audit is done; nothing is retired wholesale.
3. Writes each new bundle from a temporary private file holding only the kept keys, never an argument, in a shell with `umask 077` (so the file is created owner-only) and in a directory only that administrator can read: `aws secretsmanager get-secret-value --secret-id <old> --query SecretString --output text | jq --argjson keep '["KEY_A","KEY_B"]' 'with_entries(select(.key as $k | $keep | index($k)))' > <private file>`, then `aws secretsmanager create-secret --name <namespace>/workloads/recipes/<recipe> --secret-string file://<private file>`. That administrator is the file's custodian. Remove it (`rm <private file>`) once the write is verified: the returned ARN is in the same account and region, and the new bundle's key names (`jq -r 'keys[]'` as in step 1) are the kept ones. If the reply was lost or unclear, verify that way before anything else; a repeated `create-secret` refuses an existing name instead of writing twice. Never keep the file as a backup or copy it elsewhere: Secrets Manager holds the value.

After the deploy, run `pylot devbox recipe sync` as the operator. `pylot secrets list` shows the imported keys, with unknown per-key dates because they were written outside the broker. Recreate the devboxes that use them (`pylot devbox up`): a session authorized before the broker recorded grants gets no workload secret (`403 grant_unrecorded`). Keep the old bundles until the new path has been checked, then delete them yourself.

## 2. Create or hand over the operator

**A new operator** (the default): run the handoff without `--retire-bootstrap-key` first.

```sh
AWS_PROFILE=<temporary-admin-profile> pylot devbox init --region <region> --operator
```

It creates the IAM user `<namespace>-operator` and the AWS profile of the same name. Repeat it in every region: each run attaches that region's policy to the same user.

**An existing IAM user named `<namespace>-operator` that init did not create** is refused (`exists without the pylot-devboxes:managed and pylot-devboxes:namespace tags`). Init never takes a user over. Hand it over only after the audit shows you own it and know every consumer of its keys:

1. Tag it: `aws iam tag-user --user-name <namespace>-operator --tags Key=pylot-devboxes:managed,Value=true Key=pylot-devboxes:namespace,Value=<namespace>`.
2. On the host that will run `pylot`, put one of its active keys into the AWS profile `<namespace>-operator` from where that key is already stored privately (`aws configure --profile <namespace>-operator`), never through chat or an argument. Init refuses a user with keys when no profile here holds one of them, and never mints a second key.
3. Review every other policy it holds, one by one. Remove those that grant Secrets Manager access or IAM administration (for example `AdministratorAccess`, `IAMFullAccess`, `SecretsManagerReadWrite`, or an inline grant of either): the operator check fails while the user can read a secret directly. Keep each region's audited `OperatorPolicy`, including its `iam:PassRole`, which only passes that stack's MicroVM execution and build roles to the MicroVM service and is required for `build` and `up`. Never detach policies wholesale.
4. Run the handoff as above. It reuses the user and the profile and attaches this region's policy; policies it already holds, such as other regions' `OperatorPolicy`, stay attached.

## 3. Move consumers, then remove old access yourself

Point each consumer from step 1 at the operator profile (`unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN; export AWS_PROFILE=<namespace>-operator`, or the MCP `env` entry) and check it: `pylot devbox init --region <region>` shows the operator's ARN.

Only then detach the `OperatorPolicy` from identities that no longer need it (`aws iam detach-user-policy`, `detach-role-policy`, or the permission set). Detach only what the audit listed for this stack; keep other regions' policies on identities that still serve those regions. Init never detaches a policy.

## 4. Retire standing administrator keys

A recipe that delivers an administrator key: once its legitimate consumers have moved, remove the name from the recipe's `secrets:` and run `pylot devbox recipe sync`. Never import such a key into the new prefix. A value already delivered to a devbox or baked into an image stays usable until the key itself is deactivated, so deactivate it next.

Before deactivating the last administrator key, make sure the account owner has an independent way back in that can create a fresh administrator access key (the AWS console as the account owner, or an SSO or console administrator). Deactivate each administrator key with the handoff, run with that key, after everything else passes:

```sh
AWS_PROFILE=<profile-holding-that-key> pylot devbox init --region <region> --operator --retire-bootstrap-key <its key id>
```

It deactivates only that key, and reports it inactive only once AWS rejects a fresh request with it and the operator still works. The user's other keys stay as they are. Delete keys and users you no longer need in the IAM console; init deletes nothing.

Later administration (stack upgrades, stored logins, a new region) uses a fresh temporary key, retired the same way.
