import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { URL } from "node:url";
import * as Schema from "effect/Schema";

const workerAccessFields = {
  PR_SCREENSHOTS_URL: Schema.optional(
    Schema.String.check(Schema.isPattern(/^https:\/\/[a-z0-9-]+\.r2\.dev$/)),
  ),
  ACCESS_AUD: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  ACCESS_TEAM_DOMAIN: Schema.String.check(
    Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/),
  ),
};

// What Workers Builds supplies as build variables, since access.generated.json is never committed.
const BuildAccessSettings = Schema.Struct(workerAccessFields);

export const AccessSettings = Schema.Struct({
  ...workerAccessFields,
  hostname: Schema.String.check(
    Schema.isPattern(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/),
  ),
});

export const accessSettingsPath = new URL("../infra/access.generated.json", import.meta.url);

export function readAccessSettings(path = accessSettingsPath, env = process.env) {
  if (!existsSync(path)) {
    // Workers Builds sets WORKERS_CI: a CI deploy must never ship with Access unconfigured.
    if (env.ACCESS_AUD || env.ACCESS_TEAM_DOMAIN || env.WORKERS_CI) {
      return Schema.decodeUnknownSync(BuildAccessSettings)({
        ACCESS_AUD: env.ACCESS_AUD,
        ACCESS_TEAM_DOMAIN: env.ACCESS_TEAM_DOMAIN,
        PR_SCREENSHOTS_URL: env.PR_SCREENSHOTS_URL || undefined,
      });
    }

    return { ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "", PR_SCREENSHOTS_URL: "" };
  }

  return Schema.decodeUnknownSync(AccessSettings)(JSON.parse(readFileSync(path, "utf8")));
}

export function exportAccessSettings(outputPath: URL, targetPath = accessSettingsPath) {
  const settings = Schema.decodeUnknownSync(AccessSettings)(
    JSON.parse(readFileSync(outputPath, "utf8")),
  );

  const temporaryPath = new URL(`${targetPath}.tmp`);
  writeFileSync(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, targetPath);

  return settings;
}
