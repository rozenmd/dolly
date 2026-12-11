import { Hono, type Context } from "hono";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { exceptionDetails } from "./diagnostics";
import { rpc } from "./operations";
import { DIRECTORY, isProjectCode, isProjectObjectName, type IssueStatus } from "./projects";
import type { Env } from "./env";

/**
 * The issue tracker's HTTP API: `GET /api/projects…` reads it and `POST`/`PATCH`/`PUT` writes it,
 * the only callers of the `Projects` objects (src/projects.ts).
 *
 * It reads the directory object named `projects` and, through the directory's `resolve`, one
 * `project-<CODE>` object. `owner` is not on the path at all: the switch that turns the tracker's
 * routes on lives in the directory's own `meta` table, so a tracker request costs `owner` nothing,
 * and `Projects` is called directly for everything a route answers.
 *
 * Off, the tracker does not exist: every path under `/api/projects` answers exactly what a path the
 * Worker does not know answers, after one read-only call on the directory and none at all on a
 * `project-<CODE>` object. The two `/api/settings/projects` routes are the exception — they answer
 * whether the tracker is on or off while it is off, because they are how it gets turned on. On, a
 * bad code, number, cursor, status, limit or body is a 400, a missing project or issue is a 404, a
 * code or request id that already belongs to something else is a 409, and an object that cannot
 * answer (a storage failure, or an object still running a previous version for a few minutes after
 * a deploy) is a 503 — never a 500, and never a stack.
 *
 * Live updates are the directory's (`GET /api/projects/events` and `Projects.fetch`), not
 * `owner`'s: after each successful write this file tells the directory which project codes moved,
 * and it pushes one `{"type":"projects","version","codes"}` event to the web clients holding a
 * socket there. That is one extra call on the same object per write and nothing on a read; a
 * failure to announce never fails the write.
 *
 * Writes are idempotent: every one names a client-made `requestId`, which the object's own request
 * log turns into one write and one answer however many times the request arrives, concurrently
 * included. The author of a write (and the `by` of a status change) is never read from the body:
 * these routes set it to `OWNER`, the one person the `/api/*` middleware lets in.
 *
 * A write body is bounded before it is read: the app's own `/api/*` cap (65,536 bytes, src/index.ts)
 * refuses a bigger body with a 413 and this file never sees it. The caps on what is stored are the
 * object's (title 200 characters, description and comment 20,000, project description 4,000), and a
 * value past one is the object's 400 with its own message.
 *
 * Answers carry stored text exactly as it was stored: no masking, trimming or escaping here. No
 * issue text is logged, either.
 */
export const projectsRoutes = new Hono<{ Bindings: Env }>();

/** The tracker's three statuses as a URL spells them, and the value the object stores. */
const STATUSES: ReadonlyMap<string, IssueStatus> = new Map([
  ["needs-you", "needs you"],
  ["in-review", "in review"],
  ["done", "done"],
]);

/** A page of issues: 50 unless the caller asks for fewer, and never more than the object's 100. */
const ISSUE_PAGE = 50;
const ISSUE_PAGE_MAX = 100;

/** One bounded page of an issue's comments: paging a thread is a later step. */
const COMMENT_PAGE = 50;

/** The longest cursor these routes answer, or accept: two numbers as base64url. */
const CURSOR_MAX = 120;

/** A number as a URL spells one: decimal digits, no sign, no fraction and no exponent. */
const NUMBER_PARAM = /^[1-9][0-9]*$/;

/** What a route's 400 says when the request named something it cannot use. */
const CODE_RULE = "Expected a project code of 3 to 6 letters A-Z";

const NUMBER_RULE = "Expected an issue number of 1 or more";

const CURSOR_RULE = "Expected a cursor this route answered";

const STATUS_RULE = "Expected status=needs-you, in-review or done";

const LIMIT_RULE = `Expected a limit of at least 1 (it is clamped at ${ISSUE_PAGE_MAX})`;

const ARCHIVED_RULE = "Expected archived=1";

/** What a route answers when an object could not answer: a 503, never a 500 with a stack. */
const UNAVAILABLE = "The issue tracker is unavailable right now";

/**
 * The author — and the `by` of a status change — every write through these routes is attributed to:
 * the owner, from the web app. The object keeps the value opaquely and never authenticates it, so
 * the route is the only place that can say who wrote, and it never reads one from the body.
 */
const OWNER = "owner";

/** The directory object: the one call every tracker request starts at. */
const directory = (c: Context<{ Bindings: Env }>) => c.env.PROJECTS.getByName(DIRECTORY);

/**
 * The switch, from one directory call: only `true` is on. Exported so a test can pin what an object
 * from the build before the switch existed (which has no `settings` method at all) and a call that
 * fails read as: off.
 */
export async function trackerSwitch(
  run: () => Promise<{ readonly enabled?: boolean }>,
): Promise<boolean> {
  try {
    return (await run()).enabled === true;
  } catch (cause) {
    // A directory that cannot answer leaves the tracker off: it exists only when it says it is on,
    // and an object still running the previous code has no `settings` to ask.
    console.error("projects_switch_unreadable", exceptionDetails(cause).message);

    return false;
  }
}

/**
 * Whether the tracker's routes answer: one read-only call on the directory object, and nothing
 * else. `owner` is not asked — the switch is in the directory's own `meta` table — so a tracker
 * request adds no work to `owner` at all, and no other route reads the switch, so no other request
 * pays for it either.
 */
async function trackerOn(c: Context<{ Bindings: Env }>): Promise<boolean> {
  return trackerSwitch(() =>
    Effect.runPromise(rpc("projects.settings", () => directory(c).settings())),
  );
}

/**
 * Tell every open tracker feed what a successful write moved, in the background: the write has
 * already committed, so a feed that cannot be told — no socket, an object still running the build
 * before this method existed, a transport failure — must never fail the request or be retried by it.
 *
 * No tracker data is stored by this call and `owner` is not on the path: it is one call on the
 * tracker's own directory object. `codes` omitted means "the tracker changed, refetch what you
 * show" (the switch moved); a write always passes the project code(s) it changed.
 */
function announceProjects(c: Context<{ Bindings: Env }>, codes?: readonly string[]): void {
  const announce = directory(c)
    .announceProjects(codes === undefined ? {} : { codes: [...codes] })
    .catch((cause) => {
      console.error("projects_announce_failed", exceptionDetails(cause).message);
    });

  try {
    c.executionCtx.waitUntil(announce);
  } catch {
    // No execution context (an internal call rather than a Worker request): still attempt it.
    void announce;
  }
}

/** What one call on a `Projects` object answered, or the refusal the route answers with. */
type Read<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly status: 404 | 503; readonly error: string };

/** The refusal the tracker's objects make for a code, an issue or an epic they do not hold. */
const MISSING = / was not found$/;

/**
 * One call on a `Projects` object, classified. Its "… was not found" refusal is the route's 404
 * (with this route's own words, not the object's: the code and number a request names are its
 * input, and the answer need not echo them).
 *
 * Everything else is a 503 in the app's error shape: a storage failure, an object whose role does
 * not serve the method, or an object still running the previous version, which does not implement
 * it at all (a deploy leaves one object on older code for a few minutes). Never a 500 and never a
 * stack, and the log line names the call and the error, never a request's or an issue's text.
 */
async function callProjects<A>(
  operation: string,
  missing: string,
  run: () => Promise<A>,
): Promise<Read<A>> {
  try {
    // Through `rpc`, like every other object call: it releases the handle Cloudflare attaches to an
    // RPC answer and keeps the object's own message, which is what the classification below reads.
    return { ok: true, value: await Effect.runPromise(rpc(operation, run)) };
  } catch (cause) {
    const details = exceptionDetails(cause);

    if (MISSING.test(details.message)) return { ok: false, status: 404, error: missing };

    console.error("projects_read_failed", operation, details.message);

    return { ok: false, status: 503, error: UNAVAILABLE };
  }
}

/**
 * An answer this build cannot read — one an older object wrote, or a broken one. Never a 200 (the
 * data is not there) and never a 500 (nothing a caller can do about it): a 503, in the app's error
 * shape, with the operation logged and the answer itself not.
 */
function unreadable(c: Context<{ Bindings: Env }>, operation: string) {
  console.error("projects_answer_unreadable", operation);

  return c.json({ error: UNAVAILABLE }, 503);
}

/**
 * The refusals a write answers with: the object's own message for a 400 or a 409, this route's
 * words for a 404, and the app's 503 for anything an object cannot answer.
 */
type Refused = {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 503;
  readonly error: string;
};

/**
 * The object's refusals for input it cannot use. Every one names the fields that failed, and the
 * reserved-code refusals are the two that do not carry the `(failed: …)` suffix. The message is the
 * route's 400: the rules (a code's spelling, a title's length, well-formed text, the three statuses,
 * the comment a move to `needs you` requires) live in src/projects.ts, so this file never restates
 * one and a caller reads the object's own words.
 */
const INVALID_INPUT = /\(failed: | is a reserved project code$/;

/**
 * The object's refusals that conflict with something that already exists — a code another project
 * holds, a code a rename retired, a request id already spent on another kind of call — which the
 * route answers as a 409, again in the object's words.
 */
const CONFLICT = /already exists$|was retired|already answered a `/;

/**
 * One write on a `Projects` object, classified. The classification is the one difference from
 * `callProjects`: a write can be refused for its input (400) or for a conflict (409) as well as for
 * a missing project or issue (404), and only a refusal this file cannot place is the 503 the app
 * answers when an object is unreachable or still running a previous version.
 *
 * The log line names the call and the error, never a request's or an issue's text.
 */
async function callWrite<A>(
  operation: string,
  run: () => Promise<A>,
  missing?: string,
): Promise<{ readonly ok: true; readonly value: A } | Refused> {
  try {
    return { ok: true, value: await Effect.runPromise(rpc(operation, run)) };
  } catch (cause) {
    const { message } = exceptionDetails(cause);

    // A "… was not found" refusal is the 404 of the route that knows which kind it asked for; a
    // call with no such kind (the switch) cannot answer 404 at all.
    if (missing !== undefined && MISSING.test(message))
      return { ok: false, status: 404, error: missing };

    if (CONFLICT.test(message)) return { ok: false, status: 409, error: message };

    if (INVALID_INPUT.test(message)) return { ok: false, status: 400, error: message };

    console.error("projects_write_failed", operation, message);

    return { ok: false, status: 503, error: UNAVAILABLE };
  }
}

/**
 * A write's body, decoded through the schema that describes it: `none` when the body is empty, is
 * not JSON at all, or is not the shape the schema names. So a body this file cannot use is the
 * route's own 400, never a thrown parse and never a 500, and no handler ever sees an unparsed value.
 * A body bigger than the app's `/api/*` cap never reaches this call (src/index.ts).
 *
 * `strict` refuses a field the schema does not name instead of stripping it: the settings body is
 * the one where a misspelt field must not read as a value the caller did not send.
 */
async function readBody<A>(
  c: Context<{ Bindings: Env }>,
  schema: Schema.ConstraintDecoder<A>,
  strict = false,
): Promise<Option.Option<A>> {
  try {
    const decode = strict
      ? Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })
      : Schema.decodeUnknownOption(schema);

    return decode(await c.req.json<unknown>());
  } catch {
    return Option.none();
  }
}

/** The cursor a page names: the object's own keyset position, carried opaquely to the client. */
const Cursor = Schema.Struct({
  updatedAt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
});

/** The cursor a page answered, as the client passes it back: base64url, not the object's JSON. */
function encodeCursor(cursor: { readonly updatedAt: number; readonly number: number }): string {
  return btoa(JSON.stringify({ updatedAt: cursor.updatedAt, number: cursor.number }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The position a `cursor` query named, or undefined when it is not one these routes answered. */
function decodeCursor(
  value: string,
): { readonly updatedAt: number; readonly number: number } | undefined {
  if (value.length === 0 || value.length > CURSOR_MAX || !/^[A-Za-z0-9_-]+$/.test(value))
    return undefined;

  try {
    const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const decoded = Schema.decodeUnknownOption(Cursor)(JSON.parse(json));

    return Option.isSome(decoded) ? decoded.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One project as `GET /api/projects` answers it. `objectName` is not here on purpose: it is where a
 * caller inside the Worker finds a project's issues, not something the web app needs, and not
 * reading it is what lets a directory written by step 1 (which answered no such field) decode here
 * unchanged.
 */
const AnsweredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,
});

/**
 * The directory's list answer as this API reads it. Every field here was answered by step 1 as
 * well, and a field this build has no use for is ignored, so an older directory's answer decodes;
 * an answer whose fields this build cannot read is refused here, before it reaches a client.
 * Exported so a test can pin both halves of that.
 */
export const ProjectsAnswer = Schema.Struct({
  projects: Schema.Array(AnsweredProject),
  /** The tracker's switch: absent from an answer written before it existed, and then off. */
  enabled: Schema.optional(Schema.Boolean),
});

export type ProjectView = {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly archived: boolean;
  readonly createdAt: number;
};

/**
 * One project as these routes answer it: a row of the list, a created or updated project, and the
 * record a rename or an archive answered. Its fields are what a `Projects` object stores for a
 * project, so the same function reads a directory answer and a write's answer.
 */
export function projectView(project: {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly archivedAt: number | null;
  readonly createdAt: number;
}): ProjectView {
  return {
    code: project.code,
    title: project.title,
    description: project.description,
    archived: project.archivedAt !== null,
    createdAt: project.createdAt,
  };
}

/**
 * The projects in a decoded list answer, with archived ones filtered out unless they were asked
 * for.
 *
 * The filter is here rather than left to `includeArchived`: step 1's `listProjects` takes no
 * argument and always listed every row, so a directory still on that code answers an archived
 * project the route must not show.
 */
export function projectViews(
  answer: typeof ProjectsAnswer.Type,
  includeArchived: boolean,
): ProjectView[] {
  return answer.projects
    .filter((project) => includeArchived || project.archivedAt === null)
    .map(projectView);
}

/** The counts a project's header shows, as the project object answers them. */
const AnsweredCounts = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
  epics: Schema.Finite,
});

export type CountsView = typeof AnsweredCounts.Type;

/**
 * One issue as this API answers it: the object's own record, pinned as this API's published shape,
 * so a later object field arrives only when a step adds it here. Stored text is passed through as
 * it was stored: no masking, trimming or escaping.
 */
const AnsweredIssue = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,
  epicNumber: Schema.NullOr(Schema.Finite),
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: Schema.String,
  statusBy: Schema.NullOr(Schema.String),
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  doneAt: Schema.NullOr(Schema.Finite),
});

/** One comment as this API answers it. */
const AnsweredComment = Schema.Struct({
  id: Schema.Finite,
  itemKind: Schema.String,
  itemNumber: Schema.Finite,
  body: Schema.String,
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
});

/** One pull request linked to an issue, as the last read of it left it. */
const AnsweredPull = Schema.Struct({
  repository: Schema.String,
  number: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
});

/**
 * A page of issues. `counts` is optional because an object older than the header's field answers
 * none, and `nextAfter` because an object older than the cursor answers no next position; both
 * exist in every version that answers `listIssues` at all, so this reads the shape a past-or-future
 * answer may have rather than making a claim about today.
 */
export const IssuePageAnswer = Schema.Struct({
  issues: Schema.Array(AnsweredIssue),
  counts: Schema.optional(AnsweredCounts),
  nextAfter: Schema.optional(Schema.NullOr(Cursor)),
});

export type IssuePageView = {
  readonly issues: typeof IssuePageAnswer.Type.issues;
  readonly counts?: CountsView;
  /** The next page's cursor, or null when this page is the last one the answer names. */
  readonly nextCursor: string | null;
};

/**
 * One issue as this API answers it. Its `code` and `key` are built from the directory's current
 * code, not from the copy the project object keeps for display: between a rename and the sync that
 * reaches that object its own answer still spells the retired code, and one answer must never mix
 * two codes (`ZENO` in the envelope and `ACME-1` in a row).
 */
function issueView(issue: (typeof IssuePageAnswer.Type.issues)[number], code: string) {
  return { ...issue, code, key: `${code}-${issue.number}` };
}

/** A page of issues as this API answers it: every id under the current code, and the cursor. */
export function issuePageViews(answer: typeof IssuePageAnswer.Type, code: string): IssuePageView {
  const { counts, nextAfter } = answer;

  return {
    issues: answer.issues.map((issue) => issueView(issue, code)),
    ...(counts !== undefined && { counts }),
    nextCursor: nextAfter === undefined || nextAfter === null ? null : encodeCursor(nextAfter),
  };
}

/**
 * One issue with its thread. `pulls` and `nextAfter` are optional for the same reason `counts` is:
 * an answer from another version may not carry them, and an absent field is read as none rather
 * than invented.
 */
export const ThreadAnswer = Schema.Struct({
  issue: AnsweredIssue,
  comments: Schema.Array(AnsweredComment),
  pulls: Schema.optional(Schema.Array(AnsweredPull)),
  nextAfter: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
});

export type IssueThreadView = {
  readonly issue: typeof ThreadAnswer.Type.issue;
  readonly comments: typeof ThreadAnswer.Type.comments;
  readonly pulls: readonly (typeof AnsweredPull.Type)[];
  /** The comment id a later comment page starts after, or null when there is no later page. */
  readonly nextCommentId: number | null;
};

/** One issue and its thread as this API answers it, with the issue's id under the current code. */
export function issueThreadViews(answer: typeof ThreadAnswer.Type, code: string): IssueThreadView {
  return {
    issue: issueView(answer.issue, code),
    comments: answer.comments,
    pulls: answer.pulls ?? [],
    nextCommentId: answer.nextAfter ?? null,
  };
}

/** A directory's `resolve` answer: the code to use now, and the object holding the project. */
const ResolvedProject = Schema.Struct({ code: Schema.String, objectName: Schema.String });

/**
 * The project a code names, resolved through the directory: a renamed code still finds its project,
 * and the answer names the code the client should use now.
 *
 * The directory is the only place a code becomes an object, so an answer that does not name one is
 * a 503: after a rename the object's name cannot be derived from the code, and guessing it would
 * read some other project's (empty) object. A directory still on step 1's code has no `resolve` at
 * all, which `callProjects` answers as the same 503.
 */
async function resolveProject(
  c: Context<{ Bindings: Env }>,
  code: string,
): Promise<Read<{ readonly code: string; readonly objectName: string }>> {
  const read = await callProjects("project.resolve", "Project not found", () =>
    directory(c).resolve({ code }),
  );

  if (!read.ok) return read;

  const resolved = Schema.decodeUnknownOption(ResolvedProject)(read.value);

  // A name this class does not answer as a project object is refused before it is reached: an
  // answer naming anything else is not one this route can use.
  if (Option.isNone(resolved) || !isProjectObjectName(resolved.value.objectName))
    return { ok: false, status: 503, error: UNAVAILABLE };

  return { ok: true, value: { code: resolved.value.code, objectName: resolved.value.objectName } };
}

/** `archived` from the query, or the body of its 400. */
function archivedQuery(
  c: Context<{ Bindings: Env }>,
): { includeArchived: boolean } | { error: string } {
  const archived = c.req.query("archived");

  if (archived === undefined || archived === "0") return { includeArchived: false };

  if (archived === "1") return { includeArchived: true };

  return { error: ARCHIVED_RULE };
}

/** The page of issues a request asks for, or the body of its 400, parsed before any object is read. */
function issuePageQuery(c: Context<{ Bindings: Env }>):
  | {
      query: {
        status?: IssueStatus;
        limit: number;
        after?: { readonly updatedAt: number; readonly number: number };
      };
    }
  | { error: string } {
  const status = c.req.query("status");
  const limit = c.req.query("limit");
  const cursor = c.req.query("cursor");

  const wanted = status === undefined ? undefined : STATUSES.get(status);

  if (status !== undefined && wanted === undefined) return { error: STATUS_RULE };

  let page = ISSUE_PAGE;

  if (limit !== undefined) {
    if (!NUMBER_PARAM.test(limit)) return { error: LIMIT_RULE };

    page = Math.min(Number(limit), ISSUE_PAGE_MAX);
  }

  const after = cursor === undefined ? undefined : decodeCursor(cursor);

  if (cursor !== undefined && after === undefined) return { error: CURSOR_RULE };

  return {
    query: {
      ...(wanted !== undefined && { status: wanted }),
      limit: page,
      ...(after !== undefined && { after }),
    },
  };
}

/** The issue number a path names, or undefined when it is not one these routes accept. */
function issueNumberParam(value: string): number | undefined {
  const number = NUMBER_PARAM.test(value) ? Number(value) : Number.NaN;

  return Number.isSafeInteger(number) && number >= 1 ? number : undefined;
}

/**
 * `GET /api/projects`: every project, and an archived one only when `?archived=1` asks for it.
 *
 * A read, so it creates nothing — the general project included: `ensureGeneralProject` is the write
 * that files the first item in `GEN` (a later step), not a read's side effect, and it claims a
 * request id every time it is called, so a GET that called it would append a write per read.
 */
projectsRoutes.get("/api/projects", async (c) => {
  // One call answers both the list and the switch. It always asks for archived rows and filters
  // them here, so an object that does not know the argument (step 1 took none and listed every row)
  // answers this route the same way a current one does.
  const read = await callProjects("projects.list", "Not found", () =>
    directory(c).listProjects({ includeArchived: true }),
  );

  if (!read.ok) {
    // A list that failed cannot say whether the tracker was ever on, so the switch is asked on its
    // own before answering: a deployment that never enabled the tracker keeps the unmatched-path
    // 404, and only a failure after the switch confirms it is on becomes the 503. The extra call is
    // paid on this path only; a list that answered carries the switch in its own answer.
    if (!(await trackerOn(c))) return c.notFound();

    return c.json({ error: read.error }, read.status);
  }

  const decoded = Schema.decodeUnknownOption(ProjectsAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "projects.list");

  // Off — an object from the build before the switch existed answers no `enabled` at all — is the
  // unmatched-path answer, decided before the query is read: what does not exist parses nothing.
  if (decoded.value.enabled !== true) return c.notFound();

  const archived = archivedQuery(c);

  if ("error" in archived) return c.json({ error: archived.error }, 400);

  return c.json({ projects: projectViews(decoded.value, archived.includeArchived) });
});

/**
 * `GET /api/projects/:code/issues`: one page of a project's issues, newest update first
 * (`updated_at DESC, number DESC`), with the counts its header shows.
 *
 * The page is the object's own keyset paging: `nextCursor` is opaque, and passing it back as
 * `cursor` continues the traversal. Nothing already returned comes back, because a row only ever
 * moves up. The order is by last activity, though, so an issue that gains activity while it is
 * still unread moves above the cursor and this traversal misses it: it is at the top of the next
 * read from page one. The answer names the project's current code, so a client that used a retired
 * one can correct its URL.
 */
projectsRoutes.get("/api/projects/:code/issues", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const page = issuePageQuery(c);

  if ("error" in page) return c.json({ error: page.error }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const read = await callProjects("issues.list", "Project not found", () =>
    c.env.PROJECTS.getByName(project.value.objectName).listIssues(page.query),
  );

  if (!read.ok) return c.json({ error: read.error }, read.status);

  const decoded = Schema.decodeUnknownOption(IssuePageAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "issues.list");

  const answered = issuePageViews(decoded.value, project.value.code);

  return c.json({
    code: project.value.code,
    issues: answered.issues,
    ...(answered.counts !== undefined && { counts: answered.counts }),
    nextCursor: answered.nextCursor,
  });
});

/**
 * `GET /api/projects/:code/issues/:number`: one issue, its epic number, its linked pull requests and
 * one bounded page of its comments.
 *
 * The thread's comments are one page of 50 here — paging them is a later step — and
 * `nextCommentId` is the comment id such a page would start after, or null when there is no more.
 */
projectsRoutes.get("/api/projects/:code/issues/:number", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");
  const number = c.req.param("number");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(number);

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const read = await callProjects("issue.read", "Issue not found", () =>
    c.env.PROJECTS.getByName(project.value.objectName).getIssue({
      number: issueNumber,
      limit: COMMENT_PAGE,
    }),
  );

  if (!read.ok) return c.json({ error: read.error }, read.status);

  const decoded = Schema.decodeUnknownOption(ThreadAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "issue.read");

  const answered = issueThreadViews(decoded.value, project.value.code);

  return c.json({
    code: project.value.code,
    issue: answered.issue,
    comments: answered.comments,
    pulls: answered.pulls,
    nextCommentId: answered.nextCommentId,
  });
});

/** The tracker's switch as the directory holds it, and as its two routes answer it. */
const SettingsAnswer = Schema.Struct({ enabled: Schema.Boolean });

/** What `PUT /api/settings/projects` answers when its body is not exactly `{ enabled: boolean }`. */
const SETTINGS_RULE = "Expected { enabled: boolean }";

/** The switch from one directory call: its value, or the refusal the route answers. */
async function currentSetting(
  c: Context<{ Bindings: Env }>,
): Promise<{ readonly ok: true; readonly enabled: boolean } | Refused> {
  const read = await callWrite("projects.settings", () => directory(c).settings());

  if (!read.ok) return read;

  const decoded = Schema.decodeUnknownOption(SettingsAnswer)(read.value);

  if (Option.isNone(decoded)) {
    console.error("projects_answer_unreadable", "projects.settings");

    return { ok: false, status: 503, error: UNAVAILABLE };
  }

  return { ok: true, enabled: decoded.value.enabled };
}

/**
 * `GET /api/settings/projects`: whether the tracker is on, and the one answer that works while it is
 * off — this and the PUT are how it gets turned on, so neither is gated by the switch the way every
 * `/api/projects…` route is.
 *
 * One read-only call on the directory and none on a project object. An object that cannot answer (a
 * storage failure, or one still running the previous version, which has no `settings` at all) is a
 * clean 503: unlike the tracker's own routes, this one must not report "off" when it cannot tell.
 */
projectsRoutes.get("/api/settings/projects", async (c) => {
  const setting = await currentSetting(c);

  if (!setting.ok) return c.json({ error: setting.error }, setting.status);

  return c.json({ enabled: setting.enabled });
});

/**
 * `PUT /api/settings/projects`: turn the tracker's routes on or off, and the only way to change the
 * switch.
 *
 * Turning it ON also creates the general project (`GEN`) once, so the first screen of a tracker
 * nobody has written to yet is never empty. It is asked only on the transition from off to on: a
 * repeated PUT answers the switch without claiming another request id, and `ensureGeneralProject`
 * answers the project it finds rather than minting a second one. `GEN` is filed before the switch
 * says on, so an ensure that fails leaves the tracker off and the request retryable.
 *
 * Calls: two on the directory (the switch, the write) and a third (`ensureGeneralProject`) only when
 * this request turns it on; none on a project object.
 */
projectsRoutes.put("/api/settings/projects", async (c) => {
  const wanted = await readBody(c, SettingsAnswer, true);

  if (Option.isNone(wanted)) return c.json({ error: SETTINGS_RULE }, 400);

  const setting = await currentSetting(c);

  if (!setting.ok) return c.json({ error: setting.error }, setting.status);

  if (wanted.value.enabled && !setting.enabled) {
    const general = await callWrite("projects.ensureGeneral", () =>
      directory(c).ensureGeneralProject(Date.now(), {
        requestId: crypto.randomUUID(),
        ownerSession: OWNER,
      }),
    );

    if (!general.ok) return c.json({ error: general.error }, general.status);

    // An answer this build cannot read is not proof the general project exists, so the switch is not
    // written: the tracker must never read on with no general project behind it.
    if (Option.isNone(Schema.decodeUnknownOption(ProjectAnswer)(general.value)))
      return unreadable(c, "projects.ensureGeneral");
  }

  const saved = await callWrite("projects.setSettings", () =>
    directory(c).setSettings({ enabled: wanted.value.enabled }),
  );

  if (!saved.ok) return c.json({ error: saved.error }, saved.status);

  const decoded = Schema.decodeUnknownOption(SettingsAnswer)(saved.value);

  if (Option.isNone(decoded)) return unreadable(c, "projects.setSettings");

  // The switch is not one project's data: no code to name, so every open feed refetches.
  announceProjects(c);

  return c.json({ enabled: decoded.value.enabled });
});

/**
 * `GET /api/projects/events`: the tracker's own live-update WebSocket, served by the directory
 * object (`Projects.fetch`), not by `owner`.
 *
 * Off, this is the unmatched-path 404 every tracker route answers, after the same one read-only
 * switch call and with no socket opened. On, the upgrade is forwarded to the directory object,
 * which re-checks its own switch, keeps at most its own bound of hibernatable sockets and refuses
 * the rest with a 429; the Worker forwards that answer unchanged. Same-origin is enforced here, as
 * `/api/events` does, because a WebSocket handshake is not covered by CORS.
 *
 * Every event is `{"type":"projects","version","codes"}`: `codes` are the projects whose data
 * changed, and its absence means "the tracker changed, refetch what you show". Events are only
 * sent by a successful tracker write; reads announce nothing. A client that reconnects has missed
 * what arrived while it was away, so it refetches on open.
 *
 * Calls: one read-only call on the directory for the switch, then the upgrade request on the same
 * object. No `owner`, and no project object.
 */
projectsRoutes.get("/api/projects/events", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const origin = c.req.header("Origin");

  if (origin && origin !== new URL(c.req.url).origin)
    return c.json({ error: "Cross-origin WebSocket connections are forbidden" }, 403);

  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);

  try {
    return await c.env.PROJECTS.getByName(DIRECTORY).fetch(
      new Request("https://projects/events", { headers: { Upgrade: "websocket" } }),
    );
  } catch (cause) {
    // An object from the build before this feed existed has no fetch handler for it: a client
    // treats this like any failed handshake and retries on its own schedule, and no write fails.
    console.error("projects_feed_failed", exceptionDetails(cause).message);

    return c.notFound();
  }
});

/** A created or updated project, as the directory answers it. Exported so a test pins the skew cases. */
export const ProjectAnswer = Schema.Struct({ project: AnsweredProject });

/**
 * A rename's answer: the project as the directory now holds it — with the object that holds its
 * data, which the route needs for the second, idempotent `setCode` call — and the revision that call
 * carries. Step 2's `renameProjectCode` answers both, so this decodes the deployed code's answer and
 * refuses one it cannot use as the app's 503.
 */
export const RenameAnswer = Schema.Struct({
  project: Schema.Struct({ ...AnsweredProject.fields, objectName: Schema.String }),
  codeRevision: Schema.Finite,
});

const CREATE_PROJECT_RULE =
  "Expected { code: string, title: string, description?: string, requestId: UUID }";

/**
 * A project create's body: the shape of it. What the code, title and description must BE (the
 * code's spelling, a reserved code, the 200 and 4,000 character caps, well-formed text) is the
 * object's, and its refusal is the route's 400.
 */
const CreateProjectBody = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UPDATE_PROJECT_RULE =
  "Expected { title?: string, description?: string or null (null clears it), requestId: UUID }";

/** A project update: both fields optional, so a call that changes nothing is a no-op answer. */
const UpdateProjectBody = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  requestId: Schema.String.check(Schema.isUUID()),
});

const REQUEST_RULE = "Expected { requestId: UUID }";

/** The body of a call that changes no field of a project: archive and unarchive. */
const RequestBody = Schema.Struct({ requestId: Schema.String.check(Schema.isUUID()) });

const RENAME_RULE = "Expected { newCode: string, requestId: UUID }";

const RenameBody = Schema.Struct({
  newCode: Schema.String,
  requestId: Schema.String.check(Schema.isUUID()),
});

const CREATE_ISSUE_RULE =
  "Expected { title: string, description?: string, status?: `needs you` | `in review` | `done`, epic?: positive integer, requestId: UUID }";

/** An issue's create body; `epic` is the object's `epicNumber`. */
const CreateIssueBody = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  /** The stored spelling a record answers with, not the query's `needs-you`. */
  status: Schema.optional(Schema.Literals(["needs you", "in review", "done"])),
  epic: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UPDATE_ISSUE_RULE =
  "Expected { title?: string, description?: string or null (null clears it), status?: `needs you` | `in review` | `done`, comment?: string, requestId: UUID }";

/**
 * An issue update. A move to `needs you` needs a `comment` in the same call — the object's one
 * transition that has to explain itself — and this route neither restates that rule nor writes one
 * on the caller's behalf: the object refuses the move and its message is the 400.
 */
const UpdateIssueBody = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.Literals(["needs you", "in review", "done"])),
  comment: Schema.optional(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const COMMENT_RULE = "Expected { text: string, requestId: UUID }";

/** A comment's body: the API's `text` is the object's `body`. */
const CommentBody = Schema.Struct({
  text: Schema.String,
  requestId: Schema.String.check(Schema.isUUID()),
});

/** A created issue, an updated one with the comment it may have written, and one comment. */
const IssueAnswer = Schema.Struct({ issue: AnsweredIssue });

const IssueUpdateAnswer = Schema.Struct({
  issue: AnsweredIssue,
  comment: Schema.NullOr(AnsweredComment),
});

const CommentAnswer = Schema.Struct({ comment: AnsweredComment });

/**
 * `POST /api/projects`: claim a code for a new project.
 *
 * One write on the directory, after the switch: the row and the answer's request id are one
 * transaction there, so a retried request — the same `requestId` whatever its body now says — gets
 * the answer the first call wrote and never a second project. A code another project holds, or one
 * a rename retired, is the object's 409; a code that is not 3 to 6 letters, or is reserved, is its
 * 400. Nothing is created in the project's own object here: its tables are made by its first call.
 *
 * Calls: two on the directory (the switch, the create) and none on a project object.
 */
projectsRoutes.post("/api/projects", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const input = await readBody(c, CreateProjectBody);

  if (Option.isNone(input)) return c.json({ error: CREATE_PROJECT_RULE }, 400);

  const write = await callWrite("projects.create", () =>
    directory(c).createProject(Date.now(), {
      code: input.value.code,
      title: input.value.title,
      ...(input.value.description !== undefined && { description: input.value.description }),
      requestId: input.value.requestId,
    }),
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(ProjectAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "projects.create");

  announceProjects(c, [answer.value.project.code]);

  return c.json({ project: projectView(answer.value.project) }, 201);
});

/**
 * `PATCH /api/projects/:code`: change a project's title, its description (`null` clears it), or
 * both. Its code is what `/rename` changes and the two are deliberately separate calls; a call that
 * changes nothing is a no-op answer, not an error, and still claims its request id.
 *
 * The code may be one a rename retired: the directory resolves an alias, so an old URL keeps
 * working and the answer names the code to use now.
 *
 * Calls: two on the directory (the switch, the update) and none on a project object.
 */
projectsRoutes.patch("/api/projects/:code", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, UpdateProjectBody);

  if (Option.isNone(input)) return c.json({ error: UPDATE_PROJECT_RULE }, 400);

  const write = await callWrite(
    "projects.update",
    () =>
      directory(c).updateProject(Date.now(), {
        code,
        ...(input.value.title !== undefined && { title: input.value.title }),
        ...(input.value.description !== undefined && { description: input.value.description }),
        requestId: input.value.requestId,
      }),
    "Project not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(ProjectAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "projects.update");

  announceProjects(c, [answer.value.project.code]);

  return c.json({ project: projectView(answer.value.project) });
});

/**
 * `POST /api/projects/:code/archive` and `/unarchive`: hide a project from the tray, or show it
 * again. Archiving hides a project; it does not close its tracker, so an archived project's issues
 * stay readable and writable.
 *
 * Both are the directory's own idempotent write — archiving an archived project keeps the moment it
 * happened, unarchiving a live one keeps it live — so each answers the row as it stands.
 *
 * Calls: two on the directory (the switch, the write) and none on a project object.
 */
async function setArchived(c: Context<{ Bindings: Env }>, archive: boolean) {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (code === undefined || !isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, RequestBody);

  if (Option.isNone(input)) return c.json({ error: REQUEST_RULE }, 400);

  const operation = archive ? "projects.archive" : "projects.unarchive";
  const request = { code, requestId: input.value.requestId };

  const write = await callWrite(
    operation,
    () =>
      archive
        ? directory(c).archiveProject(Date.now(), request)
        : directory(c).unarchiveProject(Date.now(), request),
    "Project not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(ProjectAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, operation);

  announceProjects(c, [answer.value.project.code]);

  return c.json({ project: projectView(answer.value.project) });
}

projectsRoutes.post("/api/projects/:code/archive", (c) => setArchived(c, true));

projectsRoutes.post("/api/projects/:code/unarchive", (c) => setArchived(c, false));

/** The namespace a rename's internal `setCode` request id is named in: not a client's to choose. */
const SYNC_NAMESPACE = "dolly/projects/rename-sync";

/**
 * The request id the rename's `setCode` sync claims: a name-based UUID (version 5) over the object
 * and the revision the rename answered.
 *
 * The client's own `requestId` cannot carry it. A client is free to spend one id on an issue write
 * and then on a rename, and an id the project object already recorded for another kind would turn a
 * rename that has already committed in the directory into a 409, with the object never synced and
 * every retry hitting the same conflict. This id is derived rather than random: it is the same for
 * the same sync, so a retried rename replays it instead of recording a second one.
 *
 * "A namespace no client id shares" is a convention, not something enforced: these routes are the
 * owner's alone, and a client that sent exactly this UUID for this object would have to derive it
 * the same way. With the same revision such a request replays this very sync (harmless); with
 * another kind it is the owner's own self-inflicted 409, never another user's doing.
 */
async function syncRequestId(objectName: string, revision: number): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-1",
      new TextEncoder().encode(`${SYNC_NAMESPACE}:${objectName}:${revision}`),
    ),
  );

  // Version 5 (name-based) and the RFC 4122 variant bits, then the usual 8-4-4-4-12 spelling: the
  // form both this schema and the object's `RequestId` accept.
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * `POST /api/projects/:code/rename`: give a project a new code without moving a byte of its data.
 * Numbers, comments and links stay with the object; only the visible id moves, and every retired
 * code keeps resolving to the project (`ACME-12` is `ZENO-12`).
 *
 * A rename is two calls in the objects: the directory's own, and the `setCode` that tells the
 * project object which code it now answers under, carrying the revision the rename answered so a
 * delayed sync cannot undo a newer rename. The project object's display code is not what this API
 * answers with — every id here comes from the directory — but a lost sync would leave the object
 * describing itself under the retired code, so the route makes it.
 *
 * A rename to the code the project already has answers the revision the project is at — 0 only for a
 * project never renamed — and writes nothing in the directory. The route still makes the sync when
 * that revision is 1 or more: it is idempotent, changes nothing, and it is what repairs a sync a
 * previous attempt lost after the directory had committed the rename.
 *
 * Calls: two on the directory (the switch, the rename) and one on the project object (`setCode`)
 * when the answer's revision is 1 or more; none for a project never renamed and renamed to itself.
 */
projectsRoutes.post("/api/projects/:code/rename", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, RenameBody);

  if (Option.isNone(input)) return c.json({ error: RENAME_RULE }, 400);

  const write = await callWrite(
    "projects.rename",
    () =>
      directory(c).renameProjectCode(Date.now(), {
        code,
        newCode: input.value.newCode,
        requestId: input.value.requestId,
      }),
    "Project not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(RenameAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "projects.rename");

  const renamed = answer.value.project;

  // Clients may be showing the project under the code it had (the one this URL names) and will
  // show it under the new one: name both, and do it before the sync below so a failed sync still
  // tells them the code moved.
  announceProjects(c, [code.toUpperCase(), renamed.code]);

  if (answer.value.codeRevision >= 1) {
    // An answer this build cannot use never reaches an object: a name that is not a project object
    // would read some other project's data, and a code a sync could not carry is not one.
    if (!isProjectCode(renamed.code) || !isProjectObjectName(renamed.objectName))
      return unreadable(c, "projects.rename");

    const requestId = await syncRequestId(renamed.objectName, answer.value.codeRevision);

    const synced = await callWrite("projects.setCode", () =>
      c.env.PROJECTS.getByName(renamed.objectName).setCode(Date.now(), {
        code: renamed.code,
        revision: answer.value.codeRevision,
        requestId,
      }),
    );

    // The rename itself is done and would replay from the directory; a sync that failed is still
    // an object that could not answer, so the route says so and a retry converges on both.
    if (!synced.ok) return c.json({ error: synced.error }, synced.status);
  }

  return c.json({ project: projectView(renamed) });
});

/**
 * `POST /api/projects/:code/issues`: open an issue in a project.
 *
 * The project is resolved through the directory first, so a retired code still finds its issues and
 * every id in the answer is built from the code the directory uses now (never from the copy the
 * project object keeps for display). The author is the route's `OWNER`, never a field of the body.
 *
 * Calls: two on the directory (the switch, the resolve) and one on the project object (`createIssue`).
 */
projectsRoutes.post("/api/projects/:code/issues", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, CreateIssueBody);

  if (Option.isNone(input)) return c.json({ error: CREATE_ISSUE_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.create",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).createIssue(Date.now(), {
        title: input.value.title,
        ...(input.value.description !== undefined && { description: input.value.description }),
        ...(input.value.status !== undefined && { status: input.value.status }),
        ...(input.value.epic !== undefined && { epicNumber: input.value.epic }),
        author: OWNER,
        requestId: input.value.requestId,
      }),
    "Epic not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(IssueAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.create");

  announceProjects(c, [project.value.code]);

  return c.json(
    { code: project.value.code, issue: issueView(answer.value.issue, project.value.code) },
    201,
  );
});

/**
 * `PATCH /api/projects/:code/issues/:number`: change an issue's title, description (`null` clears
 * it) or status, and say why in the same call when the new status is `needs you`.
 *
 * The `by` a status change records is the route's `OWNER`. The comment the move to `needs you`
 * requires is the object's rule: this route passes `comment` through and answers the object's 400
 * when it is missing, so the rule exists in one place. The answer carries the issue and the comment
 * the call wrote, if it wrote one.
 *
 * Calls: two on the directory (the switch, the resolve) and one on the project object (`updateIssue`).
 */
projectsRoutes.patch("/api/projects/:code/issues/:number", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(c.req.param("number"));

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, UpdateIssueBody);

  if (Option.isNone(input)) return c.json({ error: UPDATE_ISSUE_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.update",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).updateIssue(Date.now(), {
        number: issueNumber,
        ...(input.value.title !== undefined && { title: input.value.title }),
        ...(input.value.description !== undefined && { description: input.value.description }),
        ...(input.value.status !== undefined && { status: input.value.status }),
        ...(input.value.comment !== undefined && { comment: input.value.comment }),
        by: OWNER,
        requestId: input.value.requestId,
      }),
    "Issue not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(IssueUpdateAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.update");

  announceProjects(c, [project.value.code]);

  return c.json({
    code: project.value.code,
    issue: issueView(answer.value.issue, project.value.code),
    comment: answer.value.comment,
  });
});

/**
 * `POST /api/projects/:code/issues/:number/comments`: say something on an issue, which also makes
 * the issue the most recently active in its project.
 *
 * The API's `text` is the object's `body`, and the author is the route's `OWNER`.
 *
 * Calls: two on the directory (the switch, the resolve) and one on the project object (`addComment`).
 */
projectsRoutes.post("/api/projects/:code/issues/:number/comments", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(c.req.param("number"));

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, CommentBody);

  if (Option.isNone(input)) return c.json({ error: COMMENT_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.comment",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).addComment(Date.now(), {
        itemKind: "issue",
        itemNumber: issueNumber,
        body: input.value.text,
        author: OWNER,
        requestId: input.value.requestId,
      }),
    "Issue not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(CommentAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.comment");

  announceProjects(c, [project.value.code]);

  return c.json({ code: project.value.code, comment: answer.value.comment }, 201);
});
