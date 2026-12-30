import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const { WORKSPACE_DIFF_SCRIPT } = await import("../src/workspace-diff.ts");

const script = fileURLToPath(new URL("../container/checkout.sh", import.meta.url));

test("partial-clone local setup fetches fresh refs, supports exact revisions and never resets existing work", () => {
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import os, pathlib, socket, subprocess, sys, tempfile, time
def run(*args, **kwargs):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, **kwargs).strip()
with tempfile.TemporaryDirectory() as temporary:
    root = pathlib.Path(temporary)
    seed = root / "seed"
    run("git", "init", "-b", "main", str(seed))
    def git(*args):
        return run("git", "-C", str(seed), *args)
    git("config", "user.name", "Fixture")
    git("config", "user.email", "fixture@example.com")
    (seed / "tracked").write_text("first")
    git("add", ".")
    git("commit", "-m", "first")
    first = git("rev-parse", "HEAD")
    git("tag", "v1")
    (seed / "tracked").write_text("latest")
    git("commit", "-am", "latest")
    latest = git("rev-parse", "HEAD")
    run("git", "clone", "--bare", str(seed), str(root / "remote.git"))
    run("git", "--git-dir=" + str(root / "remote.git"), "config", "uploadpack.allowAnySHA1InWant", "true")
    run("git", "--git-dir=" + str(root / "remote.git"), "config", "uploadpack.allowFilter", "true")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    daemon = subprocess.Popen(["git", "daemon", "--export-all", "--reuseaddr", "--listen=127.0.0.1", "--port=" + str(port), "--base-path=" + str(root)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 5
        while True:
            try:
                socket.create_connection(("127.0.0.1", port), timeout=0.1).close()
                break
            except OSError:
                assert time.monotonic() < deadline
                time.sleep(0.01)
        remote = f"git://127.0.0.1:{port}/remote.git"
        for index, (ref, expected) in enumerate([("HEAD", latest), ("main", latest), ("refs/tags/v1", first), (first, first)]):
            workspace = root / str(index)
            workspace.mkdir()
            run("sh", sys.argv[1], remote, ref, "dolly/session-test", str(workspace))
            repo = workspace / "repo"
            assert repo.is_dir() and not repo.is_symlink()
            assert run("git", "-C", str(repo), "rev-parse", "HEAD") == expected
            assert run("git", "-C", str(repo), "rev-list", "--count", "HEAD") == ("2" if expected == latest else "1")
            assert run("git", "-C", str(repo), "rev-parse", "--is-shallow-repository") == "false"
            assert run("git", "-C", str(repo), "config", "remote.origin.partialclonefilter") == "blob:none"
            assert run("git", "-C", str(repo), "rev-parse", "origin/main", "origin/HEAD") == latest + "\\n" + latest
            assert run("git", "-C", str(repo), "merge-base", "HEAD", "origin/main") == expected
            assert run("git", "-C", str(repo), "branch", "--show-current") == "dolly/session-test"
            (repo / "tracked").write_text("dirty work")
            before = (repo / ".git/index").read_bytes()
            run("sh", sys.argv[1], "invalid-remote", "invalid-ref", "other-branch", str(workspace))
            assert (repo / "tracked").read_text() == "dirty work"
            assert (repo / ".git/index").read_bytes() == before
        branch = "feature/fixture"
        git("checkout", "-b", branch)
        git("commit", "--allow-empty", "-m", "pushed PR head")
        pushed = git("rev-parse", "HEAD")
        git("push", str(root / "remote.git"), branch)
        initial = root / "initial"
        initial.mkdir()
        source = run("sh", sys.argv[1], remote, "main", branch, str(initial))
        def local(workspace, *args):
            return run("git", "-C", str(workspace / "repo"), *args)
        def checkout_state(workspace, output):
            return (
                local(workspace, "rev-parse", "HEAD"),
                local(workspace, "for-each-ref", "--format=%(upstream:short)", "refs/heads/" + branch),
                local(workspace, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin/" + branch),
                local(workspace, "rev-parse", "origin/main"),
                output.splitlines()[0],
                output.splitlines()[-1],
            )
        initial_state = checkout_state(initial, source)
        local(initial, "commit", "--allow-empty", "-m", "local-only work")
        local_head = local(initial, "rev-parse", "HEAD")
        git("commit", "--allow-empty", "-m", "advanced PR head")
        advanced = git("rev-parse", "HEAD")
        git("push", str(root / "remote.git"), branch)
        resumed = run("sh", sys.argv[1], remote, "main", branch, str(initial))
        assert local(initial, "rev-parse", "HEAD") == local_head
        cold = root / "cold"
        cold.mkdir()
        source = run("sh", sys.argv[1], remote, "main", branch, str(cold))
        cold_state = checkout_state(cold, source)
        def expected_checkout(head):
            return (head, "origin/" + branch, head, latest, "checkout: fresh", "checkout-source: branch")
        assert (initial_state, cold_state) == (expected_checkout(pushed), expected_checkout(advanced)), (initial_state, cold_state)
        assert resumed.splitlines() == ["checkout: reused", "checkout-source: origin/" + branch]
        (initial / "checkout-source").write_text("checkout: fresh\\ncheckout-source: branch\\n")
        forged = run("sh", sys.argv[1], remote, "main", branch, str(initial))
        assert forged.splitlines()[0] == "checkout: reused"
        pinned = root / "pinned"
        pinned.mkdir()
        pinned_source = run("sh", sys.argv[1], remote, first, branch, str(pinned), env={**os.environ, "DOLLY_CHECKOUT_BASE_ONLY": "1"})
        assert pinned_source.splitlines()[0] == "checkout: fresh"
        assert pinned_source.splitlines()[-1] == "checkout-source: base"
        assert local(pinned, "rev-parse", "HEAD") == first
        assert local(pinned, "for-each-ref", "--format=%(upstream:short)", "refs/heads/" + branch) == ""
        # History that takes too long to fetch falls back to the latest commit only.
        fake = root / "fake-bin"
        fake.mkdir()
        (fake / "timeout").write_text("#!/bin/sh\\nexit 124\\n")
        (fake / "timeout").chmod(0o755)
        slow = root / "slow"
        slow.mkdir()
        run("sh", sys.argv[1], remote, "HEAD", "dolly/slow", str(slow), env={**os.environ, "PATH": str(fake) + ":" + os.environ["PATH"]})
        repo = slow / "repo"
        assert run("git", "-C", str(repo), "rev-parse", "HEAD", "origin/main") == latest + "\\n" + latest
        assert run("git", "-C", str(repo), "rev-parse", "--is-shallow-repository") == "true"
        assert (repo / "tracked").read_text() == "latest"
        retry = root / "retry"
        retry.mkdir()
        failed = subprocess.run(["sh", sys.argv[1], remote, "missing-ref", "dolly/retry", str(retry)], capture_output=True)
        assert failed.returncode != 0
        assert b"checkout: could not fetch ref missing-ref; the remote default branch is main. This session keeps its configured ref; start a new session with ref main or no ref" in failed.stderr
        assert not (retry / "repo").exists()
        assert not list(retry.glob("setup.*"))
        run("sh", sys.argv[1], remote, "HEAD", "dolly/retry", str(retry))
        (retry / "repo/tracked").write_text("changed")
        run("git", "-C", str(retry / "repo"), "add", ".")
        diff = run("bash", "-lc", sys.argv[2], cwd=retry / "repo")
        assert "-latest" in diff and "+changed" in diff, diff
        assert diff == run("git", "-C", str(retry / "repo"), "diff", "--binary", "HEAD")
        unsafe = root / "unsafe"
        (unsafe / "repo").mkdir(parents=True)
        (unsafe / "repo/preserve").write_text("unacknowledged")
        failed = subprocess.run(["sh", sys.argv[1], remote, "HEAD", "dolly/retry", str(unsafe)], capture_output=True)
        assert failed.returncode != 0
        assert (unsafe / "repo/preserve").read_text() == "unacknowledged"
        empty_remote = root / "empty-remote.git"
        run("git", "init", "--bare", "-b", "main", str(empty_remote))
        empty_remote_url = f"git://127.0.0.1:{port}/empty-remote.git"
        for index, ref in enumerate(["refs/tags/v1", "tags/v1", first, "a" * 64]):
            empty_pin = root / f"empty-pin-{index}"
            empty_pin.mkdir()
            failed = subprocess.run(["sh", sys.argv[1], empty_remote_url, ref, "dolly/session-empty", str(empty_pin)], capture_output=True)
            assert failed.returncode != 0
            assert not (empty_pin / "ready").exists()
            assert not (empty_pin / "repo").exists()
        unborn = root / "unborn-bin"
        unborn.mkdir()
        real_git = run("sh", "-c", "command -v git")
        (unborn / "git").write_text(f"""#!/bin/sh
case " $* " in *" ls-remote --symref "*) printf 'ref: refs/heads/main\\tHEAD\\n' ;; esac
exec {real_git} "$@"
""")
        (unborn / "git").chmod(0o755)
        advertised_env = {**os.environ, "PATH": str(unborn) + ":" + os.environ["PATH"]}
        for index, (ref, env) in enumerate([("main", None), ("HEAD", None), ("refs/heads/main", None), ("main", advertised_env)]):
            empty_workspace = root / f"empty-{index}"
            empty_workspace.mkdir()
            empty_source = run("sh", sys.argv[1], empty_remote_url, ref, "dolly/session-empty", str(empty_workspace), env=env)
            assert empty_source.splitlines()[0] == "checkout: fresh"
            assert empty_source.splitlines()[-1] == "checkout-source: base"
            empty_repo = empty_workspace / "repo"
            assert run("git", "-C", str(empty_repo), "symbolic-ref", "HEAD") == "refs/heads/dolly/session-empty"
            assert run("git", "-C", str(empty_repo), "status", "--short", "--branch") == "## No commits yet on dolly/session-empty"
            (empty_repo / "first").write_text("initial")
            assert run("git", "-C", str(empty_repo), "for-each-ref") == ""
            assert subprocess.run([real_git, "-C", str(empty_repo), "symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).returncode == 1
            assert run("bash", "-lc", sys.argv[2], cwd=empty_repo) == ""
            run("git", "-C", str(empty_repo), "add", ".")
            diff = run("bash", "-lc", sys.argv[2], cwd=empty_repo)
            assert "new file mode" in diff and "+initial" in diff, diff
            run("git", "-C", str(empty_repo), "commit", "-m", "initial")
            assert run("git", "-C", str(empty_repo), "rev-parse", "HEAD")
    finally:
        daemon.terminate()
        daemon.wait(timeout=5)
`,
      script,
      WORKSPACE_DIFF_SCRIPT,
    ],
    { encoding: "utf8", timeout: 20000 },
  );

  assert.equal(result.status, 0, result.stdout + result.stderr);
});
