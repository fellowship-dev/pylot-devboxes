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

Run the matching command below and continue only once it prints a workspace ID
into the `box` variable. Send the credential through stdin after disabling shell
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
  Use a workspace and project you trust. The shell reads the existing file
  directly. Use the appropriate path if you configured a custom Codex home.

  ```bash
  box=$(
    set +x
    node "$pylot" devbox up local-workspace --codex < "${CODEX_HOME:-$HOME/.codex}/auth.json"
  )
  ```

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
unsure whether the sign-in was copied outside the guest, sign out other
sessions through ChatGPT's security settings. If you closed the terminal,
restore the workspace's `PYLOT_DEVBOXES_LOCAL_STATE_DIR` and `MSB_HOME` before
looking up its ID.

```bash
node "$pylot" devbox down "$box" &&
  rm -rf -- "$local_codex"
unset PYLOT_DEVBOXES_PROVIDER PYLOT_DEVBOXES_LOCAL_STATE_DIR MSB_HOME
```

Docker or Podman may retain builder layers. Remove unused layers with your
builder's cache tools if you need to reclaim space.
