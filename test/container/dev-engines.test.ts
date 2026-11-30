import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import { workspaceConfig } from "../../src/workspace";

it("installs with the pnpm a repository pins only through devEngines.packageManager", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const config = workspaceConfig({ repository: "fixture/dev-engines" }, "dev-engines");
  // Not latest, so the shim must report the pinned release rather than whatever npx resolves.
  const pinned = "12.21.0";

  const manifest = JSON.stringify({
    name: "dev-engines-fixture",
    private: true,
    devEngines: { packageManager: { name: "pnpm", version: pinned, onFail: "error" } },
    dependencies: { "is-number": "7.0.0" },
  });

  try {
    const fixture = await sandbox.run(
      `set -eu
mkdir -p /workspace/repo
cd /workspace/repo
git init
printf '%s' '${manifest}' > package.json
printf '%s\\n' node_modules/ > .gitignore
# npm vetoes every command run under this manifest, npx included: the failure setup must avoid.
if npx --yes --package=pnpm@${pinned} -- pnpm --version > /workspace/npx.log 2>&1; then exit 41; fi
grep -q EBADDEVENGINES /workspace/npx.log
# Write the lockfile from outside the checkout, where npm reads no devEngines.
(cd / && npx --yes --package=pnpm@${pinned} -- sh -c 'cd /workspace/repo && pnpm install --lockfile-only')
test -f pnpm-lock.yaml
test ! -e node_modules
touch /workspace/ready`,
      {},
      // A cold pnpm fetch and resolution.
      { timeout: 300 },
    );

    expect(fixture.exitCode, fixture.stdout + fixture.stderr).toBe(0);

    await runInDurableObject(sandbox, async (_, state) => {
      await state.storage.put("workspace", config);
      await state.storage.put("workspace:setup", { state: "installing", updatedAt: Date.now() });
    });
    await evictDurableObject(sandbox);
    await sandbox.prepare(config);

    const status = await sandbox.waitForDependencies();
    expect(status, JSON.stringify(status)).toMatchObject({ state: "ready" });

    // Later shells, in the checkout and below it, get the pinned release from the PATH shim.
    expect(
      await sandbox.run(
        `set -eu
cd /workspace/repo
command -v pnpm
pnpm -v
mkdir -p nested && cd nested && pnpm -v
node -e 'process.exit(require("is-number")(4) ? 0 : 1)'`,
        {},
        { timeout: 120 },
      ),
    ).toMatchObject({
      exitCode: 0,
      stdout: `/usr/local/bin/pnpm\n${pinned}\n${pinned}\n`,
    });
  } finally {
    await sandbox.restart();
  }
});
