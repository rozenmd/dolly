import { Hono, type Context } from "hono";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { exceptionDetails } from "./diagnostics";
import { DIRECTORY, isProjectCode, isProjectObjectName, type IssueStatus } from "./projects";
import type { Env } from "./env";

/**
 * The issue tracker's read API: `GET /api/projects…`, the first thing that calls the `Projects`
 * objects (src/projects.ts).
 *
 * Every route is read-only. It reads the directory object named `projects` and, through the
 * directory's `resolve`, one `project-<CODE>` object; nothing here creates, updates or archives a
 * project, an issue, a comment or a link. The tracker's data never passes through `owner`, whose
 * only part in these routes is the switch: the Worker asks `owner` whether the tracker is on
 * (`trackerOn`) and calls `Projects` directly for everything else.
 *
 * Off, the tracker does not exist: every path under `/api/projects` is the app's plain 404 and no
 * `Projects` object is named. On, a bad code, number, cursor, status or limit is a 400 answered
 * before any object is asked, a missing project or issue is a 404, and an object that cannot answer
 * (a storage failure, or an object still running a previous version for a few minutes after a
 * deploy) is a 503 — never a 500, and never a stack.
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

const LIMIT_RULE = `Expected limit from 1 to ${ISSUE_PAGE_MAX}`;

const ARCHIVED_RULE = "Expected archived=1";

/** The refusal a tracker route answers when the switch is off: the tracker does not exist. */
const NOT_FOUND = { error: "Not found" } as const;

/** What a route answers when an object could not answer: a 503, never a 500 with a stack. */
const UNAVAILABLE = "The issue tracker is unavailable right now";

/**
 * Whether the tracker's routes answer: the stored switch, read from `owner` — where every setting
 * lives — once per request to `/api/projects…` and never anywhere else. No other route reads it, so
 * no other request pays for it.
 *
 * A read that fails (a storage failure, an `owner` still running a version without the switch)
 * leaves the tracker off: it can only be on if it says so, and a broken read must not answer a
 * tracker request at all. That is the same 404 as a switch that is off, so nothing leaks from it.
 */
async function trackerOn(c: Context<{ Bindings: Env }>): Promise<boolean> {
  try {
    return (await c.env.AGENT.getByName("owner").projects()).enabled === true;
  } catch (cause) {
    console.error("projects_switch_unreadable", exceptionDetails(cause).message);

    return false;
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
    return { ok: true, value: await run() };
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
 * reading it is what lets a directory written by step 1 (which answered no such field) answer this
 * route unchanged.
 */
const AnsweredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,
});

const AnsweredProjects = Schema.Struct({ projects: Schema.Array(AnsweredProject) });

export type ProjectView = {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly archived: boolean;
  readonly createdAt: number;
};

/**
 * The projects in a directory's list answer, or undefined when the answer cannot be read at all.
 *
 * Archived projects are filtered here rather than left to `includeArchived`: step 1's
 * `listProjects` takes no argument and always listed every row, so a directory still on that code
 * answers an archived project the route must not show. Exported so the version-skew test can feed
 * it an answer an older object wrote, which no object running this code would produce.
 */
export function projectViews(
  answer: unknown,
  includeArchived: boolean,
): ProjectView[] | undefined {
  const decoded = Schema.decodeUnknownOption(AnsweredProjects)(answer);

  if (Option.isNone(decoded)) return undefined;

  return decoded.value.projects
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

/** One issue, a comment or a linked pull: stored fields, forwarded as the object answered them. */
const AnsweredRecord = Schema.Record(Schema.String, Schema.Unknown);

/**
 * A page of issues. `counts` is optional because an object older than the header's field answers
 * none, and `nextAfter` because an object older than the cursor answers no next position; both
 * exist in every version that answers `listIssues` at all, so this reads the shape a past-or-future
 * answer may have rather than making a claim about today.
 */
const AnsweredIssuePage = Schema.Struct({
  issues: Schema.Array(AnsweredRecord),
  counts: Schema.optional(AnsweredCounts),
  nextAfter: Schema.optional(Schema.NullOr(Cursor)),
});

export type IssuePageView = {
  readonly issues: readonly Record<string, unknown>[];
  readonly counts?: CountsView;
  /** The next page's cursor, or null when this page is the last one the answer names. */
  readonly nextCursor: string | null;
};

/** A page of issues, or undefined when the answer cannot be read at all. */
export function issuePageViews(answer: unknown): IssuePageView | undefined {
  const decoded = Schema.decodeUnknownOption(AnsweredIssuePage)(answer);

  if (Option.isNone(decoded)) return undefined;

  const { counts, nextAfter } = decoded.value;

  return {
    issues: decoded.value.issues,
    ...(counts !== undefined && { counts }),
    nextCursor: nextAfter === undefined || nextAfter === null ? null : encodeCursor(nextAfter),
  };
}

/**
 * One issue with its thread. `pulls` and `nextAfter` are optional for the same reason `counts` is:
 * an answer from another version may not carry them, and an absent field is read as none rather
 * than invented.
 */
const AnsweredThread = Schema.Struct({
  issue: AnsweredRecord,
  comments: Schema.Array(AnsweredRecord),
  pulls: Schema.optional(Schema.Array(AnsweredRecord)),
  nextAfter: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
});

export type IssueThreadView = {
  readonly issue: Record<string, unknown>;
  readonly comments: readonly Record<string, unknown>[];
  readonly pulls: readonly Record<string, unknown>[];
  /** The comment id a later comment page starts after, or null when there is no later page. */
  readonly nextCommentId: number | null;
};

/** One issue and its thread, or undefined when the answer cannot be read at all. */
export function issueThreadViews(answer: unknown): IssueThreadView | undefined {
  const decoded = Schema.decodeUnknownOption(AnsweredThread)(answer);

  if (Option.isNone(decoded)) return undefined;

  return {
    issue: decoded.value.issue,
    comments: decoded.value.comments,
    pulls: decoded.value.pulls ?? [],
    nextCommentId: decoded.value.nextAfter ?? null,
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
    c.env.PROJECTS.getByName(DIRECTORY).resolve({ code }),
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
  if (!(await trackerOn(c))) return c.json(NOT_FOUND, 404);

  const archived = archivedQuery(c);

  if ("error" in archived) return c.json({ error: archived.error }, 400);

  const read = await callProjects("projects.list", "Not found", () =>
    c.env.PROJECTS.getByName(DIRECTORY).listProjects({
      includeArchived: archived.includeArchived,
    }),
  );

  if (!read.ok) return c.json({ error: read.error }, read.status);

  const projects = projectViews(read.value, archived.includeArchived);

  if (projects === undefined) return unreadable(c, "projects.list");

  return c.json({ projects });
});

/**
 * `GET /api/projects/:code/issues`: one page of a project's issues, newest update first
 * (`updated_at DESC, number DESC`), with the counts its header shows.
 *
 * The page is the object's own keyset paging: `nextCursor` is opaque, and passing it back as
 * `cursor` continues the traversal without repeating an issue or skipping one. The answer names the
 * project's current code, so a client that used a retired one can correct its URL.
 */
projectsRoutes.get("/api/projects/:code/issues", async (c) => {
  if (!(await trackerOn(c))) return c.json(NOT_FOUND, 404);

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

  const answered = issuePageViews(read.value);

  if (answered === undefined) return unreadable(c, "issues.list");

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
  if (!(await trackerOn(c))) return c.json(NOT_FOUND, 404);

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

  const answered = issueThreadViews(read.value);

  if (answered === undefined) return unreadable(c, "issue.read");

  return c.json({
    code: project.value.code,
    issue: answered.issue,
    comments: answered.comments,
    pulls: answered.pulls,
    nextCommentId: answered.nextCommentId,
  });
});
