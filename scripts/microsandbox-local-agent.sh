#!/usr/bin/env bash
set -euo pipefail

repo=$PWD
test "$(id -u)" -ne 0
trial=$1
mode=$2
mkdir -m 700 "$trial"/{home,bin,evidence}
export HOME="$trial/home" MSB_HOME="$trial/msb"
export PYLOT_DEVBOXES_LOCAL_STATE_DIR="$trial/state"
export PYLOT_DEVBOXES_PROVIDER=microsandbox
export PYLOT_TEST_DOCKER
PYLOT_TEST_DOCKER=$(command -v docker)
export PYLOT_TEST_ARCHIVE="$trial/evidence/image.tar"
cat > "$trial/bin/docker" <<'SH'
#!/bin/sh
if [ "$1" = save ] && [ "$2" = -o ]; then
  "$PYLOT_TEST_DOCKER" "$@" && cp -- "$3" "$PYLOT_TEST_ARCHIVE"
else
  exec "$PYLOT_TEST_DOCKER" "$@"
fi
SH
chmod +x "$trial/bin/docker"
export PATH="$trial/bin:$PATH"
pylot() { timeout 150 node "$repo/packages/cli/dist/bin.js" "$@"; }

box=
cleanup() {
  # If up errors before printing its ID, the disposable catalog can still name the VM.
  pylot devbox ls --json | jq -r '.[] | .devboxId' | while IFS= read -r id; do
    pylot devbox down "$id"
  done
}
trap cleanup EXIT

if [[ "$mode" = real ]]; then
  box=$(pylot devbox up local-workspace --wait)
  pylot devbox exec "$box" -- sh -c '! command -v claude'
  pylot devbox status "$box" --json | jq -e '.provider.harness == null'
  if pylot devbox prompt "$box" "plain workspace" >"$trial/evidence/plain.log" 2>&1; then
    echo "plain workspace accepted a prompt" >&2
    exit 1
  fi
  grep -F -- 'up local-workspace --claude' "$trial/evidence/plain.log"
  pylot devbox down "$box"
  box=
fi

marker="sk-ant-oat01-pylot-invalid-$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')"
if CLAUDE_CODE_OAUTH_TOKEN="$marker" pylot devbox up local-workspace --claude </dev/null >"$trial/evidence/no-stdin.log" 2>&1; then
  echo "implicit host token was accepted" >&2
  exit 1
fi
grep -F 'on stdin' "$trial/evidence/no-stdin.log"
if pylot devbox up local-workspace --claude "$marker" </dev/null >"$trial/rejected-argv.log" 2>&1; then
  echo "a token argument was accepted" >&2
  exit 1
fi
# Commander must also refuse an accidental argument without echoing it.
mv "$trial/rejected-argv.log" "$trial/evidence/argv.log"
test "$(pylot devbox ls --json)" = '[]'

if ! box=$(pylot devbox up local-workspace --claude <<<"$marker" 2>"$trial/evidence/up.log"); then
  sed -E 's/sk-ant-oat01-pylot-invalid-[a-f0-9]{32}/[redacted]/g' "$trial/evidence/up.log" >&2
  exit 1
fi
grep -E ': ready$|Local Claude setup token accepted by the guest' "$trial/evidence/up.log"
pylot devbox exec "$box" -- node -e '
  fetch("http://127.0.0.1:8080/v1/local-claude-token", { method: "POST" }).then((response) => {
    if (response.status !== 401) throw new Error("anonymous handoff got HTTP " + response.status);
    console.log("Anonymous token handoff rejected with HTTP 401");
  });
'
version=$(node --input-type=module -e 'import { DEFAULT_CLAUDE_CODE_VERSION } from "@pylot-devboxes/core"; console.log(DEFAULT_CLAUDE_CODE_VERSION)')
pylot devbox exec "$box" -- claude --version | tee "$trial/evidence/version.log" | grep -F "$version"
pylot devbox exec "$box" -- sh -c 'test "$(id -u)" != 0 && test -z "${CLAUDE_CODE_OAUTH_TOKEN+x}"'

if [[ "$mode" = real ]]; then
  turn=$(pylot devbox prompt "$box" "Reply with test" 2>"$trial/evidence/prompt.log")
  if pylot devbox wait "$box" "$turn" --timeout 75 >"$trial/evidence/wait.log" 2>&1; then
    echo "Claude accepted a made-up token" >&2
    exit 1
  fi
  sed -E 's/sk-ant-oat01-pylot-invalid-[a-f0-9]{32}/[redacted]/g' "$trial/evidence/wait.log"
  grep -F 'Claude Code login failed. Run claude setup-token' "$trial/evidence/wait.log"
  result=0
  pylot devbox turn "$box" "$turn" --json > "$trial/evidence/turn.json" || result=$?
  test "$result" -eq 1
  jq -e '.status == "failed" and (.error | contains("Run claude setup-token"))' "$trial/evidence/turn.json"
else
  mkdir "$trial/project"
  git -C "$trial/project" init -q
  printf 'before\n' > "$trial/project/example.txt"
  git -C "$trial/project" add example.txt
  git -C "$trial/project" -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline
  pylot devbox push "$box" "$trial/project" project
  pylot devbox push "$box" scripts/microsandbox-fake-claude.cjs fake-claude.cjs
  pylot devbox exec "$box" -- sh -c 'cd /workspace/project && git init -q && git add example.txt && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline'
  digest=$(printf '%s' "$marker" | sha256sum | cut -d ' ' -f 1)
  turn=$(pylot devbox prompt "$box" --cwd project "$digest" 2>"$trial/evidence/prompt.log")
  pylot devbox wait "$box" "$turn" --timeout 30 2>&1 | tee "$trial/evidence/wait.log"
  grep -F 'Patched example.txt [redacted]' "$trial/evidence/wait.log"
  pylot devbox turn "$box" "$turn" --json > "$trial/evidence/turn.json"
  jq -e '.status == "done" and .result == "Patch ready"' "$trial/evidence/turn.json"
  pylot devbox pull "$box" /workspace/project/changes.patch "$trial/changes.patch"
  git -C "$trial/project" apply --check "$trial/changes.patch"
  git -C "$trial/project" apply "$trial/changes.patch"
  grep -Fx 'after' "$trial/project/example.txt"
fi

pylot devbox status "$box" --json >"$trial/evidence/status.json"
pylot devbox ls --json >"$trial/evidence/list.json"
node --input-type=module - "$box" "$trial/evidence" <<'JS'
import { Sandbox } from "microsandbox";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
const [, , id, out] = process.argv;
const vm = await Sandbox.get("pylot-devbox-" + id);
assert.ok(vm.configJson.includes("DEVBOX_BOOT_PAYLOAD"));
await writeFile(out + "/sdk-config.json", vm.configJson, { mode: 0o600 });
await writeFile(out + "/guest-logs.json", JSON.stringify(await vm.logs({
  sources: ["system", "stdout", "stderr"],
})), { mode: 0o600 });
JS
test -s "$trial/evidence/image.tar"
scan() {
  printf '%s' "$marker" | python3 scripts/microsandbox-local-agent-scan.py "$1" "$trial/state" "$trial/msb" "$trial/evidence"
}
scan absent
printf '%s' "$marker" > "$trial/evidence/planted-control"
scan present
rm -- "$trial/evidence/planted-control"
mkdir "$trial/archive-control"
printf '%s' "$marker" | gzip > "$trial/archive-control/layer.gz"
tar -cf "$trial/archive-control/image.tar" -C "$trial/archive-control" layer.gz
rm -- "$trial/archive-control/layer.gz"
printf '%s' "$marker" | python3 scripts/microsandbox-local-agent-scan.py present "$trial/archive-control"

stopped=$box
pylot devbox down "$box" 2>&1 | tee "$trial/evidence/down.log"
box=
test "$(pylot devbox ls --all --json)" = '[]'
node --input-type=module - "$stopped" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Image, Sandbox } from "microsandbox";
assert.deepEqual((await Sandbox.listWith((builder) => builder)).sandboxes, []);
const history = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json", "utf8"))[process.argv[2]];
assert.ok(history.terminatedAt);
assert.ok(await Image.inspect(history.imageRef));
console.log("No VM remained. Terminated history and the reusable image remain after down.");
JS
scan absent
