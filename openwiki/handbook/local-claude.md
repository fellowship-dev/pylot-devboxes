---
type: guide
title: Run Claude Code in a local devbox
sources:
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/runtime/src/runtime.ts
  - resource: repo://packages/providers/microsandbox/src/provider.ts
  - resource: repo://.github/workflows/microsandbox.yml
---
# Run Claude Code in a local devbox

This experimental opt-in requires a build of Pylot with `up --claude` and
your own Claude account with Claude Code access. The VM runs on your computer
and sends model requests to Anthropic. CI exercises a rejected token with
the real CLI and a patch with a fake CLI. A successful model turn with a
real login has yet to be verified.

## 1. Start with a setup token

Use the [local quickstart](local-quickstart.md#before-you-start) for host
requirements and client installation. Run `claude setup-token` on your
host and copy the token from Claude Code. The token is valid for one year, so
revoke it in step 3 when you finish. Run the following in Bash or zsh. Paste at
the hidden prompt and press Enter. The first start builds a separate
image with the pinned Claude Code CLI.

```bash
export PYLOT_DEVBOXES_PROVIDER=microsandbox
local_claude=$(mktemp -d "$HOME/.pylot-claude.XXXXXX")
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$local_claude/state"
export MSB_HOME="$local_claude/msb"

box=$(
  set +x
  printf 'Claude setup token: ' >&2
  IFS= read -rs token </dev/tty || exit 1
  printf '\n' >&2
  printf '%s\n' "$token" | "$pylot" devbox up local-workspace --claude
)
```

The token goes to the guest after boot. Claude Code and the commands it runs
can read and copy the token. Give the agent only projects and instructions you
trust. Claude Code runs inside the VM without interactive tool approvals.

## 2. Push a project and pull its patch

Run this from the root of a small Git project with no uncommitted changes.
`push` copies files without Git history, so create a baseline commit in the guest.

```bash
"$pylot" devbox push "$box" . project
"$pylot" devbox exec "$box" --cwd project -- sh -c '
  git init -q && git add -A &&
  git -c user.name=Pylot -c user.email=pylot@example.invalid commit -qm baseline'
turn=$("$pylot" devbox prompt "$box" --cwd project 'Describe this project in a new README.md.')
"$pylot" devbox wait "$box" "$turn"
"$pylot" devbox exec "$box" --cwd project -- sh -c 'git add -N README.md && git diff HEAD > changes.patch'
"$pylot" devbox pull "$box" /workspace/project/changes.patch ./changes.patch
git apply --check ./changes.patch
```

If `wait` reports a Claude login failure, get a fresh token with
`claude setup-token`, stop this box, and repeat step 1.

## 3. Stop, revoke access, and remove local data

`"$pylot" devbox down "$box"` destroys the guest and its disk. The VM stops
after one hour, but its disk, including Claude's transcripts, stays until you
run `down`. If you closed the terminal, set `PYLOT_DEVBOXES_LOCAL_STATE_DIR` to
the `state` subdirectory and `MSB_HOME` to the `msb` subdirectory of the same
`~/.pylot-claude.*` directory from step 1.

If the token was copied, that copy can still work. In Claude's **Settings → Account → Where you're logged
in**, log out the token, or remove it under **Settings → Claude Code**. If
you cannot identify it, **Log out of all devices** revokes all setup tokens
and signs out your other Claude sessions. [Claude account help](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)

The finished history and cached image remain on disk after `down`. If you used
the dedicated directory from step 1, remove it after the guest has stopped.

```bash
rm -rf -- "$local_claude"
unset PYLOT_DEVBOXES_LOCAL_STATE_DIR MSB_HOME
```

Use your Docker or Podman cache tools to remove any unused builder layers.
If you supplied the token from a file, remove the file separately.
