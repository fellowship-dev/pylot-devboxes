#!/usr/bin/env bash
set -euo pipefail

repo=$PWD
test "$(id -u)" -ne 0
trial=$1
mode=$2
agent=${3:-claude}
case $agent in
  claude) prefix=sk-ant-oat01-pylot-invalid; variable=CLAUDE_CODE_OAUTH_TOKEN; version_name=DEFAULT_CLAUDE_CODE_VERSION ;;
  codex) prefix=pylot-codex-invalid; variable=CODEX_ACCESS_TOKEN; version_name=DEFAULT_CODEX_VERSION ;;
  *) exit 2 ;;
esac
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
  pylot devbox exec "$box" -- sh -c '! command -v claude && ! command -v codex'
  pylot devbox status "$box" --json | jq -e '.provider.harness == null'
  if pylot devbox prompt "$box" "plain workspace" >"$trial/evidence/plain.log" 2>&1; then
    echo "plain workspace accepted a prompt" >&2
    exit 1
  fi
  grep -F -- 'up local-workspace --claude' "$trial/evidence/plain.log"
  pylot devbox down "$box"
  box=
fi

marker="$prefix-$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')"
if env "$variable=$marker" timeout 150 node "$repo/packages/cli/dist/bin.js" devbox up local-workspace "--$agent" </dev/null >"$trial/evidence/no-stdin.log" 2>&1; then
  echo "implicit host token was accepted" >&2
  exit 1
fi
grep -qF 'on stdin' "$trial/evidence/no-stdin.log"
if pylot devbox up local-workspace "--$agent" "$marker" </dev/null >"$trial/rejected-argv.log" 2>&1; then
  echo "a token argument was accepted" >&2
  exit 1
fi
# Commander must also refuse an accidental argument without echoing it.
mv "$trial/rejected-argv.log" "$trial/evidence/argv.log"
test "$(pylot devbox ls --json)" = '[]'

redact_log() { sed -E 's/(sk-ant-oat01-pylot-invalid|pylot-codex-invalid)-[a-f0-9]{32}/[redacted]/g' "$1"; }
if [[ "$mode" = auth-file ]]; then
  # Every synthetic token contains the random marker, so one scan detects any of them.
  auth=$(printf '{"auth_mode":"chatgpt","tokens":{"access_token":"%s-access","refresh_token":"%s-refresh","id_token":"%s-id","account_id":"synthetic-account"}}' "$marker" "$marker" "$marker")
  box=$(pylot devbox up local-workspace --codex <<<"$auth" 2>"$trial/evidence/up.log")
  pylot devbox exec "$box" -- sh -c 'test "$(stat -c "%a %u" "$HOME/.codex/auth.json")" = "600 $(id -u)"'
  bearer=$(node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const records = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json", "utf8"));
    const token = records[process.argv[1]].token;
    if (!/^[a-f0-9]{64}$/.test(token)) process.exit(1);
    process.stdout.write(token);
  ' "$box")
  disk=$(find "$MSB_HOME" -type f -name upper.ext4 -print -quit)
  test -n "$disk"
  mkdir -m 700 "$trial/other-msb"
  if MSB_HOME="$trial/other-msb" pylot devbox down "$box" >"$trial/evidence/wrong-catalog.log" 2>&1; then
    echo "down accepted the wrong Microsandbox catalog" >&2
    exit 1
  fi
  grep -qF 'original MSB_HOME' "$trial/evidence/wrong-catalog.log"
  pylot devbox exec "$box" -- true
  pylot devbox down "$box"
  box=
  test ! -e "$disk"
  printf '%s' "$bearer" | python3 scripts/microsandbox-local-agent-scan.py absent "$trial/state" "$trial/msb"
  unset bearer
elif [[ "$agent:$mode" = codex:real ]]; then
  if box=$(pylot devbox up local-workspace --codex <<<"$marker" 2>"$trial/evidence/up.log"); then
    echo "Codex accepted a made-up access token" >&2
    exit 1
  fi
  redact_log "$trial/evidence/up.log"
  grep -qF 'Codex login failed. The guest was stopped.' "$trial/evidence/up.log"
  grep -qF 'Pass a fresh Codex access token or ChatGPT auth.json content on stdin.' "$trial/evidence/up.log"
else
  if ! box=$(pylot devbox up local-workspace "--$agent" <<<"$marker" 2>"$trial/evidence/up.log"); then
    redact_log "$trial/evidence/up.log" >&2
    exit 1
  fi
  grep -Eq ': ready$|Local (Claude setup token|Codex credential) accepted by the guest' "$trial/evidence/up.log"
  pylot devbox exec "$box" -- node -e '
  fetch("http://127.0.0.1:8080/v1/local-agent-credential", { method: "POST" }).then((response) => {
    if (response.status !== 401) throw new Error("anonymous handoff got HTTP " + response.status);
    console.log("Anonymous token handoff rejected with HTTP 401");
  });
'
  version=$(node --input-type=module -e 'import * as core from "@pylot-devboxes/core"; console.log(core[process.argv[1]])' "$version_name")
  pylot devbox exec "$box" -- "$agent" --version >"$trial/evidence/version.log"
  grep -qF "$version" "$trial/evidence/version.log"
  pylot devbox exec "$box" -- sh -c 'test "$(id -u)" != 0 && test -z "${CLAUDE_CODE_OAUTH_TOKEN+x}${CODEX_ACCESS_TOKEN+x}"'

  if [[ "$mode" = real ]]; then
    turn=$(pylot devbox prompt "$box" "Reply with test" 2>"$trial/evidence/prompt.log")
    if pylot devbox wait "$box" "$turn" --timeout 75 >"$trial/evidence/wait.log" 2>&1; then
      echo "Claude accepted a made-up token" >&2
      exit 1
    fi
    redact_log "$trial/evidence/wait.log"
    grep -qF 'Claude Code login failed. Run claude setup-token' "$trial/evidence/wait.log"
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
    pylot devbox push "$box" scripts/microsandbox-fake-local-agent.cjs fake-local-agent.cjs
    pylot devbox exec "$box" -- sh -c 'cd /workspace/project && git init -q && git add example.txt && git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm baseline'
    digest=$(printf '%s' "$marker" | sha256sum | cut -d ' ' -f 1)
    turn=$(pylot devbox prompt "$box" --cwd project "$digest" 2>"$trial/evidence/prompt.log")
    if ! pylot devbox wait "$box" "$turn" --timeout 30 >"$trial/evidence/wait.log" 2>&1; then
      redact_log "$trial/evidence/wait.log" >&2
      exit 1
    fi
    pylot devbox turns "$box" --json >"$trial/evidence/turns.json"
    jq -e --arg id "$turn" 'any(.[]; .id == $id and .status == "done")' "$trial/evidence/turns.json"
    grep -qF 'Patched example.txt [redacted]' "$trial/evidence/wait.log"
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
assert.ok(!vm.configJson.includes("RUNTIME_API_TOKEN"), "sandbox configuration must omit the bearer");
await writeFile(out + "/sdk-config.json", vm.configJson, { mode: 0o600 });
await writeFile(out + "/guest-logs.json", JSON.stringify(await vm.logs({
  sources: ["system", "stdout", "stderr"],
})), { mode: 0o600 });
JS
fi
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

if [[ -n "$box" ]]; then
  pylot devbox down "$box" >"$trial/evidence/down.log" 2>&1
  box=
fi
test "$(pylot devbox ls --all --json)" = '[]'
node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Image, Sandbox } from "microsandbox";
assert.deepEqual((await Sandbox.listWith((builder) => builder)).sandboxes, []);
const records = JSON.parse(readFileSync(process.env.PYLOT_DEVBOXES_LOCAL_STATE_DIR + "/devboxes.json", "utf8"));
const history = Object.values(records).filter((entry) => entry.recipe !== "local-workspace");
assert.equal(history.length, 1);
assert.ok(history[0].terminatedAt);
assert.ok(Object.values(records).every((entry) => !entry.terminatedAt || !Object.hasOwn(entry, "token")),
  "retained Pylot history must have no runtime bearer");
assert.ok(await Image.inspect(history[0].imageRef));
console.log("No VM remained. Terminated history and the reusable image remain after down.");
JS
scan absent
