import { env } from "cloudflare:workers";
import { listDurableObjectIds, reset, runInDurableObject } from "cloudflare:test";
import { resetAuthKeyCache } from "../src/auth-cookie";

export async function resetStorage() {
  const namespaces: DurableObjectNamespace[] = [
    env.AGENT,
    env.AUTH,
    env.PROJECTS,
    env.SEARCH,
    env.SANDBOX,
    env.CLAUDE_CODE,
    env.GITHUB_INBOX,
  ];

  resetAuthKeyCache();

  for (const namespace of namespaces)
    for (const id of await listDurableObjectIds(namespace))
      await runInDurableObject(namespace.get(id), () => {});

  await reset();

  for (const bucket of [env.SCREENSHOTS, env.PR_SCREENSHOTS, env.DEPENDENCY_CACHE])
    for (;;) {
      const listed = await bucket.list();

      if (!listed.objects.length) break;

      await bucket.delete(listed.objects.map((object) => object.key));

      if (!listed.truncated) break;
    }
}
