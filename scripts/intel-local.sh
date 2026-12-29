#!/usr/bin/env bash
set -euo pipefail
test "$#" = 1
test "$(node -p 'process.platform + "-" + process.arch')" = darwin-x64
export HOME="$(mktemp -d /tmp/pylot-intel.XXXXXXXX)"
export PYLOT_DEVBOXES_PROVIDER=microsandbox
export PYLOT_HOST_ONLY=fixture
touch "$HOME/host-only"
npm install --prefix "$HOME/.pylot-local" --include=optional "$1" @earendil-works/gondolin@0.15.0
pylot="$HOME/.pylot-local/node_modules/.bin/pylot"
state="$HOME/.pylot-devboxes/intel"
box=
trap 'if [[ -n "$box" ]]; then "$pylot" devbox down "$box"; fi' EXIT
"$pylot" doctor | tee "$HOME/doctor"
grep -Fx "Local workspace: ready" "$HOME/doctor"
box=$("$pylot" devbox up local-workspace --wait)
test -n "$box"
"$pylot" devbox ls --json | node -e '
  const boxes = JSON.parse(require("fs").readFileSync(0));
  require("assert").ok(boxes.some(b => b.devboxId === process.argv[1] && b.state === "ready"));
' "$box"
pgrep -f '[q]emu-system-x86_64' > "$HOME/pids"
pgrep -f '[i]ntel-worker.js' >> "$HOME/pids"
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
' sh "$HOME"
"$pylot" devbox pull "$box" /workspace/project/result.txt "$HOME/result.txt"
grep -Fx 'Hello from the workspace' "$HOME/result.txt"
"$pylot" devbox down "$box"
"$pylot" devbox down "$box"
if "$pylot" devbox exec "$box" -- true; then exit 1; fi
test "$("$pylot" devbox ls --all --json)" = '[]'
test -z "$(find "$state" -name '*.sock')"
node -e 'require("assert").equal(require(process.argv[1])[process.argv[2]].token, "")' "$state/devboxes.json" "$box"
while read -r pid; do
  if kill -0 "$pid" 2>/dev/null; then echo "Still running: $pid"; exit 1; fi
done < "$HOME/pids"
box=
echo 'Verified Intel guest, non-root command, transfer and teardown'
