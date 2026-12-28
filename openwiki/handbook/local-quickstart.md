---
type: guide
title: Run a local devbox
sources:
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/cli/src/local-transfer.ts
  - resource: repo://packages/cli/src/ops/up.ts
  - resource: repo://packages/providers/microsandbox/src/host.ts
  - resource: repo://packages/providers/microsandbox/src/provider.ts
  - resource: repo://.github/workflows/microsandbox.yml
---
# Run a local devbox

This experimental route uses Docker or Podman to prepare an image, then starts
a VM with its own Linux kernel, a one-hour lease, and the same `up`, `exec`,
and `down` commands as a remote Pylot workspace. The VM uses your computer’s
CPU and memory and needs no cloud account or agent login; in Ubuntu CI the
guest reached the public npm registry, while connections to the host listener
and a private address were refused.

Its files stay on disk until you run `down`. The control port listens only
on 127.0.0.1 and needs a token. Docker or Podman downloads
`node:22-bookworm-slim` by tag, not by digest.

## Before you start

With Node.js 22 or newer, look for `Local workspace: ready` or a line
explaining what to fix.

<!-- quickstart: doctor -->
```sh
npx --yes pylot-cli@2.24.0 doctor
```

If `/dev/kvm` belongs to the `kvm` group, add your user to that group.
`newgrp` opens a shell with the new group in the same terminal. Continue
there, or run `exit` to return to the previous shell.

```sh
sudo usermod -aG kvm "$(id -un)"
newgrp kvm
```

The quickstart is tested on Ubuntu 24.04 with Docker. Podman, Linux arm64
and macOS are untested.
[GitHub's hosted arm64 macOS runners lack nested virtualization](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#limitations-for-arm64-macos-runners).

## 1. Install the client

The `push` and `pull` commands in step 3 require Pylot 2.25.0.

<!-- quickstart: install -->
```sh
npm install --prefix "$HOME/.pylot-local" --cache "$HOME/.pylot-local/npm-cache" --include=optional pylot-cli@2.24.0
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
```

## 2. Start the workspace

The first start builds and caches an image based on `node:22-bookworm-slim`.
The command saves the devbox ID in `box` and returns once the VM is ready.

<!-- quickstart: start -->
```sh
export PYLOT_DEVBOXES_PROVIDER=microsandbox
box=$("$pylot" devbox up local-workspace --wait)
printf '%s\n' "$box"
```

## 3. Run a command and copy a file

Commands run as an unprivileged user in `/workspace`. Use `push` to copy a
file into the box and `pull` to bring it back.

<!-- quickstart: exec -->
```sh
"$pylot" devbox exec "$box" -- uname -s
```

<!-- quickstart: copy -->
```sh
printf '%s\n' 'Hello from the host' > "$HOME/.pylot-local/message.txt"
"$pylot" devbox push "$box" "$HOME/.pylot-local/message.txt" message.txt
"$pylot" devbox exec "$box" -- cat /workspace/message.txt
"$pylot" devbox pull "$box" /workspace/message.txt "$HOME/.pylot-local/returned.txt"
```

Relative guest paths start at `/workspace`. Both commands also copy
directories. Each copy can hold up to 100 MiB of files. From a Git repository,
`push` leaves ignored files out. Outside Git, it refuses directories containing
names that may be private, such as `.env`. Install Git on the host before
pushing a directory. Choose a new destination for each copy.

## 4. Stop the workspace

An empty list confirms that the VM is gone. If you closed the shell, repeat
the `pylot` assignment in step 1 and the provider export in step 2, then run
`"$pylot" devbox ls` to find its ID.

<!-- quickstart: stop -->
```sh
"$pylot" devbox down "$box"
"$pylot" devbox ls --json
```

## 5. Remove the local installation and cached guest images

Stop every workspace listed in step 4 first. This removes the installation,
the install’s npm cache, the guest images, and the sample file. The second directory
contains local devbox history and cached images, including any from previous
local workspaces. If `~/.microsandbox/msb.db` already existed, images are
stored in `~/.microsandbox` and remain there.

<!-- quickstart: cleanup -->
```sh
rm -rf "$HOME/.pylot-local" "$HOME/.pylot-devboxes"
```

Docker or Podman may retain shared layers for `node:22-bookworm-slim` in
its own cache. Use your builder's cache cleanup tools if you also want to
remove unused shared layers.

If Microsandbox rejects a directory you own as writable by other accounts,
its error prints the command to fix it. If the Unix socket path is too long,
set `MSB_HOME` to a shorter private directory and use it for start, list
and stop. If you choose a different storage location, remove it separately
during cleanup.
