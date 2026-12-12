/**
 * The build stamp.
 *
 * `X-Dolly-Build` (auth-contract.ts) is on every API answer and `GET /api/auth` reports it, so a
 * page that was loaded before a deploy can see a different build answering it and reload. A Worker
 * and its objects deploy together, but `main` and a session branch can be a build apart for the
 * first minutes of an overlap, which is exactly what a reader of this value is detecting.
 *
 * A constant, not a version-metadata binding: a binding would be a `cloudflare.config.ts` change
 * (and an `Env` field) for a value nothing else reads. Bump it in any commit whose behaviour a
 * loaded page could be talking to, so two builds never carry the same stamp.
 */
export const BUILD = "2026-12-12.1";
