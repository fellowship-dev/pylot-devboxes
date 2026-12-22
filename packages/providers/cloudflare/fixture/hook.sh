#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
export BASE_PORT=${BASE_PORT:-3100}
[[ "$BASE_PORT" =~ ^[1-9][0-9]{3,4}$ ]] && (( BASE_PORT >= 1024 && BASE_PORT <= 65533 )) || exit 2
if [[ $1 == install ]]; then
  [[ $EUID == 0 ]]
  umask 022
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends ruby-full build-essential libpq-dev libyaml-dev \
    postgresql redis-server curl procps ca-certificates python3-minimal
  gem install --no-document --bindir /usr/local/bin bundler -v 2.5.23
  # Install Chromium's OS libraries, without installing a browser as root.
  tools=$(mktemp -d)
  cp browser.json "$tools/package.json"
  cp browser-lock.json "$tools/package-lock.json"
  npm ci --prefix "$tools" --no-audit --no-fund --ignore-scripts
  "$tools/node_modules/.bin/playwright" install-deps chromium
  exit
fi
[[ $EUID != 0 ]] || { echo 'Run application hooks unprivileged' >&2; exit 1; }
state=$PWD/.state
export PATH="$(pg_config --bindir):$PATH" PGDATA="$state/data" PGUSER="$(id -un)"
export PGHOST=127.0.0.1 PGPORT=$((BASE_PORT+1)) PGDATABASE=fixture
export REDIS_URL="redis://127.0.0.1:$((BASE_PORT+2))/0"
export BUNDLE_FROZEN=true BUNDLE_GEMFILE="$PWD/Gemfile" BUNDLE_PATH="$PWD/.deps/gems" BUNDLE_IGNORE_CONFIG=1
export PLAYWRIGHT_BROWSERS_PATH="$PWD/.deps/browsers"
unset DATABASE_URL PGHOSTADDR PGSERVICE PGSERVICEFILE PGPASSWORD PGOPTIONS REDIS_PROVIDER
bundle_cmd() { bundle _2.5.23_ "$@"; }
start_pg() {
  pg_ctl -l "$state/pg.log" -o "-h 127.0.0.1 -p $PGPORT -k ''" -w start
  [[ $(psql -XAt -d postgres -c 'show data_directory') == "$PGDATA" ]]
}
# Keep the start tick as well as the PID. A pidfd pins the checked
# process even if the kernel reuses its number while we wait for exit.
fixture_process() {
  python3 -I - "$@" <<'PYTHON'
import os, select, signal, sys

action, role = sys.argv[1:3]
record = ".state/" + role + ".pid"
if action == "record":
    pid = int(sys.argv[3])
else:
    with open(record) as f:
        pid, expected = map(int, f.read().split())
if pid <= 1:
    sys.exit("Invalid fixture PID")

try:
    fd = os.pidfd_open(pid)
    proc = "/proc/" + str(pid)
    with open(proc + "/stat") as f:
        fields = f.read().rsplit(")", 1)[1].split()
    start = int(fields[19])
    if fields[0] == "Z":
        sys.exit(0 if action == "stop" else 1)
    if action == "record":
        with open(record, "w") as f:
            print(pid, start, file=f)
        sys.exit()
    if (start != expected or os.stat(proc).st_uid != os.geteuid()
            or not os.path.samefile(proc + "/cwd", ".")
            or not os.path.samefile(proc + "/fd/1", ".state/" + role + ".log")):
        sys.exit(f"Refusing unrelated {role} process pid={pid}")
    if action == "check":
        print(pid)
        sys.exit()
    poll = select.poll()
    poll.register(fd, select.POLLIN)
    print(f"Stopping {role} pid={pid} start={start} state={fields[0]}", file=sys.stderr)
    signal.pidfd_send_signal(fd, signal.SIGTERM)
    if not poll.poll(15000):
        if role != "rails":
            sys.exit(f"{role} did not exit")
        print(f"Puma pid={pid} stalled after TERM, sending KILL", file=sys.stderr)
        signal.pidfd_send_signal(fd, signal.SIGKILL)
        if not poll.poll(5000):
            sys.exit("Puma did not exit")
    print(f"{role} pid={pid} exited", file=sys.stderr)
except (ProcessLookupError, FileNotFoundError):
    if action != "stop" or os.path.exists("/proc/" + str(pid)):
        raise
PYTHON
}
stop_services() {
  local role
  for role in rails sidekiq redis; do
    if [[ -e $state/$role.pid ]]; then
      fixture_process stop "$role" || return 1
      rm "$state/$role.pid"
    fi
  done
  if [[ -f $PGDATA/postmaster.pid ]]; then pg_ctl -m fast -w stop; fi
}
ready() {
  local redis_pid
  fixture_process check rails >/dev/null && fixture_process check sidekiq >/dev/null && redis_pid=$(fixture_process check redis) &&
    [[ $(psql -XAt -c 'show data_directory') == "$PGDATA" ]] &&
    [[ $(psql -XAt -c 'select name from enterprises where id=1') == 'Juniper Kites' ]] &&
    [[ $(redis-cli -u "$REDIS_URL" INFO server | tr -d '\r' | grep '^process_id:') == "process_id:$redis_pid" ]] &&
    curl -fsS --noproxy '*' "http://127.0.0.1:$BASE_PORT/" | grep -q 'Sign in'
}
case "$1" in
  prepare)
    mkdir "$state"
    mkdir -p .deps
    bundle_cmd install --jobs 3
    cp browser.json .deps/package.json
    cp browser-lock.json .deps/package-lock.json
    npm ci --prefix .deps --no-audit --no-fund --ignore-scripts
    .deps/node_modules/.bin/playwright install chromium --only-shell
    initdb -D "$PGDATA" -U "$PGUSER" --locale=C --encoding=UTF8 --auth=trust
    trap stop_services EXIT
    start_pg
    createdb fixture
    psql -X -v ON_ERROR_STOP=1 -f seed.sql
    stop_services
    trap - EXIT
    sha256sum Gemfile Gemfile.lock browser.json browser-lock.json .deps/package-lock.json app.rb config.ru seed.sql hook.sh walk.cjs > "$state/inputs.sha256"
    sync
    ;;
  restart-walk)
    # A runtime exec owns its whole process group until the command exits.
    bash hook.sh restart
    trap stop_services EXIT
    node walk.cjs walk
    ;;
  start|restart)
    if [[ $1 == restart ]]; then
      [[ -f "$state/rails.pid" || -f "$state/restart-verified" ]]
      # The coding task edits only app.rb. Fresh restores still check every byte.
      grep -v '  app[.]rb$' "$state/inputs.sha256" | sha256sum -c -
      stop_services
      touch "$state/restart-verified"
    else
      sha256sum -c "$state/inputs.sha256"
    fi
    bundle_cmd check
    [[ ! -f "$PGDATA/postmaster.pid" ]]
    trap stop_services EXIT
    start_pg
    redis-server --bind 127.0.0.1 --port "$((BASE_PORT+2))" --save "" --appendonly no \
      --dir "$PWD" >"$state/redis.log" 2>&1 </dev/null &
    fixture_process record redis "$!"
    export FIXTURE_SECRET="$(ruby -rsecurerandom -e 'puts SecureRandom.hex(64)')"
    bundle _2.5.23_ exec sidekiq -r ./app.rb -c 2 >"$state/sidekiq.log" 2>&1 </dev/null &
    fixture_process record sidekiq "$!"
    bundle _2.5.23_ exec puma -t 1:3 -b "tcp://127.0.0.1:$BASE_PORT" config.ru >"$state/rails.log" 2>&1 </dev/null &
    fixture_process record rails "$!"
    for _ in {1..90}; do
      if ready 2>/dev/null; then trap - EXIT; exit 0; fi
      sleep 1
    done
    tail -n 40 "$state"/*.log >&2
    exit 1
    ;;
  ready) ready ;;
  walk|mutate|isolated|restore) node walk.cjs "$1" ;;
  stop) stop_services ;;
  *) echo 'Unknown fixture hook' >&2; exit 2 ;;
esac
