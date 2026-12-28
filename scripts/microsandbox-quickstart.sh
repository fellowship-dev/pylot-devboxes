#!/usr/bin/env bash
set -euo pipefail

artifact=$1
export PYLOT_DEVBOXES_PROVIDER=microsandbox
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$HOME/.pylot-local/state"
export MSB_HOME="$HOME/.pylot-local/microsandbox"
npm install --prefix "$HOME/.pylot-local" --cache "$HOME/.pylot-local/npm-cache" --include=optional "$artifact"
export PATH="$HOME/.pylot-local/node_modules/.bin:$PATH"

set -x
time box=$(pylot devbox up local-workspace --wait)
time pylot devbox exec "$box" -- uname -s
