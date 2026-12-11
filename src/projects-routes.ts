import { Hono, type Context } from "hono";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { exceptionDetails } from "./diagnostics";
import { rpc } from "./operations";
import { DIRECTORY, isProjectCode, isProjectObjectName, type IssueStatus } from "./projects";
import type { Env } from "./env";

/**
 * The issue tracker's read API: `GET /api/projects…`, the first thing that calls the `Projects`
 * objects (src/projects.ts).
 *
 * Every route is read-only. It reads the directory object named `projects` and, through the
 * directory's `resolve`, one `project-<CODE>` object; nothing here creates, updates or archives a
 * project, an issue, a comment or a link. `owner` is not on the path at all: the switch that turns
 * these routes on lives in the directory's own `meta` table, so a tracker request costs `owner`
 * nothing, and `Projects` is called directly for everything a route answers.
 *
 * Off, the tracker does not exist: every path under `/api/projects` answers exactly what a path the
 * Worker does not know answers, after one read-only call on the directory and none at all on a
 * `project-<CODE>` object. On, a bad code, number, cursor, status or limit is a 400 answered before
 * any object is asked, a missing project or issue is a 404, and an object that cannot answer (a
 * storage failure, or an object still running a previous version for a few minutes after a deploy)
 * is a 503 — never a 500, and never a stack.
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
    .map((project) => ({
      code: project.code,
      title: project.title,
      description: project.description,
      archived: project.archivedAt !== null,
      createdAt: project.createdAt,
    }));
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

  const issueNumber = NUMBER_PARAM.test(number) ? Number(number) : Number.NaN;

  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1)
    return c.json({ error: NUMBER_RULE }, 400);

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
