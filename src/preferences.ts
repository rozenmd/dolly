import * as Schema from "effect/Schema";

/**
 * The owner's interface preferences, saved in the owner Durable Object so they follow the owner
 * from browser to browser rather than living in one browser's localStorage.
 */

/** Where the preferences are recorded. */
export const PREFERENCES_KEY = "settings:preferences";

export const Preferences = Schema.Struct({
  /** Whether the sidebar's section of workspaces the chief of staff started is expanded. */
  chiefWorkspacesOpen: Schema.Boolean,
});

export type Preferences = typeof Preferences.Type;

export const DEFAULT_PREFERENCES: Preferences = { chiefWorkspacesOpen: true };

/** `PUT /api/settings/preferences`: the preferences to change; the rest keep their values. */
export const PreferencesChange = Schema.Struct({
  chiefWorkspacesOpen: Schema.optional(Schema.Boolean),
});

export type PreferencesChange = typeof PreferencesChange.Type;

export const PREFERENCES_RULE = "Expected chiefWorkspacesOpen (a boolean)";

/** Saved preferences over the defaults; a preference never saved keeps its default. */
export function withDefaults(saved: PreferencesChange): Preferences {
  return {
    ...DEFAULT_PREFERENCES,
    ...Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== undefined)),
  };
}
