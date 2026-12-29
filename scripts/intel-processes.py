"""Failure injection for the isolated packed-client Intel CI fixture."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

state, cli, action, *args = sys.argv[1:]
state = Path(state)
snapshot = state.parent / "guest-pids.json"


def processes():
    rows = subprocess.check_output(
        ["ps", "-axww", "-o", "pid=,ppid=,pgid=,command="], text=True
    )
    for line in rows.splitlines():
        fields = line.split(None, 3)
        if len(fields) == 4:
            pid, parent, group, command = fields
            yield int(pid), int(parent), int(group), command


def identify(owner, rows, parent=None):
    group = owner["pid"]
    assert group > 1
    members = [(pid, ppid, cmd) for pid, ppid, pgid, cmd in rows if pgid == group]
    workers = [pid for pid, ppid, cmd in members if pid == group and
               (parent is None or parent == ppid) and "/intel-worker.js" in cmd]
    daemons = [pid for pid, ppid, cmd in members if ppid in workers and
               ("gondolin-native-darwin-x64/bin/gondolin" in cmd or "gondolind" in cmd)]
    guests = [pid for pid, ppid, cmd in members if ppid in daemons and "qemu-system-x86_64" in cmd]
    if len(workers) == len(daemons) == len(guests) == 1:
        return [group, daemons[0], guests[0]]
    return None


def record(box=None, parent=None):
    owners = list(state.glob("*.sock.owner"))
    if not owners and parent:
        return None
    assert len(owners) == 1, "expected exactly one fixture workspace"
    try:
        owner = json.loads(owners[0].read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        if parent is not None:
            # Startup polling can observe the owner file before its write completes.
            return None
        raise
    if box:
        assert owner["name"] == "pylot-devbox-" + box
    pids = identify(owner, processes(), parent)
    if not pids and parent:
        return None
    assert pids, "expected worker -> Gondolin -> QEMU in a dedicated process group"
    print("Verified worker, daemon and QEMU PIDs", pids, flush=True)
    snapshot.write_text(json.dumps(pids))
    return pids


def wait_gone(pids):
    deadline = time.monotonic() + 40
    while any(pid in pids or group == pids[0] for pid, _, group, _ in processes()):
        if time.monotonic() >= deadline:
            raise RuntimeError("fixture processes survived shutdown")
        time.sleep(0.2)


def interrupt():
    with subprocess.Popen([cli, "devbox", "up", "local-workspace", "--wait"]) as child:
        try:
            deadline = time.monotonic() + 180
            while child.poll() is None and time.monotonic() < deadline:
                pids = record(parent=child.pid)
                if pids:
                    assert not list(state.glob("*.sock")), "missed startup window"
                    child.terminate()
                    assert child.wait(timeout=10) != 0
                    wait_gone(pids)
                    return
                time.sleep(0.1)
            raise RuntimeError("did not observe the booting guest")
        finally:
            if child.poll() is None:
                child.kill()


def lose(box):
    pids = record(box)
    worker, daemon, _ = pids
    # Hold the daemon through its parent's death so down must detect a live
    # group even when the supervisor socket has stopped accepting requests.
    os.kill(daemon, signal.SIGSTOP)
    try:
        assert record(box) == pids
        os.kill(worker, signal.SIGKILL)
        result = subprocess.run([cli, "devbox", "down", box], timeout=30)
        assert result.returncode != 0, "down falsely acknowledged a live guest"
        assert list(state.glob("*.sock.owner")), "lost recovery state"
    finally:
        if os.getpgid(daemon) == worker:
            os.kill(daemon, signal.SIGCONT)
    wait_gone(pids)


if __name__ == "__main__":
    if action == "record":
        record(args[0])
    elif action == "gone":
        wait_gone(json.loads(snapshot.read_text()))
    elif action == "interrupt":
        interrupt()
    elif action == "lose":
        lose(args[0])
    else:
        raise ValueError(action)
