import * as Schema from "effect/Schema";

/**
 * The owner's interface preferences, saved in the owner Durable Object so they follow the owner
 * from browser to browser rather than living in one browser's localStorage.
 */

/** Where the preferences are recorded. */
export const PREFERENCES_KEY = "settings:preferences";

/**
 * What sending does while a run works: "steer" folds the message into the running turn at its
 * next step boundary, "queue" holds it until the run finishes. The other is on ⌘/Ctrl+Enter.
 */
export const BusySend = Schema.Literals(["steer", "queue"]);

export const Preferences = Schema.Struct({
  /** Whether the sidebar's section of workspaces the chief of staff started is expanded. */
  chiefWorkspacesOpen: Schema.Boolean,
  /** What Enter does with a new message while the agent is working. */
  busySend: BusySend,
});

export type Preferences = typeof Preferences.Type;

export const DEFAULT_PREFERENCES: Preferences = { chiefWorkspacesOpen: true, busySend: "steer" };

/** `PUT /api/settings/preferences`: the preferences to change; the rest keep their values. */
export const PreferencesChange = Schema.Struct({
  chiefWorkspacesOpen: Schema.optional(Schema.Boolean),
  busySend: Schema.optional(BusySend),
});

export type PreferencesChange = typeof PreferencesChange.Type;

export const PREFERENCES_RULE =
  "Expected chiefWorkspacesOpen (a boolean) or busySend (steer or queue)";

/** Saved preferences over the defaults; a preference never saved keeps its default. */
export function withDefaults(saved: PreferencesChange): Preferences {
  return {
    ...DEFAULT_PREFERENCES,
    ...Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== undefined)),
  };
}

/**
 * Each preference as stored, decoded on its own: one that no longer decodes reads as its
 * default without resetting the others.
 */
export const StoredPreference = [
  Schema.Struct({ chiefWorkspacesOpen: Schema.Boolean }),
  Schema.Struct({ busySend: BusySend }),
] as const;
