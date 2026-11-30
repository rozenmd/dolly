"""Install the language toolchains a repository declares, from each one's official source.

Node is handled by node_runtime.py. This module covers the rest, one small installer
per toolchain, each verifying what it downloads before anything runs:

- Go: the official toolchain modules (golang.org/toolchain) from proxy.golang.org,
  the same artifacts `go` itself downloads when GOTOOLCHAIN switches versions. The
  zip's h1: hash must match the record in the Go checksum database, sum.golang.org.
- Terraform: the official release zip from releases.hashicorp.com. Its SHA256SUMS
  file must carry a valid signature from HashiCorp's release key (vendored in
  keys/hashicorp.asc, checked with sqv), and the zip must match it.

Each verified download is also kept in the repository's dependency cache, keyed by
toolchain, version and architecture, and verified again when it is restored, so a
cached artifact is trusted no more than a fresh one. Installs live in one directory
per version, so a second setup in the same container reuses them.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import tomllib
import zipfile

CACHE_ORIGIN = "http://dependencies.workspace/v1/"
GO_PROXY = "https://proxy.golang.org/golang.org/toolchain/@v/"
GO_SUMDB = "https://sum.golang.org/lookup/golang.org/toolchain@"
TERRAFORM = "https://releases.hashicorp.com/terraform/"
# The image copies keys/ to dolly-keys/ beside this file; a checkout keeps it in keys/.
HASHICORP_KEY = next(
    (path for path in (Path(__file__).with_name(name) / "hashicorp.asc" for name in ("dolly-keys", "keys")) if path.is_file()),
    Path(__file__).with_name("dolly-keys") / "hashicorp.asc",
)
ARCHES = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}
MAX_DOWNLOAD = 512 * 1024 * 1024
# The largest expanded cache archive accepted: a toolchain's artifacts, uncompressed.
MAX_EXPANDED = 1024 * 1024 * 1024
# Spellings asdf and mise use for each toolchain this module installs.
NAMES = {"go": "go", "golang": "go", "terraform": "terraform"}
# Declared through node_runtime.py's own files; never reported as unsupported here.
ELSEWHERE = {"node", "nodejs"}
LABELS = {"go": "Go", "terraform": "Terraform"}


class Declared:
    def __init__(self, tool, spec, source):
        self.tool, self.spec, self.source = tool, spec.strip(), source


def store():
    return Path(os.environ.get("DOLLY_TOOLCHAIN_DIR", Path.home() / ".cache/dolly-toolchains"))


def shims():
    return Path(os.environ.get("DOLLY_SHIM_DIR", "/usr/local/bin"))


def arch():
    machine = ARCHES.get(platform.machine().lower())
    if not machine:
        raise RuntimeError(f"no official toolchain builds for {platform.machine()}")
    return machine


# ---------------------------------------------------------------- declarations


def tool_versions(root):
    """{tool: (version, source)} from asdf's .tool-versions: `name version [fallbacks]`."""
    path = root / ".tool-versions"
    found = {}
    if path.is_file():
        for line in path.read_text().splitlines():
            fields = line.split("#")[0].split()
            if len(fields) >= 2 and fields[0] not in found:
                found[fields[0]] = (fields[1], ".tool-versions")
    return found


def mise_tools(root):
    """{tool: (version, source)} from mise.toml's [tools] table."""
    found = {}
    for name in ("mise.toml", ".mise.toml"):
        path = root / name
        if not path.is_file():
            continue
        tools = tomllib.loads(path.read_text()).get("tools") or {}
        for tool, value in tools.items():
            # A tool may list several versions; mise puts the first on PATH.
            value = value[0] if isinstance(value, list) and value else value
            value = value.get("version") if isinstance(value, dict) else value
            if isinstance(value, str) and tool not in found:
                found[tool] = (value, name)
    return found


def first_line(path):
    lines = [line.split("#")[0].strip() for line in path.read_text().splitlines()]
    return next((line for line in lines if line), "")


def go_mod(root):
    """The go.mod's `toolchain` line, else its `go` line: what `go` itself would require."""
    path = root / "go.mod"
    if not path.is_file():
        return None
    text = path.read_text()
    toolchain = re.search(r"(?m)^toolchain\s+go(\S+)\s*$", text)
    if toolchain and toolchain[1] != "default":
        return Declared("go", toolchain[1], "go.mod toolchain")
    go = re.search(r"(?m)^go\s+(\d+(?:\.\d+){1,2}(?:rc\d+)?)\s*$", text)
    return Declared("go", go[1], "go.mod go") if go else None


HCL_TOKEN = re.compile(
    r'(?P<comment>#[^\n]*|//[^\n]*|/\*.*?\*/)'
    r'|(?P<string>"(?:\\.|[^"\\\n])*")'
    r'|(?P<word>[A-Za-z_][A-Za-z0-9_-]*)'
    r'|(?P<open>\{)|(?P<close>\})|(?P<equals>=(?!=))|(?P<newline>\n)|(?P<other>\S)',
    re.S,
)


def terraform_constraints(text):
    """`required_version` strings set directly in top-level `terraform` blocks.

    A small scanner that skips comments and strings and tracks brace depth, so a local,
    variable or nested block attribute of the same name is not mistaken for the CLI
    constraint.
    """
    found, depth, header, block, line = [], 0, [], None, []
    for match in HCL_TOKEN.finditer(text):
        kind, value = match.lastgroup, match[0]
        if kind == "comment":
            continue
        if kind == "open":
            if depth == 0:
                block = header[0] if header else None
            depth += 1
            header, line = [], []
        elif kind == "close":
            depth = max(depth - 1, 0)
            if depth == 0:
                block = None
            header, line = [], []
        elif kind == "newline":
            if block == "terraform" and depth == 1 and len(line) == 3 and line[0] == ("word", "required_version") and line[1][0] == "equals" and line[2][0] == "string":
                found.append(json.loads(line[2][1]))
            line = []
        else:
            if depth == 0:
                header.append(value)
            line.append((kind, value))
    return found


def required_version(root):
    """Terraform's required_version constraints from the root module's .tf files."""
    constraints, sources = [], []
    for path in sorted(root.glob("*.tf")):
        for constraint in terraform_constraints(path.read_text() + "\n"):
            constraints.append(constraint)
            sources.append(path.name)
    if not constraints:
        return None
    return Declared("terraform", ", ".join(constraints), "required_version in " + ", ".join(sorted(set(sources))))


def declared(root=Path(".")):
    """(toolchains to install, unsupported tool names), in a fixed order.

    The generic version managers win over each tool's own file, as they do for a
    developer who uses them: mise.toml, then .tool-versions, then the tool's file.
    """
    generic = {**tool_versions(root), **mise_tools(root)}
    chosen = {}
    for tool, (spec, source) in generic.items():
        name = NAMES.get(tool)
        if name and name not in chosen:
            chosen[name] = Declared(name, spec, source)
    if "go" not in chosen:
        if (root / ".go-version").is_file() and first_line(root / ".go-version"):
            chosen["go"] = Declared("go", first_line(root / ".go-version").removeprefix("go"), ".go-version")
        elif found := go_mod(root):
            chosen["go"] = found
    if "terraform" not in chosen:
        pinned = root / ".terraform-version"
        spec = first_line(pinned) if pinned.is_file() else ""
        if spec and spec not in {"min-required", "latest-allowed"}:
            chosen["terraform"] = Declared("terraform", spec, ".terraform-version")
        elif found := required_version(root):
            if spec == "min-required":
                found.spec = "min-required:" + found.spec
            chosen["terraform"] = found
    unsupported = sorted(tool for tool in generic if tool not in NAMES and tool not in ELSEWHERE)
    return [chosen[tool] for tool in ("go", "terraform") if tool in chosen], unsupported


# ---------------------------------------------------------------- versions


VERSION = re.compile(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-?((?:rc|beta|alpha)[0-9.]*))?")


def parse(version):
    match = VERSION.fullmatch(version.strip().removeprefix("v"))
    if not match:
        return None
    major, minor, patch, pre = match.groups()
    return int(major), int(minor or 0), int(patch or 0), pre or ""


def order(version):
    """Sort key: a prerelease sorts before its release."""
    major, minor, patch, pre = parse(version)
    return major, minor, patch, pre == "", pre


def segments(spec):
    return len(spec.strip().removeprefix("v").split("-")[0].split("."))


CONSTRAINT = re.compile(r"\s*(=|!=|>=|<=|>|<|~>)?\s*v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?)\s*")


def satisfies(version, constraints):
    """HashiCorp's version-constraint syntax (comma-separated =, !=, >, >=, <, <=, ~>)."""
    have = order(version)
    for part in constraints.split(","):
        match = CONSTRAINT.fullmatch(part)
        if not match:
            raise RuntimeError(f"unsupported version constraint {part.strip()!r}")
        operator, wanted = match[1] or "=", match[2]
        want = order(wanted)
        if operator == "=" and have != want:
            return False
        if operator == "!=" and have == want:
            return False
        if operator == ">" and not have > want:
            return False
        if operator == ">=" and not have >= want:
            return False
        if operator == "<" and not have < want:
            return False
        if operator == "<=" and not have <= want:
            return False
        if operator == "~>":
            # ~> 1.2.3 allows 1.2.x from 1.2.3; ~> 1.2 allows 1.x from 1.2.
            count = max(segments(wanted) - 1, 1)
            if have < want or parse(version)[:count] != parse(wanted)[:count]:
                return False
    return True


def choose(spec, versions, label):
    """The release spec asks for: exact, a prefix (newest match), latest or a constraint."""
    stable = sorted((v for v in versions if parse(v) and not parse(v)[3]), key=order)
    spec = spec.strip().removeprefix("v")
    if spec == "latest":
        found = stable
    elif spec.startswith("latest:"):
        pattern = re.compile(spec.removeprefix("latest:"))
        found = [v for v in stable if pattern.search(v)]
    elif spec.startswith("min-required:"):
        found = [v for v in stable if satisfies(v, spec.removeprefix("min-required:"))][:1]
    elif re.fullmatch(r"\d+(\.\d+)?", spec):
        # A major.minor (go.mod's `go 1.22`, mise's `1.22`) takes its newest patch release.
        found = [v for v in stable if v == spec or v.startswith(spec + ".")]
    elif spec in versions:
        return spec
    elif re.search(r"[<>=~!,]", spec):
        found = [v for v in stable if satisfies(v, spec)]
    else:
        raise RuntimeError(f"no {label} release named {spec}")
    if not found:
        raise RuntimeError(f"no {label} release matches {spec}")
    return found[-1]


# ---------------------------------------------------------------- downloads


def fetch(url, destination):
    """Download over HTTPS only, following redirects (proxy.golang.org redirects to its storage)."""
    subprocess.run(
        ["curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
         "--proto-redir", "=https", "--retry", "2", "--connect-timeout", "20", "--max-time", "900",
         "--max-filesize", str(MAX_DOWNLOAD), "--output", str(destination), url],
        check=True, timeout=960, stdin=subprocess.DEVNULL,
    )
    return destination


def fetch_text(url):
    with tempfile.TemporaryDirectory() as directory:
        return fetch(url, Path(directory) / "body").read_text()


def cache_key(tool, version, files):
    digest = hashlib.sha256(b"dolly-toolchain-v1\0")
    digest.update(json.dumps([tool, version, arch(), sorted(files)]).encode())
    return digest.hexdigest()


def broker(method, key, path):
    """GET or PUT one archive through the setup-only dependency cache. Returns the HTTP status."""
    token = os.environ.get("DOLLY_DEPENDENCY_CACHE_TOKEN")
    if not token:
        return 0
    command = [
        "curl", "--silent", "--show-error", "--noproxy", "*", "--proto", "=http",
        "--connect-timeout", "3", "--max-time", "300", "--max-filesize", str(MAX_DOWNLOAD),
        "--write-out", "%{http_code}", "--output", str(path) if method == "GET" else os.devnull,
        "--header", "X-Dolly-Dependency-Cache: " + token,
    ]
    if method == "PUT":
        command += ["--upload-file", str(path), "--header", "Content-Type: application/zstd"]
    result = subprocess.run(command + [CACHE_ORIGIN + key], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return 0 if result.returncode else int(result.stdout or 0)


class BoundedReader:
    """A stream that fails once more than `limit` bytes have been read from it."""

    def __init__(self, stream, limit):
        self.stream, self.limit, self.size = stream, limit, 0

    def read(self, size=-1):
        data = self.stream.read(min(size, 1024 * 1024) if size and size > 0 else 1024 * 1024)
        self.size += len(data)
        if self.size > self.limit:
            raise ValueError("cached toolchain archive exceeds its expanded limit")
        return data


def restore_artifacts(key, files, directory):
    """Unpack exactly the named regular files from a cached archive, or return False.

    The archive is streamed through a byte limit, so an oversized entry fails here and
    setup falls back to upstream instead of buffering it.
    """
    archive = directory / "cached.tar.zst"
    extracted = []
    try:
        if broker("GET", key, archive) != 200:
            return False
        with subprocess.Popen(
            ["zstd", "-q", "-d", "-c", "--memory=256MB", str(archive)],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        ) as decoder:
            try:
                reader = BoundedReader(decoder.stdout, MAX_EXPANDED)
                with tarfile.open(fileobj=reader, mode="r|") as tar:
                    for member in tar:
                        if member.name not in files or not member.isfile() or member.name in extracted:
                            raise ValueError("unexpected member in cached toolchain archive")
                        tar.extract(member, directory, filter="data")
                        extracted.append(member.name)
                # Drain through the bound so zstd's own checksum is checked.
                while reader.read(1024 * 1024):
                    pass
                if decoder.wait() != 0:
                    raise ValueError("invalid zstd archive")
            finally:
                if decoder.poll() is None:
                    decoder.kill()
        if sorted(extracted) != sorted(files):
            raise ValueError("cached toolchain archive is incomplete")
        return True
    except Exception:
        for name in extracted:
            (directory / name).unlink(missing_ok=True)
        return False
    finally:
        archive.unlink(missing_ok=True)


def publish_artifacts(key, files, directory):
    try:
        archive = directory / "publish.tar.zst"
        with tempfile.TemporaryFile() as tarball:
            with tarfile.open(fileobj=tarball, mode="w:") as tar:
                for name in files:
                    tar.add(directory / name, arcname=name)
            tarball.seek(0)
            subprocess.run(["zstd", "-q", "-1", "-o", str(archive)], stdin=tarball, check=True)
        status = broker("PUT", key, archive)
        archive.unlink(missing_ok=True)
        return status == 201
    except Exception:
        return False


def obtain(tool, version, files, verify, directory):
    """Fetch the named artifacts into directory and verify them. Returns where they came from.

    A cached copy that fails verification is discarded and fetched again from upstream.
    """
    key = cache_key(tool, version, files)
    if restore_artifacts(key, files, directory):
        try:
            verify(directory)
            return "the dependency cache"
        except Exception as error:
            print(f"toolchains: discarding cached {tool} {version}: {error}", flush=True)
            for name in files:
                (directory / name).unlink(missing_ok=True)
    for name, url in files.items():
        fetch(url, directory / name)
    verify(directory)
    publish_artifacts(key, files, directory)
    return "upstream"


def safe_name(name):
    path = Path(name)
    return name and not path.is_absolute() and ".." not in path.parts


# ---------------------------------------------------------------- Go


def go_hash1(archive, prefix):
    """golang.org/x/mod/sumdb/dirhash.Hash1 over a module zip, as sum.golang.org records it."""
    summary = []
    with zipfile.ZipFile(archive) as bundle:
        for name in sorted(bundle.namelist()):
            if "\n" in name or not name.startswith(prefix):
                raise RuntimeError(f"unexpected file {name!r} in toolchain zip")
            digest = hashlib.sha256()
            with bundle.open(name) as handle:
                while chunk := handle.read(1024 * 1024):
                    digest.update(chunk)
            summary.append(f"{digest.hexdigest()}  {name}\n")
    return "h1:" + base64.b64encode(hashlib.sha256("".join(summary).encode()).digest()).decode()


def go_install(version, directory):
    module = f"v0.0.1-go{version}.linux-{arch()}"
    prefix = f"golang.org/toolchain@{module}/"

    def verify(folder):
        record = fetch_text(GO_SUMDB + module)
        expected = re.search(rf"(?m)^golang\.org/toolchain {re.escape(module)} (h1:\S+)$", record)
        if not expected:
            raise RuntimeError(f"sum.golang.org has no record for golang.org/toolchain@{module}")
        actual = go_hash1(folder / "toolchain.zip", prefix)
        if actual != expected[1]:
            raise RuntimeError(f"toolchain zip hash {actual} does not match sum.golang.org's {expected[1]}")

    source = obtain("go", version, {"toolchain.zip": GO_PROXY + module + ".zip"}, verify, directory)
    root = directory / "go"
    with zipfile.ZipFile(directory / "toolchain.zip") as bundle:
        for info in bundle.infolist():
            name = info.filename.removeprefix(prefix)
            if info.is_dir():
                continue
            if not safe_name(name):
                raise RuntimeError(f"unsafe path {info.filename!r} in toolchain zip")
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(info) as source_file, target.open("wb") as handle:
                shutil.copyfileobj(source_file, handle)
            # Module zips keep no modes; `go` marks these executable after its own downloads.
            if name.startswith(("bin/", "pkg/tool/")):
                target.chmod(0o755)
    return root, source


def go_versions():
    suffix = f".linux-{arch()}"
    return [
        line.removeprefix("v0.0.1-go").removesuffix(suffix)
        for line in fetch_text(GO_PROXY + "list").split()
        if line.startswith("v0.0.1-go") and line.endswith(suffix)
    ]


def go_link(root, bin_directory):
    for name in ("go", "gofmt"):
        link(root / "bin" / name, bin_directory / name)
    # `go install` puts tools next to go, on PATH, instead of in ~/go/bin.
    if not os.environ.get("GOBIN"):
        subprocess.run([str(bin_directory / "go"), "env", "-w", f"GOBIN={bin_directory}"], check=True, timeout=60)


# ---------------------------------------------------------------- Terraform


def terraform_install(version, directory):
    machine = arch()
    archive = f"terraform_{version}_linux_{machine}.zip"
    sums = f"terraform_{version}_SHA256SUMS"
    files = {
        archive: TERRAFORM + f"{version}/{archive}",
        sums: TERRAFORM + f"{version}/{sums}",
        sums + ".sig": TERRAFORM + f"{version}/{sums}.sig",
    }

    def verify(folder):
        checked = subprocess.run(
            ["sqv", "--keyring", str(HASHICORP_KEY), str(folder / (sums + ".sig")), str(folder / sums)],
            capture_output=True, text=True, timeout=60,
        )
        if checked.returncode:
            raise RuntimeError("SHA256SUMS signature is not HashiCorp's: " + checked.stderr.strip()[-300:])
        listed = dict(
            reversed(line.split(None, 1)) for line in (folder / sums).read_text().splitlines() if line.strip()
        )
        actual = hashlib.sha256((folder / archive).read_bytes()).hexdigest()
        if listed.get(archive) != actual:
            raise RuntimeError(f"{archive} does not match its signed SHA256SUMS")

    source = obtain("terraform", version, files, verify, directory)
    root = directory / "terraform"
    root.mkdir()
    with zipfile.ZipFile(directory / archive) as bundle:
        with bundle.open("terraform") as source_file, (root / "terraform").open("wb") as handle:
            shutil.copyfileobj(source_file, handle)
    (root / "terraform").chmod(0o755)
    return root, source


def terraform_versions():
    return list(json.loads(fetch_text(TERRAFORM + "index.json")).get("versions", {}))


def terraform_link(root, bin_directory):
    # Terraform's update check (checkpoint-api.hashicorp.com) is unreachable; skip it.
    script = f'#!/bin/sh\nexport CHECKPOINT_DISABLE="${{CHECKPOINT_DISABLE-1}}"\nexec {root / "terraform"} "$@"\n'
    write_executable(bin_directory / "terraform", script)


# ---------------------------------------------------------------- install


def link(binary, target):
    """Point target at binary atomically: other processes may be starting it."""
    temporary = target.with_name("." + target.name + "-dolly")
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(binary)
    os.replace(temporary, target)


def write_executable(target, content):
    descriptor, temporary = tempfile.mkstemp(dir=target.parent, prefix="." + target.name + "-")
    try:
        with os.fdopen(descriptor, "w") as handle:
            handle.write(content)
        os.chmod(temporary, 0o755)
        os.replace(temporary, target)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


TOOLCHAINS = {
    "go": {
        "versions": go_versions,
        "install": go_install,
        "link": go_link,
        "binary": "bin/go",
        "check": lambda root: subprocess.check_output([str(root / "bin/go"), "env", "GOVERSION"], text=True, timeout=60).strip().removeprefix("go"),
    },
    "terraform": {
        "versions": terraform_versions,
        "install": terraform_install,
        "link": terraform_link,
        "binary": "terraform",
        "check": lambda root: json.loads(
            subprocess.check_output([str(root / "terraform"), "version", "-json"], text=True, timeout=60,
                                    env={**os.environ, "CHECKPOINT_DISABLE": "1"})
        )["terraform_version"],
    },
}


def exact(spec):
    """The version itself when spec names one release, so no version list is fetched."""
    spec = spec.removeprefix("v")
    return spec if re.fullmatch(r"\d+\.\d+\.\d+", spec) or re.fullmatch(r"\d+\.\d+rc\d+", spec) else None


def install(request, root_store=None, bin_directory=None):
    """Install one declared toolchain and put it on PATH. Returns a status line."""
    tool = TOOLCHAINS[request.tool]
    label = LABELS[request.tool]
    version = exact(request.spec) or choose(request.spec, tool["versions"](), label)
    target = Path(root_store or store()) / request.tool / version
    bin_directory = Path(bin_directory or shims())
    if (target / tool["binary"]).is_file():
        tool["link"](target, bin_directory)
        return f"toolchains: {label} {version} for {request.source} ({request.spec}) is already installed"
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=f".{version}-") as scratch:
        root, source = tool["install"](version, Path(scratch))
        reported = tool["check"](root)
        if reported != version:
            raise RuntimeError(f"the {label} {version} download reports version {reported}")
        os.replace(root, target)
    tool["link"](target, bin_directory)
    return f"toolchains: installed {label} {version} for {request.source} ({request.spec}) from {source}"


def prepare(root=Path("."), report=print, failed=None):
    """Install every toolchain the repository declares. Returns the tools now installed."""
    requests, unsupported = declared(root)
    if unsupported:
        report(f"toolchains: not installing {', '.join(unsupported)} (Dolly does not install these yet; see docs/toolchains.md)")
    ready = []
    for request in requests:
        try:
            report(install(request))
            ready.append(request.tool)
        except Exception as error:
            message = f"toolchains: could not install {LABELS[request.tool]} for {request.source} ({request.spec}): {error}"
            (failed or report)(message)
    return ready


def download_dependencies(root=Path(".")):
    """Prefetch the root module's Go modules into the module cache.

    `go mod download` may rewrite go.mod or create go.sum, so it runs on a copy of
    those two files in a scratch directory and only the shared module cache keeps
    the result: the checkout is never touched. Workspaces, vendored modules and
    local `replace` directories need the real tree, so they are left to the first
    build. Returns the failure to report, or None.
    """
    module = root / "go.mod"
    if not module.is_file() or not shutil.which("go"):
        return None
    if (root / "vendor/modules.txt").is_file() or (root / "go.work").is_file():
        return None
    if re.search(r"=>\s*(?:\.{1,2}/|/)", module.read_text()):
        return None
    with tempfile.TemporaryDirectory(prefix="dolly-go-modules-") as scratch:
        for name in ("go.mod", "go.sum"):
            if (root / name).is_file():
                shutil.copyfile(root / name, Path(scratch) / name)
        code = subprocess.run(
            ["go", "mod", "download"], cwd=scratch, stdin=subprocess.DEVNULL,
            env={**os.environ, "GOFLAGS": "-mod=mod", "GOWORK": "off"},
        ).returncode
    return f"go mod download exited {code}" if code else None
