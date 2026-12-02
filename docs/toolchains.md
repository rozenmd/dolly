# Toolchains in sandboxes

Every Dolly session that works on a repository gets its own Linux sandbox. The image is a
small Debian (trixie) base with Node.js, npm, Bun, Python 3, git, curl, ripgrep, jq, file and zstd.
Everything else a repository needs is installed during **workspace setup**, from what the
repository itself declares, so the image stays small and a repository gets the versions it
pins rather than whatever the image happens to ship.

Setup runs in the background when a session checks out a repository. Agents wait for it
with `workspace wait_for_dependencies`. Its log is `/workspace/setup.log` inside the
sandbox. Each toolchain gets one `toolchains:` line (`node_runtime:` for Node), and failures
are reported in the setup state.

## What is detected

| Toolchain            | Declared by (first match wins)                                                                                                                           | Installed from                                                                                                             | Verified by                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Node.js              | `.node-version`, `.nvmrc`, `package.json` `devEngines.runtime` or `engines.node`                                                                         | the npm registry (`node-linux-x64` / `node-linux-arm64`, the official binaries)                                            | npm's registry integrity hash                                                                                            |
| pnpm, Yarn, npm, Bun | `package.json` `packageManager` or `devEngines.packageManager`, else the lockfile                                                                        | the npm registry                                                                                                           | npm's registry integrity hash                                                                                            |
| Go                   | `mise.toml` / `.mise.toml` `[tools] go`, `.tool-versions` `golang` or `go`, `.go-version`, `go.mod` `toolchain` line, `go.mod` `go` line                 | `proxy.golang.org`: the official `golang.org/toolchain` modules, the same files `go` downloads when it switches toolchains | the zip's `h1:` hash must match its record in the Go checksum database, `sum.golang.org`                                 |
| Terraform            | `mise.toml` / `.mise.toml` `[tools] terraform`, `.tool-versions` `terraform`, `.terraform-version`, `required_version` in the root module's `*.tf` files | `releases.hashicorp.com`                                                                                                   | `SHA256SUMS` must carry a valid signature from HashiCorp's release key (bundled in the image), and the zip must match it |

Version forms:

- An exact version (`1.23.4`, `1.9.8`) installs exactly that release.
- A major.minor (`go 1.22` in `go.mod`, `go = "1.22"` in `mise.toml`) installs the newest patch release of it.
- `latest` installs the newest stable release.
- Terraform also accepts HashiCorp's constraint syntax (`>= 1.5, < 1.10`, `~> 1.9.0`) from `required_version`, and tfenv's `latest:<regex>` and `min-required` in `.terraform-version`.

After installing, setup also fetches the toolchain's own dependencies when that is cheap,
standard and leaves the checkout untouched:

- **Go:** `go mod download` for the root module, run on a scratch copy of `go.mod` and
  `go.sum` so only the shared module cache changes and the checkout is never rewritten.
  Skipped for vendored modules, `go.work` workspaces and local `replace` directories, which
  `go` fetches on the first build instead. `go env -w GOBIN=/usr/local/bin` makes
  `go install`ed tools land on `PATH`.
- **Terraform:** nothing. `terraform init` writes `.terraform/` and can create a lock file,
  so it is left to the agent or the repository's setup hook.

A repository that declares nothing gets nothing new. Tools named in `.tool-versions` or
`mise.toml` that Dolly does not install yet (Python, Rust, Java and so on) are listed in the
setup log as `toolchains: not installing …`, so an agent knows to use the setup hook instead.

## Where installs live and how they are cached

HashiCorp's key is `container/keys/hashicorp.asc` (primary fingerprint
`C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F`). It merges the certificate HashiCorp
publishes today, at `https://www.hashicorp.com/.well-known/pgp-key.txt`, with the 2021
self-signatures that `hashicorp/hc-install` shipped before the key's expiry was extended in 2026. A release signature is checked against the binding that was valid when it was made,
so releases from 2021 to 2026 need the older self-signatures. Every self-signature is made
by the primary key and checked by `sqv`, so merging them adds no trust. When HashiCorp
extends the key again, append the new certificate's signatures the same way.

Each install goes to `~/.cache/dolly-toolchains/<tool>/<version>` and is linked into
`/usr/local/bin`, so a second setup in the same sandbox reuses it.

Each verified download (the Go toolchain zip; the Terraform zip with its `SHA256SUMS` and
signature) is also stored in the repository's dependency cache (the `DEPENDENCY_CACHE` R2
bucket, the same one `node_modules` uses), keyed by toolchain, version and architecture.
Only setup can reach the cache. A later session of the same repository restores the artifact
from there instead of downloading it, and **verifies it again exactly as if it had just been
downloaded**. A cached artifact that fails verification is discarded and fetched again from
upstream, so the cache is never trusted more than the upstream source.

## Network access

Sandboxes have no general internet access. Every request leaves through Dolly's Worker,
which allows a fixed set of hosts plus the hosts the owner enables in **Settings**. It strips
`Authorization`, `Cookie` and `Proxy-Authorization` headers and allows only HTTPS on the
default port. These hosts are reachable from every repository sandbox, during setup and
afterwards, so an agent can add a Go module or initialise Terraform providers mid-session:

| Hosts                                                            | Methods   | Why                                                                                         |
| ---------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------- |
| `registry.npmjs.org`, `registry.yarnpkg.com`, `repo.yarnpkg.com` | all       | npm and Yarn packages, and the Node and package-manager releases published there            |
| `raw.githubusercontent.com`                                      | all       | pinned files from public repositories                                                       |
| `cdn.playwright.dev`, `playwright.download.prss.microsoft.com`   | all       | Playwright browser downloads                                                                |
| `proxy.golang.org`, `sum.golang.org`                             | GET, HEAD | Go toolchains and modules, and the Go checksum database                                     |
| `storage.googleapis.com`, only under `/proxy-golang-org-prod/`   | GET, HEAD | where `proxy.golang.org` redirects module downloads; the rest of Cloud Storage stays closed |
| `releases.hashicorp.com`, `registry.terraform.io`                | GET, HEAD | Terraform releases, the public provider registry and HashiCorp's provider downloads         |
| `pypi.org`, `files.pythonhosted.org`                             | GET, HEAD | Python packages, for tools a setup hook installs (`pip`, `uv`)                              |

The toolchain and registry hosts are read-only: an upload to them is refused unless the
owner adds the host in Settings, which allows every method as it does for any configured
host. They are open to every repository rather than only to repositories that declare the
toolchain, because egress is decided in the Worker for the whole sandbox, and an agent may
need them for a toolchain it installs itself. They are public package sources of the same
kind as the npm registry, which has always been open.

Not covered by default, so add them in Settings if a repository needs them:

- Go modules that are not on the public proxy (private modules, `GOPRIVATE`), which `go`
  fetches straight from their version-control host.
- Terraform providers hosted outside HashiCorp, usually as GitHub release assets
  (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`).
- `checkpoint-api.hashicorp.com`, Terraform's update check. The `terraform` wrapper sets
  `CHECKPOINT_DISABLE=1` so it is not attempted.
- Anything else a setup hook downloads.

## Adding tools Dolly does not detect

A repository can run its own setup without any change to Dolly: an executable
`.agents/setup` script at the repository root. Setup runs it after the declared toolchains
are installed and before Node dependencies are installed, from the repository root, as the
sandbox's unprivileged user. Setup reports a failing hook as a warning, and declared
dependencies are installed regardless.

What a hook can and cannot do:

- It can write to `/usr/local/bin`, so binaries it installs are on `PATH` for the whole
  session.
- It has no `sudo` and cannot `apt-get install`. Download static binaries or language
  packages instead.
- It reaches only the hosts above plus those enabled in Settings, so use official
  distribution hosts and add them in Settings.
- A repository with a hook does not use the dependency cache for `node_modules`, because
  the hook may change what gets installed. Toolchain artifacts are still cached, because
  they are verified again on restore.

For example, a hook that installs `uv` from PyPI and the repository's Python dependencies:

```sh
#!/bin/sh
set -eu
python3 - <<'PY'
import io, json, platform, urllib.request, zipfile
arch = {"x86_64": "x86_64", "aarch64": "aarch64"}[platform.machine()]
release = json.load(urllib.request.urlopen("https://pypi.org/pypi/uv/json"))
wheel = next(f for f in release["urls"] if "manylinux" in f["filename"] and arch in f["filename"])
with zipfile.ZipFile(io.BytesIO(urllib.request.urlopen(wheel["url"]).read())) as z:
    name = next(n for n in z.namelist() if n.endswith("/scripts/uv"))
    open("/usr/local/bin/uv", "wb").write(z.read(name))
PY
chmod +x /usr/local/bin/uv
uv sync
```

Devcontainer `features` are not supported: they assume root and `apt`, which the sandbox
does not have.

## Adding a toolchain to Dolly

Toolchain installers live in `container/toolchains.py`. Each one is a small entry with a
version list, an installer that downloads the official artifact and verifies it (a checksum
from an independent source, or a signature from a key bundled in `container/keys/`), and the
links it puts on `PATH`. Add the official hosts it needs to `readOnlyNetworkHosts` in
`src/git-transport.ts`, add a container test with a fixture repository in
`test/container/toolchains.test.ts`, and add it to the tables above.

Dolly deliberately does not use a general-purpose version manager (mise, asdf). Those
download from many third-party hosts, mostly GitHub releases, which would mean opening
`github.com` to every sandbox. Their checksum coverage varies by plugin. Each installer
here uses one toolchain's own release channel and its own verification, through hosts that
can stay read-only. Dolly reads `mise.toml` and `.tool-versions` as declarations, so
repositories that use those tools need no extra files.
