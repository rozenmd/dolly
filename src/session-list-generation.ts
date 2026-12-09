import * as Schema from "effect/Schema";

// Fixed labels at the publication sites; never accept an ID, header or user-supplied cause.
const Cause = Schema.Literals([
  "initial",
  "legacy",
  "restart",
  "projection_race",
  "read_migration",
  "read_drift",
  "fill",
  "drain",
  "sweep_heal",
  "sweep_migration",
  "writer:activity",
  "writer:running",
  "writer:status",
  "writer:metadata",
  "writer:workspace",
  "writer:archive",
  "writer:pin",
  "writer:seen",
  "writer:kept",
  "writer:create",
  "writer:child",
  "writer:automation",
  "writer:chief",
  "writer:credentials",
  "writer:github",
  "writer:slack",
  "writer:ci_wait",
  "writer:schedule",
  "writer:pull_open",
  "writer:pull_refresh",
  "writer:pull_webhook",
  "writer:remote_facts",
]);

export type ListBumpCause = typeof Cause.Type;

const Version = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);

const Generation = Schema.Struct({ version: Version, cause: Cause, at: Schema.Finite });

export type ListGeneration = typeof Generation.Type;

const VERSION = "sessions-version";
const BUMP = "sessions-version-bump";

/** Keep the scalar readable by older Workers. A single atomic put pairs it with the latest
 * cause and wall clock; no event history, per-request writes, or writes on restore. */
export function saveGeneration(storage: DurableObjectStorage, generation: ListGeneration) {
  return storage.put({ [VERSION]: generation.version, [BUMP]: generation });
}

export async function restoreGeneration(storage: DurableObjectStorage): Promise<ListGeneration> {
  const values = await storage.get<unknown>([VERSION, BUMP]);
  const version = values.get(VERSION);

  if (Schema.is(Version)(version)) {
    const bump = values.get(BUMP);

    if (Schema.is(Generation)(bump) && bump.version === version) return bump;

    // An older writer only persisted the scalar; don't invent its cause. Its logical clock
    // approximates publication time when many updates land in the same millisecond.
    return { version, at: version, cause: "legacy" };
  }

  const at = Date.now();
  const generation = { version: Math.max(at, 1), at, cause: "initial" } as const;
  await saveGeneration(storage, generation);

  return generation;
}
