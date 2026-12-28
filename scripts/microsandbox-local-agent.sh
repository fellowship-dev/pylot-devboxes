#!/usr/bin/env bash
set -euo pipefail

repo=$PWD
trial=$1
mkdir -m 700 "$trial/home"
export HOME="$trial/home" MSB_HOME="$trial/msb"
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$trial/state"
export PYLOT_DEVBOXES_PROVIDER=microsandbox
pylot() { node "$repo/packages/cli/dist/bin.js" "$@"; }

box=
trap 'if [[ -n "$box" ]]; then pylot devbox down "$box"; fi' EXIT

box=$(pylot devbox up local-workspace --wait)
pylot devbox exec "$box" -- sh -c '! command -v claude'
if pylot devbox prompt "$box" "plain workspace" >"$trial/plain.log" 2>&1; then
  echo "plain workspace accepted a prompt" >&2
  exit 1
fi
pylot devbox down "$box"
box=

failures=0
if ! grep -F -- 'up local-workspace --claude' "$trial/plain.log"; then
  echo "plain workspace refusal omitted the opt-in"
  failures=$((failures + 1))
fi
if ! pylot devbox up --help | grep -F -- '--claude'; then
  echo "up does not offer a Claude opt-in"
  failures=$((failures + 1))
fi
secret="sk-ant-oat01-pylot-invalid-$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')"
if ! box=$(pylot devbox up local-workspace --claude <<<"$secret"); then
  echo "Claude image, invalid-token turn, patch/pull, and teardown guards blocked by missing opt-in"
  exit 1
fi
test "$failures" -eq 0
