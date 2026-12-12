/**
 * The build stamp.
 *
 * `__DOLLY_BUILD__` is replaced at build time with the short commit hash the Worker was built from
 * (`scripts/build-id.ts`, wired in by `vite.config.ts`, `vitest.config.ts`, `vitest.worker.config.ts`
 * and the test-worker and sandbox configs), so a page loaded before a deploy can see a different
 * build answering it and reload. A Worker and its objects deploy together, but `main` and a branch
 * can be a build apart for the first minutes of an overlap, which is exactly what a reader of this
 * value is detecting.
 *
 * A build config that carries no `define` is a build that cannot name itself: this module must not
 * fail to load because of that (a `ReferenceError` at import time takes the whole Worker with it),
 * so the name is read behind a `typeof` guard and every such build reports "unknown". An
 * `"unknown"` stamp is never sent, because a client cannot tell one `"unknown"` deploy from the next
 * and must not reload on it. A checkout without `git` builds the same way.
 */
declare const __DOLLY_BUILD__: string;

/** A short commit id and nothing else. Anything else is a build that cannot name itself. */
const BUILD_ID = /^[0-9a-z]{4,40}$/;

/** What a build config answers when it could not read a commit. It names no build, ever. */
const UNKNOWN = "unknown";

/** The name this build was given, or undefined when its config defined none. */
const named: string | undefined =
  typeof __DOLLY_BUILD__ === "undefined" ? undefined : __DOLLY_BUILD__;

/** The commit this Worker was built from, or undefined when the build could not name one. */
export const BUILD: string | undefined =
  named !== undefined && named !== UNKNOWN && BUILD_ID.test(named) ? named : undefined;
