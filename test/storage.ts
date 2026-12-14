import { env } from "cloudflare:workers";
import { reset, runInDurableObject } from "cloudflare:test";
import { resetAuthKeyCache } from "../src/auth-cookie";
import { touchedObjects } from "./storage-objects";

export async function resetStorage() {
  resetAuthKeyCache();

  for (const { name, id } of touchedObjects.values())
    await runInDurableObject(env[name].get(id), () => {});

  await reset();
  touchedObjects.clear();

  for (const bucket of [
    env.SCREENSHOTS,
    env.PR_SCREENSHOTS,
    env.DEPENDENCY_CACHE,
    env.INSTRUCTIONS,
  ])
    for (;;) {
      const listed = await bucket.list();

      if (!listed.objects.length) break;

      await bucket.delete(listed.objects.map((object) => object.key));

      if (!listed.truncated) break;
    }
}
