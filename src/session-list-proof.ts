import { createHash } from "node:crypto";
import type { SessionScope } from "./session-contracts";
import type { SessionListCounts } from "./session-list";

type ListProof = { version: number; digest: string };

/** A bounded witness of a served representation, not a second row store. A cold object must
 * still do a full build before using it. The boundary NUL cannot appear in JSON text. */
export function listProof(
  storage: DurableObjectStorage,
  scope: SessionScope,
  body: string,
  counts: SessionListCounts,
) {
  const key = `session-list-proof:${scope}`;
  const stored = storage.kv.get<ListProof>(key);

  const digest = createHash("sha256")
    .update(body)
    .update("\0")
    .update(
      JSON.stringify([counts.active, counts.archived, counts.reviews, counts.all, counts.pinned]),
    )
    .digest("hex");

  return {
    hasVersion: (version: number) => stored?.version === version,
    matches: (version: number) => stored?.version === version && stored.digest === digest,
    remember(version: number) {
      if (stored?.version !== version || stored.digest !== digest)
        storage.kv.put(key, { version, digest });
    },
  };
}
