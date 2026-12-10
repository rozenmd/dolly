import * as Schema from "effect/Schema";

/** The GitHub App as `owner` stores it under `github:connected`. */
export const App = Schema.Struct({
  id: Schema.Number,
  slug: Schema.NonEmptyString,
  pem: Schema.NonEmptyString,
  client_id: Schema.optional(Schema.NonEmptyString),
  webhook_secret: Schema.optional(Schema.NonEmptyString),
  owner: Schema.Struct({ login: Schema.String, type: Schema.optional(Schema.String) }),
});

/**
 * The App a session object may see: the fields GitHub calls need, never the client id or the
 * webhook signing secret. Picked from `App`'s own fields, so a field renamed or removed there
 * cannot leave a stale copy here.
 */
export const SessionApp = Schema.Struct({
  id: App.fields.id,
  slug: App.fields.slug,
  pem: App.fields.pem,
  owner: App.fields.owner,
});
