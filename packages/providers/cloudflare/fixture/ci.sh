#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
sudo env "PATH=$PATH" bash hook.sh install
work=$(mktemp -d)
mkdir "$work/0"
cp Gemfile Gemfile.lock browser.json browser-lock.json app.rb config.ru hook.sh seed.sql walk.cjs "$work/0/"
cd "$work"
run() { BASE_PORT=$((3100 + $1 * 10)) bash "$work/$1/hook.sh" "$2"; }
cleanup() {
  for box in 0 1 2; do
    if [[ -d $box/.state ]]; then run "$box" stop; fi
  done
}
trap cleanup EXIT
run 0 prepare

# A same-user, same-directory process with a matching start tick is still
# unrelated when it does not own the Rails log.
(
  cd 0
  touch .state/rails.log
  sleep 120 &
  other=$!
  trap 'kill "$other" 2>/dev/null || true' EXIT
  awk '{print $1, $22}' "/proc/$other/stat" >.state/rails.pid
  if bash hook.sh stop 2>stop.err; then exit 1; fi
  grep -q "Refusing unrelated rails process pid=$other" stop.err
  kill -0 "$other"
  rm .state/rails.pid
)
run 0 start
run 0 ready
run 0 walk
run 0 stop

# Filesystem copies of a quiescent cluster emulate disk-only restoration.
for box in 1 2; do
  cp -a --reflink=auto 0 "$box"
  run "$box" start
  run "$box" ready
  run "$box" walk
done
run 1 mutate
run 2 isolated
run 1 restore
run 1 stop
run 2 walk
echo '# synthetic coding edit' >>2/app.rb
read -r rails_pid _ <2/.state/rails.pid
kill -STOP "$rails_pid"
run 2 restart-walk 2>&1 | tee 2/stall.log
grep -q "Puma pid=$rails_pid stalled after TERM" 2/stall.log
run 2 restart-walk
[[ ! -e 2/.state/data/postmaster.pid ]]
