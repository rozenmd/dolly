import * as Schema from "effect/Schema";
import { request, RequestError, type ApiBody } from "./api";

/**
 * The issue tracker's read side in the web app: the wire shapes of `GET /api/projects` and
 * `GET /api/projects/:code/issues` (src/projects-routes.ts), the queries the pages ask, and the
 * mapping from those answers to the list the Issues page draws.
 *
 * A project's issues are one keyset page per status: the API has no cross-project list, so "All
 * projects" is one request per project, merged here by last activity. The counts a page carries are
 * for the whole project, which is what the sidebar badge sums: one small page per project is enough
 * to count every `needs you` issue without walking the list.
 */

/** The tracker's three statuses as the object stores them, which is how an issue answers. */
export type IssueStatus = "needs you" | "in review" | "done";

/** The statuses in the order the Issues page shows them. */
export const ISSUE_STATUSES: readonly IssueStatus[] = ["needs you", "in review", "done"];

/** The title each section shows. */
export const STATUS_TITLES: Readonly<Record<IssueStatus, string>> = {
  "needs you": "Needs you",
  "in review": "In review",
  done: "Done",
};

/** The query spelling of each stored status (src/projects-routes.ts `STATUSES`). */
export const STATUS_QUERIES: Readonly<Record<IssueStatus, string>> = {
  "needs you": "needs-you",
  "in review": "in-review",
  done: "done",
};

/** A project's exact counts, when the directory has repaired them; absent means unknown. */
const ProjectCounts = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
});

const ProjectRecord = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  /**
   * The session whose tracker this project is, or null. Optional because a Worker still on the
   * previous build answers no such field for a few minutes after a deploy: the dialog then shows
   * "No owner", and saving an owner writes the one the user picks.
   */
  ownerSession: Schema.optional(Schema.NullOr(Schema.String)),
  /** The general project, by its code or after a rename; absent from an older Worker's answer. */
  isGeneral: Schema.optional(Schema.Boolean),
  archived: Schema.Boolean,
  createdAt: Schema.Finite,
  counts: Schema.optional(ProjectCounts),
});

export type Project = typeof ProjectRecord.Type;

const ProjectsAnswer = Schema.Struct({ projects: Schema.Array(ProjectRecord) });

/** One project as `GET /api/projects` answers it, in the order the directory listed them. */
export function projectList(text: string): readonly Project[] {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectsAnswer))(text).projects;
}

const IssueRecord = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,
  epicNumber: Schema.NullOr(Schema.Finite),
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: Schema.Literals(["needs you", "in review", "done"]),
  statusBy: Schema.NullOr(Schema.String),
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  doneAt: Schema.NullOr(Schema.Finite),
  /** The worker session spawned for this issue; absent from older objects. */
  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
});

export type Issue = typeof IssueRecord.Type;

const CountsRecord = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
  epics: Schema.Finite,
});

export type IssueCounts = typeof CountsRecord.Type;

const IssuePageAnswer = Schema.Struct({
  code: Schema.String,
  issues: Schema.Array(IssueRecord),
  /** Absent from an object older than the header's counts; every current one answers it. */
  counts: Schema.optional(CountsRecord),
  nextCursor: Schema.NullOr(Schema.String),
});

/** One page of one project's issues, with the counts for the whole project when it answered them. */
export type IssuePage = typeof IssuePageAnswer.Type;

/** One page of one project's issues as the API answered it, its ids under the project's code now. */
export function issuePage(text: string): IssuePage {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssuePageAnswer))(text);
}

/** The number a page's whole-project counts give one status. */
export function countOf(counts: IssueCounts, status: IssueStatus): number {
  if (status === "needs you") return counts.needsYou;

  if (status === "in review") return counts.inReview;

  return counts.done;
}

/**
 * How many issues of one status the pages cover. A page's counts are for its whole project, so they
 * are exact even when the page itself holds one row; a page from an object that answered no counts
 * falls back to the rows it did answer.
 */
export function countsFor(pages: readonly IssuePage[], status: IssueStatus): number {
  return pages.reduce(
    (total, page) =>
      total +
      (page.counts
        ? countOf(page.counts, status)
        : page.issues.filter((issue) => issue.status === status).length),
    0,
  );
}

/**
 * The sidebar badge: every `needs you` issue across the projects asked about. The pages it sums are
 * requested with `status=needs-you&limit=1`, so the rows alone cannot count them; the counts can,
 * and the fallback only matters for an object that answers no counts at all.
 */
export function needsYouTotal(pages: readonly IssuePage[]): number {
  return countsFor(pages, "needs you");
}

/** Every issue the lists hold, newest last activity first, with the API's number tie-break. */
export function mergeIssues(lists: readonly (readonly Issue[])[]): Issue[] {
  return lists
    .flatMap((issues) => issues)
    .sort(
      (left, right) =>
        right.updatedAt - left.updatedAt ||
        right.number - left.number ||
        left.code.localeCompare(right.code),
    );
}

/** One section's rows, its whole-project count, and the next cursor each project's page named. */
export type Section = {
  readonly issues: readonly Issue[];
  readonly count: number;
  readonly cursors: Readonly<Record<string, string>>;
};

/** Whether a live frame's project codes include a page's URL code or loaded canonical code. */
export function liveCodesMatch(
  codes: readonly string[] | undefined,
  ...wanted: readonly (string | undefined)[]
) {
  return (
    !codes ||
    codes.length === 0 ||
    // The All projects view has no project code; it follows every scoped frame.
    wanted.includes("") ||
    wanted.some((code) => code !== undefined && codes.includes(code))
  );
}

/** The section one status's first pages make: rows merged across projects, counts summed. */
export function sectionFromPages(status: IssueStatus, pages: readonly IssuePage[]): Section {
  return {
    issues: mergeIssues(pages.map((page) => page.issues)),
    count: countsFor(pages, status),
    cursors: Object.fromEntries(
      pages.flatMap((page) => (page.nextCursor ? [[page.code, page.nextCursor] as const] : [])),
    ),
  };
}

export type ProjectChoice = { readonly value: string; readonly label: string };

/** The project picker's options: every non-archived project, after "All projects". */
export function projectChoices(projects: readonly Project[]): ProjectChoice[] {
  return [
    { value: "", label: "All projects" },
    ...projects.map((project) => ({
      value: project.code,
      label: `${project.code} · ${project.title}`,
    })),
  ];
}

/** One session a project can be made the tracker of: the orchestrators the sidebar lists. */
export type OwnerChoice = { readonly id: string; readonly title: string };

/**
 * The Manage project dialog's "Owner session" options: "No owner" first, then the user's
 * orchestrators by title. A project whose owner is not in that list (a session that was archived or
 * is not an orchestrator) is still shown, as `Session <id>`, so reopening the dialog never pretends
 * the project has no owner and saving cannot silently clear it.
 */
export function ownerChoices(
  owners: readonly OwnerChoice[],
  current?: string | null,
): ProjectChoice[] {
  const listed = [...owners].sort((left, right) =>
    left.title.localeCompare(right.title, undefined, { sensitivity: "base" }),
  );

  const choices = [
    { value: "", label: "No owner" },
    ...listed.map((owner) => ({ value: owner.id, label: owner.title })),
  ];

  if (current && !listed.some((owner) => owner.id === current))
    choices.push({ value: current, label: `Session ${current}` });

  return choices;
}

/** The badge's count from the projects answer alone: null when any project's count is unknown. */
export function projectNeedsYou(projects: readonly Project[]): number | null {
  let total = 0;

  for (const project of projects) {
    if (project.counts === undefined) return null;

    total += project.counts.needsYou;
  }

  return total;
}

/**
 * Whether a project is the general one: the answer's own flag, or — from a Worker that answers no
 * flag yet — its code. The Manage dialog hides the owner control for it, because the server refuses
 * an owner for GEN however its code was renamed.
 */
export function isGeneralProject(project: Pick<Project, "code" | "isGeneral">): boolean {
  return project.isGeneral ?? project.code === "GEN";
}

/** The project's name for an issue row, or its code when the list no longer holds it. */
export function projectName(projects: readonly Project[], code: string): string {
  return projects.find((project) => project.code === code)?.title ?? code;
}

/** The settings answer once decoded: whether the tracker's routes are on. */
export function trackerSetting(text: string): boolean {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ enabled: Schema.Boolean })),
  )(text).enabled;
}

/** `GET /api/settings/projects`. */
export async function readTrackerSetting(signal?: AbortSignal): Promise<boolean> {
  return trackerSetting(await request("/settings/projects", undefined, signal));
}

/** Fired after the Settings switch writes: a mounted tracker reloads and drops older answers. */
export const ISSUE_TRACKER_CHANGED = "dolly:issue-tracker-changed";

/** Announce a switch write to any mounted tracker state. */
export function announceTrackerSetting() {
  window.dispatchEvent(new Event(ISSUE_TRACKER_CHANGED));
}

/** `PUT /api/settings/projects`, which answers the switch as the directory stored it. */
export async function writeTrackerSetting(enabled: boolean): Promise<boolean> {
  return trackerSetting(await request("/settings/projects", { enabled }, undefined, "PUT"));
}

/** The projects the tracker lists, or an off answer from the routes' unmatched-path 404. */
export async function readProjects(
  signal?: AbortSignal,
): Promise<
  { readonly enabled: false } | { readonly enabled: true; readonly projects: readonly Project[] }
> {
  try {
    return { enabled: true, projects: projectList(await request("/projects", undefined, signal)) };
  } catch (cause) {
    if (cause instanceof RequestError && cause.status === 404) return { enabled: false };

    throw cause;
  }
}

/** The projects hidden from the picker, for the Settings list that can unarchive one. */
export async function readArchivedProjects(signal?: AbortSignal): Promise<readonly Project[]> {
  try {
    return projectList(await request("/projects?archived=1", undefined, signal)).filter(
      (project) => project.archived,
    );
  } catch (cause) {
    if (cause instanceof RequestError && cause.status === 404) return [];

    throw cause;
  }
}

/** One page of one project's issues, in the activity order the API keeps. */
export async function readIssuePage(
  code: string,
  status: IssueStatus,
  cursor?: string,
  signal?: AbortSignal,
  limit = 50,
): Promise<IssuePage> {
  const query = new URLSearchParams({ status: STATUS_QUERIES[status], limit: String(limit) });

  if (cursor) query.set("cursor", cursor);

  return issuePage(
    await request(`/projects/${encodeURIComponent(code)}/issues?${query}`, undefined, signal),
  );
}

/**
 * The `needs you` count across projects, one small page each. The pages are asked for one row: their
 * `counts.needsYou` is the whole project's count, so the row is never what the badge adds up.
 */
export async function readNeedsYou(
  projects: readonly Project[],
  signal?: AbortSignal,
): Promise<number> {
  const pages: IssuePage[] = [];

  // Bounded concurrency: a large tracker must not open one request per project at once.
  for (let index = 0; index < projects.length; index += 4) {
    const batch = projects.slice(index, index + 4);

    pages.push(
      ...(await Promise.all(
        batch.map((project) => readIssuePage(project.code, "needs you", undefined, signal, 1)),
      )),
    );

    if (signal?.aborted) break;
  }

  return needsYouTotal(pages);
}

/** One comment on an issue, oldest first in the thread's page. */
const CommentRecord = Schema.Struct({
  id: Schema.Finite,
  itemKind: Schema.String,
  itemNumber: Schema.Finite,
  body: Schema.String,
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  /**
   * Present only when the tracker tried to wake a session for this comment and could not:
   * `unassigned`, `missing`, `gave-up` or `paused`. Absent for every other comment, and absent from
   * an older Worker's answer. Read as a string, not those literals: a value this client does not
   * know must still render a line (the generic one), never fail the whole thread's decode.
   */
  delivery: Schema.optional(Schema.String),
});

export type IssueComment = typeof CommentRecord.Type;

/** One pull request linked to an issue, as the tracker last read it. */
const PullRecord = Schema.Struct({
  repository: Schema.String,
  number: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
});

export type IssuePull = typeof PullRecord.Type;

const IssueThreadAnswer = Schema.Struct({
  code: Schema.String,
  issue: IssueRecord,
  comments: Schema.Array(CommentRecord),
  pulls: Schema.Array(PullRecord),
  nextCommentId: Schema.NullOr(Schema.Finite),
});

/** An issue and its thread: the detail panel's whole answer. */
export type IssueThread = typeof IssueThreadAnswer.Type;

/** A status move's answer: the issue as it now reads, and the comment the move may have written. */
const IssueUpdateAnswer = Schema.Struct({
  code: Schema.String,
  issue: IssueRecord,
  comment: Schema.NullOr(CommentRecord),
});

export type IssueUpdate = typeof IssueUpdateAnswer.Type;

/** A new comment's answer: the comment as the project stored it. */
const CommentAnswer = Schema.Struct({ code: Schema.String, comment: CommentRecord });

export type AddedIssueComment = typeof CommentAnswer.Type;

/** One issue and its thread as the API answered it. */
export function issueThread(text: string): IssueThread {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssueThreadAnswer))(text);
}

/** The project and number an `/issues/CODE-123` address names. */
export function parseIssueKey(
  key: string,
): { readonly code: string; readonly number: number } | null {
  const match = /^([A-Z]{3,6})-([1-9][0-9]*)$/.exec(key);

  if (!match) return null;

  return { code: match[1], number: Number(match[2]) };
}

/** `GET /api/projects/:code/issues/:number`, with its comments oldest first. */
export async function readIssueThread(
  code: string,
  number: number,
  signal?: AbortSignal,
): Promise<IssueThread> {
  return issueThread(
    await request(`/projects/${encodeURIComponent(code)}/issues/${number}`, undefined, signal),
  );
}

/**
 * A status move. Moving to `needs you` must carry the comment that says what the owner has to do;
 * the server rejects the move without one.
 */
export async function changeIssueStatus(
  code: string,
  number: number,
  status: IssueStatus,
  comment?: string,
  requestId: string = crypto.randomUUID(),
): Promise<IssueUpdate> {
  const body: ApiBody = { status, requestId };

  if (comment) body.comment = comment;

  return Schema.decodeUnknownSync(Schema.fromJsonString(IssueUpdateAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/issues/${number}`,
      body,
      undefined,
      "PATCH",
    ),
  );
}

/** Move an issue into an epic, or (`null`) take it out of one. */
export async function changeIssueEpic(
  code: string,
  number: number,
  epic: number | null,
  requestId: string = crypto.randomUUID(),
): Promise<IssueUpdate> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssueUpdateAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/issues/${number}`,
      { epic, requestId },
      undefined,
      "PATCH",
    ),
  );
}

/** `POST /api/projects/:code/issues/:number/comments`, answering the issue and its thread. */
export async function addIssueComment(
  code: string,
  number: number,
  text: string,
  requestId: string = crypto.randomUUID(),
): Promise<AddedIssueComment> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(CommentAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/issues/${number}/comments`, {
      text,
      requestId,
    }),
  );
}

/** One write's id, kept while its payload is unchanged so a retry is the same write. */
export function stableRequest(
  held: { readonly key: string; readonly id: string } | undefined,
  key: string,
  mint: () => string,
) {
  return held?.key === key ? held : { key, id: mint() };
}

/** What the sentence under an issue's comment box reads from a project. */
export type ReplyProject = Pick<Project, "code" | "ownerSession" | "isGeneral">;

/** The sentence when the project is assigned to a session: the reply wakes it. */
export const REPLY_SENTENCE_SESSION = "Your reply is sent to this project's session.";

/** The sentence for the general project, whose replies go to the chief of staff. */
export const REPLY_SENTENCE_CHIEF = "Your reply is sent to the chief of staff.";

/** The sentence when no session is assigned, so the reply wakes nobody. */
export const REPLY_SENTENCE_NOBODY = "No session is assigned, so nobody is notified of your reply.";

/**
 * Who an owner's reply on this project's issue wakes, as one plain sentence: the general project's
 * chief of staff, the assigned session, or nobody. The general project cannot have an owner (the
 * server refuses one), so the two assigned cases cannot disagree. `undefined` — a project the
 * loaded list does not hold — says nothing rather than claiming an assignment one way or the other.
 */
export function replySentence(project: ReplyProject | undefined): string | null {
  if (project === undefined) return null;

  if (isGeneralProject(project)) return REPLY_SENTENCE_CHIEF;

  return project.ownerSession ? REPLY_SENTENCE_SESSION : REPLY_SENTENCE_NOBODY;
}

/** What a `delivery` value this client does not know still says: that it did not arrive. */
export const REPLY_DELIVERY_UNKNOWN = "Not delivered.";

/**
 * One comment's delivery line, or null when it has no `delivery` (delivered, still pending, or an
 * agent's comment). A value this client does not know still says "Not delivered." and offers Retry:
 * the reply did not arrive, whatever the server called the reason.
 */
export function replyDeliveryLine(delivery: string | undefined): string | null {
  switch (delivery) {
    case undefined:
      return null;
    case "unassigned":
      return "Not delivered: no session is assigned to this project.";
    case "missing":
      return "Not delivered: the project's session no longer exists.";
    case "gave-up":
      return "Not delivered: the session could not be reached.";
    case "paused":
      return "Not delivered: the project is archived or the tracker is off.";
    default:
      return REPLY_DELIVERY_UNKNOWN;
  }
}

/** The answer a successful re-arm gives: the reply is pending again. */
const ReplyRearmAnswer = Schema.Struct({
  code: Schema.String,
  commentId: Schema.Finite,
  delivery: Schema.Literals(["pending"]),
});

/**
 * `POST /api/projects/:code/issues/:number/comments/:comment/rearm`: retry one reply whose delivery
 * failed. Only a reply in a failed state can be re-armed (anything else is the route's 409), and a
 * comment the project does not hold is its 404. The request id makes the write replayable.
 */
export async function rearmIssueReply(
  code: string,
  number: number,
  comment: number,
  requestId: string = crypto.randomUUID(),
): Promise<void> {
  Schema.decodeUnknownSync(Schema.fromJsonString(ReplyRearmAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/issues/${number}/comments/${comment}/rearm`,
      { requestId },
    ),
  );
}

/** What one Retry answer means for the line: clear it, reread the issue, or keep it and say so. */
export type ReplyRetryOutcome = "pending" | "refetch" | "failed";

/**
 * Run one Retry and say what its answer means. Success clears the line (the reply is pending again).
 * A 409 means the reply was no longer in a failed state, so the issue is reread and its own answer
 * decides what shows. Every other failure (404, 5xx, a dropped connection) keeps the line and is
 * reported beside it.
 */
export async function replyRetryOutcome(rearm: () => Promise<void>): Promise<ReplyRetryOutcome> {
  try {
    await rearm();

    return "pending";
  } catch (cause) {
    return cause instanceof RequestError && cause.status === 409 ? "refetch" : "failed";
  }
}

/**
 * The Retry request id for one reply in one failed state. Retrying the same click again replays the
 * same id (`stableRequest`), so a lost answer cannot turn into a second write; the shown state is
 * part of the key, because a line that changed is a new intent.
 */
export function replyRetryRequest(
  held: { readonly key: string; readonly id: string } | undefined,
  code: string,
  number: number,
  comment: Pick<IssueComment, "id" | "delivery">,
  mint: () => string,
) {
  return stableRequest(
    held,
    `${code}-${number}\u0000${comment.id}\u0000${comment.delivery ?? ""}`,
    mint,
  );
}

/** Comments oldest first by their own id, with a duplicate ignored. */
function insertComment(
  comments: readonly IssueComment[],
  comment: IssueComment,
): readonly IssueComment[] {
  if (comments.some((entry) => entry.id === comment.id)) return comments;

  return [...comments, comment].sort((left, right) => left.id - right.id);
}

/** Apply a status answer without dropping comments that arrived while the move was in flight. */
export function applyStatus(thread: IssueThread, update: IssueUpdate): IssueThread {
  return {
    ...thread,
    issue: update.issue,
    comments: update.comment ? insertComment(thread.comments, update.comment) : thread.comments,
  };
}

/** Append a comment to the thread as it is now, after any status answer that landed first. */
export function applyComment(thread: IssueThread, comment: IssueComment): IssueThread {
  return { ...thread, comments: insertComment(thread.comments, comment) };
}

/** Keep an epic choice over a live reread until its write answers; `undefined` is no pending. */
export function withPendingEpic(
  thread: IssueThread,
  epicNumber: number | null | undefined,
): IssueThread {
  return epicNumber === undefined ? thread : { ...thread, issue: { ...thread.issue, epicNumber } };
}

/** Keep a move's optimistic status over a live reread until its write answers. */
export function withPendingStatus(
  thread: IssueThread,
  status: IssueStatus | undefined,
): IssueThread {
  return status ? { ...thread, issue: { ...thread.issue, status } } : thread;
}

/** One epic as the tracker answers it; its status is derived from its issues. */
const EpicRecord = Schema.Struct({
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

export type Epic = typeof EpicRecord.Type;

const EpicPageAnswer = Schema.Struct({
  code: Schema.String,
  epics: Schema.Array(EpicRecord),
  nextCursor: Schema.NullOr(Schema.String),
});

/** One page of epics as the API answered it. */
export function epicPage(text: string): readonly Epic[] {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicPageAnswer))(text).epics;
}

/** `GET /api/projects/:code/epics`: the project's newest epics first. */
export async function readEpics(code: string, signal?: AbortSignal): Promise<readonly Epic[]> {
  return epicPage(
    await request(`/projects/${encodeURIComponent(code)}/epics?limit=100`, undefined, signal),
  );
}

const PullsAnswer = Schema.Struct({
  code: Schema.String,
  pulls: Schema.Array(PullRecord),
  removed: Schema.optional(Schema.Boolean),
});

/** `POST …/issues/:number/pulls`: link an `owner/repo` and number; the answer is the new list. */
export async function linkIssuePull(
  code: string,
  number: number,
  repository: string,
  pullNumber: number,
  requestId: string = crypto.randomUUID(),
): Promise<readonly IssuePull[]> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PullsAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/issues/${number}/pulls`, {
      repository,
      number: pullNumber,
      requestId,
    }),
  ).pulls;
}

/** `POST …/pulls/unlink`: remove one link; unlinking a missing link is a no-op, not an error. */
export async function unlinkIssuePull(
  code: string,
  number: number,
  repository: string,
  pullNumber: number,
  requestId: string = crypto.randomUUID(),
): Promise<readonly IssuePull[]> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PullsAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/issues/${number}/pulls/unlink`, {
      repository,
      number: pullNumber,
      requestId,
    }),
  ).pulls;
}

/** A project write's answer, with the same project shape the list reads. */
const ProjectAnswer = Schema.Struct({ project: ProjectRecord });

/** `POST /api/projects`: claim a code. */
export async function createProject(
  fields: { readonly code: string; readonly title: string; readonly description?: string },
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request("/projects", { ...fields, requestId }),
  ).project;
}

/** `PATCH /api/projects/:code`: change a project's title or description. */
export async function updateProject(
  code: string,
  fields: { readonly title?: string; readonly description?: string | null },
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}`,
      { ...fields, requestId },
      undefined,
      "PATCH",
    ),
  ).project;
}

/** `POST /api/projects/:code/rename`: give a project a new code. */
export async function renameProject(
  code: string,
  newCode: string,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/rename`,
      { newCode, requestId },
      undefined,
      "POST",
    ),
  ).project;
}

/** The longest issue or epic description, and a comment: the server's body cap. */
export const BODY_MAX = 20_000;

/** The longest project description the directory stores. */
export const PROJECT_DESCRIPTION_MAX = 4_000;

/** Whether a value is past a server cap; the forms refuse it before making a request. */
export function overLimit(value: string, max: number) {
  return value.length > max;
}

/** `POST /api/projects/:code/archive` and `/unarchive`: hide a project, or show it again. */
export async function archiveProject(
  code: string,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/archive`, { requestId }),
  ).project;
}

/** `POST /api/projects/:code/unarchive`: show a hidden project again. */
export async function unarchiveProject(
  code: string,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/unarchive`, { requestId }),
  ).project;
}

/**
 * `PUT /api/projects/:code/owner`: make a session this project's tracker (`session` is its public
 * id) or clear the owner (`null`). The server refuses an id that is not a session public id, a
 * project that is GEN or archived, and a session that already owns another project; those refusals
 * are the dialog's error text, unchanged.
 */
export async function setProjectOwner(
  code: string,
  session: string | null,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/owner`,
      { session, requestId },
      undefined,
      "PUT",
    ),
  ).project;
}

/** A create answer: the issue, and the first comment when the Worker confirms it stored one. */
const CreatedIssueAnswer = Schema.Struct({
  issue: IssueRecord,
  comment: Schema.optional(Schema.NullOr(CommentRecord)),
});

/**
 * The request id a create posts a comment under when the Worker it reached did not store it: a UUID
 * derived from the create's own id, so a retried save derives the same one and the comment lands
 * once. The server has the same derivation (src/projects.ts) for the object and tool paths.
 */
async function commentRequestIdFor(requestId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`create-comment:${requestId}`),
  );

  const bytes = new Uint8Array(digest).subarray(0, 16);

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * `POST /api/projects/:code/issues`: open an issue.
 *
 * An older Worker's body schema does not know `comment`, so it drops it while creating the issue.
 * The answer then carries no comment: the page posts it itself, under an id derived from the
 * create's, rather than losing text the person typed. A failure posting it is thrown, so the dialog
 * keeps the text and shows why.
 */
export async function createIssue(
  code: string,
  fields: {
    readonly title: string;
    readonly description?: string;
    readonly status?: IssueStatus;
    /** The issue's first comment, stored by the same write; a `needs you` issue requires one. */
    readonly comment?: string;
    readonly epic?: number;
  },
  requestId: string = crypto.randomUUID(),
): Promise<Issue> {
  const comment = fields.comment?.trim();

  if (
    comment !== undefined &&
    (comment.length === 0 || comment.length > 20_000 || !comment.isWellFormed())
  )
    throw new Error("Expected a comment of 1 to 20,000 characters, with well-formed text");

  if (fields.status === "needs you" && comment === undefined)
    throw new Error("Creating a `needs you` issue needs a comment in the same call");

  const answer = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedIssueAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/issues`, {
      ...fields,
      comment,
      requestId,
    }),
  );

  if (comment !== undefined && answer.comment === undefined)
    await addIssueComment(code, answer.issue.number, comment, await commentRequestIdFor(requestId));

  return answer.issue;
}

/** `PATCH /api/projects/:code/issues/:number`: change an issue's title, description or epic. */
export async function updateIssue(
  code: string,
  number: number,
  fields: {
    readonly title?: string;
    readonly description?: string | null;
    readonly epic?: number | null;
  },
  requestId: string = crypto.randomUUID(),
): Promise<IssueUpdate> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssueUpdateAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/issues/${number}`,
      { ...fields, requestId },
      undefined,
      "PATCH",
    ),
  );
}

const EpicAnswer = Schema.Struct({ epic: EpicRecord });

/** `POST /api/projects/:code/epics`: open an epic. */
export async function createEpic(
  code: string,
  fields: { readonly title: string; readonly description?: string },
  requestId: string = crypto.randomUUID(),
): Promise<Epic> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/epics`, { ...fields, requestId }),
  ).epic;
}

const EpicUpdateAnswer = Schema.Struct({ epic: EpicRecord, comment: Schema.NullOr(CommentRecord) });

/** `PATCH /api/projects/:code/epics/:number`: change an epic's title or description. */
export async function updateEpic(
  code: string,
  number: number,
  fields: { readonly title?: string; readonly description?: string | null },
  requestId: string = crypto.randomUUID(),
): Promise<Epic> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicUpdateAnswer))(
    await request(
      `/projects/${encodeURIComponent(code)}/epics/${number}`,
      { ...fields, requestId },
      undefined,
      "PATCH",
    ),
  ).epic;
}

const EpicThreadAnswer = Schema.Struct({
  code: Schema.String,
  epic: EpicRecord,
  comments: Schema.Array(CommentRecord),
  nextCommentId: Schema.NullOr(Schema.Finite),
});

/** One epic, its derived status and counts, and its first page of comments. */
export type EpicThread = typeof EpicThreadAnswer.Type;

/** `GET /api/projects/:code/epics/:number`: one epic and its comments. */
export async function readEpicThread(
  code: string,
  number: number,
  signal?: AbortSignal,
): Promise<EpicThread> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicThreadAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/epics/${number}`, undefined, signal),
  );
}

const EpicCommentAnswer = Schema.Struct({ code: Schema.String, comment: CommentRecord });

/** `POST /api/projects/:code/epics/:number/comments`: say something on an epic. */
export async function addEpicComment(
  code: string,
  number: number,
  text: string,
  requestId: string = crypto.randomUUID(),
): Promise<IssueComment> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicCommentAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/epics/${number}/comments`, {
      text,
      requestId,
    }),
  ).comment;
}

/** The project and number an `/issues/CODE-E12` address names. */
export function parseEpicKey(
  key: string,
): { readonly code: string; readonly number: number } | null {
  const match = /^([A-Z]{3,6})-E([1-9][0-9]*)$/.exec(key);

  if (!match) return null;

  return { code: match[1], number: Number(match[2]) };
}

/** The display key for an epic: the issue route's `E` form, so it opens the epic panel. */
export function epicDisplayKey(epic: { readonly code: string; readonly number: number }) {
  return `${epic.code}-E${epic.number}`;
}

/** A visible title for a status the server answered as a plain string. */
export function statusTitle(value: string) {
  const status = ISSUE_STATUSES.find((entry) => entry === value);

  return status ? STATUS_TITLES[status] : value;
}

/** A class-safe spelling of a status for colour, e.g. `needs-you`. */
export function statusClass(value: string) {
  return `status-${value.replaceAll(" ", "-")}`;
}

/** At most 20 pull requests can be linked to one issue. */
export const PULL_LIMIT = 20;

/**
 * A pasted pull request reference: `owner/repo#41`, `owner/repo/pull/41` or a GitHub URL of that
 * shape. Lower-cased like the server stores it; `null` when it is not one.
 */
export function parsePullReference(
  text: string,
): { readonly repository: string; readonly number: number } | null {
  const match =
    /^(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:#|\/pull\/)([1-9][0-9]*)\/?$/.exec(
      text.trim(),
    );

  if (!match) return null;

  return { repository: match[1]!.toLowerCase(), number: Number(match[2]) };
}
