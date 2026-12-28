#!/usr/bin/env bash
set -euo pipefail

export PYLOT_LOCAL_PACKAGE=$1
guide=$(realpath openwiki/handbook/local-quickstart.md)
cd "$HOME"

step() {
  local commands
  commands=$(awk -v marker="<!-- quickstart: $1 -->" '
    $0 == marker { found = 1; next }
    found && !code && /^\x60\x60\x60sh$/ { code = 1; next }
    code && /^\x60\x60\x60$/ { exit }
    code { print }
  ' "$guide")
  test -n "$commands"
  echo "Quickstart: $1"
  time source <(printf '%s\n' "$commands")
}

expect_failure() {
  local expected=$1
  shift
  local status=0
  "$@" > "$HOME/output" 2> "$HOME/error" || status=$?
  cat "$HOME/error"
  test "$status" -eq 1
  test ! -s "$HOME/output"
  grep -F -- "$expected" "$HOME/error"
}

box=
trap 'if [[ -n "$box" ]]; then pylot devbox down "$box"; fi' EXIT
set -x
step install
node_path=$(command -v node)
pylot_path=$(command -v pylot)
mkdir "$HOME/no-builder"
ln -s "$node_path" "$HOME/no-builder/node"
cat > "$HOME/example.yaml" <<'RECIPE'
name: example
repos:
  - repo: octocat/Hello-World
RECIPE
expect_failure 'Install Docker or Podman' env PATH="$HOME/no-builder" "$pylot_path" devbox up local-workspace --wait
expect_failure 'Install Docker or Podman' env PATH="$HOME/no-builder" "$pylot_path" devbox build "$HOME/example.yaml"
test ! -e "$PYLOT_DEVBOXES_LOCAL_STATE_DIR"
test ! -e "$MSB_HOME"

step start
test -n "$box"
step exec
test "$(pylot devbox exec "$box" -- uname -s)" = Linux
test "$(pylot devbox exec "$box" -- id -un)" = devbox
step copy
test "$(pylot devbox exec "$box" -- cat message.txt)" = 'Hello from the host'
expect_failure 'local workspace has no agent login' pylot devbox prompt "$box" hello
step stop
test "$(pylot devbox ls --all --json)" = '[]'
box=

step start
test -n "$box"
step exec
test "$(pylot devbox exec "$box" -- uname -s)" = Linux
step stop
test "$(pylot devbox ls --all --json)" = '[]'
box=

if [[ -w /dev/kvm ]]; then
  # A named ACL forces the denied case even on runners with an existing KVM grant.
  getfacl -p /dev/kvm > "$HOME/kvm.acl"
  sudo -n setfacl -m "u:$(id -u):---" /dev/kvm
  trap 'sudo -n setfacl --restore="$HOME/kvm.acl"' EXIT
  test ! -w /dev/kvm
  expect_failure 'cannot open /dev/kvm (EACCES)' pylot devbox up local-workspace --wait
  expect_failure 'cannot open /dev/kvm (EACCES)' pylot devbox build "$HOME/example.yaml"
  sudo -n setfacl --restore="$HOME/kvm.acl"
  trap - EXIT
else
  echo "Expected a working /dev/kvm for the positive walk" >&2
  exit 1
fi

mkdir "$HOME/unsafe"
chmod 0777 "$HOME/unsafe"
expect_failure 'Set MSB_HOME' env MSB_HOME="$HOME/unsafe/msb" pylot devbox ls --json
grep -F "$HOME/unsafe/msb" "$HOME/error"

step cleanup
test ! -e "$HOME/.pylot-local"
