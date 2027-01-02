---
type: guide
title: Run a local devbox
sources:
  - resource: repo://packages/cli/src/app.ts
  - resource: repo://packages/cli/src/local-transfer.ts
  - resource: repo://packages/cli/src/ops/up.ts
  - resource: repo://packages/providers/microsandbox/src/host.ts
  - resource: repo://packages/providers/microsandbox/src/intel.ts
  - resource: repo://packages/providers/microsandbox/src/intel-worker.ts
  - resource: repo://scripts/intel-local.sh
  - resource: repo://.github/workflows/intel-local.yml
  - resource: repo://packages/providers/microsandbox/src/provider.ts
  - resource: repo://.github/workflows/microsandbox.yml
---
# Run a local devbox

Run a project in a local Linux VM without a cloud account or agent login.
Start it, push the project, run a command, pull the result, and stop it.
[Enable Claude Code separately](local-claude.md) if you want an agent in the VM.

## Intel Macs

Use native x64 Node.js 22.19 or newer, Git and [Gondolin with QEMU](https://earendil-works.github.io/gondolin/install/).
The Intel workspace is experimental. If `qemu-system-x86_64` is already
on your PATH, skip the first block.

On macOS 15 Intel, [the guest test](../../.github/workflows/intel-local.yml)
uses [Nix 2.31.2](https://releases.nixos.org/nix/nix-2.31.2/install)
and the following pinned Nixpkgs revision. With Nix installed, run this
in the shell where you will start the workspace.

```sh
qemu=$(nix-build --no-out-link https://github.com/NixOS/nixpkgs/archive/b6018f87da91d19d0ab4cf979885689b469cdd41.tar.gz -A qemu)
export PATH="$qemu/bin:$PATH"
qemu-system-x86_64 --version
```

Install both packages together so the client can find Gondolin’s native helper.

```sh
npm install --prefix "$HOME/.pylot-local" --cache "$HOME/.pylot-local/npm-cache" --include=optional pylot-cli@2.26.0 @earendil-works/gondolin@0.15.0
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
"$pylot" doctor
```

Look for `Local workspace: ready`, then **skip to step 2**. Keep the
`microsandbox` selector. On Intel the CLI uses Gondolin and prints the QEMU
accelerator at startup. It tests Apple's Hypervisor framework first and
uses slower software emulation (TCG) if necessary. No cloud fallback.
On Apple silicon use native arm64 Node.js outside Rosetta.

To shorten the one-hour limit, set `PYLOT_INTEL_LIFETIME_SECONDS` to an
integer from 1 through 3600 before starting. The timer includes guest setup.

The first boot downloads Gondolin’s Alpine image. Each boot needs network
access to install guest packages. The VM has no host home mount. Pylot
passes only PATH and HOME to the host supervisor and uses Gondolin's
HTTP policy to block internal IP ranges. Public web access is possible.
No agent login, custom recipe, pause, resume or one-shot `run` is available.
Use steps 2–4 to run commands and retrieve files before the one-hour limit.
The guest disk is disposable. The supervisor holds the runtime token in
memory and serves the local CLI through a private Unix socket.

If startup fails, check `qemu-system-x86_64 -accel help`, the Node version,
network access and the two packages installed together above. Use a short,
private absolute directory in `PYLOT_DEVBOXES_LOCAL_STATE_DIR` if the socket
path is too long. Keep that setting across shells. Use `devbox ls` and
`devbox down` before removing local state. Gondolin keeps its image cache
under `~/.cache/gondolin` separately from the installation in step 5.

If shutdown fails, retry `devbox down` with the same ID. After interrupted
startup, `devbox ls --all` can also show a failed workspace. Keep its
`intel/*.sock.owner` file until the worker, daemon and QEMU have exited.
It records the workspace name and process group leader. Inspect the group
with `ps -axo pgid,pid,command` and match the group number to the recorded
PID. A lost supervisor can leave its group alive. Let the lease expire if
the supervisor is still running. Otherwise quit only the verified guest
processes in Activity Monitor. Retry `down` to confirm cleanup. A saved PID
alone cannot identify a process after reuse.

## Before you start on Linux or Apple silicon

The quickstart is tested on Ubuntu 24.04 with Docker. Podman, Linux arm64
and Apple silicon are untested.
[GitHub's hosted arm64 macOS runners lack nested virtualization](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#limitations-for-arm64-macos-runners).
The first start in step 2 downloads a Node.js base image and Debian packages.

Use Node.js 22 or newer and Git on your host. Look for
`Local workspace: ready` or a line explaining what to fix.

<!-- quickstart: doctor -->
```sh
npm_config_cache="$HOME/.pylot-local/npm-cache" npx --yes pylot-cli@2.26.0 doctor
```

If `/dev/kvm` belongs to the `kvm` group, add your user to that group.
`newgrp` opens a shell with the new group in the same terminal. Continue
there, or run `exit` to return to the previous shell.

```sh
sudo usermod -aG kvm "$(id -un)"
newgrp kvm
```

## 1. Install the client

The `push` and `pull` commands in step 3 require Pylot 2.25.0 or newer.

<!-- quickstart: install -->
```sh
npm install --prefix "$HOME/.pylot-local" --cache "$HOME/.pylot-local/npm-cache" --include=optional pylot-cli@2.26.0
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
```

## 2. Start the workspace

On Linux or Apple silicon the first start downloads the `node:22-bookworm-slim` base image and Debian
packages, then caches the built image. The command saves the devbox ID in
`box` and returns once the VM is ready.

<!-- quickstart: start -->
```sh
export PYLOT_DEVBOXES_PROVIDER=microsandbox
box=$("$pylot" devbox up local-workspace --wait)
printf '%s\n' "$box"
```

## 3. Push a project, run it, and pull the result

<!-- quickstart: copy -->
```sh
mkdir "$HOME/.pylot-local/project"
printf '%s\n' 'console.log("Hello from the workspace")' > "$HOME/.pylot-local/project/main.js"
"$pylot" devbox push "$box" "$HOME/.pylot-local/project" project
"$pylot" devbox exec "$box" -- sh -c 'cd /workspace/project && node main.js > result.txt'
"$pylot" devbox pull "$box" /workspace/project/result.txt "$HOME/.pylot-local/result.txt"
cat "$HOME/.pylot-local/result.txt"
```

## 4. Stop the workspace

<!-- quickstart: stop -->
```sh
"$pylot" devbox down "$box"
"$pylot" devbox ls --json
```

An empty list confirms that the VM is gone. If you closed the shell, repeat
the `pylot` assignment in step 1 and the provider export in step 2, then run
`"$pylot" devbox ls` to find its ID.

## Try a repository you do not trust yet

Plain Docker is enough if you just need a container to run a familiar build.
A local Pylot workspace gives you a VM with its own Linux kernel, and in
Ubuntu CI that VM reached the public npm registry while connections to the
runner’s host listener and a private address were refused.

Start a fresh workspace as in step 2. Set `repo_url` to the URL of a Node
project with a package lock, an npm test script, and a tracked `README.md`.
Set `host_clone` to a host clone of the same revision. Install and run the
tests inside the workspace, then check the patch against the host clone.

<!-- quickstart: repository -->
```sh
"$pylot" devbox exec "$box" -- git clone -- "$repo_url" /workspace/review
"$pylot" devbox exec "$box" -- sh -c '
  cd /workspace/review &&
  npm ci --ignore-scripts &&
  npm test &&
  printf "\nReviewed in a local workspace.\n" >> README.md &&
  git diff > /workspace/change.patch
'
"$pylot" devbox pull "$box" /workspace/change.patch "$HOME/.pylot-local/change.patch"
git -C "$host_clone" apply --check "$HOME/.pylot-local/change.patch"
```

Read the patch before applying it. Stop the workspace as in step 4.

### Workspace details

On Linux and Apple silicon this experimental route uses Docker or Podman to prepare an image, then starts
a VM with its own Linux kernel, a one-hour lease, and the same `up`, `exec`,
and `down` commands as a remote Pylot workspace. The VM uses your computer’s
CPU and memory and needs no cloud account or agent login; in Ubuntu CI the
guest reached the public npm registry, while connections to the host listener
and a private address were refused.

On those hosts its files stay on disk until you run `down`. The control port listens only
on 127.0.0.1 and needs a token. Docker or Podman downloads
`node:22-bookworm-slim` by tag, not by digest.

The guest includes Node.js, Git, Python 3, and CA certificates. Commands run
as an unprivileged user in `/workspace`. Relative guest paths
start there. Each copy can hold up to 100 MiB of files. From a Git repository,
`push` leaves ignored files out. Outside Git, it refuses directories containing
names that may be private, such as `.env`. Choose a new destination for each
copy.

## 5. Remove the local installation and cached guest images

Stop every workspace listed in step 4 first. This removes the installation,
the scoped npm and npx caches, the guest images, the sample project, and
`change.patch`. Copy the patch elsewhere first if you want to keep it. The second directory
contains local devbox history and cached images, including any from previous
local workspaces. If `~/.microsandbox/msb.db` already existed, images are
stored in `~/.microsandbox` and remain there.

<!-- quickstart: cleanup -->
```sh
rm -rf "$HOME/.pylot-local" "$HOME/.pylot-devboxes"
```

Pylot removes its intermediate image after the build. The base image and
build layers stay in Docker's or Podman's own cache, beside those of your
other projects. This guide leaves them there, because a general prune would
also remove cache that other projects use.

If you added yourself to the `kvm` group for this guide and no longer need
it, run `sudo gpasswd -d "$(id -un)" kvm`, exit the `newgrp` shell, and sign
out and back in to refresh your groups.

If Microsandbox rejects a directory you own as writable by other accounts,
its error prints the command to fix it. If the Unix socket path is too long,
set `MSB_HOME` to a shorter private directory and use it for start, list
and stop. If you choose a different storage location, remove it separately
during cleanup.
