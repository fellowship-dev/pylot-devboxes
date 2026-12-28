#!/usr/bin/env bash
set -euo pipefail

mode=$1
artifact=$2
guide=$(realpath openwiki/handbook/local-quickstart.md)
state=$HOME/.pylot-devboxes
storage=$state/m
test "$(umask)" = 0002
test "$(id -un)" = newcomer
cd "$HOME"

step() {
  local commands replacement
  local TIMEFORMAT='elapsed %3R seconds'
  commands=$(awk -v marker="<!-- quickstart: $1 -->" '
    $0 == marker { found = 1; next }
    found && !code && /^\x60\x60\x60sh$/ { code = 1; next }
    code && /^\x60\x60\x60$/ { exit }
    code { print }
  ' "$guide")
  test -n "$commands"
  if [[ $1 == install ]]; then
    printf -v replacement '%q' "$artifact"
    commands=${commands/pylot-cli@2.24.0/$replacement}
  fi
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

set -x
if [[ $mode == before-kvm ]]; then
  status=0
  step prerequisites > "$HOME/prerequisites" 2>&1 || status=$?
  test "$status" -eq 1
  cat "$HOME/prerequisites"
  grep -F 'Your user needs read and write access to /dev/kvm' "$HOME/prerequisites"
  step install
  expect_failure 'cannot open /dev/kvm (EACCES)' env PYLOT_DEVBOXES_PROVIDER=microsandbox "$pylot" devbox up local-workspace --wait
  exit
fi

step prerequisites
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
export PYLOT_DEVBOXES_PROVIDER=microsandbox
box=
trap 'if [[ -n "$box" ]]; then "$pylot" devbox down "$box"; fi' EXIT

node_path=$(command -v node)
mkdir "$HOME/no-builder"
ln -s "$node_path" "$HOME/no-builder/node"
cat > "$HOME/example.yaml" <<'RECIPE'
name: example
repos:
  - repo: octocat/Hello-World
RECIPE
expect_failure 'Install Docker or Podman' env PATH="$HOME/no-builder" "$pylot" devbox up local-workspace --wait
expect_failure 'Install Docker or Podman' env PATH="$HOME/no-builder" "$pylot" devbox build "$HOME/example.yaml"
test ! -e "$state"

mkdir -m 0775 "$state"
expect_failure "chmod go-w '$state'" "$pylot" devbox up local-workspace --wait
test ! -e "$state/builds.json"
chmod go-w "$state"
mkdir -m 0775 "$storage"
expect_failure "chmod go-w '$storage'" "$pylot" devbox up local-workspace --wait
test ! -e "$state/builds.json"
rmdir "$storage" "$state"

assert_empty() {
  test "$("$pylot" devbox ls --all --json)" = '[]'
  (
    cd "$HOME/.pylot-local"
    MSB_HOME="$storage" node --input-type=module -e '
      import assert from "node:assert/strict";
      import { Sandbox } from "microsandbox";
      assert.deepEqual((await Sandbox.listWith((b) => b)).sandboxes, []);
      console.log("Verified the Microsandbox catalog contains no VMs");
    '
  )
}

step start
test "$(stat -c %a "$state")" = 700
test "$(stat -c %a "$storage")" = 700
step exec
test "$("$pylot" devbox exec "$box" -- uname -s)" = Linux
test "$("$pylot" devbox exec "$box" -- id -un)" = devbox
"$pylot" devbox exec "$box" -- sh -c 'test -z "${RUNTIME_API_TOKEN-}" && ! command -v claude && ! command -v codex'
node --input-type=module - "$state" "$box" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const [, , state, id] = process.argv;
const box = JSON.parse(readFileSync(state + "/devboxes.json"))[id];
assert.equal(Date.parse(box.expiresAt) - Date.parse(box.createdAt), 3600_000);
const response = await fetch("http://127.0.0.1:" + box.hostPort + "/v1/status");
assert.equal(response.status, 401);
console.log("Verified the one-hour expiry and refusal without the runtime bearer");
JS
step copy
test "$("$pylot" devbox exec "$box" -- cat message.txt)" = 'Hello from the host'
expect_failure 'local workspace has no agent login' "$pylot" devbox prompt "$box" hello
step stop
assert_empty
box=

step start
step exec
test "$("$pylot" devbox exec "$box" -- uname -s)" = Linux
step stop
assert_empty
box=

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
expect_failure 'docker build exited 43: fixture: image build failed' env PATH="$HOME/failing-builder:$PATH" "$pylot" devbox build "$HOME/example.yaml"

step cleanup
test ! -e "$HOME/.pylot-local"
test ! -e "$state"
