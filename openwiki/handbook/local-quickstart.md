---
type: guide
title: Run a local devbox
sources:
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/cli/src/ops/up.ts
  - resource: repo://packages/providers/microsandbox/src/host.ts
  - resource: repo://packages/providers/microsandbox/src/provider.ts
  - resource: repo://.github/workflows/microsandbox.yml
---
# Run a local devbox

This experimental route runs a Linux microVM on your computer. It needs no
cloud account, repository, or agent login. Use `exec` to work in the VM.
The workspace ends after one hour, and stopping it deletes its files.

## Before you start

Run this check with Node.js 22 or newer installed.

<!-- quickstart: prerequisites -->
```sh
check_local_host() (
  status=0
  if ! docker info >/dev/null 2>&1 && ! podman info >/dev/null 2>&1; then
    echo 'Install or start Docker or Podman and make sure your user can run its info command.' >&2
    status=1
  fi
  case "$(uname -s):$(node -p process.arch)" in
    Linux:x64|Linux:arm64)
      if [ ! -c /dev/kvm ]; then
        echo 'Enable hardware virtualization and load KVM. In a VM or container, expose /dev/kvm from the host.' >&2
        status=1
      elif [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
        echo 'Your user needs read and write access to /dev/kvm. See the kvm group commands below.' >&2
        status=1
      fi
      ;;
    Darwin:arm64) ;;
    *)
      echo 'Use x64 or arm64 Linux with KVM, or Apple silicon with native arm64 Node.js.' >&2
      status=1
      ;;
  esac
  exit "$status"
)
check_local_host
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

## 3. Run a command and copy in a small file

The command runs as an unprivileged user in `/workspace`. This client has no
`push` command for local workspaces. For a small file, pass its base64 data
to `exec` as one argument and decode it in the guest. Large files exceed the
host command-line limit.

<!-- quickstart: exec -->
```sh
"$pylot" devbox exec "$box" -- uname -s
```

<!-- quickstart: copy -->
```sh
printf '%s\n' 'Hello from the host' > "$HOME/.pylot-local/message.txt"
"$pylot" devbox exec "$box" -- sh -c 'printf "%s" "$1" | base64 -d > message.txt' sh "$(base64 < "$HOME/.pylot-local/message.txt")"
"$pylot" devbox exec "$box" -- cat message.txt
```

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
the npm cache, the guest images, and the sample file. The second directory
contains local devbox history and cached images, including any from previous
local workspaces.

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
