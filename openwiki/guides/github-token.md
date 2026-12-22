---
type: guide
title: "GitHub access with a fine-grained token"
---
# GitHub access with a fine-grained token

The quickest way to try devboxes: one fine-grained personal access token, stored by `pylot devbox init --github-token`. For lasting use, prefer the [GitHub App](github-app.md).

## When to choose it

Choose a token when you cannot create a GitHub App yet, or for a short trial on a few repositories.

- **App:** the broker mints installation tokens that last one hour and cover only the recipe's repos.
- **Token:** long-lived (until its expiry, which you choose) and acts as you. It is never handed to the agent: the devbox runtime's credential proxy adds it to outgoing GitHub requests, so the agent's environment, files and logs never contain it.

Keep it narrow: selected repositories only, the two permissions below, a short expiry.

## Prerequisites

- The stack is deployed ([quickstart](../handbook/aws-quickstart.md#3-set-up-a-region-pylot-devbox-init)).
- **The deploy identity**, a temporary administrator. Init writes `<ns>/github-token`; the operator policy cannot write secrets, by design. After the first setup, add `--retire-bootstrap-key <key id>` so the same run deactivates that key again.

## Steps

1. Create the token at <https://github.com/settings/personal-access-tokens/new>:
   - **Resource owner:** the account or organization that owns the repos.
   - **Expiration:** short (7 or 30 days for a trial).
   - **Repository access:** *Only select repositories*, the repos your recipes use.
   - **Repository permissions:** *Contents* **Read and write**, *Pull requests* **Read and write**. *Metadata* read-only is added automatically. Nothing else.
2. Store it. The token is read from stdin or a file, never from a command-line argument (arguments end up in shell history and process lists):

   ```sh
   export AWS_PROFILE=pylot-bootstrap   # a temporary administrator key (quickstart, step 3)
   pylot devbox init --region us-east-1 --github-token                 # paste at the hidden prompt
   pbpaste | pylot devbox init --region us-east-1 --github-token       # or pipe it
   pylot devbox init --region us-east-1 --github-token-file ~/token.txt --github-repos acme/web,acme/api
   ```

   Init checks the format (`github_pat_…`; a classic `ghp_…` token is accepted with a warning, because it reaches every repo you can), calls `GET https://api.github.com/user` to confirm it works and shows its expiry (`--no-verify` skips this), then stores it and re-runs its checks: `✓ secret <ns>/github-token`.
3. `--github-repos` adds an allowlist on top of the token's own repo selection. If the secret already exists, init stops; `--overwrite` replaces it.

## What is stored where

| Secret | Shape | Written by |
|---|---|---|
| `<ns>/github-token` | `{"token": "<token>", "repos"?: ["owner/name", …]}` | `init --github-token` (created if missing) |

`<ns>/github-app` may stay the `REPLACE_ME` placeholder; init then reports it as unused. Nothing goes into the CLI config file or the devbox.

## Verify

```sh
export AWS_PROFILE=<operator-profile>
id=$(pylot devbox up web --wait)
pylot devbox prompt "$id" --wait "Create a branch with a one-line README change, push it and open a draft PR (devbox-pr create --draft)."
```

The output ends with the PR URL; the PR is authored by the token's owner.

## Rotate and revoke

- **Rotate:** on GitHub, *Regenerate token* (or create a new one), then `pylot devbox init --github-token --overwrite` with the new value.
- **Revoke:** delete the token on GitHub (Settings → Developer settings → Personal access tokens → Fine-grained tokens). Requests fail at once. To stop using it entirely, also switch to the [App](github-app.md).
- **Cut off every running devbox at once:** write a new `current` to `<ns>/broker/signing-keys` without a `previous` field; all session tokens then fail.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Push or clone fails with 403/404 on one repo | The repo is not among the token's selected repositories (or not in `--github-repos`). Edit the token on GitHub, or re-run init with a new list. |
| 403 on an organization's repos only | The organization requires approval of fine-grained tokens. An org owner approves it under the org's Settings → Personal access tokens → Pending requests. |
| 401 everywhere, or init says `HTTP 401 Bad credentials` | Expired or revoked token. Create a new one and re-run with `--overwrite`. |
| PR creation fails, pushes work | *Pull requests* is not set to read/write on the token. |
| `not a GitHub personal access token` | Copy the whole value; it starts with `github_pat_`. |
| `AccessDenied` from init | You are on the operator identity. Use the deploy identity. |
