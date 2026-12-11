import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The issue tracker's switch: whether the Worker answers `/api/projects…` at all.
 *
 * It is stored in `owner` with the other settings (`settings:projects`, beside
 * `settings:session-objects`) and is OFF until the owner turns it on, so shipping this step changes
 * nothing anyone can see. It is only a switch over the routes: the tracker's data lives in the
 * `Projects` objects (src/projects.ts), never here, and turning this off hides the routes without
 * touching a byte of what those objects hold.
 */
export const PROJECTS_SETTING_KEY = "settings:projects";

export type ProjectsSetting = { readonly enabled: boolean };

/** What `setProjects` writes: the shape the other stored settings use (`{ enabled }`). */
const StoredProjectsSetting = Schema.Struct({ enabled: Schema.Boolean });

/**
 * Read `settings:projects`. A missing value, or one this build cannot read (a shape an older or
 * newer build wrote, a value of the wrong type), is OFF: a switch this important is on only when it
 * says so. The value is only read, never rewritten.
 */
export async function storedProjectsSetting(
  storage: Pick<DurableObjectStorage, "get">,
): Promise<ProjectsSetting> {
  const stored = await storage.get<unknown>(PROJECTS_SETTING_KEY);

  if (stored === undefined) return { enabled: false };

  const decoded = Schema.decodeUnknownOption(StoredProjectsSetting)(stored);

  return { enabled: Option.isSome(decoded) && decoded.value.enabled === true };
}
