"""Select the repository's installer without assuming it uses Dolly's toolchain."""
import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import subprocess
import sys
import tempfile
from node_runtime import npm_root

LOCKFILES = {
    "pnpm": ("pnpm-lock.yaml",),
    "npm": ("npm-shrinkwrap.json", "package-lock.json"),
    "yarn": ("yarn.lock",),
    "bun": ("bun.lock", "bun.lockb"),
}

# Corepack is deliberately unused: its downloader is unreliable in the sandbox.
# npx fetches the exact declared release from the npm registry instead.
VERSION = re.compile(r"(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?")
# npx (or npm, with --npm) out of reach of the checkout's devEngines.
NPX = str(Path(__file__).with_name("dolly-npx"))


def npx(package, binary):
    return [NPX, "--yes", "--package=" + package, "--", binary]


def declared_version(name, declared):
    match = re.fullmatch(re.escape(name) + r"@([^+]+)(?:\+.*)?", declared)
    if not match or not VERSION.fullmatch(match[1]):
        raise RuntimeError(name + " packageManager must specify an exact version")
    return match[1]


def installed(command, timeout=30):
    try:
        return subprocess.check_output(command + ["--version"], text=True, timeout=timeout).strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def dev_engine(package):
    """(name, version or None) from devEngines.packageManager, an object or a list of them."""
    entries = (package.get("devEngines") or {}).get("packageManager")
    entries = [
        entry for entry in (entries if isinstance(entries, list) else [entries])
        if isinstance(entry, dict) and isinstance(entry.get("name"), str) and entry["name"]
    ]
    if not entries:
        return None
    # A list allows any of its managers: prefer the one the lockfile belongs to.
    locked = [
        entry for entry in entries
        if any(Path(lock).is_file() for lock in LOCKFILES.get(entry["name"], ()))
    ]
    supported = [entry for entry in entries if entry["name"] in LOCKFILES]
    entry = (locked or supported or entries)[0]
    version = entry.get("version")
    if not isinstance(version, str) or not version.strip():
        return entry["name"], None
    version = version.strip()
    if not valid_range(version):
        # A tag, URL or path (10.2.3.tgz) would reach npx as a non-registry spec.
        raise RuntimeError(entry["name"] + " devEngines.packageManager version must be a version or range")
    return entry["name"], version.removeprefix("v")


def valid_range(spec):
    """Ask npm's bundled semver, so a range means what it means to npm."""
    script = (
        "const semver=require(process.argv[1]);"
        "process.exit(semver.validRange(process.argv[2])===null?1:0)"
    )
    return subprocess.run(
        ["node", "-e", script, str(npm_root() / "node_modules/semver"), spec],
        timeout=30,
    ).returncode == 0


def newest(package, spec):
    """The newest release of package matching spec, or None when none does."""
    result = subprocess.run(
        [NPX, "--npm", "view", package + "@" + spec, "version", "--json"],
        capture_output=True, text=True, timeout=120,
    )
    if result.returncode:
        if "E404" in result.stderr:
            return None
        raise RuntimeError("npm view " + package + "@" + spec + " failed: " + result.stderr.strip()[-500:])
    versions = json.loads(result.stdout) if result.stdout.strip() else []
    versions = versions if isinstance(versions, list) else [versions]
    return versions[-1] if versions else None


def selected_manager():
    package = json.loads(Path("package.json").read_text())
    declared = package.get("packageManager", "")
    name = declared.split("@")[0]
    version = declared_version(name, declared) if declared else None
    if not name:
        name, version = dev_engine(package) or (None, None)
    if not name:
        matches = [
            manager for manager, locks in LOCKFILES.items()
            if any(Path(lock).is_file() for lock in locks)
        ]
        if len(matches) > 1:
            raise RuntimeError("Multiple package-manager lockfiles; declare packageManager in package.json")
        name = matches[0] if matches else "npm"
    if name not in LOCKFILES:
        raise RuntimeError("Automatic dependency setup does not support " + name)
    # devEngines may give a range: npx resolves it to the newest matching release.
    exact = version is not None and VERSION.fullmatch(version)
    if name == "pnpm":
        command = npx("pnpm@" + (version or "latest"), "pnpm")
    elif name == "yarn":
        # Yarn 2+ is published as @yarnpkg/cli-dist; the yarn package is Classic.
        if not version or exact:
            if exact and int(exact[1]) >= 2:
                command = npx("@yarnpkg/cli-dist@" + version, "yarn")
            else:
                command = npx("yarn@" + (version or "1"), "yarn")
        elif berry := newest("@yarnpkg/cli-dist", version):
            # A range can span both (>=1) or bound either (<2, ^4): take the
            # newest matching release, and every Berry release is newer.
            command = npx("@yarnpkg/cli-dist@" + berry, "yarn")
        elif classic := newest("yarn", version):
            command = npx("yarn@" + classic, "yarn")
        else:
            raise RuntimeError("No yarn release matches devEngines.packageManager " + version)
    elif exact and installed([name]) != version:
        command = npx(name + "@" + version, name)
    else:
        # The image's npm and bun stand in for a range: npm's own devEngines
        # check (and the repository's lockfile) say whether that suffices.
        command = [name]
    return name, command


def install_command(name, command):
    locked = any(Path(lock).is_file() for lock in LOCKFILES[name])
    if name == "npm":
        return command + ["ci" if locked else "install"]
    if name in {"pnpm", "bun"}:
        return command + ["install"] + (["--frozen-lockfile"] if locked else [])
    return command + ["install"]


def pinned(command):
    """Replace a floating npx package (latest, yarn@1) with the version it resolves to."""
    package = command[2].removeprefix("--package=") if command[:1] == [NPX] else ""
    if not package or VERSION.fullmatch(package.rpartition("@")[2]):
        return command
    version = installed(command, timeout=120)
    if not VERSION.fullmatch(version):
        return command
    return command[:2] + ["--package=" + package.rpartition("@")[0] + "@" + version] + command[3:]


def run_install(command, env=None):
    """Stream install output normally; return a diagnostic with bounded stderr on failure."""
    tail = b""
    with subprocess.Popen(command, env=env, stderr=subprocess.PIPE) as child:
        while True:
            exited = child.poll() is not None
            # A lifecycle script's background process can retain stderr forever.
            # After installer exit, read only the already-buffered pipe (up to 1 MiB).
            if select.select([child.stderr], [], [], 0 if exited else 0.25)[0]:
                chunk = child.stderr.read1(1024 * 1024 if exited else 8192)
                if not chunk:
                    break
                sys.stderr.buffer.write(chunk)
                sys.stderr.buffer.flush()
                tail = (tail + chunk)[-2048:]
            if exited:
                break
        status = child.wait()
    if status:
        detail = tail.decode("utf-8", "replace").strip() or "no stderr"
        return f"exited {status}: {detail}"


def install(manager, base, command):
    """Retry pnpm bootstrap only. Never replay a repository install or lifecycle script."""
    if manager != "pnpm" or base[:1] != [NPX]:
        if problem := run_install(command):
            raise RuntimeError(f"{shlex.join(command)} {problem}")
        return None
    args = command[len(base):]
    spec = base[2].removeprefix("--package=pnpm@")
    with tempfile.TemporaryDirectory() as work:
        started = Path(work) / "started"
        # Only the child of a successful npx bootstrap can create this marker.
        guarded = base[:-1] + ["sh", "-c", ': > "$0" && exec "$@"', str(started)] + ["pnpm", *args]
        for label in ("pnpm bootstrap", "pnpm bootstrap retry"):
            problem = run_install(guarded)
            if not problem:
                return None
            if started.exists():
                raise RuntimeError(f"pnpm install {problem}")
            print(f"{label} {problem}", file=sys.stderr, flush=True)
            if label == "pnpm bootstrap":
                print("package_manager: clearing npx cache and retrying once", file=sys.stderr, flush=True)
                try:
                    # npx reads both project .npmrc and env; clear only the cache it selected.
                    cache = Path(subprocess.check_output([NPX, "--npm", "config", "get", "cache"],
                                                         text=True, timeout=30).strip())
                    if cache.is_absolute():
                        shutil.rmtree(cache / "_npx")
                except FileNotFoundError:
                    pass
                except (OSError, subprocess.SubprocessError) as error:
                    print(f"package_manager: could not clear npx cache: {error}", file=sys.stderr)

    # Don't trust release metadata as a path or assume a bin layout. npm installs
    # the correct platform's optional executable and creates the bin link itself.
    version = spec if VERSION.fullmatch(spec) else newest("pnpm", spec)
    if not version or not VERSION.fullmatch(version):
        raise RuntimeError("No valid pnpm release matches " + spec)
    registry = subprocess.check_output([NPX, "--npm", "config", "get", "registry"], text=True).strip()
    if not registry.startswith(("http://", "https://")):
        raise RuntimeError("pnpm tarball requires an HTTP(S) npm registry")
    url = registry.rstrip("/") + "/pnpm/-/pnpm-" + version + ".tgz"
    cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "dolly-pnpm"
    cache.mkdir(parents=True, exist_ok=True)
    prefix = Path(tempfile.mkdtemp(dir=cache.resolve()))
    try:
        # npm --prefix reads the prefix's project config, not our launcher's.
        config = prefix / ".npmrc"
        if Path(".npmrc").is_file():
            config.symlink_to(Path(".npmrc").resolve())
        print(f"package_manager: installing pnpm@{version} from its tarball", file=sys.stderr, flush=True)
        if problem := run_install([NPX, "--npm", "install", "--prefix", str(prefix), "--ignore-scripts",
                                   "--no-audit", "--no-fund", "--include=optional", "--bin-links", url]):
            raise RuntimeError(f"pnpm tarball {problem}")
        config.unlink(missing_ok=True)
        bins = prefix / "node_modules/.bin"
        binary = [str(bins / "pnpm")]
        # Lifecycle scripts must find this release before the still npx-backed shim.
        env = {**os.environ, "PATH": str(bins) + os.pathsep + os.environ["PATH"]}
        # pnpm 12 ships a shebang-less shell launcher. As in the PATH shim,
        # let sh exec it (and handle ENOEXEC), rather than Python execve.
        if problem := run_install(["sh", "-c", 'exec "$@"', "pnpm"] + binary + args, env):
            raise RuntimeError(f"pnpm install {problem}")
        return binary  # Keep the private prefix for the shim used by later shells.
    except BaseException:
        shutil.rmtree(prefix)
        raise


def install_shim(name, command, directory=None):
    """Put the selected manager on PATH, so later shells run the same pinned release.

    Setup reaches npx-fetched managers only through npx; without a shim, `pnpm`
    is missing and `yarn`/`bun` would run the image's unrelated releases.
    """
    if command == [name]:
        return None
    directory = Path(directory or os.environ.get("DOLLY_SHIM_DIR", "/usr/local/bin"))
    command = pinned(command)
    script = "#!/bin/sh\n"
    if name == "yarn":
        # Match setup: keep Yarn's archives in the checkout, not a global cache.
        script += 'export YARN_ENABLE_GLOBAL_CACHE="${YARN_ENABLE_GLOBAL_CACHE:-false}"\n'
    script += "exec " + shlex.join(command) + ' "$@"\n'
    target = directory / name
    # Replace atomically: the image's own yarn/bun may be running concurrently.
    descriptor, temporary = tempfile.mkstemp(dir=directory, prefix="." + name + "-")
    try:
        with os.fdopen(descriptor, "w") as handle:
            handle.write(script)
        os.chmod(temporary, 0o755)
        os.replace(temporary, target)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise
    return target
