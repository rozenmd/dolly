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
body when that scope is unchanged. The version is shared by every scope, so a write invalidates all
of them; the scope in the tag prevents a token for one body from answering for another. A request
without `If-None-Match` always builds a fresh list.

## One row

`GET /api/sessions/:id/row` returns the same row shape for one session, including sessions in a
scope the sidebar has not loaded. It returns `404` when the session does not exist. The older
`GET /api/sessions/:id` remains the session transcript endpoint.
