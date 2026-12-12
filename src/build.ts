/**
 * The build stamp.
 *
 * `__DOLLY_BUILD__` is replaced at build time with the short commit hash the Worker was built from
 * (`scripts/build-id.ts`, wired in by `vite.config.ts` and `vitest.config.ts`), so a page loaded
 * before a deploy can see a different build answering it and reload. A Worker and its objects deploy
 * together, but `main` and a branch can be a build apart for the first minutes of an overlap, which
 * is exactly what a reader of this value is detecting.
 *
 * A checkout without `git` builds with `"unknown"`: a stamp that identifies no build is never sent,
 * because a client cannot tell one `"unknown"` deploy from the next and must not reload on it.
 */
declare const __DOLLY_BUILD__: string;

/** A short commit id and nothing else. Anything else is a build that cannot name itself. */
const BUILD_ID = /^[0-9a-z]{4,40}$/;

/** The commit this Worker was built from, or undefined when the build could not name one. */
export const BUILD: string | undefined = BUILD_ID.test(__DOLLY_BUILD__)
  ? __DOLLY_BUILD__
  : undefined;
