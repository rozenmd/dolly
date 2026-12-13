# Verify Dolly

The [verify skill](../../.agents/skills/verify/SKILL.md) governs verification of
Dolly itself, not workloads that Dolly runs.

## Static baseline

```sh
pnpm verify
```

Runs repository formatting and lint checks, root, infrastructure and frontend
typechecks, then the Node config guards (`pnpm test:node`: `node --test
scripts/*.test.mjs infra/*.test.ts`, exactly what CI's `node` suite runs). No Vitest
suites, browser sessions, builds or deployments are included. Unlike `pnpm check`,
this does not run frontend unit tests.

## Local dev server

`pnpm dev` serves the Worker and web app on `127.0.0.1:8787` with the production
configuration, so it builds the sandbox and Claude Code container images and needs
Docker. In a Dolly sandbox (no Docker, no route to Cloudflare's `Request.cf`
endpoint) run `pnpm dev:sandbox` instead, for example as the `preview` command on
port 8787: it uses the test Worker configuration (`test/worker/vite.config.ts`),
which drops the containers and enables the local Access bypass, and binds
`0.0.0.0`, so it also sets `X_LOCAL_EXPLORER=false`: the Cloudflare plugin's Local
Explorer (`/cdn-cgi/local/explorer`, on by default) sits outside Dolly's auth and
can read Durable Object storage. Both scripts set `CLOUDFLARE_CF_FETCH_ENABLED=false`,
since Dolly never reads `request.cf`.

For signed-in pages, run `DOLLY_DEV_SIGNED_IN=1 pnpm dev:sandbox` (the `preview` command as
is, with the variable in front). It adds a `DEV_SIGNED_IN` binding to the test Worker config,
and `src/dev-seed.ts` then treats every request as signed in as `octocat`, without a cookie (the
preview's browser sends none), and on the first request seeds one session, "Seeded dev
session", with a short transcript (a prompt, a `shell` call and its output, and an answer).
Find its id with `curl localhost:8787/api/sessions` and screenshot `/session/<id>`, waiting for
`.app-shell`. No model is connected, so a "Connect a model" dialog opens; dismiss it with the
screenshot action `{press: "Escape"}`. Sign-in needs both `DEV_SIGNED_IN=true` and
`ACCESS_LOCAL_DEV=true`; the production config sets neither (`scripts/config.test.mjs` guards
both). This mode keeps its storage in `.cloudflare/dev-signed-in`, apart from plain `dev:sandbox`'s
`.cloudflare/state`, so a real local sign-in is never replaced; delete it to seed afresh.

The preview's page WebSockets, such as the session view's `/api/sessions/:id/events` and
`/api/events` and Vite's HMR socket, reach the dev server only from a deployed Dolly whose ingress
Worker is deployed with the same version and whose ingress URL is set in Settings > GitHub.
Browser Run's `outboundByHost` carries HTTP only, so the preview injects a WebSocket shim that
connects through the ingress Worker with a single-use ticket (`src/preview-socket.ts`). With them,
verify the transcript with a screenshot whose `waitFor` is
`article[aria-label='assistant message']` (the seeded answer, which renders only once the
session's WebSocket delivers the transcript), not just `.app-shell`; `waitFor` takes a CSS
selector, not text. Without them, the page shows "Session connection lost" and the screenshot
result's `webSocketErrors` says why: that the dev server refused the upgrade (with its HTTP
status) or dropped it, or that it never got past the ingress Worker.

If the dev server fails with `ReferenceError: module is not defined`, delete
`node_modules/.vite`: an optimizer cache from a run that could not resolve React
(before `publicHoistPattern` in `pnpm-workspace.yaml` hoisted web's React to the
root) is reused otherwise.

## Worker test setup

Worker suites under `test/` run without per-file isolation (`isolate: false`), so every
test file in a worker shares one Miniflare instance and its module graph. `test/setup.ts`
starts each test with `resetStorage()` from `test/storage.ts`, not `reset()` from
`cloudflare:test`: `reset()` clears only Durable Objects that are live, and an object
stopped by `abortAllDurableObjects()` (as `afterEach` hooks do) keeps its key-value
storage and Pi's SQLite tables (documents, document revisions, conversations), so
automations, review receipts and GitHub threads would carry into the next test.
`resetStorage()` first wakes the objects constructed since the last reset. It also empties
the R2 buckets the tests read back (`SCREENSHOTS`, `PR_SCREENSHOTS`, `DEPENDENCY_CACHE`),
which `reset()` never touches. A test that spies on `Harness.open` installs its spy in its own `beforeEach`,
after the setup file's reset: waking an Agent opens its harness.

A Durable Object RPC that rejects is logged by workerd as `uncaught exception;
source = Uncaught (in promise)` even when the caller handles it. Expected outcomes
crossing the Sandbox RPC (a cancelled command, a failed prepare) are returned as
values for that reason; a test that wants a rejection without the log can call the
method inside `runInDurableObject`. A genuinely unhandled rejection in the test
isolate is different: Vitest reports it as an error and fails the run.

## Integration-first behavioral proof

Prefer integration tests for roughly 90% of behavioral coverage, with a small
critical-path end-to-end layer. This is not a test-count target. Unit tests are
outside this workflow; existing suites and CI remain unchanged.

| Changed boundary                                                           | Command                        | What it proves and does not prove                                                                                                                                                  |
| -------------------------------------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built Worker HTTP/SSR, assets, API routing, Worker-side Access enforcement | `pnpm test:integration:worker` | Real bundled requests in local workerd/Miniflare, with test bindings and controlled authentication fixtures; not deployed Access edge policy, live inference or real containers.   |
| Sandbox checkout, Git, turn-end recovery and dependency caching            | `pnpm test:sandbox`            | Existing container integration scenarios using Docker and local test services; not live GitHub App authorization or deployed snapshot lifecycle proof.                             |
| Browser interactions                                                       | `pnpm test:worker`             | Worker integration suites plus CDP browser tests against the test Worker. Browser tests intercept API/WebSocket traffic; their success does not prove backend operations complete. |
| Production packaging, bindings and ingress                                 | `pnpm build`                   | Builds and deployment dry runs, including the sandbox image. Requires Docker; does not deploy or prove live runtime behavior.                                                      |

Choose scenarios for the changed behavior and its load-bearing neighbors. A passing
default suite does not prove a path it never exercises. Add or extend integration
tests when coverage is missing, preserving real boundaries rather than mocking the
implementation under test.

For focused built Worker checks, build once, then select a scenario:

```sh
pnpm exec vp -C . build --config test/worker/vite.config.ts
pnpm exec vp test run --config vitest.worker.config.ts -t 'keeps API authentication'
WEB_TEST_ACCESS=required pnpm exec vp test run --config vitest.worker.config.ts
```

The Access-required configuration selects a different test file; passing the
default HTTP suite alone does not exercise it. Rebuild whenever build inputs change.

Container scenarios can also be selected:

```sh
pnpm test:sandbox -t 'scenario name'
```

For a focused fixture-backed browser interaction after building the test Worker, with a
browser container, Cloudflare Browser Run (`BROWSER_CDP_URL=wss://…` plus `BROWSER_CDP_TOKEN`)
or a local Chrome (`BROWSER_EXECUTABLE`); see `web/e2e/browser/setup.ts`:

```sh
BROWSER_CDP_URL=http://127.0.0.1:9222 pnpm --dir web test:e2e e2e/session-list.spec.ts
```

Do not substitute `pnpm test` or `pnpm check:web` for integration proof: those
commands include unit suites. No broad test command is required by this workflow.

## Real end-to-end verification

A genuine system journey would use an authenticated deployed Dolly, create an
isolated session, submit a task, observe real model inference and sandbox execution,
and inspect the resulting files or Git side effects. The current fixture-backed
browser suite does not do this.

Live journeys require explicit authorization for the environment, credentials,
subscription usage, mutations and cleanup. Do not automatically deploy, change
Access settings, consume inference, push Git changes or create live resources.
Never print credentials. Keep local Access bypasses out of production.

Both Worker test commands leave test build artifacts with `ACCESS_LOCAL_DEV=true`
and substituted bindings. Never deploy that output. Rebuild the intended production
configuration immediately before any separately authorized deployment.

## Evidence and reporting

Record:

- Changed behavior, exercised scenarios, commands and observed results.
- Which boundaries were real, locally simulated, fixture-backed or mocked.
- Relevant side effects and desktop/phone before/after screenshots or an interaction recording for visible UI changes. These must be embedded in the PR description, not just captured: upload with `github` `upload_screenshot`, then add the returned images to the body with `update_pull_request`. See the verify skill.
- Failed, skipped or unavailable scenarios and remaining live-system gaps.

Preserve evidence after cleaning up only owned test resources. Never report an
unexercised path as passing or call fixture-backed browser coverage system e2e.
Reuse evidence only while its relevant inputs remain unchanged.
