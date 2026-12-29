#!/usr/bin/env bash
set -euo pipefail
test "$#" = 1
test -f "$1" || { echo "Expected a local CLI archive: $1" >&2; exit 1; }
archive=$(node -p 'require("node:path").resolve(process.argv[1])' -- "$1")
test "$(node -p 'process.platform + "-" + process.arch')" = darwin-x64
export HOME="$(mktemp -d /tmp/pylot-intel.XXXXXXXX)"
export PYLOT_DEVBOXES_PROVIDER=microsandbox
export PYLOT_HOST_ONLY=fixture
touch "$HOME/host-only"
npm install --prefix "$HOME/.pylot-local" --include=optional "file:$archive" @earendil-works/gondolin@0.15.0
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
state="$HOME/.pylot-devboxes/intel"
box=
trap 'if [[ -n "$box" ]]; then "$pylot" devbox down "$box"; fi' EXIT
"$pylot" doctor | tee "$HOME/doctor"
grep -Fx "Local workspace: ready" "$HOME/doctor"
processes() {
  python3 scripts/intel-processes.py "$state" "$pylot" "$@"
}
record_processes() {
  processes record "$box"
}
assert_gone() {
  test "$("$pylot" devbox ls --all --json)" = '[]'
  test -z "$(find "$state" -name '*.sock' -o -name '*.owner')"
  processes gone
  node -e 'require("assert").equal(require(process.argv[1])[process.argv[2]].token, "")' "$state/devboxes.json" "$box"
}
box=$("$pylot" devbox up local-workspace --wait)
test -n "$box"
"$pylot" devbox ls --json | node -e '
  const boxes = JSON.parse(require("fs").readFileSync(0));
  require("assert").ok(boxes.some(b => b.devboxId === process.argv[1] && b.state === "ready"));
' "$box"
record_processes
node --input-type=module - "$state" "$box" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const record = JSON.parse(readFileSync(process.argv[2] + "/devboxes.json"))[process.argv[3]];
assert.equal(record.token, "");
assert.equal(Date.parse(record.expiresAt) - Date.parse(record.createdAt), 3600000);
assert.equal((await fetch("http://127.0.0.1:" + record.hostPort + "/v1/status")).status, 401);
JS
mkdir "$HOME/project"
printf 'console.log("Hello from the workspace")\n' > "$HOME/project/main.js"
cp "$HOME/project/main.js" "$HOME/original"
printf 'Hello from the workspace\n' > "$HOME/expected"
status=0
"$pylot" devbox exec "$box" -- sh -c 'exit 37' || status=$?
test "$status" = 37
"$pylot" devbox push "$box" "$HOME/project" project
"$pylot" devbox exec "$box" -- sh -ec '
  uname -sm
  test "$(uname -sm)" = "Linux x86_64"
  test "$(id -un)" = devbox
  test "$(id -u)" != 0
  test -z "${PYLOT_HOST_ONLY-}${RUNTIME_API_TOKEN-}${GITHUB_TOKEN-}"
  test ! -e "$1/host-only"
  cd /workspace/project
  node main.js > result.txt
  printf "guest only" > main.js
' sh "$HOME"
"$pylot" devbox pull "$box" /workspace/project/result.txt "$HOME/result.txt"
cmp "$HOME/expected" "$HOME/result.txt"
cmp "$HOME/original" "$HOME/project/main.js"
test ! -e "$HOME/project/result.txt"
"$pylot" devbox down "$box"
"$pylot" devbox down "$box"
if "$pylot" devbox exec "$box" -- true; then exit 1; fi
assert_gone
box=
box=$(PYLOT_INTEL_LIFETIME_SECONDS=240 "$pylot" devbox up local-workspace --wait)
record_processes
"$pylot" devbox exec "$box" -- true
deadline=$(node -e 'console.log(Date.parse(require(process.argv[1])[process.argv[2]].expiresAt) / 1000 | 0)' "$state/devboxes.json" "$box")
remaining=$((deadline - $(date +%s)))
test "$remaining" -gt 0 && test "$remaining" -le 240 || exit 1
sleep "$((remaining + 10))"
assert_gone
if "$pylot" devbox exec "$box" -- true; then exit 1; fi
"$pylot" devbox down "$box"
box=
processes interrupt
test "$("$pylot" devbox ls --all --json)" = '[]'
test -z "$(find "$state" -name '*.sock' -o -name '*.owner')"

box=$("$pylot" devbox up local-workspace --wait)
processes lose "$box"
"$pylot" devbox down "$box"
assert_gone
box=
echo 'Verified transfer, command failure, teardown, expiry, interrupted boot and lost supervisor'
