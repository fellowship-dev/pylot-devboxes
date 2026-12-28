#!/usr/bin/env bash
set -euo pipefail

repo=$PWD
trial=$1
mkdir -m 700 "$trial"/{home,bin,evidence,wrong-state}
export HOME="$trial/home" MSB_HOME="$trial/msb"
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$trial/state"
export PYLOT_DEVBOXES_PROVIDER=microsandbox PYLOT_LOCAL_AGENT_SPIKE=1
export PYLOT_SPIKE_DOCKER=$(command -v docker) PYLOT_SPIKE_ARCHIVE="$trial/evidence/image.tar"
cat > "$trial/bin/docker" <<'SH'
#!/bin/sh
if [ "$1" = save ] && [ "$2" = -o ]; then
  "$PYLOT_SPIKE_DOCKER" "$@" && cp -- "$3" "$PYLOT_SPIKE_ARCHIVE"
else
  exec "$PYLOT_SPIKE_DOCKER" "$@"
fi
SH
chmod +x "$trial/bin/docker"
export PATH="$trial/bin:$PATH"
pylot() { node "$repo/packages/cli/dist/bin.js" "$@"; }

box=
cleanup() {
  if [[ -n "$box" ]]; then pylot devbox down "$box" || true; fi
}
trap cleanup EXIT

# Generate the marker only after the image was built and the VM is ready.
box=$(pylot devbox up local-workspace --wait)
test -n "$box"
node --input-type=module - "$box" <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json"));
state[process.argv[2]].token = "invalid-local-bearer";
writeFileSync(process.env.HOME + "/../wrong-state/devboxes.json", JSON.stringify(state), { mode: 0o600 });
JS

secret="pylot-spike-$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')"
digest=$(printf '%s' "$secret" | sha256sum | cut -d ' ' -f 1)
echo "VM ready before synthetic handoff"
if pylot devbox prompt "$box" "before handoff" >"$trial/evidence/before-handoff.log" 2>&1; then
  echo "Prompt was accepted before the synthetic handoff" >&2
  exit 1
fi
grep -F 'HTTP 409' "$trial/evidence/before-handoff.log"
if printf '%s' "$secret" | PYLOT_DEVBOXES_LOCAL_STATE_DIR="$trial/wrong-state" pylot devbox local-agent-spike "$box" >"$trial/evidence/unauthorized.log" 2>&1; then
  echo "Invalid bearer unexpectedly accepted" >&2
  exit 1
fi
grep -F 'HTTP 401' "$trial/evidence/unauthorized.log"
printf '%s' "$secret" | pylot devbox local-agent-spike "$box" 2>&1 | tee "$trial/evidence/handoff.log"

turn=$(pylot devbox prompt "$box" "$digest" 2>"$trial/evidence/prompt-stderr.log")
test -n "$turn"
printf 'Prompt queued turn %s\n' "$turn" | tee "$trial/evidence/prompt.log"
pylot devbox wait "$box" "$turn" --timeout 30 2>&1 | tee "$trial/evidence/wait.log"
grep -F 'fake harness accepted synthetic credential as guest user' "$trial/evidence/wait.log"
grep -F '› done' "$trial/evidence/wait.log"
pylot devbox turn "$box" "$turn" --json > "$trial/evidence/turn.json"
jq -re 'select(.status == "done" and .result == "synthetic local turn complete") | .result' "$trial/evidence/turn.json"
pylot devbox status "$box" > "$trial/evidence/status.txt" 2> "$trial/evidence/status-stderr.log"
pylot devbox ls --json > "$trial/evidence/list.json" 2> "$trial/evidence/list-stderr.log"

# These SDK reads inspect artifacts of the CLI-started VM. They do not mutate it.
node --input-type=module - "$box" "$trial/evidence" <<'JS'
import { Sandbox } from "microsandbox";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const [, , id, out] = process.argv;
const vm = await Sandbox.get("pylot-devbox-" + id);
assert.ok(vm.configJson.includes("DEVBOX_BOOT_PAYLOAD"), "SDK did not expose the launch payload");
await writeFile(out + "/sdk-config.json", vm.configJson, { mode: 0o600 });
await writeFile(out + "/guest-logs.json", JSON.stringify(await vm.logs({
  sources: ["system", "stdout", "stderr"],
})), { mode: 0o600 });
JS
test -s "$trial/evidence/sdk-config.json"
test -s "$trial/evidence/guest-logs.json"
test -s "$trial/evidence/image.tar"
scan() {
  printf '%s' "$secret" | python3 scripts/microsandbox-spike-scan.py "$1"     "$trial/state" "$trial/msb" "$trial/evidence" "$trial/wrong-state"
}
echo "Scanning launch config and metadata, state, image layers, status, ls and logs"
scan absent
printf '%s' "$secret" > "$trial/evidence/planted-control"
scan present
rm -- "$trial/evidence/planted-control"
mkdir "$trial/archive-control"
printf '%s' "$secret" | gzip > "$trial/archive-control/layer.gz"
tar -cf "$trial/archive-control/image.tar" -C "$trial/archive-control" layer.gz
rm -- "$trial/archive-control/layer.gz"
printf '%s' "$secret" | python3 scripts/microsandbox-spike-scan.py present "$trial/archive-control"
rm -- "$trial/archive-control/image.tar"

stopped=$box
pylot devbox down "$box" 2>&1 | tee "$trial/evidence/down.log"
box=
test "$(pylot devbox ls --all --json)" = '[]'
node --input-type=module - "$stopped" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Image, Sandbox } from "microsandbox";
assert.deepEqual((await Sandbox.listWith((builder) => builder)).sandboxes, []);
console.log("No Microsandbox VM remains after down");
const history = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json", "utf8"))[process.argv[2]];
assert.ok(history.terminatedAt);
assert.ok(await Image.inspect(history.imageRef));
console.log("Terminated history and the reusable image remain after down");
JS
scan absent
unset secret digest
echo "Down removed the VM and its credential. Image cache and terminated history are cleaned separately."
