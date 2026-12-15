import * as Schema from "effect/Schema";
import { App } from "./github-app";
import { GitHubAccounts } from "./github-contracts";
import { WebhookProfile } from "./github-webhook";

export const CI_AUTH_NAME = "github-ci-auth";
export const CI_AUTH_KEY = "ci:auth";
export const CI_AUTH_REFRESH_AHEAD_MS = 60_000;
export const CI_AUTH_TTL_MS = 5 * 60_000;
export const MAX_CI_SUBSCRIPTIONS = 64;
export const CI_SUBSCRIPTIONS_KEY = "ci:subscriptions";

export const ciRepositoryName = (repository: string) =>
  `github-ci-repo:${repository.toLowerCase()}`;

export const CiInstallationApp = Schema.Struct({ id: App.fields.id, pem: App.fields.pem });

export const CiAuthSnapshot = Schema.Struct({
  version: Schema.Literal(1),
  secret: Schema.optional(WebhookProfile.fields.secret),
  app: Schema.optional(CiInstallationApp),
  accounts: GitHubAccounts.fields.accounts,
});

export type CiAuthSnapshot = typeof CiAuthSnapshot.Type;

export const CiAuthRecord = Schema.Struct({
  fence: Schema.NullOr(Schema.String),
  snapshot: Schema.optional(CiAuthSnapshot),
  publishedAt: Schema.optional(Schema.Finite),
});

export type CiAuthRecord = typeof CiAuthRecord.Type;

export type CiSubscription = { repository: string; id: string; deadlineAt: number };
