"""Select the repository's installer without assuming it uses Dolly's toolchain."""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile

LOCKFILES = {
    "pnpm": ("pnpm-lock.yaml",),
    "npm": ("npm-shrinkwrap.json", "package-lock.json"),
    "yarn": ("yarn.lock",),
    "bun": ("bun.lock", "bun.lockb"),
}

# Corepack is deliberately unused: its downloader is unreliable in the sandbox.
# npx fetches the exact declared release from the npm registry instead.
VERSION = re.compile(r"(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?")
# devEngines versions are semver ranges; anything else (a tag, URL or path)
# would reach npx as a non-registry spec.
RANGE = re.compile(r"[0-9xX*<>=^~][0-9A-Za-z.*\s<>=^~|+-]*")
# npx from outside the checkout, whose devEngines would otherwise veto it.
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
    version = version.strip().removeprefix("v")
    if not RANGE.fullmatch(version):
        raise RuntimeError(entry["name"] + " devEngines.packageManager version must be a version or range")
    return entry["name"], version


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
        # A range is read by its first major (^4.1.0, >=4).
        major = re.search(r"\d+", version or "")
        if major and int(major[0]) >= 2:
            command = npx("@yarnpkg/cli-dist@" + version, "yarn")
        else:
            command = npx("yarn@" + (version or "1"), "yarn")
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
