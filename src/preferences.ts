import * as Schema from "effect/Schema";

export const PREFERENCES_KEY = "settings:preferences";

export const BusySend = Schema.Literals(["steer", "queue"]);

export const Preferences = Schema.Struct({
                                                                                            
  chiefWorkspacesOpen: Schema.Boolean,
                                                                     
  busySend: BusySend,
});

export type Preferences = typeof Preferences.Type;

export const DEFAULT_PREFERENCES: Preferences = { chiefWorkspacesOpen: true, busySend: "steer" };

export const PreferencesChange = Schema.Struct({
  chiefWorkspacesOpen: Schema.optional(Schema.Boolean),
  busySend: Schema.optional(BusySend),
});

export type PreferencesChange = typeof PreferencesChange.Type;

export const PREFERENCES_RULE =
  "Expected chiefWorkspacesOpen (a boolean) or busySend (steer or queue)";

export function withDefaults(saved: PreferencesChange): Preferences {
  return {
    ...DEFAULT_PREFERENCES,
    ...Object.fromEntries(Object.entries(saved).filter(([, value]) => value !== undefined)),
  };
}

export const StoredPreference = [
  Schema.Struct({ chiefWorkspacesOpen: Schema.Boolean }),
  Schema.Struct({ busySend: BusySend }),
] as const;
