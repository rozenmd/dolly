import { env } from "cloudflare:workers";
import { listDurableObjectIds, reset, runInDurableObject } from "cloudflare:test";
import { resetAuthKeyCache } from "../src/auth-cookie";

/**
 * Clear the storage Worker tests write between tests: use this instead of `reset()`.
 *
 * `reset()` from cloudflare:test deletes the storage of live objects only. An object stopped since
 * it last ran, as `abortAllDurableObjects()` in an `afterEach` stops them all, keeps its key-value
 * storage and its SQLite tables, so Pi's documents (automations, review receipts, GitHub threads)
 * and any key the next test doesn't overwrite leak into it. Waking each object first lets `reset()`
 * reach it.
 *
 * The `auth` object holds the signing keys and sign-in records, and this isolate caches its key
 * list; both must start cold, or a cookie from a previous test would still verify.
 *
 * R2 is not part of a Durable Object, so `reset()` never touches it: a test that stores one
 * screenshot and lists the bucket would also count a previous test's objects. Empty the buckets the
 * tests read back too.
 */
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
