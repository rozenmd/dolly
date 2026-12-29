"""Supervise a shell tool command that may outlive its tool call.

run DIR DEADLINE_SECONDS
    Runs $DOLLY_COMMAND in its own process group; like dolly-exec.py, the command
    text never appears in any process's argv. Its stdout and stderr go to DIR/stdout and DIR/stderr and,
    while the caller is attached, to this process's own stdout and stderr. SIGUSR1
    detaches: forwarding stops (a caller that stopped reading can never block the
    command), and the command keeps running with its output in DIR. SIGTERM stops
    the group (TERM, then KILL). On exit DIR/exit always records the outcome, even
    while attached: a detach can race the exit, and the Worker removes the directory
    once it has a foreground result. Past MAX_LOG_BYTES a stream's log stops growing
    and DIR/<stream>.tail keeps its real end instead.
status DIR TAIL_BYTES
    Prints the job's state as JSON: running, exited, or lost (no outcome and no
    supervisor, e.g. after the container was replaced or restored from a snapshot).
stop DIR
    Asks the supervisor to stop the command (SIGTERM).
"""
import json
import os
import selectors
import shutil
import signal
import subprocess
import sys
import time

EVAL = 'dolly_command=$DOLLY_COMMAND; unset DOLLY_COMMAND; eval "$dolly_command"'
# A stream's log stops growing past this; DIR/<stream>.tail then keeps its last TAIL_KEEP bytes.
MAX_LOG_BYTES = int(os.environ.get("DOLLY_JOB_MAX_LOG_BYTES", 64 * 1024 * 1024))
TAIL_KEEP = 1024 * 1024
# How often a capped stream's tail file is rewritten while the command runs.
TAIL_FLUSH_SECONDS = 1.0
# Finished jobs older than this are pruned when another job starts.
PRUNE_AFTER_SECONDS = 24 * 60 * 60


def boot_id():
    try:
        with open("/proc/sys/kernel/random/boot_id") as f:
            return f.read().strip()
    except OSError:
        return ""


def start_ticks(pid):
    """A process's start time in clock ticks since boot, to tell it from a reused PID."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            stat = f.read()
        # The command name may contain spaces or parentheses: fields follow the last ')'.
        return int(stat[stat.rindex(")") + 2 :].split()[19])
    except (OSError, ValueError, IndexError):
        return None


def write_json(path, value):
    temporary = f"{path}.tmp"
    with open(temporary, "w") as f:
        json.dump(value, f)
    os.replace(temporary, path)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def prune(directory):
    parent = os.path.dirname(directory)
    now = time.time()
    try:
        entries = os.listdir(parent)
    except OSError:
        return
    for name in entries:
        path = os.path.join(parent, name)
        outcome = read_json(os.path.join(path, "exit"))
        if path != directory and outcome and now - outcome.get("finishedAt", now) / 1000 > PRUNE_AFTER_SECONDS:
            shutil.rmtree(path, ignore_errors=True)


def run(directory, deadline_seconds):
    os.makedirs(directory, exist_ok=True)
    prune(directory)
    state = {"stop": 0, "attached": True, "timed_out": False}

    def detach(_signum, _frame):
        # Point the forwarded streams at /dev/null here, in the handler: a write blocked on a
        # caller that stopped reading is retried after the handler, and then completes.
        state["attached"] = False
        null = os.open(os.devnull, os.O_WRONLY)
        os.dup2(null, 1)
        os.dup2(null, 2)
        os.close(null)

    def stop(signum, _frame):
        state["stop"] = signum

    signal.signal(signal.SIGUSR1, detach)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)

    started = time.time()
    child = subprocess.Popen(
        ["bash", "-lc", EVAL],
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    write_json(
        os.path.join(directory, "meta.json"),
        {
            "supervisorPid": os.getpid(),
            "supervisorStart": start_ticks(os.getpid()),
            "pid": child.pid,
            "bootId": boot_id(),
            "startedAt": int(started * 1000),
        },
    )

    # Per stream: log file, bytes seen, forwarding fd, name, rolling tail once capped, its last flush.
    logs = {
        child.stdout.fileno(): [open(os.path.join(directory, "stdout"), "wb"), 0, 1, "stdout", None, 0.0],
        child.stderr.fileno(): [open(os.path.join(directory, "stderr"), "wb"), 0, 2, "stderr", None, 0.0],
    }

    def flush_tail(log, force=False):
        if log[4] is None or (not force and time.time() - log[5] < TAIL_FLUSH_SECONDS):
            return
        log[5] = time.time()
        path = os.path.join(directory, f"{log[3]}.tail")
        with open(f"{path}.tmp", "wb") as f:
            f.write(log[4])
        os.replace(f"{path}.tmp", path)
    selector = selectors.DefaultSelector()
    for fd in logs:
        os.set_blocking(fd, False)
        selector.register(fd, selectors.EVENT_READ)

    def pump(timeout):
        for key, _ in selector.select(timeout):
            log = logs[key.fd]
            try:
                chunk = os.read(key.fd, 65536)
            except BlockingIOError:
                continue
            if not chunk:
                selector.unregister(key.fd)
                continue
            if log[1] < MAX_LOG_BYTES:
                log[0].write(chunk[: MAX_LOG_BYTES - log[1]])
                log[0].flush()
            if log[1] + len(chunk) > MAX_LOG_BYTES:
                # The log keeps the start; the tail keeps the end, where summaries are.
                log[4] = ((log[4] or b"") + chunk)[-TAIL_KEEP:]
                flush_tail(log)
            log[1] += len(chunk)
            if state["attached"]:
                try:
                    os.write(log[2], chunk)
                except OSError:
                    # The caller went away without detaching first: keep logging regardless.
                    state["attached"] = False

    deadline = started + deadline_seconds
    stopped = 0
    while selector.get_map() or child.poll() is None:
        if state["stop"] and not stopped:
            stopped = state["stop"]
        if not stopped and time.time() >= deadline:
            stopped = signal.SIGTERM
            state["timed_out"] = True
        if stopped:
            break
        if not selector.get_map():
            # Output closed (e.g. a daemonized grandchild kept nothing open); wait for the exit.
            time.sleep(0.05)
            continue
        pump(0.1)
        # A background process holding the pipes open must not keep a finished command running.
        if child.poll() is not None:
            end = time.time() + 1
            while selector.get_map() and time.time() < end:
                pump(0.05)
            break

    sent = set()
    if stopped:
        for sig in (signal.SIGTERM, signal.SIGKILL):
            child_running = child.poll() is None
            try:
                os.killpg(child.pid, sig)
                if child_running:
                    sent.add(sig)
            except ProcessLookupError:
                pass
            if sig == signal.SIGTERM:
                end = time.time() + 1
                while child.poll() is None and time.time() < end:
                    pump(0.05) if selector.get_map() else time.sleep(0.05)
    code = child.wait()
    while selector.get_map():
        before = len(selector.get_map())
        pump(0)
        if len(selector.get_map()) == before:
            break
    for log in logs.values():
        log[0].close()
        flush_tail(log, force=True)

    exit_code = code if code >= 0 else 128 - code
    outcome = {
        "exitCode": exit_code,
        "finishedAt": int(time.time() * 1000),
        "stdoutBytes": logs[child.stdout.fileno()][1],
        "stderrBytes": logs[child.stderr.fileno()][1],
    }
    if state["timed_out"]:
        outcome["timedOut"] = True
    elif stopped:
        outcome["stopped"] = True
        if -code in sent:
            outcome["stopSignalMatched"] = True
    write_json(os.path.join(directory, "exit"), outcome)
    sys.exit(exit_code if not stopped else 128 + stopped)


def tail(path, limit):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - limit))
            data = f.read()
    except OSError:
        return "", 0
    text = data.decode("utf-8", "replace")
    if size > limit:
        # A cut can land inside a UTF-8 character; drop its undecodable remains.
        text = f"[{size - len(data)} earlier bytes omitted]\n" + text.lstrip("\ufffd")
    return text, size


def stream_tail(directory, name, limit, total=None):
    """The end of a stream: its log, or its tail file once the log hit MAX_LOG_BYTES."""
    tail_path = os.path.join(directory, f"{name}.tail")
    if not os.path.exists(tail_path):
        return tail(os.path.join(directory, name), limit)
    try:
        with open(tail_path, "rb") as f:
            data = f.read()[-limit:]
    except OSError:
        return tail(os.path.join(directory, name), limit)
    capped = MAX_LOG_BYTES // (1024 * 1024)
    omitted = "Earlier output" if total is None else f"{total - len(data)} earlier bytes"
    note = f"[{omitted} omitted; the log file keeps only the first {capped} MiB]\n"
    size = total if total is not None else MAX_LOG_BYTES + len(data)
    return note + data.decode("utf-8", "replace").lstrip("\ufffd"), size


def supervisor_alive(meta):
    pid = meta.get("supervisorPid")
    return (
        bool(pid)
        and meta.get("bootId") == boot_id()
        and start_ticks(pid) == meta.get("supervisorStart")
    )


def status(directory, limit):
    meta = read_json(os.path.join(directory, "meta.json"))
    outcome = read_json(os.path.join(directory, "exit"))
    result = {"state": "missing"}
    if meta is None and outcome is None:
        print(json.dumps(result))
        return
    outcome_sizes = outcome or {}
    stdout, stdout_size = stream_tail(directory, "stdout", limit, outcome_sizes.get("stdoutBytes"))
    stderr, stderr_size = stream_tail(directory, "stderr", limit, outcome_sizes.get("stderrBytes"))
    result = {
        "stdout": stdout,
        "stderr": stderr,
        "startedAt": (meta or {}).get("startedAt"),
        "pid": (meta or {}).get("pid"),
    }
    if outcome is not None:
        result.update(outcome)
        result["state"] = "exited"
    elif meta is not None and supervisor_alive(meta):
        result.update(state="running", stdoutBytes=stdout_size, stderrBytes=stderr_size)
    else:
        result.update(state="lost", stdoutBytes=stdout_size, stderrBytes=stderr_size)
    print(json.dumps(result))


def stop(directory):
    meta = read_json(os.path.join(directory, "meta.json"))
    if meta and supervisor_alive(meta) and not os.path.exists(os.path.join(directory, "exit")):
        os.kill(meta["supervisorPid"], signal.SIGTERM)
        print("stopping")
    else:
        print("not running")


if __name__ == "__main__":
    action = sys.argv[1]
    if action == "run":
        run(sys.argv[2], float(sys.argv[3]))
    elif action == "status":
        status(sys.argv[2], int(sys.argv[3]))
    elif action == "stop":
        stop(sys.argv[2])
    else:
        sys.exit(f"unknown action {action}")
