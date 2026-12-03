import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import { workspaceConfig } from "../../src/workspace";
import { pnpmFallbackFixture } from "./package-manager-fixture";

it("installs with the real pinned release when pnpm bootstrap fails twice", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const config = workspaceConfig({ repository: "fixture/pnpm-fallback" }, "pnpm-fallback");

  try {
    const fixture = await sandbox.run(
      "mkdir -p /workspace/repo && cd /workspace/repo && git init && touch /workspace/ready",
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

    const fallback = await sandbox.run(pnpmFallbackFixture, {}, { timeout: 300 });
    expect(fallback.exitCode, fallback.stdout + fallback.stderr).toBe(0);
    expect(fallback.stderr).toContain("pnpm bootstrap retry exited 23: EAI_AGAIN");
    expect(fallback.stderr).toContain("installing pnpm@12.20.0 from its tarball");
  } finally {
    await sandbox.restart();
  }
});
