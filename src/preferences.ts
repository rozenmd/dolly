import * as Schema from "effect/Schema";

/**
 * The owner's interface preferences, saved in the owner Durable Object so they follow the owner
 * from browser to browser rather than living in one browser's localStorage.
 */

/** Where the preferences are recorded. */
export const PREFERENCES_KEY = "settings:preferences";

/**
 * Retired: what sending did while a run worked ("queue" held the message until the run finished).
 * The owner's message now always steers a working run (never queues), whatever is saved here; the
 * value is still read and written so a saved "queue" and older web apps that write it stay
 * harmless.
 */
export const BusySend = Schema.Literals(["steer", "queue"]);

export const Preferences = Schema.Struct({
  /** Whether the sidebar's section of workspaces the chief of staff started is expanded. */
  chiefWorkspacesOpen: Schema.Boolean,
  /** Retired (see BusySend): no longer changes what sending does. */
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
