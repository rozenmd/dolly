# Measure sidebar traffic on two revisions

This opt-in CDP fixture drives the **built browser app**. Node forwards the page's actual list requests and validators to local workerd and relays its `/api/events` WebSocket payloads. It doesn't generate frames, rows, ETags or 304s. The transcript socket is stubbed. Other requests go through the regular e2e proxy. No model or credentials are required.

Use a fresh disposable worktree and fresh local storage for each run. Never deploy this test build. The test Agent subclass adds a scripted-write method; the list, HTTP, feed and client implementations come from the target revision. The `.in` files aren't part of the normal build or suite. From the repository with dependencies installed, on Linux:

```bash
ROOT=$PWD
FIX=$ROOT/tools/verify/list-traffic
TREE=/tmp/list-before
REV=41b9197 # AFTER: use a fresh copy of the candidate source incl. pending changes.
git worktree add --detach "$TREE" "$REV"
cd "$TREE"
# When dependency inputs match; preserves pnpm's relative links.
for d in . web infra ingress third_party/opensession; do
  if test -d "$ROOT/$d/node_modules"; then cp -al "$ROOT/$d/node_modules" "$d/"; fi
done
cp "$FIX/worker.ts.in" test/worker/list-bench-entry.ts
cp "$FIX/browser.spec.ts.in" web/e2e/list-bench.spec.ts
sed -e '/\.\.\.config.worker,$/a\          entrypoint: "./test/worker/list-bench-entry.ts",' \
    -e 's/\.cloudflare\/dev-signed-in/.cloudflare\/list-traffic/' \
    test/worker/vite.config.ts > test/worker/list-bench.config.ts
export DOLLY_DEV_SIGNED_IN=1 CLOUDFLARE_CF_FETCH_ENABLED=false X_LOCAL_EXPLORER=false
pnpm exec vp build --config test/worker/list-bench.config.ts
pnpm exec vp preview --config test/worker/list-bench.config.ts --host 127.0.0.1 --port 14838 --strictPort
```

In another terminal/task, run **only this spec**. Stop the preview afterward; discard its storage. The test config uses the existing local seeded development owner; it does **not** set `DOLLY_TEST=1` (which verifies every conditional request).

```bash
cd /tmp/list-before/web
E2E_BASE_URL=http://127.0.0.1:14838 BROWSER_CDP_URL=http://browser.workspace \
  LIST_TRAFFIC_TRACE=/tmp/list-before.json pnpm exec vp test run \
  --config vitest.e2e.config.ts --testTimeout 260000 e2e/list-bench.spec.ts
```

For the separate **unopened review** case, use the same build but a fresh owner (stop the preview, move its disposable `.cloudflare/list-traffic` directory aside, then restart the loopback preview before running the spec). Set `LIST_TRAFFIC_SCENARIO=review` and `LIST_TRAFFIC_TRACE=/tmp/list-before-review.json` on the browser command. Use the same two runs on the candidate.

## Idle-fill regression (local built app + SQLite)

Use the staging/build/preview commands above with `REV=9ccec39` (or the candidate revision), `LIST_TRAFFIC_SCENARIO=idle-fill`, a new `LIST_TRAFFIC_TRACE` path and **empty** `.cloudflare/list-traffic` storage for each run. Set `LIST_TRAFFIC_LEGACY_CACHE=1` on `9ccec39` (two v1 keys). The current build must use one `dolly.sessions.cache.v3` entry. For older builds that use v2, set `LIST_TRAFFIC_CACHE_KEY=dolly.sessions.cache.v2`. The selected entry and both v1 keys must be absent before startup. The historical `6b37ae8` measurement below used the 128-row fixture from `62b30b6`. All runs use Node 24's `node:sqlite`.

The fixture creates one active session and legacy archived conversations without saved prompt times. No scripted writes follow seeding. `/feed` mounts the real sidebar without selecting a transcript or marking one seen. The test never opens Archived, advances a clock or calls a control endpoint. Read-only SQLite queries count archived rows with prompt times before navigation, at startup, at each browser list response and at the end. Only the background fill builds these out-of-scope rows; the active read just counts them. The seed refuses `DOLLY_TEST=1`.

With bounded maintenance (`9ccec39` onward), each build may start at most one fill slice, capped at 50 IDs **and** 100 ms; an in-trust 304 need not build. Run both workloads on each side, restarting the preview with empty local storage between them:

- Default `LIST_TRAFFIC_ARCHIVED_ROWS=51`: more rows than one slice can build. Assert a **nonempty but incomplete** fill at startup, and require further durable progress by the end of the two minutes. Finishing all 51 is not a traffic requirement.
- `LIST_TRAFFIC_ARCHIVED_ROWS=8`: the same idle window and traffic assertions on a small workload, **requiring** all archived rows, their prompt times and the fill-completion marker by the end. No requests are injected to force completion.

A fresh visible tab must send no startup validator, receive one Active body, and keep its socket open. Only two more Active GETs may occur, near 60 and 120 wall-clock seconds, each with the startup ETag and a zero-byte 304 under that ETag. A coalesced startup announcement at the startup version is allowed, a newer generation is not. The JSON trace retains response headers as seen by the relay, validators, bodies, frame payloads and SQLite measurements even when a traffic assertion fails. The preview log separately reports `session_list_conditional_200` for conditional misses.

**Historical, unmodified `6b37ae8` (unbounded fill, 128 archived):** one 303-byte startup 200 with no `If-None-Match` returned `"1796499397008:active"`. At response time, 50/128 archived SQLite rows already had prompt times; the fill marker was still absent. At +369 ms one 43-byte `{"type":"sessions","version":1796499397340}` frame arrived. At +484 ms a conditional GET returned the byte-identical 303-byte body under `"1796499397340:active"`; `X-Dolly-Counts` was unchanged (`active=1, archived=128, reviews=0, all=129`), `X-Dolly-Pinned=0`. The Worker logged `reason: 'etag_mismatch', difference: 332, weak: false`. All 128 archived rows then had prompt times, and `filled`, `session-prompted-backfill` and `sessions-version` all equaled `1796499397340`. This is consistent with `sessionListFill` bumping the list version for the hidden rows' prompt-time backfill. The independent polls at +59.998 s and +119.997 s **both returned 304**, using the newer ETag. The regression is the extra announcement and full response **during fill**, not repeated misses at the safety interval. These are local synthetic observations, not a production rate or evidence of eviction.

**Bounded maintenance, matched local measurements:** `9ccec39` already suppresses generation changes from materializing unchanged prompt times. The comparison here is not a red-to-green change: it checks that the rebased client and server retain stable traffic while actual SQLite work proceeds. Each run used a fresh owner, a fresh visible tab and the same fixture. Archived counts below are sampled in SQLite at the HTTP relay; ✓ means the durable fill marker was present, not just that enough rows were seen.

| Product   | Seeded archived | Archived at startup → poll 1 → poll 2 | At end | Poll request times (s) | Active ETag              |
| --------- | --------------: | ------------------------------------- | ------ | ---------------------- | ------------------------ |
| `9ccec39` |              51 | 33 → 51✓ → 51✓                        | 51✓    | 59.991 / 119.990       | `"1796505539043:active"` |
| `9ccec39` |               8 | 8✓ → 8✓ → 8✓                          | 8✓     | 59.997 / 119.997       | `"1796505668968:active"` |
| `9299307` |              51 | 11 → 35 → 51✓                         | 51✓    | 59.998 / 119.999       | `"1796505532527:active"` |
| `9299307` |               8 | 8✓ → 8✓ → 8✓                          | 8✓     | 60.002 / 120.000       | `"1796505662758:active"` |

Each run made exactly three Active GETs: an unconditional 303-byte startup 200, then two zero-byte conditional 304s under the original ETag. There were no feed frames, browser API writes or extra list GETs after seeding. `X-Dolly-Counts` kept one active row, all the seeded archived rows and no reviews; `X-Dolly-Pinned=0`. The baseline persisted the legacy v1 pair; the candidate persisted one v2 entry with the startup version, the selected row and `activeCount=1`, leaving no v1 keys.

For calibration, the old 128-row fixture on `9ccec39` also got 200/304/304 with no frames, but only 6 → 17 → 23 archived rows had filled. Its old completion assertion failed: continued work is not a conditional miss. Per-slice row counts depend on time and machine load, and are not a performance comparison.

Source SHA-256 of the sorted `sha256sum <relative path>` manifest under `src/` and `web/src/` (`git ls-files -co --exclude-standard -- src web/src | LC_ALL=C sort -u | xargs -d '\n' sha256sum`): baseline `34bc050d516e04f3b220fe54d8e4652ede4ae3869ac819ebe8f18a96a94751e3` (196 files), rebased candidate `c4006f120cd0b5f6ba8d1d96b0a0bf6f8711cd97d6a8bb8749a159d5c2dd1198` (197 files).

## Workload and metrics

- Fresh local owner; one seeded named conversation, 31 ownerless single-prompt conversations. Open the named session at desktop width. Wait for the first 32-row response, feed connection and 2s to settle. Keep the tab visible.
- **Idle:** 120 wall-clock seconds without scripted writes. Includes actual 60s browser safety polls. Server trust is independently 60s since its last build; an unchanged re-verification still returns HTTP 304. This measures traffic, not count of internal builds.
- **Transition (separate):** create a real non-background Pi task which sleeps until after the run; no inference or tools execute. Sleeping is live to the real task graph and list. An out-of-band GET checks exactly one row reports `running`; this control request is not included in browser traffic.
- **Running:** 60s. Write 20 distinct LiveDoc partial shell calls (`echo benchmark-N`, never executed) at 0.5 + 3k seconds. After each fifth partial, wait 250ms then toggle the row's pin via `updateSession` (four alternating writes). These are _inputs_, not observed production rates. The real activity watcher, throttle, coalescer and browser decide how many announcements and requests occur. This is a mixed active-row workload, not review traffic or a stress test of frequent structural writes.
- **Unopened review variant:** same 32 active rows plus one unpinned automatic review (real `GitHubThreads` mapping, read-only PR workspace). The tab stays on an ordinary active session; no browser GET of the Reviews scope is permitted. Start the synthetic live task on the review only; verify no active row is running and a direct out-of-band `/row` read identifies the review as running. For 60s make the same 20 LiveDoc tool-step writes, with **no pin, rename or other structural writes**. Verify the final activity via `/row`; these two control reads don't warm the reviews list's ETag cache. Skip the duplicate idle window in this variant.
- The JSON trace has timestamps (`performance.now()` ms), phases, exact feed payloads, list and `/row` fetch paths/validators/status/headers/bodies. Stdout summaries count requests, responses, **uncompressed response-body bytes** (`Buffer.from(await response.arrayBuffer()).length` before fulfilling CDP), and separately UTF-8 WebSocket payload bytes. 304s count as requests/responses but have 0 body bytes. Rates = count or bytes × 60,000 / measured elapsed ms. No headers, handshakes, compression, TLS, HTTP/WS framing, request lines, unrelated APIs, assets, transcript, benchmark writes or control GET are included. These are **not wire byte counts**. Extend the route pattern if adding a list endpoint.

## BEFORE observed at `41b91978983ec351df8bbaabd7bfa1aa0729d077`

Both focused browser scenarios passed. All steady-state requests were conditional `GET /api/sessions?scope=active`. Rates rounded to nearest whole unit. Startup and the transition are not amortized into the steady-state windows.

| Window                                      | Elapsed (s) | GETs = responses | 200 / 304 | GETs/min | HTTP body B/min | WS frames/min | WS payload B/min |
| ------------------------------------------- | ----------: | ---------------: | --------: | -------: | --------------: | ------------: | ---------------: |
| Idle                                        |     120.001 |                4 |     2 / 2 |        2 |           7,552 |             1 |               43 |
| One running + mixed writes                  |      60.001 |                5 |     5 / 0 |        5 |          38,024 |            24 |            3,483 |
| One running unopened review (activity only) |      60.000 |               21 |    20 / 1 |       21 |         151,040 |            20 |            2,911 |

- Unopened review: all 20 feed messages were contiguous activity-only deltas targeting the one unpinned review. The browser never loaded Reviews. Each delta triggered a full active-list 200; all 20 returned the byte-identical 32-row active body. The safety poll returned 304. `web/src/workspace-app.tsx` at this revision returns `"refresh"` on a delta for any unknown ID, so replacing active with the same 32 rows never cures the next miss.
- Idle: at each safety poll a new version-only announcement, a 7,552-byte 200, then a conditional 304 on the new validator. The three full bodies (startup and both idle 200s) were byte-identical. Consistent with local DO hibernation losing its in-memory list generation: `Agent.sessionsPage` starts a new generation before evaluating validators. The trace measures responses, not the DO's eviction cause.
- Running: 20 contiguous `sessions` activity deltas (3,311 bytes) did **not** trigger any GET. Four pin/unpin writes each produced a newer version-only frame (172 bytes total) and one full read. One independent 60s poll sent exactly the current active ETag and got **200 with the identical ETag**, 7,615 bytes: baseline `sessionsChanged` clears every cached scope even for an activity patch the browser applied. No unopened review was running here.
- Startup: one 200 active list (7,552 B) and one 404 row lookup (29 B, workspace UUID, not the conversation alias). Transition: one structural frame (43 B) and one conditional active 200 (7,551 B); one additional harness-only GET verified the running flag and is not browser traffic.

Run `node tools/verify/list-traffic/summarize.mjs /tmp/list-before.json` (or pass any other trace path) for the per-path/shape breakdown.

The review variant holds the page on the same ordinary session throughout. The initial direct review `/row` control read can write its one-time `promptedAt` backfill and announce a structural change. A 2s grace period after that read keeps its resulting active GET outside the activity-only measurement window. This matters: the calibration run's first full body finished during the sample even though its triggering frame arrived _before_ the first step.

## AFTER: final pre-rebase candidate

Both workloads passed on **one build**, with fresh local storage and browser contexts for each. The disposable worktree was copied at **2026-12-05 18:03:11 UTC** from `41b9197` plus the uncommitted product edits. Its product source was subsequently verified byte-for-byte against `554d0cd3a001c01cbf45a5d89fd13f20fa9f396b`. SHA-256 of the sorted `sha256sum <relative-path>` manifest for the 12 added/modified files under `src/` and `web/src/`: `3fb8d17802505d2812ba738ce3990b0b5e701fda186a43ccc1ec2df078a746f3`. Both traces have the same write sequence as their respective BEFORE runs.

| Window                                      | Elapsed (s) | Safety polls (304) | Event-triggered GETs | Total GETs/min | HTTP body B/min | WS frames/min | WS payload B/min |
| ------------------------------------------- | ----------: | -----------------: | -------------------: | -------------: | --------------: | ------------: | ---------------: |
| Idle                                        |     120.000 |                  2 |                    0 |              1 |               0 |             0 |                0 |
| One running + mixed writes                  |      60.001 |                  1 |                    0 |              1 |               0 |            24 |            5,028 |
| One running unopened review (activity only) |      60.002 |                  1 |                    0 |              1 |               0 |            20 |            2,911 |

**Idle:** Both 60s polls returned 304. No announcements or follow-up GETs. Before, each poll transferred the unchanged body and caused another conditional GET. Zero HTTP response-body bytes is not zero network traffic.

**Mixed active run:** 20 activity deltas totaled 3,311 B. Four contiguous row replacements carried the pin/unpin changes (1,717 B, compared with 172 B of version-only messages before). None triggered an active list read. The independent safety poll after step 19 returned 304 instead of a full 200. HTTP bodies plus WS payloads fell from 41,507 to 5,028 B/min (~88%); the larger replacement frames are included. The transition to running produced a 378-byte row replacement and no browser list GET instead of the version-only frame and full active 200 before.

**Unopened review:** All 20 contiguous activity frames reached the browser (2,911 B), with zero event-triggered GETs instead of 20. The safety poll after step 18 returned 304 and was the only measured request. HTTP bodies plus WS payloads fell from 153,951 to 2,911 B/min (~98%). The browser never fetched Reviews; the final direct row read verified the expected step 20. The transition (separate from steady state) still had one version-only announcement and one active 200.

Both startups still had the 7,552-byte active 200 and a 29-byte workspace UUID `/row` 404. These are single local runs on fixed synthetic inputs, not a production workload distribution, wire byte count, or CPU/latency benchmark. The 60s polling and 60s trust clocks are independent; a 304 can still require a server rebuild.

## Rebased comparison: stored rows on both sides

We separately ran both workloads on untouched `1df44a4ab5a9b883a160eeeb442f9cbcdaa5ab5c` (after #263 and #264) and on the rebased candidate. These are **new runs**, not reuse of the original `41b9197` measurements above. All four focused tests passed, with identical fixture files and matching scripted writes. Each side used a single built Worker and a fresh owner and browser context per workload. The candidate contained the effective staged **and** unstaged product changes over `1df44a4`, frozen 2026-12-05 18:23:07 UTC. SHA-256 of its 12-file product manifest, using the method above: `9b7df2c7ad176a685fd3780c1c6203752c1e1b1cbf43a0e4fe8cc0e9b2e8c935`.

Steady-state rates below are normalized by the observed elapsed time and rounded. HTTP bodies and WS payloads are reported separately; the 304 counts include the independent safety polls.

| Window (seconds before → after)   | GETs/min before → after | HTTP 200/304 counts before → after | HTTP body B/min before → after | WS frames/min before → after | WS payload B/min before → after |
| --------------------------------- | ----------------------: | ---------------------------------: | -----------------------------: | ---------------------------: | ------------------------------: |
| Idle (120.001 → 120.002)          |                   2 → 1 |                          2/2 → 0/2 |                      7,552 → 0 |                        1 → 0 |                          43 → 0 |
| Mixed active (60.001 → 60.001)    |                   5 → 1 |                          5/0 → 0/1 |                     38,024 → 0 |                      24 → 24 |                   3,483 → 5,028 |
| Unopened review (60.000 → 60.002) |                  21 → 1 |                         20/1 → 0/1 |                    151,040 → 0 |                      20 → 20 |                   2,911 → 2,911 |

**After, the one GET/min in every window was the safety poll, always 304. There were zero event-triggered list GETs.** The rebased mixed run retained all 20 activity frames (3,311 B) and four replacement frames (1,717 B); all 20 unchanged-shape review activity frames arrived (2,911 B). The larger replacement messages are part of the cost. The immediate stored-row baseline matched the original baseline's steady-state traffic, not necessarily its server processing costs.

**Outside steady state:** Both sides had an active startup 200 (7,552 B) and one workspace UUID `/row` 404 (29 B). Starting the active task before: one version-only frame (43 B) + one full active 200 (7,551 B); after: one replacement frame (378 B), no browser GET. Starting the _unopened review_ before: one version-only frame (43 B) + one full active 200 (7,552 B); after: one replacement frame (419 B) + one full active 200 (7,552 B). The rebased review transition frame had `previous=1796495208709` while the tab held startup active ETag `"1796495208704:active"` (a numeric gap of 5, **not** a count of five missing messages). The tab correctly refetched to cover that gap; this is not evidence that an unseen review ID alone triggered a GET. The review run therefore did **not** eliminate that one-time full response; it eliminated the repeated full responses to later activity-only frames. Control reads aren't included. As above, these are single local measurements of client traffic, not wire bytes or CPU/latency measurements.
