#!/usr/bin/env bash
set -euo pipefail

export PYLOT_LOCAL_PACKAGE=$1
guide=$(realpath openwiki/handbook/local-quickstart.md)
cd "$HOME"

step() {
  local commands
  local TIMEFORMAT='elapsed %3R seconds'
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

assert_empty() {
  test "$(pylot devbox ls --all --json)" = '[]'
  (
    cd "$HOME/.pylot-local"
    node --input-type=module -e '
      import assert from "node:assert/strict";
      import { Sandbox } from "microsandbox";
      assert.deepEqual((await Sandbox.listWith((b) => b)).sandboxes, []);
      console.log("Verified the Microsandbox catalog contains no VMs");
    '
  )
}

box=
trap 'if [[ -n "$box" ]]; then pylot devbox down "$box"; fi' EXIT
set -x
step install
node_path=$(command -v node)
pylot_path=$(command -v pylot)
pylot() {
  local TIMEFORMAT="pylot $1 $2 took %3R seconds"
  time timeout 120 "$pylot_path" "$@"
}
node --input-type=commonjs -p 'require(process.env.HOME + "/.pylot-local/node_modules/microsandbox/package.json").version'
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
pylot devbox exec "$box" -- sh -c 'test -z "${RUNTIME_API_TOKEN-}" && ! command -v claude && ! command -v codex'
node --input-type=module - "$box" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const id = process.argv[2];
const box = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json"))[id];
assert.equal(Date.parse(box.expiresAt) - Date.parse(box.createdAt), 3600_000);
const response = await fetch("http://127.0.0.1:" + box.hostPort + "/v1/status");
assert.equal(response.status, 401);
console.log("Verified the one-hour expiry and refusal without the runtime bearer");
JS
step copy
test "$(pylot devbox exec "$box" -- cat message.txt)" = 'Hello from the host'
expect_failure 'local workspace has no agent login' pylot devbox prompt "$box" hello
step stop
assert_empty
box=

step start
test -n "$box"
step exec
test "$(pylot devbox exec "$box" -- uname -s)" = Linux
step stop
assert_empty
box=

if [[ -w /dev/kvm ]]; then
  # A named ACL forces the denied case even on runners with an existing KVM grant.
  getfacl -p /dev/kvm > "$HOME/kvm.acl"
  trap 'sudo -n setfacl --restore="$HOME/kvm.acl"' EXIT
  sudo -n setfacl -m "u:$(id -u):---" /dev/kvm
  test ! -w /dev/kvm
  expect_failure 'cannot open /dev/kvm (EACCES)' pylot devbox up local-workspace --wait
  expect_failure 'cannot open /dev/kvm (EACCES)' pylot devbox build "$HOME/example.yaml"
  sudo -n setfacl --restore="$HOME/kvm.acl"
  trap - EXIT
else
  echo "Expected a working /dev/kvm for the positive walk" >&2
  exit 1
fi

mkdir "$HOME/failing-builder"
cat > "$HOME/failing-builder/docker" <<'SH'
#!/bin/sh
case "$1" in
  info) exit 0 ;;
  build) echo 'fixture: image build failed' >&2; exit 43 ;;
  *) exit 99 ;;
esac
SH
cat > "$HOME/failing-builder/git" <<'SH'
#!/bin/sh
exit 1
SH
chmod +x "$HOME/failing-builder"/{docker,git}
expect_failure 'docker build exited 43: fixture: image build failed' env PATH="$HOME/failing-builder:$PATH" pylot devbox build "$HOME/example.yaml"

mkdir "$HOME/unsafe"
cp -a "$MSB_HOME" "$HOME/unsafe/msb"
# An owner-only parent would protect the writable child from substitution.
chmod 0755 "$HOME"
chmod 0777 "$HOME/unsafe"
expect_failure 'Set MSB_HOME' env MSB_HOME="$HOME/unsafe/msb" pylot devbox ls --json
grep -F "$HOME/unsafe/msb" "$HOME/error"
grep -F "catalog ancestor $HOME/unsafe" "$HOME/error"
chmod 0700 "$HOME"

step cleanup
test ! -e "$HOME/.pylot-local"
