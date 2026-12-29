---
type: guide
title: Run Codex in a local devbox
sources:
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/runtime/src/runtime.ts
  - resource: repo://.github/workflows/microsandbox.yml
---
# Run Codex in a local devbox

This experimental option is untested on macOS. It needs a Pylot client built
with `up --codex` and a [host that supports local workspaces](local-quickstart.md#before-you-start).
The first start builds a separate image with the pinned Codex CLI. The guest
connects to OpenAI directly and runs tools without interactive approvals.

## Start a workspace

On macOS use Apple silicon and native arm64 Node.js. Start Docker Desktop
with `docker desktop start`. A plain workspace started and ran commands on an 8 GiB Apple silicon Mac
while using swap. The Codex sign-in and turn still need macOS verification.

Set `pylot` to the absolute path to the executable from a source checkout
containing this feature. Build the checkout with `npm ci --include=optional`
and `npm run build`, then run this from that checkout in Bash or zsh.

```bash
pylot="$PWD/packages/cli/dist/bin.js"
node "$pylot" devbox up --help
export PYLOT_DEVBOXES_PROVIDER=microsandbox
local_codex=$(mktemp -d "$HOME/.pylot-codex.XXXXXX")
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$local_codex/state"
export MSB_HOME="$local_codex/msb"
```

Before either sign-in or startup on macOS, exclude this directory (including its
sign-in, state and guest disk subdirectories) from Time Machine.

```bash
tmutil addexclusion "$local_codex"
```

Run the matching command below. Continue after it saves the workspace ID
in the `box` variable. Send the credential through stdin after disabling shell
tracing. Avoid putting it in a shell command, an environment variable, or a
new host file.

- **Codex access token.** The guest runs `codex login --with-access-token` as
  its non-root user, using the token from stdin. Codex keeps its login files
  inside the guest. Paste a fresh token at the hidden prompt and press Enter.

  ```bash
  box=$(
    set +x
    printf 'Codex access token: ' >&2
    IFS= read -rs token </dev/tty || exit 1
    printf '\n' >&2
    printf '%s\n' "$token" | node "$pylot" devbox up local-workspace --codex
  )
  ```

- **Existing ChatGPT sign-in file.** This copies a long-lived ChatGPT sign-in
  into the guest's `~/.codex/auth.json`. The agent inside can read and copy it.
  Use a workspace and project you trust. Make a dedicated sign-in in a
  scratch directory. We infer that sharing a renewable session can disrupt
  the original login because the guest can refresh the same session.
  OpenAI's Codex guide says to “treat `~/.codex/auth.json` like a password.”
  [Codex authentication](https://developers.openai.com/codex/auth) · [OpenAI accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)

  ```bash
  mkdir -m 700 "$local_codex/sign-in"
  CODEX_HOME="$local_codex/sign-in" codex -c 'cli_auth_credentials_store="file"' login
  box=$(
    set +x
    node "$pylot" devbox up local-workspace --codex < "$local_codex/sign-in/auth.json"
  )
  ```

A terminal can cut a long hidden paste around 1,024 characters.
On macOS, `pbpaste | node "$pylot" devbox up local-workspace --codex` avoids
that input path. Clear the clipboard afterward. File redirection also avoids
the terminal input limit.

Keep opaque credentials on stdin. Without the agent flag, an opaque token
can look like an ordinary command argument and may appear in a diagnostic.
Redaction recognizes literal credential values and their JSON escaping.
It leaves base64 and other encodings intact, so do not encode credentials into output.

Pylot sends the credential over the authenticated loopback runtime API after
boot. If login fails, check the credential and retry with a fresh one. Check
`node "$pylot" devbox ls` if the command reports that it could not stop the
failed workspace. After a successful start, run `printf '%s\n' "$box"` to see its ID.

## Push a project and bring back a patch

Run from the root of a small, clean Git project with a tracked file named
`example.txt`. Review the patch before applying it.

```bash
node "$pylot" devbox push "$box" . project
node "$pylot" devbox exec "$box" --cwd project -- sh -c '
  git init -q && git add -A &&
  git -c user.name=Pylot -c user.email=pylot@example.invalid commit -qm baseline'
turn=$(node "$pylot" devbox prompt "$box" --cwd project 'Append a line containing hello to example.txt.')
node "$pylot" devbox wait "$box" "$turn"
node "$pylot" devbox turns "$box"
node "$pylot" devbox exec "$box" --cwd project -- sh -c '
  git diff --binary HEAD -- example.txt > changes.patch'
patch="$local_codex/changes.patch"
node "$pylot" devbox pull "$box" /workspace/project/changes.patch "$patch"
git apply --check "$patch"
git apply "$patch"
```

## Stop and clean up

Run `down` to destroy the guest and its disk, including the login files.
Do this even if the workspace has reached its one-hour limit. If you are
unsure whether the sign-in was copied outside the guest, review active
sessions in ChatGPT settings. Destroying the guest disk does not revoke
a sign-in that was already copied. If you closed the terminal,
restore the workspace's `PYLOT_DEVBOXES_LOCAL_STATE_DIR` and `MSB_HOME` before
looking up its ID.

```bash
if node "$pylot" devbox down "$box"; then
  rm -rf -- "$local_codex"
  unset PYLOT_DEVBOXES_PROVIDER PYLOT_DEVBOXES_LOCAL_STATE_DIR MSB_HOME
else
  printf '%s\n' 'Keep the scratch directory and retry down before cleaning up.' >&2
fi
```

Docker or Podman may retain builder layers. Remove unused layers with your
builder's cache tools if you need to reclaim space.

If you started Docker Desktop for this trial, stop it with `docker desktop stop`.


Microsandbox's SQLite write-ahead log can retain an old runtime bearer after
the guest is gone. Removing this trial's dedicated scratch directory removes
that catalog from the local filesystem. For shared storage and backups, see
[Inspect local state safely](../reference/packages/providers-microsandbox.md#inspect-local-state-safely).
