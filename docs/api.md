# Session list API

The web app and other clients read the owner's sessions from `GET /api/sessions`.

## Scopes

`GET /api/sessions?scope=<scope>` returns a JSON array of session rows. The scopes are disjoint:

| scope      | rows                                                                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`   | Not archived and not an automatic pull request review. Spawned workers stay in it so an orchestrator can roll up their running and attention state.             |
| `archived` | Archived, excluding automatic reviews.                                                                                                                          |
| `reviews`  | Automatic pull request reviews, including archived ones.                                                                                                        |
| `pinned`   | Unarchived pinned reviews. This small startup projection overlaps `reviews`; it is not part of the partition below.                                             |
| `all`      | Every row, the historical response. This is also what a request with no `scope` returns, so old clients and server-side consumers keep working during a deploy. |

`active`, `archived` and `reviews` partition `all`: their union is every row and no row appears in
two of them. `pinned` is a convenience projection for the sidebar's Pinned section.

Every response carries `X-Dolly-Counts`, a JSON object with `active`, `archived`, `reviews` and `all`
counts, plus `X-Dolly-Pinned` with the number of unarchived pinned reviews. The counts describe all
scopes even when the body has only one scope. A `304 Not Modified` carries the same headers.

## Conditional reads and versions

Responses carry `ETag: "<version>:<scope>"`. Send it back as `If-None-Match` to get a `304` with no
body when the list version still applies. Weak and strong tags can be used in a comma-separated
list; only tags for the requested scope can match. A request without a validator always returns a
current list. Once the last authoritative read is 60 seconds old, or earlier when PR readiness
expires, the next conditional check requires a live build. After hibernation, only a fresh build
matching the saved hash of the built scope rows and counts can preserve its validator. The hash
covers rows before output redaction is applied to copied rows. A change in output redaction alone
does not change the validator, so a `304` can confirm a body fetched earlier until the list version
next changes. Responses with a body apply current redaction to copied rows.

An unconditional or stale request still gets a 200, but no longer invalidates other tabs when that
check matches. One scope cannot vouch for another. The cold check saves bytes, not the cost of
verification. Filling a missing SQL row with the prompt time the live list was already returning
is not a publication; genuine attention changes and drift still are.

A conditional 200 emits `event: "session_list_conditional_200"` with a bounded `reason` and
`scope`. On `etag_mismatch`, `difference` is the signed server version minus the nearest valid
same-scope candidate (in logical milliseconds, not the number of writes). `weak` and
`clientVersionZero` describe that candidate. `bumpCause` identifies the most recent publication,
not every intervening writer; `versionAgeMs` is elapsed wall time since that publication. `legacy`
means the old scalar had no matching provenance record; only its logical timestamp is available.
No raw validators, IDs or row contents are logged. Clients without a confirmed body must omit
`If-None-Match`, not send zero.

A `sessions` message from `/api/events` announces a shared version. If `previous` equals the
client's version and the message contains `rows`, replace those **existing** rows in each loaded
scope, retaining that scope's `sidebarParentId`. A mixed message may also contain disjoint
`activities`; an activity-only message uses `sessions: [{id, activity?}]` for older clients.
An absent activity clears the line. None of these deltas can add a row, remove one, change its
lineage or change the count headers. An ID absent from the loaded scopes is not a cache miss:
advance the version without inserting it. A gap, unknown payload or version-only message calls
for conditional catch-up. Older clients that cannot apply a row message can refetch as before.

## One row

`GET /api/sessions/:id/row` returns the same row shape for one session, including sessions in a
scope the sidebar has not loaded. It returns `404` when the session does not exist. The older
`GET /api/sessions/:id` remains the session transcript endpoint.

## How the server serves it

The rows are built once per session and stored in the owner Agent's SQLite (`session_list`, one row
per session, indexed for each scope), so a request reads one indexed SELECT and the in-memory
roll-ups instead of every session's transcript, workspace and metadata. None of this is visible to a
client: the rows, their fields, order, counts and versions are what a live build produces.

- A writer (`sessionsChanged`) marks its sessions dirty in the same request; the next list rebuilds
  them before serving, and a background pass rebuilds the rest. A dirty row is never served.
- `failed`, `question` and `pr_ready` attention, the status line and the pull request summary are
  stored with the row, so serving does not read `pi.live` or the pull summary cache per session. A
  cached pull readiness that expires marks the rows that depended on it.
- The first use after a deploy, a row-shape change or a change to the owner's secrets fills the
  table in the background, one bounded slice at a time; until it is complete a request serves a
  live build, as before. The slice cursor is durable, so an object reset resumes the fill. A
  visible change found in any slice publishes immediately as `fill`; advancing the cursor or
  completing the fill without a visible change does not publish.
- A list build schedules at most one bounded maintenance task, rate-limited in SQLite: a fill
  slice, a dirty-drain slice, a small drift-sweep rotation or a presence slice. A warm 304 that
  skips the build schedules none. The sweep compares a few least-recently-checked rows with a live build,
  heals any difference and logs `session_list_drift` with field names only.
- When the table is incomplete or more than 50 rows are dirty, that request also arms the object's
  existing harness/automation alarm. The alarm runs one bounded task every 2 s: up to 50 fill
  rows or 50 dirty rows, until the table is ready and the dirty set is small, then clears the wake.
  Fill rebuilds dirty rows it already has as well as missing rows, so a quiet object becomes
  servable without waiting for another list request.
- A request rebuilds at most 50 dirty rows itself. A change that invalidates more (every row after a
  secret or row-shape change, or a writer that does not know its sessions) is served by the live
  build that request always did, and the dirty rows are rebuilt in background slices, so no request
  ever rebuilds the whole table. Live adoption writes rows and clears dirty marks in small batches.
- `session_list_fill`, `session_list_sweep`, `session_list_presence`, `session_list_drain` and
  `session_list_serve` report work performed, not necessarily a change of version. A sweep that
  repairs a row publishes once as `sweep_heal`, even if it also recorded a first sighting; a sweep
  migration without a repair uses `sweep_migration`. A mutation during dirty-row rebuilding uses
  `drain`. Presence checks do not publish. None of these events include row content.

## `dolly` tool actions

- `usage` reports provider subscription limits.
- `list_sessions` lists sessions and their routing metadata. For orchestrators, `scopeDescription` is the saved scope, and `area` is a legacy first-message fallback, not a standing instruction.
- `read_session` reads transcript entries; `search_sessions` searches transcripts. These two actions and `list_sessions` are unavailable in GitHub and Slack conversations, including automatic pull request reviews.
- `scope` is available only to the writable web chief. Pass a `session` ID (an orchestrator or the chief) and `scope: {operation: "read"}` to read its saved scope and proposal status. To propose a new scope or append to the current one, use `scope: {operation: "update", mode: "replace" | "append", text: "…"}`. Scope remains a single routing line of at most 240 characters.
- Add `kind: "instructions"` inside `scope` for the target's AGENTS. Read returns only whether the file exists, the revision ID, its UTF-8 byte count, and proposal status. The chief can propose appending a section (up to 8,192 bytes for the resulting file), but cannot read, replace, or remove existing AGENTS text. Owners can edit existing text in Settings → Instructions.
- Proposals do not change prompts or routing. The owner reviews and applies or dismisses them in Settings or on the session banner. A new proposal replaces the pending one of the same kind; an Apply made against a replaced proposal or a changed base is refused. Changes apply to the target's next assembled model request, not one already in flight. The owner can restore an applied scope in its scope editor or restore AGENTS through its existing revision history.

### MCP connection proposals

- In a writable, owner-started web session, on a turn the owner typed, use `connections add` for a URL they typed that turn or `connections propose` with `name` and `url` for a URL found elsewhere. A proposal replaces the session's pending connection proposal without saving or contacting the server.
- The signed-in owner reviews the name, full URL and host on the session banner. `PUT /api/sessions/:id` with `{"proposal":{"action":"read","kind":"connection"}}` returns `{proposal: null}` or a preview with `id`, `kind`, `name`, `url`, `host`, `proposedBy` and `proposedAt`.
- Apply or dismiss with `proposal: {action: "apply" | "dismiss", kind: "connection", id, text: reviewedUrl}`. A stale ID or changed URL is refused. A successful decision returns `proposal: null`; Apply also returns `connection` with the name and available status and next steps. If the name and URL already match a saved server, Apply reports `connection.alreadySaved: true`. Apply saves the server; sign-in, if needed, happens in Settings → Connections.
