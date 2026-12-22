---
type: guide
title: "GitHub access with a GitHub App (recommended)"
---
# GitHub access with a GitHub App (recommended)

Devboxes clone, push and open pull requests through a GitHub App you own. `pylot devbox init --github` creates the App in your browser and stores its key in Secrets Manager.

## When to choose it

Choose the App for anything beyond a quick trial. Compared with a [personal access token](github-token.md):

| | GitHub App | Fine-grained token |
|---|---|---|
| Credential the broker uses | the App's private key, in Secrets Manager | the token, in Secrets Manager |
| What a devbox's git and PR calls use | an installation token minted per request, **valid one hour**, scoped to the recipe's repos and to Contents, Pull requests and Metadata | the token itself, valid until it expires (up to a year) |
| Reaches the agent | never: the broker holds the key and the tokens | never: the runtime's credential proxy adds it to GitHub requests |
| Tied to a person | no, the App acts as itself | yes, actions appear as the token's owner |
| Repo scope | the repositories you install it on | the repositories selected on the token (plus an optional `--github-repos` allowlist) |

## Prerequisites

- The stack is deployed (`cdk deploy` creates the `<ns>/github-app` placeholder secret). See the [quickstart](../handbook/aws-quickstart.md#3-set-up-a-region-pylot-devbox-init).
- **The deploy identity**, a temporary administrator. Init reads and writes `<ns>/github-app`; the operator policy cannot touch secrets, by design. After the first setup, add `--retire-bootstrap-key <key id>` so the same run deactivates that key again.
- A browser on the machine that runs init (GitHub redirects back to `http://127.0.0.1:<port>/callback`).
- Permission to create Apps on your account or, for `--github-org`, to manage the organization's Apps.

## Steps

```sh
export AWS_PROFILE=pylot-bootstrap   # a temporary administrator key (quickstart, step 3)
pylot devbox init --region us-east-1 --github                     # App owned by your account
pylot devbox init --region us-east-1 --github --github-org acme   # App owned by the acme organization
```

1. Init starts a one-shot server on `127.0.0.1` and opens your browser. The page posts a [GitHub App manifest](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) to GitHub: private, no webhook, no events, *Contents* and *Pull requests* read/write, *Metadata* read.
2. On GitHub, check the name and click **Create GitHub App**. App names are global, so the default is `pylot-devboxes[-<namespace>]-<random>`; rename it there, or pass `--github-app-name`.
3. GitHub redirects back with a one-time code (init checks a `state` value and waits up to 10 minutes). Init exchanges the code for the App id and private key and stores them. The key is never printed.
4. Init opens `https://github.com/apps/<slug>/installations/new`. **Install the App on the repositories your recipes use** (or on the whole organization).
5. Init re-runs its checks and shows `✓ secret <ns>/github-app`.

If the browser does not open, init prints the local URL to open by hand. If the secret is already set, init stops before creating anything; `--overwrite` replaces it.

## What is stored where

| Secret | Shape | Written by |
|---|---|---|
| `<ns>/github-app` | `{"appId": "<id>", "privateKey": "<pem>"}` | `init --github` (the stack creates a `REPLACE_ME` placeholder) |

Nothing GitHub-related goes into the CLI config file or into the devbox.

## Verify

Switch to the operator identity and boot a recipe whose repos have the App installed:

```sh
export AWS_PROFILE=<operator-profile>
id=$(pylot devbox up web --wait)          # clones the recipe repos with an installation token
pylot devbox prompt "$id" --wait "Create a branch with a one-line README change, push it and open a draft PR (devbox-pr create --draft)."
```

The prompt's output ends with the PR URL. The PR is authored by `<app-name>[bot]`.

## Rotate and revoke

- **Rotate the key:** on the App's page (Settings → Developer settings → GitHub Apps → your App), *Generate a private key*, then put `{"appId", "privateKey"}` into `<ns>/github-app` with the deploy identity (`aws secretsmanager put-secret-value --secret-id <ns>/github-app --secret-string file://github-app.json`, deleting the file afterwards). Delete the old key on GitHub once the broker uses the new one (its secret cache lasts 60 s).
- **Start over with a new App:** `pylot devbox init --github --overwrite`, then delete the old App on GitHub.
- **Narrow access:** change the App's installation (*Configure*) to fewer repositories, or uninstall it. Tokens already minted expire within an hour.
- **Cut off every running devbox at once:** rotate the broker signing key and drop the previous one. Write a new `current` to `<ns>/broker/signing-keys` **without** a `previous` field; every existing session token then fails. (Moving `current` to `previous` keeps old sessions valid; that is the graceful rotation.)

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `up` or a push fails with `409 github_app_not_installed` | GitHub answered 404 for the installation: the App is not installed on that repo. Add the repo under the App's *Configure* page. |
| `404 github_not_found` | The App is installed, but the repository or branch does not exist or is outside the installation. |
| `github_*` errors with 401/403 | Wrong `appId`, or a deleted key in `<ns>/github-app`. Rotate the key as above. |
| `503 not_configured` from the broker | `<ns>/github-app` is still the placeholder. Run `init --github`. |
| `init --github` says *already set* | Pass `--overwrite` to replace it (create a new App), or keep the current one. |
| `init --github` says *AccessDenied* | You are on the operator identity. Use the deploy identity. |
| `init --github` waits, then times out | Finish on GitHub within 10 minutes, in a browser on the same machine. |
| `--github-org` page shows 404 | You are not an owner (or App manager) of that organization. |
