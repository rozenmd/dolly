import * as Schema from "effect/Schema";
import { request, RequestError, type ApiBody } from "./api";

export type IssueStatus = "needs you" | "in review" | "done";

export const ISSUE_STATUSES: readonly IssueStatus[] = ["needs you", "in review", "done"];

export const STATUS_TITLES: Readonly<Record<IssueStatus, string>> = {
  "needs you": "Needs you",
  "in review": "In review",
  done: "Done",
};

export const STATUS_QUERIES: Readonly<Record<IssueStatus, string>> = {
  "needs you": "needs-you",
  "in review": "in-review",
  done: "done",
};

const ProjectCounts = Schema.Struct({
  needsYou: Schema.Finite,
  inReview: Schema.Finite,
  done: Schema.Finite,
});

const ProjectRecord = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  createdAt: Schema.Finite,
  counts: Schema.optional(ProjectCounts),
});

export type Project = typeof ProjectRecord.Type;

const ProjectsAnswer = Schema.Struct({ projects: Schema.Array(ProjectRecord) });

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
                                                                                            
  counts: Schema.optional(CountsRecord),
  nextCursor: Schema.NullOr(Schema.String),
});

export type IssuePage = typeof IssuePageAnswer.Type;

export function issuePage(text: string): IssuePage {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssuePageAnswer))(text);
}

export function countOf(counts: IssueCounts, status: IssueStatus): number {
  if (status === "needs you") return counts.needsYou;

  if (status === "in review") return counts.inReview;

  return counts.done;
}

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

export function needsYouTotal(pages: readonly IssuePage[]): number {
  return countsFor(pages, "needs you");
}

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

export type Section = {
  readonly issues: readonly Issue[];
  readonly count: number;
  readonly cursors: Readonly<Record<string, string>>;
};

export function liveCodesMatch(
  codes: readonly string[] | undefined,
  ...wanted: readonly (string | undefined)[]
) {
  return (
    !codes ||
    codes.length === 0 ||
                                                                                
    wanted.includes("") ||
    wanted.some((code) => code !== undefined && codes.includes(code))
  );
}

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

export function projectChoices(projects: readonly Project[]): ProjectChoice[] {
  return [
    { value: "", label: "All projects" },
    ...projects.map((project) => ({
      value: project.code,
      label: `${project.code} · ${project.title}`,
    })),
  ];
}

export function projectNeedsYou(projects: readonly Project[]): number | null {
  let total = 0;

  for (const project of projects) {
    if (project.counts === undefined) return null;

    total += project.counts.needsYou;
  }

  return total;
}

export function projectName(projects: readonly Project[], code: string): string {
  return projects.find((project) => project.code === code)?.title ?? code;
}

export function trackerSetting(text: string): boolean {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ enabled: Schema.Boolean })),
  )(text).enabled;
}

export async function readTrackerSetting(signal?: AbortSignal): Promise<boolean> {
  return trackerSetting(await request("/settings/projects", undefined, signal));
}

export const ISSUE_TRACKER_CHANGED = "dolly:issue-tracker-changed";

export function announceTrackerSetting() {
  window.dispatchEvent(new Event(ISSUE_TRACKER_CHANGED));
}

export async function writeTrackerSetting(enabled: boolean): Promise<boolean> {
  return trackerSetting(await request("/settings/projects", { enabled }, undefined, "PUT"));
}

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

export async function readNeedsYou(
  projects: readonly Project[],
  signal?: AbortSignal,
): Promise<number> {
  const pages: IssuePage[] = [];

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

const CommentRecord = Schema.Struct({
  id: Schema.Finite,
  itemKind: Schema.String,
  itemNumber: Schema.Finite,
  body: Schema.String,
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
});

export type IssueComment = typeof CommentRecord.Type;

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

export type IssueThread = typeof IssueThreadAnswer.Type;

const IssueUpdateAnswer = Schema.Struct({
  code: Schema.String,
  issue: IssueRecord,
  comment: Schema.NullOr(CommentRecord),
});

export type IssueUpdate = typeof IssueUpdateAnswer.Type;

const CommentAnswer = Schema.Struct({ code: Schema.String, comment: CommentRecord });

export type AddedIssueComment = typeof CommentAnswer.Type;

export function issueThread(text: string): IssueThread {
  return Schema.decodeUnknownSync(Schema.fromJsonString(IssueThreadAnswer))(text);
}

export function parseIssueKey(
  key: string,
): { readonly code: string; readonly number: number } | null {
  const match = /^([A-Z]{3,6})-([1-9][0-9]*)$/.exec(key);

  if (!match) return null;

  return { code: match[1], number: Number(match[2]) };
}

export async function readIssueThread(
  code: string,
  number: number,
  signal?: AbortSignal,
): Promise<IssueThread> {
  return issueThread(
    await request(`/projects/${encodeURIComponent(code)}/issues/${number}`, undefined, signal),
  );
}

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

export function stableRequest(
  held: { readonly key: string; readonly id: string } | undefined,
  key: string,
  mint: () => string,
) {
  return held?.key === key ? held : { key, id: mint() };
}

function insertComment(
  comments: readonly IssueComment[],
  comment: IssueComment,
): readonly IssueComment[] {
  if (comments.some((entry) => entry.id === comment.id)) return comments;

  return [...comments, comment].sort((left, right) => left.id - right.id);
}

export function applyStatus(thread: IssueThread, update: IssueUpdate): IssueThread {
  return {
    ...thread,
    issue: update.issue,
    comments: update.comment ? insertComment(thread.comments, update.comment) : thread.comments,
  };
}

export function applyComment(thread: IssueThread, comment: IssueComment): IssueThread {
  return { ...thread, comments: insertComment(thread.comments, comment) };
}

export function withPendingEpic(
  thread: IssueThread,
  epicNumber: number | null | undefined,
): IssueThread {
  return epicNumber === undefined ? thread : { ...thread, issue: { ...thread.issue, epicNumber } };
}

export function withPendingStatus(
  thread: IssueThread,
  status: IssueStatus | undefined,
): IssueThread {
  return status ? { ...thread, issue: { ...thread.issue, status } } : thread;
}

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

export function epicPage(text: string): readonly Epic[] {
  return Schema.decodeUnknownSync(Schema.fromJsonString(EpicPageAnswer))(text).epics;
}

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

const ProjectAnswer = Schema.Struct({ project: ProjectRecord });

export async function createProject(
  fields: { readonly code: string; readonly title: string; readonly description?: string },
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request("/projects", { ...fields, requestId }),
  ).project;
}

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

export const BODY_MAX = 20_000;

export const PROJECT_DESCRIPTION_MAX = 4_000;

export function overLimit(value: string, max: number) {
  return value.length > max;
}

export async function archiveProject(
  code: string,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/archive`, { requestId }),
  ).project;
}

export async function unarchiveProject(
  code: string,
  requestId: string = crypto.randomUUID(),
): Promise<Project> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(ProjectAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/unarchive`, { requestId }),
  ).project;
}

const CreatedIssueAnswer = Schema.Struct({ issue: IssueRecord });

export async function createIssue(
  code: string,
  fields: {
    readonly title: string;
    readonly description?: string;
    readonly status?: IssueStatus;
    readonly epic?: number;
  },
  requestId: string = crypto.randomUUID(),
): Promise<Issue> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(CreatedIssueAnswer))(
    await request(`/projects/${encodeURIComponent(code)}/issues`, { ...fields, requestId }),
  ).issue;
}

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

export type EpicThread = typeof EpicThreadAnswer.Type;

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

export function parseEpicKey(
  key: string,
): { readonly code: string; readonly number: number } | null {
  const match = /^([A-Z]{3,6})-E([1-9][0-9]*)$/.exec(key);

  if (!match) return null;

  return { code: match[1], number: Number(match[2]) };
}

export function epicDisplayKey(epic: { readonly code: string; readonly number: number }) {
  return `${epic.code}-E${epic.number}`;
}

export function statusTitle(value: string) {
  const status = ISSUE_STATUSES.find((entry) => entry === value);

  return status ? STATUS_TITLES[status] : value;
}

export function statusClass(value: string) {
  return `status-${value.replaceAll(" ", "-")}`;
}

export const PULL_LIMIT = 20;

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
