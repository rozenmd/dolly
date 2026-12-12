import { Hono, type Context } from "hono";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DEV_SEED_HEADER, SIGNED_OUT_ELSEWHERE, SID, SID_HEADER } from "./auth-contract";
import { resolveSignIn } from "./auth-request";
import { checkSocketHost, socketHostName } from "./socket-sign-in";
import { devSignedIn } from "./dev-seed";
import { exceptionDetails } from "./diagnostics";
import { rpc } from "./operations";
import {
  CommentBody as CommentText,
  commentRequestIdFor,
  createNeedsYouCommentError,
  DIRECTORY,
  GENERAL_BOOTSTRAP_REQUEST,
  GENERAL_ARCHIVE_REFUSAL,
  GENERAL_OWNER_REFUSAL,
  isProjectCode,
  isProjectObjectName,
  TRACKER_OWNER,
  type IssueStatus,
} from "./projects";
import type { Env } from "./env";

export const projectsRoutes = new Hono<{ Bindings: Env }>();

const STATUSES: ReadonlyMap<string, IssueStatus> = new Map([
  ["needs-you", "needs you"],
  ["in-review", "in review"],
  ["done", "done"],
]);

const ISSUE_PAGE = 50;
const ISSUE_PAGE_MAX = 100;

const COMMENT_PAGE = 50;

const CURSOR_MAX = 120;

const NUMBER_PARAM = /^[1-9][0-9]*$/;

const CODE_RULE = "Expected a project code of 3 to 6 letters A-Z";

const NUMBER_RULE = "Expected an issue number of 1 or more";

const COMMENT_ID_RULE = "Expected a comment id of 1 or more";

const CURSOR_RULE = "Expected a cursor this route answered";

const STATUS_RULE = "Expected status=needs-you, in-review or done";

const LIMIT_RULE = `Expected a limit of at least 1 (it is clamped at ${ISSUE_PAGE_MAX})`;

const ARCHIVED_RULE = "Expected archived=1";

const UNAVAILABLE = "The issue tracker is unavailable right now";

const OWNER = TRACKER_OWNER;

const directory = (c: Context<{ Bindings: Env }>) => c.env.PROJECTS.getByName(DIRECTORY);

export async function trackerSwitch(
  run: () => Promise<{ readonly enabled?: boolean }>,
): Promise<boolean> {
  try {
    return (await run()).enabled === true;
  } catch (cause) {
    console.error("projects_switch_unreadable", exceptionDetails(cause).message);

    return false;
  }
}

async function trackerOn(c: Context<{ Bindings: Env }>): Promise<boolean> {
  return trackerSwitch(() =>
    Effect.runPromise(rpc("projects.settings", () => directory(c).settings())),
  );
}

function announceProjects(c: Context<{ Bindings: Env }>, codes?: readonly string[]): void {
  const announce = directory(c)
    .announceProjects(codes === undefined ? {} : { codes: [...codes] })
    .catch((cause) => {
      console.error("projects_announce_failed", exceptionDetails(cause).message);
    });

  try {
    c.executionCtx.waitUntil(announce);
  } catch {
    void announce;
  }
}

type Read<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly status: 404 | 503; readonly error: string };

const MISSING = / was not found$/;

async function callProjects<A>(
  operation: string,
  missing: string,
  run: () => Promise<A>,
): Promise<Read<A>> {
  try {
    return { ok: true, value: await Effect.runPromise(rpc(operation, run)) };
  } catch (cause) {
    const details = exceptionDetails(cause);

    if (MISSING.test(details.message)) return { ok: false, status: 404, error: missing };

    if (details.message.includes("The general project is archived"))
      return { ok: false, status: 503, error: details.message };

    console.error("projects_read_failed", operation, details.message);

    return { ok: false, status: 503, error: UNAVAILABLE };
  }
}

function unreadable(c: Context<{ Bindings: Env }>, operation: string) {
  console.error("projects_answer_unreadable", operation);

  return c.json({ error: UNAVAILABLE }, 503);
}

type Refused = {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 503;
  readonly error: string;
};

const INVALID_INPUT = /\(failed: | is a reserved project code$/;

const CONFLICT =
  /already exists$|was retired|already answered a `|already owns project|^Project `[A-Z]{3,6}` is archived;|^Only a reply that was not delivered can be retried$/;

async function callWrite<A>(
  operation: string,
  run: () => Promise<A>,
  missing?: string,
): Promise<{ readonly ok: true; readonly value: A } | Refused> {
  try {
    return { ok: true, value: await Effect.runPromise(rpc(operation, run)) };
  } catch (cause) {
    const { message } = exceptionDetails(cause);

    if (missing !== undefined && MISSING.test(message))
      return { ok: false, status: 404, error: missing };

    if (CONFLICT.test(message)) return { ok: false, status: 409, error: message };

    if (INVALID_INPUT.test(message)) return { ok: false, status: 400, error: message };

    if (message === GENERAL_ARCHIVE_REFUSAL) return { ok: false, status: 409, error: message };

    if (message === GENERAL_OWNER_REFUSAL) return { ok: false, status: 409, error: message };

    if (message.includes("The general project is archived"))
      return { ok: false, status: 503, error: message };

    console.error("projects_write_failed", operation, message);

    return { ok: false, status: 503, error: UNAVAILABLE };
  }
}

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

const Cursor = Schema.Struct({
  updatedAt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
});

function encodeCursor(cursor: { readonly updatedAt: number; readonly number: number }): string {
  return btoa(JSON.stringify({ updatedAt: cursor.updatedAt, number: cursor.number }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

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

const AnsweredProjectCounts = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
});

const AnsweredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  ownerSession: Schema.optional(Schema.NullOr(Schema.String)),
  isGeneral: Schema.optional(Schema.Boolean),
  archivedAt: Schema.NullOr(Schema.Finite),
  createdAt: Schema.Finite,

  objectName: Schema.optional(Schema.String),

  counts: Schema.optional(AnsweredProjectCounts),
});

export const ProjectsAnswer = Schema.Struct({
  projects: Schema.Array(AnsweredProject),

  enabled: Schema.optional(Schema.Boolean),
});

export type ProjectView = {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly ownerSession: string | null;
  readonly isGeneral?: boolean;
  readonly archived: boolean;
  readonly createdAt: number;

  readonly counts?: CountsView3;
};

export type CountsView3 = typeof AnsweredProjectCounts.Type;

export function projectView(project: {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly ownerSession?: string | null;
  readonly isGeneral?: boolean;
  readonly archivedAt: number | null;
  readonly createdAt: number;
  readonly counts?: CountsView3;
}): ProjectView {
  return {
    code: project.code,
    title: project.title,
    description: project.description,
    ownerSession: project.ownerSession ?? null,
    ...(project.isGeneral !== undefined && { isGeneral: project.isGeneral }),
    archived: project.archivedAt !== null,
    createdAt: project.createdAt,
    ...(project.counts !== undefined && { counts: project.counts }),
  };
}

export function projectViews(
  answer: typeof ProjectsAnswer.Type,
  includeArchived: boolean,
): ProjectView[] {
  return answer.projects
    .filter((project) => includeArchived || project.archivedAt === null)
    .map(projectView);
}

const AnsweredCounts = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
  epics: Schema.Finite,
});

export type CountsView = typeof AnsweredCounts.Type;

const AnsweredIssue = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,

  epicNumber: Schema.optional(Schema.NullOr(Schema.Finite)),

  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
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

const AnsweredComment = Schema.Struct({
  id: Schema.Finite,
  itemKind: Schema.String,
  itemNumber: Schema.Finite,
  body: Schema.String,
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  delivery: Schema.optional(Schema.Literals(["unassigned", "missing", "gave-up", "paused"])),
});

const AnsweredPull = Schema.Struct({
  repository: Schema.String,
  number: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
});

export const IssuePageAnswer = Schema.Struct({
  issues: Schema.Array(AnsweredIssue),
  counts: Schema.optional(AnsweredCounts),
  nextAfter: Schema.optional(Schema.NullOr(Cursor)),
});

export type IssuePageView = {
  readonly issues: typeof IssuePageAnswer.Type.issues;
  readonly counts?: CountsView;

  readonly nextCursor: string | null;
};

function issueView(issue: (typeof IssuePageAnswer.Type.issues)[number], code: string) {
  return {
    ...issue,
    epicNumber: issue.epicNumber ?? null,
    sessionId: issue.sessionId ?? null,
    code,
    key: `${code}-${issue.number}`,
  };
}

export function issuePageViews(answer: typeof IssuePageAnswer.Type, code: string): IssuePageView {
  const { counts, nextAfter } = answer;

  return {
    issues: answer.issues.map((issue) => issueView(issue, code)),
    ...(counts !== undefined && { counts }),
    nextCursor: nextAfter === undefined || nextAfter === null ? null : encodeCursor(nextAfter),
  };
}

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

  readonly nextCommentId: number | null;
};

export function issueThreadViews(answer: typeof ThreadAnswer.Type, code: string): IssueThreadView {
  return {
    issue: issueView(answer.issue, code),
    comments: answer.comments,
    pulls: answer.pulls ?? [],
    nextCommentId: answer.nextAfter ?? null,
  };
}

const ResolvedProject = Schema.Struct({ code: Schema.String, objectName: Schema.String });

async function resolveProject(
  c: Context<{ Bindings: Env }>,
  code: string,
): Promise<Read<{ readonly code: string; readonly objectName: string }>> {
  const read = await callProjects("project.resolve", "Project not found", () =>
    directory(c).resolve({ code }),
  );

  if (!read.ok) return read;

  const resolved = Schema.decodeUnknownOption(ResolvedProject)(read.value);

  if (Option.isNone(resolved) || !isProjectObjectName(resolved.value.objectName))
    return { ok: false, status: 503, error: UNAVAILABLE };

  return { ok: true, value: { code: resolved.value.code, objectName: resolved.value.objectName } };
}

function archivedQuery(
  c: Context<{ Bindings: Env }>,
): { includeArchived: boolean } | { error: string } {
  const archived = c.req.query("archived");

  if (archived === undefined || archived === "0") return { includeArchived: false };

  if (archived === "1") return { includeArchived: true };

  return { error: ARCHIVED_RULE };
}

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

function issueNumberParam(value: string): number | undefined {
  const number = NUMBER_PARAM.test(value) ? Number(value) : Number.NaN;

  return Number.isSafeInteger(number) && number >= 1 ? number : undefined;
}

const COUNTS_REPAIR_MAX = 10;

const DescribedCounts = Schema.Struct({
  counts: Schema.Struct({
    needsYou: Schema.Finite,
    inReview: Schema.Finite,
    done: Schema.Finite,
    epics: Schema.Finite,
  }),
});

async function repairProjectCounts(
  c: Context<{ Bindings: Env }>,
  projects: readonly (typeof ProjectsAnswer.Type.projects)[number][],
  visible: ReadonlySet<string>,
): Promise<Map<string, CountsView3>> {
  const unknown = projects
    .filter(
      (project) =>
        visible.has(project.code) &&
        project.counts === undefined &&
        project.objectName !== undefined &&
        isProjectObjectName(project.objectName),
    )
    .slice(0, COUNTS_REPAIR_MAX);

  const repaired = new Map<string, CountsView3>();

  await Promise.all(
    unknown.map(async (project) => {
      const objectName = project.objectName;

      if (objectName === undefined) return;

      const read = await callProjects("projects.counts", "Project not found", () =>
        c.env.PROJECTS.getByName(objectName).describe({}),
      );

      if (!read.ok) return;

      const decoded = Schema.decodeUnknownOption(DescribedCounts)(read.value);

      if (Option.isNone(decoded)) return;

      const counts: CountsView3 = {
        needsYou: decoded.value.counts.needsYou,
        inReview: decoded.value.counts.inReview,
        done: decoded.value.counts.done,
      };

      repaired.set(project.code, counts);

      const recorded = directory(c)
        .recordProjectCounts({ code: project.code, counts, at: Date.now() })
        .catch((cause) => {
          console.error("projects_counts_record_failed", exceptionDetails(cause).message);
        });

      try {
        c.executionCtx.waitUntil(recorded);
      } catch {
        void recorded;
      }
    }),
  );

  return repaired;
}

projectsRoutes.get("/api/projects", async (c) => {
  const read = await callProjects("projects.list", "Not found", () =>
    directory(c).listProjects({ includeArchived: true }),
  );

  if (!read.ok) {
    if (!(await trackerOn(c))) return c.notFound();

    return c.json({ error: read.error }, read.status);
  }

  const decoded = Schema.decodeUnknownOption(ProjectsAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "projects.list");

  if (decoded.value.enabled !== true) return c.notFound();

  const archived = archivedQuery(c);

  if ("error" in archived) return c.json({ error: archived.error }, 400);

  const views = projectViews(decoded.value, archived.includeArchived);

  const repaired = await repairProjectCounts(
    c,
    decoded.value.projects,
    new Set(views.map((view) => view.code)),
  );

  return c.json({
    projects: views.map((view) => {
      const counts = repaired.get(view.code);

      return counts === undefined ? view : { ...view, counts };
    }),
  });
});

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

const SettingsAnswer = Schema.Struct({ enabled: Schema.Boolean });

const SETTINGS_RULE = "Expected { enabled: boolean }";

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

async function listedSetting(
  c: Context<{ Bindings: Env }>,
): Promise<{ readonly ok: true; readonly enabled: boolean } | Refused> {
  const read = await callWrite("projects.list", () =>
    directory(c).listProjects({ includeArchived: true }),
  );

  if (!read.ok) return read;

  const decoded = Schema.decodeUnknownOption(SettingsAnswer)(read.value);

  if (Option.isNone(decoded)) {
    console.error("projects_answer_unreadable", "projects.list");

    return { ok: false, status: 503, error: UNAVAILABLE };
  }

  return { ok: true, enabled: decoded.value.enabled };
}

async function ensureGeneral(c: Context<{ Bindings: Env }>): Promise<true | Refused> {
  const general = await callWrite("projects.ensureGeneral", () =>
    directory(c).ensureGeneralProject(Date.now(), {
      requestId: GENERAL_BOOTSTRAP_REQUEST,
      bootstrap: true,
    }),
  );

  if (!general.ok) return general;

  if (Option.isNone(Schema.decodeUnknownOption(ProjectAnswer)(general.value))) {
    console.error("projects_answer_unreadable", "projects.ensureGeneral");

    return { ok: false, status: 503, error: UNAVAILABLE };
  }

  return true;
}

projectsRoutes.get("/api/settings/projects", async (c) => {
  const setting = await listedSetting(c);

  if (!setting.ok) return c.json({ error: setting.error }, setting.status);

  return c.json({ enabled: setting.enabled });
});

projectsRoutes.put("/api/settings/projects", async (c) => {
  const wanted = await readBody(c, SettingsAnswer, true);

  if (Option.isNone(wanted)) return c.json({ error: SETTINGS_RULE }, 400);

  const setting = await currentSetting(c);

  if (!setting.ok) return c.json({ error: setting.error }, setting.status);

  if (wanted.value.enabled) {
    const general = await ensureGeneral(c);

    if (general !== true) return c.json({ error: general.error }, general.status);
  }

  const saved = await callWrite("projects.setSettings", () =>
    directory(c).setSettings({ enabled: wanted.value.enabled }),
  );

  if (!saved.ok) return c.json({ error: saved.error }, saved.status);

  const decoded = Schema.decodeUnknownOption(SettingsAnswer)(saved.value);

  if (Option.isNone(decoded)) return unreadable(c, "projects.setSettings");

  announceProjects(c);

  return c.json({ enabled: decoded.value.enabled });
});

projectsRoutes.get("/api/projects/events", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const origin = c.req.header("Origin");

  if (origin && origin !== new URL(c.req.url).origin)
    return c.json({ error: "Cross-origin WebSocket connections are forbidden" }, 403);

  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "Expected a WebSocket upgrade" }, 426);

  const resolved = await resolveSignIn(c.req.raw, c.env);
  const signedIn = resolved.state === "signed-in" || resolved.state === "renewed";
  const sid = signedIn && SID.test(resolved.identity.sid) ? resolved.identity.sid : undefined;

  if (sid !== undefined) {
    const answer = await checkSocketHost(c.env, sid, socketHostName("projects", DIRECTORY) ?? "");

    if (answer === "refused") return c.json(SIGNED_OUT_ELSEWHERE, 401);

    if (answer === "unavailable") return c.json({ error: "Sign-in check failed; retry" }, 503);
  }

  try {
    return await c.env.PROJECTS.getByName(DIRECTORY).fetch(
      new Request("https://projects/events", {
        headers: {
          Upgrade: "websocket",
          ...(sid !== undefined && { [SID_HEADER]: sid }),
          ...(devSignedIn(c.env) && { [DEV_SEED_HEADER]: "1" }),
        },
      }),
    );
  } catch (cause) {
    console.error("projects_feed_failed", exceptionDetails(cause).message);

    return c.notFound();
  }
});

export const ProjectAnswer = Schema.Struct({ project: AnsweredProject });

export const RenameAnswer = Schema.Struct({
  project: Schema.Struct({ ...AnsweredProject.fields, objectName: Schema.String }),
  codeRevision: Schema.Finite,
});

const CREATE_PROJECT_RULE =
  "Expected { code: string, title: string, description?: string, ownerSession?: string, requestId: UUID }";

const CreateProjectBody = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  ownerSession: Schema.optional(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UPDATE_PROJECT_RULE =
  "Expected { title?: string, description?: string or null (null clears it), requestId: UUID }";

const UpdateProjectBody = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  requestId: Schema.String.check(Schema.isUUID()),
});

const REQUEST_RULE = "Expected { requestId: UUID }";

const RequestBody = Schema.Struct({ requestId: Schema.String.check(Schema.isUUID()) });

const SET_OWNER_RULE = "Expected { session: a session public id or null, requestId: UUID }";

const SetProjectOwnerBody = Schema.Struct({
  session: Schema.NullOr(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const RENAME_RULE = "Expected { newCode: string, requestId: UUID }";

const RenameBody = Schema.Struct({
  newCode: Schema.String,
  requestId: Schema.String.check(Schema.isUUID()),
});

const CREATE_ISSUE_RULE =
  "Expected { title: string, description?: string, status?: `needs you` | `in review` | `done`, comment?: string, epic?: positive integer, requestId: UUID }";

const CreateIssueBody = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),

  status: Schema.optional(Schema.Literals(["needs you", "in review", "done"])),
  comment: Schema.optional(CommentText),
  epic: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UPDATE_ISSUE_RULE =
  "Expected { title?: string, description?: string or null (null clears it), status?: `needs you` | `in review` | `done`, comment?: string, requestId: UUID }";

const UpdateIssueBody = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.Literals(["needs you", "in review", "done"])),

  epic: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  comment: Schema.optional(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const COMMENT_RULE = "Expected { text: string, requestId: UUID }";

const CommentBody = Schema.Struct({
  text: Schema.String,
  requestId: Schema.String.check(Schema.isUUID()),
});

const IssueAnswer = Schema.Struct({
  issue: AnsweredIssue,
  comment: Schema.optional(Schema.NullOr(AnsweredComment)),
});

const IssueUpdateAnswer = Schema.Struct({
  issue: AnsweredIssue,
  comment: Schema.NullOr(AnsweredComment),
});

const CommentAnswer = Schema.Struct({ comment: AnsweredComment });

projectsRoutes.post("/api/projects", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const input = await readBody(c, CreateProjectBody);

  if (Option.isNone(input)) return c.json({ error: CREATE_PROJECT_RULE }, 400);

  const write = await callWrite("projects.create", () =>
    directory(c).createProject(Date.now(), {
      code: input.value.code,
      title: input.value.title,
      ...(input.value.description !== undefined && { description: input.value.description }),
      ...(input.value.ownerSession !== undefined && { ownerSession: input.value.ownerSession }),
      requestId: input.value.requestId,
    }),
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(ProjectAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "projects.create");

  announceProjects(c, [answer.value.project.code]);

  return c.json({ project: projectView(answer.value.project) }, 201);
});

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

projectsRoutes.put("/api/projects/:code/owner", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (code === undefined || !isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, SetProjectOwnerBody);

  if (Option.isNone(input)) return c.json({ error: SET_OWNER_RULE }, 400);

  const write = await callWrite(
    "projects.setOwner",
    () =>
      directory(c).setProjectOwner(Date.now(), {
        code,
        session: input.value.session,
        requestId: input.value.requestId,
      }),
    "Project not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(ProjectAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "projects.setOwner");

  announceProjects(c, [answer.value.project.code]);

  return c.json({ project: projectView(answer.value.project) });
});

const SYNC_NAMESPACE = "dolly/projects/rename-sync";

async function syncRequestId(objectName: string, revision: number): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-1",
      new TextEncoder().encode(`${SYNC_NAMESPACE}:${objectName}:${revision}`),
    ),
  );

  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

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

  announceProjects(c, [code.toUpperCase(), renamed.code]);

  if (answer.value.codeRevision >= 1) {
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

    if (!synced.ok) return c.json({ error: synced.error }, synced.status);
  }

  return c.json({ project: projectView(renamed) });
});

async function addCreateComment(
  c: Context<{ Bindings: Env }>,
  objectName: string,
  value: {
    readonly itemKind: "issue" | "epic";
    readonly itemNumber: number;
    readonly body: string;
    readonly requestId: string;
  },
): Promise<
  | { readonly ok: true; readonly value: typeof AnsweredComment.Type }
  | { readonly ok: false; readonly error: string; readonly status: Refused["status"] }
> {
  const write = await callWrite("issues.comment", () =>
    c.env.PROJECTS.getByName(objectName).addComment(Date.now(), {
      itemKind: value.itemKind,
      itemNumber: value.itemNumber,
      body: value.body,
      author: OWNER,
      requestId: value.requestId,
    }),
  );

  if (!write.ok) return write;

  const answer = Schema.decodeUnknownOption(CommentAnswer)(write.value);

  if (Option.isNone(answer)) return { ok: false, error: UNAVAILABLE, status: 503 };

  return { ok: true, value: answer.value.comment };
}

projectsRoutes.post("/api/projects/:code/issues", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, CreateIssueBody);

  if (Option.isNone(input)) return c.json({ error: CREATE_ISSUE_RULE }, 400);

  if (input.value.status === "needs you" && input.value.comment === undefined)
    return c.json({ error: createNeedsYouCommentError().message }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.create",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).createIssue(Date.now(), {
        title: input.value.title,
        ...(input.value.description !== undefined && { description: input.value.description }),
        ...(input.value.status !== undefined && { status: input.value.status }),
        ...(input.value.comment !== undefined && { comment: input.value.comment }),
        ...(input.value.epic !== undefined && { epicNumber: input.value.epic }),
        author: OWNER,
        requestId: input.value.requestId,
      }),
    "Epic not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(IssueAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.create");

  let comment = answer.value.comment;

  if (input.value.comment !== undefined && comment === undefined) {
    const completed = await addCreateComment(c, project.value.objectName, {
      itemKind: "issue",
      itemNumber: answer.value.issue.number,
      body: input.value.comment,
      requestId: await commentRequestIdFor(input.value.requestId),
    });

    if (!completed.ok) return c.json({ error: completed.error }, completed.status);

    comment = completed.value;
  }

  announceProjects(c, [project.value.code]);

  return c.json(
    {
      code: project.value.code,
      issue: issueView(answer.value.issue, project.value.code),
      comment: comment ?? null,
    },
    201,
  );
});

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
      c.env.PROJECTS.getByName(project.value.objectName).ownerUpdateIssue(Date.now(), {
        number: issueNumber,
        ...(input.value.title !== undefined && { title: input.value.title }),
        ...(input.value.description !== undefined && { description: input.value.description }),
        ...(input.value.status !== undefined && { status: input.value.status }),
        ...(input.value.epic !== undefined && { epicNumber: input.value.epic }),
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
      c.env.PROJECTS.getByName(project.value.objectName).ownerReply(Date.now(), {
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

const OwnerReplyRetryAnswer = Schema.Struct({
  commentId: Schema.Finite,
  delivery: Schema.Literals(["pending"]),
});

const REARM_RULE = "Expected { requestId: UUID }";

projectsRoutes.post("/api/projects/:code/issues/:number/comments/:comment/rearm", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(c.req.param("number"));

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const comment = issueNumberParam(c.req.param("comment"));

  if (comment === undefined) return c.json({ error: COMMENT_ID_RULE }, 400);

  const input = await readBody(c, RequestBody);

  if (Option.isNone(input)) return c.json({ error: REARM_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.comment.retry",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).ownerReplyRetry(Date.now(), {
        issue: issueNumber,
        comment,
        requestId: input.value.requestId,
      }),
    "Reply not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(OwnerReplyRetryAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.comment.retry");

  announceProjects(c, [project.value.code]);

  return c.json({
    code: project.value.code,
    commentId: answer.value.commentId,
    delivery: answer.value.delivery,
  });
});

const AnsweredEpic = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  status: Schema.String,
  counts: Schema.Struct({ issues: Schema.Finite, done: Schema.Finite }),
});

function epicView(epic: typeof AnsweredEpic.Type, code: string) {
  return { ...epic, code, key: `${code}-${epic.number}` };
}

export const EpicPageAnswer = Schema.Struct({
  epics: Schema.Array(AnsweredEpic),
  nextAfter: Schema.optional(Schema.NullOr(Schema.Finite)),
});

export const EpicThreadAnswer = Schema.Struct({
  epic: AnsweredEpic,
  comments: Schema.Array(AnsweredComment),
  nextAfter: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
});

const EpicAnswer = Schema.Struct({
  epic: AnsweredEpic,
  comment: Schema.optional(Schema.NullOr(AnsweredComment)),
});

const EpicUpdateAnswer = Schema.Struct({
  epic: AnsweredEpic,
  comment: Schema.NullOr(AnsweredComment),
});

const PullsAnswer = Schema.Struct({
  pulls: Schema.Array(AnsweredPull),
  removed: Schema.optional(Schema.Boolean),
});

const CREATE_EPIC_RULE =
  "Expected { title: string, description?: string, comment?: string, requestId: UUID }";

const CreateEpicBody = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Unknown),
  comment: Schema.optional(CommentText),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UPDATE_EPIC_RULE =
  "Expected { title?: string, description?: string or null (null clears it), comment?: string, requestId: UUID }";

const UpdateEpicBody = Schema.Struct({
  title: Schema.optional(Schema.String),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  comment: Schema.optional(Schema.String),
  requestId: Schema.String.check(Schema.isUUID()),
});

const LINK_PULL_RULE = "Expected { repository: string, number: positive integer, requestId: UUID }";

const LinkPullBody = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  requestId: Schema.String.check(Schema.isUUID()),
});

const UNLINK_PULL_RULE = LINK_PULL_RULE;

function epicCursor(value: string): number | undefined {
  return NUMBER_PARAM.test(value) ? issueNumberParam(value) : undefined;
}

projectsRoutes.get("/api/projects/:code/epics", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const cursor = c.req.query("cursor");
  const after = cursor === undefined ? undefined : epicCursor(cursor);

  if (cursor !== undefined && after === undefined) return c.json({ error: CURSOR_RULE }, 400);

  const limit = c.req.query("limit");
  let page = ISSUE_PAGE;

  if (limit !== undefined) {
    if (!NUMBER_PARAM.test(limit)) return c.json({ error: LIMIT_RULE }, 400);

    page = Math.min(Number(limit), ISSUE_PAGE_MAX);
  }

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const read = await callProjects("epics.list", "Project not found", () =>
    c.env.PROJECTS.getByName(project.value.objectName).listEpics({
      limit: page,
      ...(after !== undefined && { after }),
    }),
  );

  if (!read.ok) return c.json({ error: read.error }, read.status);

  const decoded = Schema.decodeUnknownOption(EpicPageAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "epics.list");

  const nextAfter = decoded.value.nextAfter;

  return c.json({
    code: project.value.code,
    epics: decoded.value.epics.map((epic) => epicView(epic, project.value.code)),
    nextCursor: nextAfter === undefined || nextAfter === null ? null : String(nextAfter),
  });
});

projectsRoutes.get("/api/projects/:code/epics/:number", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const epicNumber = issueNumberParam(c.req.param("number"));

  if (epicNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const read = await callProjects("epic.read", "Epic not found", () =>
    c.env.PROJECTS.getByName(project.value.objectName).getEpic({
      number: epicNumber,
      limit: COMMENT_PAGE,
    }),
  );

  if (!read.ok) return c.json({ error: read.error }, read.status);

  const decoded = Schema.decodeUnknownOption(EpicThreadAnswer)(read.value);

  if (Option.isNone(decoded)) return unreadable(c, "epic.read");

  return c.json({
    code: project.value.code,
    epic: epicView(decoded.value.epic, project.value.code),
    comments: decoded.value.comments,
    nextCommentId: decoded.value.nextAfter ?? null,
  });
});

projectsRoutes.post("/api/projects/:code/epics", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const input = await readBody(c, CreateEpicBody);

  if (Option.isNone(input)) return c.json({ error: CREATE_EPIC_RULE }, 400);

  if (input.value.status === "needs you" && input.value.comment === undefined)
    return c.json({ error: createNeedsYouCommentError().message }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite("epics.create", () =>
    c.env.PROJECTS.getByName(project.value.objectName).createEpic(Date.now(), {
      title: input.value.title,
      ...(input.value.description !== undefined && { description: input.value.description }),
      ...(input.value.comment !== undefined && { comment: input.value.comment }),
      author: OWNER,
      requestId: input.value.requestId,
    }),
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(EpicAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "epics.create");

  let comment = answer.value.comment;

  if (input.value.comment !== undefined && comment === undefined) {
    const completed = await addCreateComment(c, project.value.objectName, {
      itemKind: "epic",
      itemNumber: answer.value.epic.number,
      body: input.value.comment,
      requestId: await commentRequestIdFor(input.value.requestId),
    });

    if (!completed.ok) return c.json({ error: completed.error }, completed.status);

    comment = completed.value;
  }

  announceProjects(c, [project.value.code]);

  return c.json(
    {
      code: project.value.code,
      epic: epicView(answer.value.epic, project.value.code),
      comment: comment ?? null,
    },
    201,
  );
});

projectsRoutes.patch("/api/projects/:code/epics/:number", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const epicNumber = issueNumberParam(c.req.param("number"));

  if (epicNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, UpdateEpicBody);

  if (Option.isNone(input)) return c.json({ error: UPDATE_EPIC_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "epics.update",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).updateEpic(Date.now(), {
        number: epicNumber,
        ...(input.value.title !== undefined && { title: input.value.title }),
        ...(input.value.description !== undefined && { description: input.value.description }),
        ...(input.value.comment !== undefined && { comment: input.value.comment }),
        by: OWNER,
        requestId: input.value.requestId,
      }),
    "Epic not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(EpicUpdateAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "epics.update");

  announceProjects(c, [project.value.code]);

  return c.json({
    code: project.value.code,
    epic: epicView(answer.value.epic, project.value.code),
    comment: answer.value.comment,
  });
});

projectsRoutes.post("/api/projects/:code/epics/:number/comments", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const epicNumber = issueNumberParam(c.req.param("number"));

  if (epicNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, CommentBody);

  if (Option.isNone(input)) return c.json({ error: COMMENT_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "epics.comment",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).addComment(Date.now(), {
        itemKind: "epic",
        itemNumber: epicNumber,
        body: input.value.text,
        author: OWNER,
        requestId: input.value.requestId,
      }),
    "Epic not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(CommentAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "epics.comment");

  announceProjects(c, [project.value.code]);

  return c.json({ code: project.value.code, comment: answer.value.comment }, 201);
});

projectsRoutes.post("/api/projects/:code/issues/:number/pulls", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(c.req.param("number"));

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, LinkPullBody);

  if (Option.isNone(input)) return c.json({ error: LINK_PULL_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.linkPull",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).linkPull(Date.now(), {
        number: issueNumber,
        repository: input.value.repository,
        pullNumber: input.value.number,
        requestId: input.value.requestId,
      }),
    "Issue not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(PullsAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.linkPull");

  announceProjects(c, [project.value.code]);

  return c.json({ code: project.value.code, pulls: answer.value.pulls }, 201);
});

projectsRoutes.post("/api/projects/:code/issues/:number/pulls/unlink", async (c) => {
  if (!(await trackerOn(c))) return c.notFound();

  const code = c.req.param("code");

  if (!isProjectCode(code)) return c.json({ error: CODE_RULE }, 400);

  const issueNumber = issueNumberParam(c.req.param("number"));

  if (issueNumber === undefined) return c.json({ error: NUMBER_RULE }, 400);

  const input = await readBody(c, LinkPullBody);

  if (Option.isNone(input)) return c.json({ error: UNLINK_PULL_RULE }, 400);

  const project = await resolveProject(c, code);

  if (!project.ok) return c.json({ error: project.error }, project.status);

  const write = await callWrite(
    "issues.unlinkPull",
    () =>
      c.env.PROJECTS.getByName(project.value.objectName).unlinkPull(Date.now(), {
        number: issueNumber,
        repository: input.value.repository,
        pullNumber: input.value.number,
        requestId: input.value.requestId,
      }),
    "Issue not found",
  );

  if (!write.ok) return c.json({ error: write.error }, write.status);

  const answer = Schema.decodeUnknownOption(PullsAnswer)(write.value);

  if (Option.isNone(answer)) return unreadable(c, "issues.unlinkPull");

  announceProjects(c, [project.value.code]);

  return c.json({
    code: project.value.code,
    pulls: answer.value.pulls,
    removed: answer.value.removed ?? false,
  });
});
