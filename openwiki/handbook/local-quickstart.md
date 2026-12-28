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

You need Node.js 22 or newer and a working Docker or Podman installation.
On Linux, use x64 or arm64 and make sure your user can open `/dev/kvm` for
reading and writing. On a Mac, use Apple silicon and native arm64 Node
(`node -p process.arch` prints `arm64`). The quickstart is checked on Ubuntu
24.04 with Docker. Podman, Linux arm64 and macOS have yet to be tested.
[GitHub's hosted arm64 macOS runners lack nested virtualization](https://docs.github.com/en/actions/reference/runners/github-hosted-runners#limitations-for-arm64-macos-runners).

## 1. Install the client

Use a client that includes `local-workspace`. If your npm release predates
it, first pack the public source with Git and npm.

```sh
mkdir -p "$HOME/.pylot-local"
git clone --depth 1 https://github.com/fellowship-dev/pylot-devboxes.git "$HOME/.pylot-local/source"
(
  cd "$HOME/.pylot-local/source" &&
  export npm_config_cache="$HOME/.pylot-local/npm-cache" &&
  npm ci --include=optional && npm run pack:cli
)
for archive in "$HOME"/.pylot-local/source/dist/pylot-cli-*.tgz; do
  export PYLOT_LOCAL_PACKAGE="$archive"
done
```

Install the client in a separate directory for this quickstart.

<!-- quickstart: install -->
```sh
export PYLOT_DEVBOXES_PROVIDER=microsandbox
export PYLOT_DEVBOXES_CONFIG="$HOME/.pylot-local/config.yaml"
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$HOME/.pylot-local/state"
export MSB_HOME="$HOME/.pylot-local/msb"
npm install --prefix "$HOME/.pylot-local" --cache "$HOME/.pylot-local/npm-cache" --include=optional "${PYLOT_LOCAL_PACKAGE:-pylot-cli}"
export PATH="$HOME/.pylot-local/node_modules/.bin:$PATH"
```

## 2. Start the workspace

The first start builds and caches an image based on `node:22-bookworm-slim`.
The command saves the devbox ID in `box` and returns once the VM is ready.

<!-- quickstart: start -->
```sh
box=$(pylot devbox up local-workspace --wait)
printf '%s\n' "$box"
pylot devbox ls
```

## 3. Run a command and copy in a small file

The command runs as an unprivileged user in `/workspace`. This client has no
`push` command for local workspaces. For a small file, pass its base64 data
to `exec` as one argument and decode it in the guest. Large files exceed the
host command-line limit.

<!-- quickstart: exec -->
```sh
pylot devbox exec "$box" -- uname -s
```

<!-- quickstart: copy -->
```sh
printf '%s\n' 'Hello from the host' > "$HOME/.pylot-local/message.txt"
pylot devbox exec "$box" -- sh -c 'printf "%s" "$1" | base64 -d > message.txt' sh "$(base64 < "$HOME/.pylot-local/message.txt")"
pylot devbox exec "$box" -- cat message.txt
```

## 4. Stop the workspace

An empty list confirms that the VM is gone. If you closed the shell, repeat
the exports in step 1 and use `pylot devbox ls` to find its ID.

<!-- quickstart: stop -->
```sh
pylot devbox down "$box"
pylot devbox ls --json
```

## 5. Remove the local installation and cached guest images

Stop every workspace listed in step 4 first. This removes the installation,
the npm cache, the guest images, the sample file and Pylot's history for
this quickstart. Open a new shell to clear its exports.

<!-- quickstart: cleanup -->
```sh
rm -rf "$HOME/.pylot-local"
```

Docker or Podman may retain shared layers for `node:22-bookworm-slim` in
its own cache. Use your builder's cache cleanup tools if you also want to
remove unused shared layers.

## Fix access to KVM or storage

If Linux has no `/dev/kvm`, enable hardware virtualization and load the
kernel's KVM module. A Linux VM or container needs the host to expose KVM.
For a `/dev/kvm` device owned by group `kvm`, run this on the host and
sign out and back in before trying again.

```sh
sudo usermod -aG kvm "$(id -un)"
```

If Microsandbox refuses a storage ancestor or its Unix socket path is too long, set `MSB_HOME` to an absolute
path under a trusted directory you own. Use the same setting for start,
list and stop. If you set a different location, it also needs to be removed
when cleaning up the installation.
