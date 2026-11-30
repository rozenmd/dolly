import { env, exports as entrypoints } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import type { WorkspaceOutbound } from "../../src/git-transport";
import { workspaceConfig, type WorkspaceConfig } from "../../src/workspace";

/** Seeds /workspace/repo with `script`, then runs the real background setup through prepare(). */
async function setUp(name: string, script: string) {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const config = workspaceConfig({ repository: `fixture/${name}-${crypto.randomUUID()}` }, name);

  const seeded = await sandbox.run(`set -eu
mkdir -p /workspace/repo
cd /workspace/repo
git init -q
${script}
touch /workspace/ready`);

  expect(seeded.exitCode, seeded.stderr).toBe(0);
  await runInDurableObject(sandbox, async (_, state) => {
    await state.storage.put("workspace", config);
    await state.storage.put("workspace:setup", { state: "installing", updatedAt: Date.now() });
  });
  await evictDurableObject(sandbox);
  await sandbox.prepare(config);

  return { sandbox, status: await sandbox.waitForDependencies() };
}

/** Routes the container's traffic through `workspace`'s outbound, with the setup-only cache token. */
async function withCache(sandbox: DurableObjectStub, workspace: WorkspaceConfig, token: string) {
  await runInDurableObject(sandbox, async (_, state) => {
    if (!state.container) throw new Error("Missing container");

    // SAFETY: src/index.ts exports WorkspaceOutbound; mint its I/O capability in this DO context.
    const loopback = entrypoints as Cloudflare.Exports & {
      WorkspaceOutbound: LoopbackForExport<typeof WorkspaceOutbound>;
    };

    const outbound = loopback.WorkspaceOutbound({
      props: { ...workspace, dependencyCacheToken: token },
    });

    await state.container.interceptAllOutboundHttp(outbound);
    await state.container.interceptOutboundHttps("*", outbound);
  });
}

it("installs the Go a go.mod pins, verified against sum.golang.org, and builds and tests with it", async () => {
  const { sandbox, status } = await setUp(
    "toolchain-go",
    `printf '%s\\n' 'module example.com/fixture' '' 'go 1.23.4' > go.mod
printf '%s\\n' 'package fixture' '' 'func Answer() int { return 42 }' > answer.go
printf '%s\\n' 'package fixture' '' 'import "testing"' '' 'func TestAnswer(t *testing.T) {' '	if Answer() != 42 {' '		t.Fatal("wrong answer")' '	}' '}' > answer_test.go`,
  );

  try {
    expect(status, JSON.stringify(status)).toMatchObject({ state: "ready" });

    const checked = await sandbox.run(`set -eu
cd /workspace/repo
go version
go build ./...
go test ./...
go env GOBIN
cat /workspace/setup.log`);

    expect(checked.exitCode, checked.stdout + checked.stderr).toBe(0);
    expect(checked.stdout).toMatch(/^go version go1\.23\.4 linux\/amd64\n/);
    expect(checked.stdout).toContain("ok  \texample.com/fixture");
    expect(checked.stdout).toContain("/usr/local/bin\n");
    expect(checked.stdout).toContain(
      "toolchains: installed Go 1.23.4 for go.mod go (1.23.4) from upstream",
    );
    // Setup leaves the checkout as it found it.
    expect(
      await sandbox.run("git -C /workspace/repo status --porcelain --untracked-files=no"),
    ).toMatchObject({ exitCode: 0, stdout: "" });
  } finally {
    await sandbox.restart();
  }
});

it("installs the Terraform .terraform-version pins, with HashiCorp's signed checksums", async () => {
  const { sandbox, status } = await setUp(
    "toolchain-terraform",
    `printf '1.9.8\\n' > .terraform-version
printf '%s\\n' 'python 3.12' > .tool-versions
printf '%s\\n' 'terraform {' '  required_version = ">= 1.5"' '  required_providers {' '    null = {' '      source  = "hashicorp/null"' '      version = "3.2.3"' '    }' '  }' '}' > main.tf`,
  );

  try {
    expect(status, JSON.stringify(status)).toMatchObject({ state: "ready" });

    const checked = await sandbox.run(`set -eu
cd /workspace/repo
terraform version
# Providers come from registry.terraform.io and releases.hashicorp.com after setup, too.
terraform init -backend=false -input=false -no-color >/dev/null
terraform validate -no-color
cat /workspace/setup.log`);

    expect(checked.exitCode, checked.stdout + checked.stderr).toBe(0);
    expect(checked.stdout).toMatch(/^Terraform v1\.9\.8\n/);
    expect(checked.stdout).toContain("Success! The configuration is valid.");
    expect(checked.stdout).toContain(
      "toolchains: installed Terraform 1.9.8 for .terraform-version (1.9.8) from upstream",
    );
    // An undeclared tool is reported, not silently ignored.
    expect(checked.stdout).toContain("toolchains: not installing python");
  } finally {
    await sandbox.restart();
  }
});

it("installs nothing for a repository that declares no toolchain", async () => {
  const { sandbox, status } = await setUp(
    "toolchain-none",
    "printf '# Plain repository\\n' > README.md",
  );

  try {
    expect(status, JSON.stringify(status)).toMatchObject({ state: "ready" });

    const checked = await sandbox.run(`set -u
command -v go terraform gofmt
test ! -e "$HOME/.cache/dolly-toolchains" && echo no-store
cat /workspace/setup.log`);

    expect(checked.stdout).not.toContain("/go");
    expect(checked.stdout).not.toContain("terraform");
    expect(checked.stdout).toContain("no-store");
    expect(checked.stdout).not.toContain("toolchains:");
  } finally {
    await sandbox.restart();
  }
});

it("reuses installed and cached toolchains, and re-verifies what the cache returns", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const token = crypto.randomUUID();
  const setup = `DOLLY_DEPENDENCY_CACHE_TOKEN=${token} python3 /usr/local/lib/dolly-setup.py`;

  const reused = workspaceConfig(
    { repository: `fixture/cache-go-${crypto.randomUUID()}` },
    "cache",
  );

  const bloated = workspaceConfig(
    { repository: `fixture/bloat-go-${crypto.randomUUID()}` },
    "cache",
  );

  const poisoned = workspaceConfig(
    { repository: `fixture/poison-go-${crypto.randomUUID()}` },
    "cache",
  );

  try {
    expect(
      await sandbox.run(`set -eu
mkdir -p /workspace/repo /workspace/scripts
cd /workspace/repo
git init -q
# A requirement with no go.sum: \`go mod download\` in the checkout would create one.
printf '%s\\n' 'module example.com/fixture' '' 'go 1.22.0' '' 'toolchain go1.22.12' '' 'require golang.org/x/text v0.21.0' > go.mod
cp go.mod /workspace/scripts/go.mod.orig
printf '%s\\n' 'package main' '' 'func main() { println("hello") }' > main.go`),
    ).toMatchObject({ exitCode: 0 });
    await withCache(sandbox, reused, token);

    const first = await sandbox.run(`set -eu
cd /workspace/repo
${setup}
# The modules were prefetched into the module cache, and the checkout is as it was.
test -d "$(go env GOMODCACHE)/golang.org/x/text@v0.21.0"
cmp go.mod /workspace/scripts/go.mod.orig
test ! -e go.sum`);

    expect(first.exitCode, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(
      "toolchains: installed Go 1.22.12 for go.mod toolchain (1.22.12) from upstream",
    );

    // The same container keeps one install per version.
    const again = await sandbox.run(`cd /workspace/repo && ${setup}`);

    expect(again.exitCode, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain(
      "toolchains: Go 1.22.12 for go.mod toolchain (1.22.12) is already installed",
    );

    // A fresh container (no local install) gets the verified artifact from the dependency cache.
    const restored = await sandbox.run(`set -eu
cd /workspace/repo
rm -rf "$HOME/.cache/dolly-toolchains" /usr/local/bin/go /usr/local/bin/gofmt
${setup}
go version`);

    expect(restored.exitCode, restored.stdout + restored.stderr).toBe(0);
    expect(restored.stdout).toContain(
      "toolchains: installed Go 1.22.12 for go.mod toolchain (1.22.12) from the dependency cache",
    );
    expect(restored.stdout).toContain("go version go1.22.12 linux/amd64");

    // A cached artifact that does not match sum.golang.org is discarded, never installed.
    await withCache(sandbox, poisoned, token);

    const replaced = await sandbox.run(`set -eu
cd /workspace/repo
rm -rf "$HOME/.cache/dolly-toolchains" /usr/local/bin/go /usr/local/bin/gofmt
cd /workspace/scripts
printf 'not the toolchain' > toolchain.zip
tar -cf - toolchain.zip | zstd -q -o poisoned.tar.zst
key=$(cd /usr/local/lib && python3 -c 'import toolchains; print(toolchains.cache_key("go", "1.22.12", ["toolchain.zip"]))')
curl -s -o /dev/null -w '%{http_code}\\n' -H "X-Dolly-Dependency-Cache: ${token}" -H 'Content-Type: application/zstd' --upload-file poisoned.tar.zst "http://dependencies.workspace/v1/$key"
cd /workspace/repo
${setup}
go version`);

    expect(replaced.exitCode, replaced.stdout + replaced.stderr).toBe(0);
    expect(replaced.stdout).toMatch(/^201\n/);
    expect(replaced.stdout).toContain("toolchains: discarding cached go 1.22.12:");
    expect(replaced.stdout).toContain(
      "toolchains: installed Go 1.22.12 for go.mod toolchain (1.22.12) from upstream",
    );
    expect(replaced.stdout).toContain("go version go1.22.12 linux/amd64");
    // A cache entry that expands past the limit is refused while streaming, not buffered.
    await withCache(sandbox, bloated, token);

    const bounded = await sandbox.run(`set -eu
rm -rf "$HOME/.cache/dolly-toolchains" /usr/local/bin/go /usr/local/bin/gofmt
cd /workspace/scripts
python3 -I -c '
import sys, tarfile
class Zeros:
    def read(self, size):
        return bytes(size)
info = tarfile.TarInfo("toolchain.zip")
info.size = 1100 * 1024 * 1024
with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as tar:
    tar.addfile(info, Zeros())
' | zstd -q -o bloated.tar.zst
key=$(cd /usr/local/lib && python3 -c 'import toolchains; print(toolchains.cache_key("go", "1.22.12", ["toolchain.zip"]))')
curl -s -o /dev/null -w '%{http_code}\\n' -H "X-Dolly-Dependency-Cache: ${token}" -H 'Content-Type: application/zstd' --upload-file bloated.tar.zst "http://dependencies.workspace/v1/$key"
rm bloated.tar.zst
cd /workspace/repo
${setup}
go version`);

    expect(bounded.exitCode, bounded.stdout + bounded.stderr).toBe(0);
    expect(bounded.stdout).toMatch(/^201\n/);
    expect(bounded.stdout).toContain(
      "toolchains: installed Go 1.22.12 for go.mod toolchain (1.22.12) from upstream",
    );
    expect(bounded.stdout).toContain("go version go1.22.12 linux/amd64");
  } finally {
    await sandbox.restart();
  }
});
