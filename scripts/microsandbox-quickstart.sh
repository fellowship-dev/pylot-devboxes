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
    commands=${commands/pylot-cli@2.26.0/$replacement}
  elif [[ $1 == doctor ]]; then
    printf -v replacement '%s=%q pylot' --package "$artifact"
    commands=${commands/pylot-cli@2.26.0/$replacement}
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
  step doctor | tee "$HOME/doctor-before"
  grep -F 'Local workspace: Microsandbox cannot open /dev/kvm (EACCES)' "$HOME/doctor-before"
  step install
  expect_failure 'cannot open /dev/kvm (EACCES)' env PYLOT_DEVBOXES_PROVIDER=microsandbox "$pylot" devbox up local-workspace --wait
  exit
fi

step doctor | tee "$HOME/doctor-after"
grep -Fx "Local workspace: ready" "$HOME/doctor-after"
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
test "$(stat -c %a "$state/tmp")" = 700
"$pylot" devbox exec "$box" -- node -e '
const [host, privateAddress, port] = process.argv.slice(1);
async function probe(label, url) {
  try {
    const result = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
    console.log(`guest network ${label}: HTTP ${result.status}`);
    return result.status;
  } catch (error) {
    console.log(`guest network ${label}: no response (${error.cause?.code ?? error.name})`);
    return undefined;
  }
}
Promise.all([
  probe("runner host", `http://${host}:${port}`),
  probe("private address", `http://${privateAddress}:${port}`),
  probe("public internet", "https://registry.npmjs.org/-/ping"),
]).then(([hostStatus, privateStatus, publicStatus]) => {
  if (hostStatus !== undefined || privateStatus !== undefined || publicStatus !== 200) process.exitCode = 1;
});
' "$WALK_HOST" "$WALK_PRIVATE" "$WALK_PORT"

test "$("$pylot" devbox exec "$box" -- uname -s)" = Linux
test "$("$pylot" devbox exec "$box" -- id -un)" = devbox
"$pylot" devbox exec "$box" -- git --version
"$pylot" devbox exec "$box" -- test -s /etc/ssl/certs/ca-certificates.crt
"$pylot" devbox exec "$box" -- python3 --version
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
test "$(cat "$HOME/.pylot-local/result.txt")" = 'Hello from the workspace'
mkdir -p "$HOME/.pylot-local/source/sub"
printf 'binary\000\377\n' > "$HOME/.pylot-local/source/sub/data.bin"
"$pylot" devbox push "$box" "$HOME/.pylot-local/source" 'copy proof'
"$pylot" devbox pull "$box" '/workspace/copy proof' "$HOME/.pylot-local/copy"
cmp "$HOME/.pylot-local/source/sub/data.bin" "$HOME/.pylot-local/copy/sub/data.bin"
dd if=/dev/urandom of="$HOME/.pylot-local/large.bin" bs=1M count=90 status=none
TIMEFORMAT='90 MiB push: %3R seconds'
time "$pylot" devbox push "$box" "$HOME/.pylot-local/large.bin" large.bin
TIMEFORMAT='90 MiB pull: %3R seconds'
time "$pylot" devbox pull "$box" /workspace/large.bin "$HOME/.pylot-local/large-returned.bin"
cmp "$HOME/.pylot-local/large.bin" "$HOME/.pylot-local/large-returned.bin"
printf 'FIXTURE=example\n' > "$HOME/.pylot-local/source/sub/.env"
expect_failure 'may be private' "$pylot" devbox push "$box" "$HOME/.pylot-local/source" refused
"$pylot" devbox exec "$box" -- test ! -e /workspace/refused
expect_failure 'local workspace has no agent login' "$pylot" devbox prompt "$box" hello
step stop
assert_empty
box=

host_clone="$HOME/.pylot-local/patch-fixture"
mkdir "$host_clone"
printf '%s\n' '# Patch fixture' > "$host_clone/README.md"
printf '%s\n' '{"name":"patch-fixture","version":"1.0.0","scripts":{"test":"node --test"}}' > "$host_clone/package.json"
printf '%s\n' '{"name":"patch-fixture","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"patch-fixture","version":"1.0.0"}}}' > "$host_clone/package-lock.json"
printf '%s\n' 'require("node:test")("the fixture runs", () => require("node:assert/strict").equal(2 + 2, 4));' > "$host_clone/fixture.test.cjs"
git -C "$host_clone" init -qb main
git -C "$host_clone" add .
git -C "$host_clone" -c user.name=fixture -c user.email=fixture@example.invalid commit -qm fixture
git -C "$host_clone" bundle create "$HOME/.pylot-local/patch-fixture.bundle" HEAD refs/heads/main

step start
test "$("$pylot" devbox exec "$box" -- uname -s)" = Linux
"$pylot" devbox push "$box" "$HOME/.pylot-local/patch-fixture.bundle" patch-fixture.bundle
repo_url=/workspace/patch-fixture.bundle
step repository
grep -Fx '+Reviewed in a local workspace.' "$HOME/.pylot-local/change.patch"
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
