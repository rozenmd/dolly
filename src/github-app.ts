import * as Schema from "effect/Schema";

export const App = Schema.Struct({
  id: Schema.Number,
  slug: Schema.NonEmptyString,
  pem: Schema.NonEmptyString,
  client_id: Schema.optional(Schema.NonEmptyString),
  webhook_secret: Schema.optional(Schema.NonEmptyString),
  owner: Schema.Struct({ login: Schema.String, type: Schema.optional(Schema.String) }),
});

export const SessionApp = Schema.Struct({
  id: App.fields.id,
  slug: App.fields.slug,
  pem: App.fields.pem,
  owner: App.fields.owner,
});
