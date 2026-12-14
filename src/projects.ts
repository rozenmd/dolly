import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SOCKET_SIGNED_OUT, SOCKET_SIGNED_OUT_REASON, SID } from "./auth-contract";
import { exceptionDetails } from "./diagnostics";
import type { Env } from "./env";
import { parsePublicId } from "./session-id";
import {
  REVOKED_FRAME,
  SignInGuard,
  closeSignInSockets,
  signInFields,
  seededUpgrade,
  signInOfRequest,
  untaggedRefusal,
  sidTag,
  socketTags,
} from "./socket-sign-in";

export const DIRECTORY = "projects";

const PROJECT_PREFIX = "project-";

const PROJECT_NAME = /^project-([A-Z]{3,6})$/;

const CODE_INPUT = /^[A-Za-z]{3,6}$/;

const CODE = /^[A-Z]{3,6}$/;

const RESERVED: ReadonlySet<string> = new Set(["ALL", "NEW", "API", "GEN"]);

const GENERAL_CODE = "GEN";

const GENERAL_TITLE = "General";

export const SCHEMA_VERSION = 5;

const VERSION_KEY = "schema_version";

const ENABLED_KEY = "enabled";

export const GENERAL_BOOTSTRAP_REQUEST = "00000000-0000-4000-8000-000000000001";

const GENERAL_BOOTSTRAP_KEY = "general_bootstrap";

const CODE_KEY = "code";

const REVISION_KEY = "code_revision";

const ITEM_SEQUENCE = "item";

const CREATE_PROJECT = "create-project";
const ENSURE_GENERAL = "ensure-general";
const UPDATE_PROJECT = "update-project";
const ARCHIVE_PROJECT = "archive-project";
const UNARCHIVE_PROJECT = "unarchive-project";
const SET_PROJECT_OWNER = "set-project-owner";
const RENAME_PROJECT = "rename-project";
const CREATE_ISSUE = "create-issue";
const UPDATE_ISSUE = "update-issue";
const ADD_COMMENT = "add-comment";
const CREATE_EPIC = "create-epic";
const UPDATE_EPIC = "update-epic";
const LINK_PULL = "link-pull";
const UNLINK_PULL = "unlink-pull";
const LINK_SESSION = "link-session";
const SET_CODE = "set-code";
const RETRY_OWNER_REPLY = "retry-owner-reply";

const TITLE_MAX = 200;
const PROJECT_DESCRIPTION_MAX = 4_000;

const BODY_MAX = 20_000;

const SESSION_MAX = 128;

const FEED_PATH = "/events";

const FEED_TAG = "projects-feed";

const FEED_MAX = 64;

const EVENT_CODES_MAX = 8;

const PULL_LINKS_MAX = 20;

const OWNER_REPLY_PENDING = "pending";
const OWNER_REPLY_CLAIMED = "claimed";
const OWNER_REPLY_DELIVERED = "delivered";
const OWNER_REPLY_FAILED = "failed";

const OWNER_REPLY_UNASSIGNED = "unassigned";
const OWNER_REPLY_MISSING = "missing";
const OWNER_REPLY_GAVE_UP = "gave-up";
const OWNER_REPLY_PAUSED = "paused";

const OWNER_REPLY_LEASE = 30_000;

const OWNER_REPLY_GIVE_UP = 24 * 60 * 60 * 1000;

const OWNER_REPLY_BACKOFF: readonly number[] = [1_000, 5_000, 30_000, 120_000, 600_000, 1_800_000];
const OWNER_REPLY_BACKOFF_MAX = 3_600_000;

const OWNER_REPLY_PER_ALARM = 10;

const OWNER_REPLY_DELIVERED_KEPT = 7 * 24 * 60 * 60 * 1000;
const OWNER_REPLY_FAILED_KEPT = 30 * 24 * 60 * 60 * 1000;

const OWNER_REPLY_PRUNE_MAX = 100;

const COUNT_MAX = 1_000_000_000;

const ISSUES_ANCESTORS_MAX = 8;

const DEFAULT_LIMIT = 20;

const LIMIT_MAX = 100;

const NAME_RULE =
  "Expected the object name `projects` (the directory) or `project-<CODE>` with a code of 3 to 6 letters A-Z";

const CREATE_PROJECT_RULE =
  "Expected { code: 3 to 6 letters A-Z, title: 1 to 200 characters, description?: string, ownerSession?: a session public id, requestId: UUID }, with well-formed text";

const ENSURE_GENERAL_RULE =
  "Expected { ownerSession?: string, requestId: UUID, bootstrap?: boolean }, with well-formed text";

const GENERAL_ARCHIVED =
  "The general project is archived; unarchive it in Settings before turning the issue tracker on.";

export const GENERAL_ARCHIVE_REFUSAL = "The general project cannot be archived.";

export const GENERAL_OWNER_REFUSAL = "The general project cannot have an owner.";

export const TRACKER_OWNER = "owner";

function isGeneralProject(row: ProjectRow) {
  return row.code === GENERAL_CODE || row.object_name === projectObjectName(GENERAL_CODE);
}

const UPDATE_PROJECT_RULE =
  "Expected { code: 3 to 6 letters A-Z, title?: 1 to 200 characters, description?: string or null (null clears it), requestId: UUID }, with well-formed text";

const ARCHIVE_PROJECT_RULE = "Expected { code: 3 to 6 letters A-Z, requestId: UUID }";

const SET_PROJECT_OWNER_RULE =
  "Expected { code: 3 to 6 letters A-Z, session: a session public id or null, requestId: UUID }";

const RENAME_PROJECT_RULE =
  "Expected { code: 3 to 6 letters A-Z, newCode: 3 to 6 letters A-Z, requestId: UUID }";

const RESOLVE_RULE = "Expected { code: 3 to 6 letters A-Z }";

const CREATE_ISSUE_RULE =
  "Expected { title: 1 to 200 characters, description?: string up to 20,000 characters or null, status?: `needs you` | `in review` | `done`, comment?: string up to 20,000 characters, author: 1 to 128 characters, authorTitle?: 1 to 200 characters, epicNumber?: positive integer, requestId: UUID }, with well-formed text";

const GET_ISSUE_RULE =
  "Expected { number: positive integer, after?: positive integer (a comment id), limit?: positive integer (capped at 100) }";

const LIST_ISSUES_RULE =
  "Expected { status?: `needs you` | `in review` | `done`, after?: { updatedAt, number } (the previous page's nextAfter), limit?: positive integer (capped at 100) }";

const UPDATE_ISSUE_RULE =
  "Expected { number: positive integer, title?: 1 to 200 characters, description?: string up to 20,000 characters or null, status?: `needs you` | `in review` | `done`, epicNumber?: positive integer or null (null clears it), by: 1 to 128 characters, byTitle?: 1 to 200 characters, comment?: 1 to 20,000 characters, requestId: UUID }, with well-formed text";

const CREATE_EPIC_RULE =
  "Expected { title: 1 to 200 characters, description?: string up to 20,000 characters or null, comment?: string up to 20,000 characters, author: 1 to 128 characters, authorTitle?: 1 to 200 characters, requestId: UUID }, with well-formed text";

const UPDATE_EPIC_RULE =
  "Expected { number: positive integer, title?: 1 to 200 characters, description?: string up to 20,000 characters or null, by: 1 to 128 characters, byTitle?: 1 to 200 characters, comment?: 1 to 20,000 characters, requestId: UUID }, with well-formed text";

const GET_EPIC_RULE =
  "Expected { number: positive integer, after?: positive integer (a comment id), limit?: positive integer (capped at 100) }";

const LIST_EPICS_RULE =
  "Expected { after?: positive integer (the previous page's nextAfter), limit?: positive integer (capped at 100) }";

const LINK_PULL_RULE =
  "Expected { number: positive integer, repository: `owner/repo`, pullNumber: positive integer (at most 2147483647), requestId: UUID }";

const UNLINK_PULL_RULE = LINK_PULL_RULE;

const LINK_SESSION_RULE =
  "Expected { number: positive integer, session: 1 to 128 characters, requestId: UUID }, with well-formed text";

const RECORD_COUNTS_RULE =
  "Expected { code: 3 to 6 letters A-Z, counts: { needsYou, inReview, done } non-negative integers, at: positive number }";

const ISSUES_ACCESS_RULE =
  "Expected { actor: 1 to 200 characters, ancestors: at most 8 session ids, write: boolean }, with well-formed text";

const ADD_COMMENT_RULE =
  "Expected { itemKind: `issue` | `epic`, itemNumber: positive integer, body: 1 to 20,000 characters, author: 1 to 128 characters, authorTitle?: 1 to 200 characters, requestId: UUID }, with well-formed text";

const SET_CODE_RULE =
  "Expected { code: 3 to 6 letters A-Z, revision: positive integer (the codeRevision a rename answered), requestId: UUID }";

const SET_SETTINGS_RULE = "Expected { enabled: boolean }";

const AnnounceProjects = Schema.Struct({ codes: Schema.optional(Schema.Array(Schema.String)) });

const Instant = Schema.Finite.check(Schema.isGreaterThan(0));

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

const WellFormed = Schema.makeFilter((value: string) => !LONE_SURROGATE.test(value), {
  message: "Expected well-formed text",
});

function instant(now: number) {
  const decoded = Schema.decodeUnknownOption(Instant)(now);

  if (Option.isNone(decoded)) throw new Error("Expected the current time");

  return decoded.value;
}

const Title = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(TITLE_MAX), WellFormed);

const Description = Schema.String.check(Schema.isMaxLength(PROJECT_DESCRIPTION_MAX), WellFormed);

const Body = Schema.String.check(Schema.isMaxLength(BODY_MAX), WellFormed);

export const CommentBody = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(BODY_MAX),
  WellFormed,
);

const SessionName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SESSION_MAX),
  WellFormed,
);

const Code = Schema.String.check(Schema.isPattern(CODE_INPUT));

const RequestId = Schema.String.check(Schema.isUUID());

const IssueNumber = Schema.Int.check(Schema.isGreaterThan(0));

const PageLimit = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const CommentId = Schema.Int.check(Schema.isGreaterThan(0));

const IssueStatus = Schema.Literals(["needs you", "in review", "done"]);

export type IssueStatus = typeof IssueStatus.Type;

const IssueCursor = Schema.Struct({
  updatedAt: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  number: IssueNumber,
});

export type IssueCursor = typeof IssueCursor.Type;

const CreateProject = Schema.Struct({
  code: Code,
  title: Title,
  description: Schema.optional(Description),
  ownerSession: Schema.optional(SessionName),
  requestId: RequestId,
});

const EnsureGeneralProject = Schema.Struct({
  ownerSession: Schema.optional(SessionName),
  requestId: RequestId,

  bootstrap: Schema.optional(Schema.Boolean),
});

const UpdateProject = Schema.Struct({
  code: Code,
  title: Schema.optional(Title),
  description: Schema.optional(Schema.NullOr(Description)),
  requestId: RequestId,
});

const ArchiveProject = Schema.Struct({ code: Code, requestId: RequestId });

const SetProjectOwner = Schema.Struct({
  code: Code,
  session: Schema.NullOr(Schema.String),
  requestId: RequestId,
});

const RenameProjectCode = Schema.Struct({
  code: Code,
  newCode: Code,
  requestId: RequestId,
});

const Resolve = Schema.Struct({ code: Code });

const ListProjects = Schema.Struct({ includeArchived: Schema.optional(Schema.Boolean) });

const Describe = Schema.Struct({ code: Schema.optional(Code) });

const SetSettings = Schema.Struct({ enabled: Schema.Boolean });

const SetCode = Schema.Struct({
  code: Code,

  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  requestId: RequestId,
});

const CreateIssue = Schema.Struct({
  title: Title,
  description: Schema.optional(Schema.NullOr(Body)),
  status: Schema.optional(IssueStatus),
  comment: Schema.optional(CommentBody),
  author: SessionName,
  authorTitle: Schema.optional(Title),
  epicNumber: Schema.optional(IssueNumber),
  requestId: RequestId,
});

const GetIssue = Schema.Struct({
  number: IssueNumber,
  after: Schema.optional(CommentId),
  limit: Schema.optional(PageLimit),
});

const ListIssues = Schema.Struct({
  status: Schema.optional(IssueStatus),
  after: Schema.optional(IssueCursor),
  limit: Schema.optional(PageLimit),
  sessionId: Schema.optional(SessionName),
});

const UpdateIssue = Schema.Struct({
  number: IssueNumber,
  title: Schema.optional(Title),
  description: Schema.optional(Schema.NullOr(Body)),
  status: Schema.optional(IssueStatus),
  epicNumber: Schema.optional(Schema.NullOr(IssueNumber)),
  by: SessionName,
  byTitle: Schema.optional(Title),
  comment: Schema.optional(CommentBody),
  requestId: RequestId,
});

const CreateEpic = Schema.Struct({
  title: Title,
  description: Schema.optional(Schema.NullOr(Body)),
  comment: Schema.optional(CommentBody),
  author: SessionName,
  authorTitle: Schema.optional(Title),
  requestId: RequestId,
});

const UpdateEpic = Schema.Struct({
  number: IssueNumber,
  title: Schema.optional(Title),
  description: Schema.optional(Schema.NullOr(Body)),
  by: SessionName,
  byTitle: Schema.optional(Title),
  comment: Schema.optional(CommentBody),
  requestId: RequestId,
});

const GetEpic = Schema.Struct({
  number: IssueNumber,
  after: Schema.optional(CommentId),
  limit: Schema.optional(PageLimit),
});

const ListEpics = Schema.Struct({
  after: Schema.optional(IssueNumber),
  limit: Schema.optional(PageLimit),
});

const PullNumber = Schema.Int.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(2_147_483_647),
);

const PullRepository = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(201),
  Schema.isPattern(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  Schema.makeFilter(
    (value: string) => {
      const [owner, name] = value.split("/");

      return (owner?.length ?? 0) <= 100 && (name?.length ?? 0) <= 100;
    },
    { message: "Expected an owner and a repository of at most 100 characters each" },
  ),
  WellFormed,
);

const LinkPull = Schema.Struct({
  number: IssueNumber,
  repository: PullRepository,
  pullNumber: PullNumber,
  requestId: RequestId,
});

const UnlinkPull = Schema.Struct({
  number: IssueNumber,
  repository: PullRepository,
  pullNumber: PullNumber,
  requestId: RequestId,
});

const LinkSession = Schema.Struct({
  number: IssueNumber,
  session: SessionName,
  requestId: RequestId,
});

const StatusCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(COUNT_MAX),
);

const RecordProjectCounts = Schema.Struct({
  code: Code,
  counts: Schema.Struct({ needsYou: StatusCount, inReview: StatusCount, done: StatusCount }),
  at: Instant,
});

const Actor = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SESSION_MAX),
  WellFormed,
);

const Ancestors = Schema.Array(Actor).check(
  Schema.makeFilter((value: readonly string[]) => value.length <= ISSUES_ANCESTORS_MAX, {
    message: `Expected at most ${ISSUES_ANCESTORS_MAX} ancestor session ids`,
  }),
);

const IssuesAccess = Schema.Struct({ actor: Actor, ancestors: Ancestors, write: Schema.Boolean });

const AddComment = Schema.Struct({
  itemKind: Schema.Literals(["issue", "epic"]),
  itemNumber: IssueNumber,
  body: CommentBody,
  author: SessionName,
  authorTitle: Schema.optional(Title),
  requestId: RequestId,
});

const OwnerReplyRef = Schema.Struct({
  issue: IssueNumber,
  comment: CommentId,
  session: Schema.NullOr(Schema.String),
});

const ProjectObject = Schema.String.check(
  Schema.isMaxLength(200),
  Schema.makeFilter((value: string) => PROJECT_NAME.test(value), {
    message: "Expected `project-<CODE>` with a code of 3 to 6 letters A-Z",
  }),
);

const ProjectOwner = Schema.Struct({ project: ProjectObject });

const SettleOwnerReply = Schema.Struct({
  comment: CommentId,
  attempt: Schema.Int.check(Schema.isGreaterThan(0)),
  outcome: Schema.Literals(["delivered", "none", "gone", "transient", "paused"]),
});

const RetryOwnerReply = Schema.Struct({
  issue: IssueNumber,
  comment: CommentId,
  requestId: RequestId,
});

interface SentBody {
  readonly [field: string]: FieldValue;
}

type FieldValue = string | number | boolean | null | undefined | SentBody | readonly FieldValue[];

function failedFields(
  fields: Record<string, Schema.ConstraintDecoder<unknown>>,
  sent: SentBody | null | undefined,
): string {
  const body: SentBody = sent ?? {};

  const failed = Object.entries(fields)
    .filter(([name, field]) => Option.isNone(Schema.decodeUnknownOption(field)(body[name])))
    .map(([name]) => name);

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

const StoredProject = Schema.Struct({
  code: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  ownerSession: Schema.NullOr(Schema.String),
  isGeneral: Schema.optional(Schema.Boolean),
  createdAt: Schema.Finite,
  archivedAt: Schema.NullOr(Schema.Finite),

  objectName: Schema.optional(Schema.String),

  counts: Schema.optional(
    Schema.Struct({ needsYou: Schema.Finite, inReview: Schema.Finite, done: Schema.Finite }),
  ),
});

const StoredProjectAnswer = Schema.Struct({ project: StoredProject });

const StoredIssue = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,

  epicNumber: Schema.optional(Schema.NullOr(Schema.Finite)),

  sessionId: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: IssueStatus,
  statusBy: Schema.NullOr(Schema.String),
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  doneAt: Schema.NullOr(Schema.Finite),
});

const StoredIssueAnswerBase = Schema.Struct({ issue: StoredIssue });

function storedIssueAnswer(stored: typeof StoredIssueAnswer.Type): IssueAnswer {
  return {
    issue: {
      ...stored.issue,
      epicNumber: stored.issue.epicNumber ?? null,
      sessionId: stored.issue.sessionId ?? null,
    },
    ...(stored.comment !== undefined && { comment: stored.comment }),
  };
}

const StoredComment = Schema.Struct({
  id: Schema.Finite,
  itemKind: Schema.Literals(["issue", "epic"]),
  itemNumber: Schema.Finite,
  body: Schema.String,
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  delivery: Schema.optional(Schema.Literals(["unassigned", "missing", "gave-up", "paused"])),
});

export type OwnerReplyDelivery = "unassigned" | "missing" | "gave-up" | "paused";

const StoredIssueAnswer = Schema.Struct({
  ...StoredIssueAnswerBase.fields,
  comment: Schema.optional(Schema.NullOr(StoredComment)),
});

const StoredUpdateAnswer = Schema.Struct({
  issue: StoredIssue,
  comment: Schema.NullOr(StoredComment),
});

function storedUpdateAnswer(stored: typeof StoredUpdateAnswer.Type): IssueUpdateAnswer {
  return {
    issue: {
      ...stored.issue,
      epicNumber: stored.issue.epicNumber ?? null,
      sessionId: stored.issue.sessionId ?? null,
    },
    comment: stored.comment,
  };
}

const StoredCommentAnswer = Schema.Struct({ comment: StoredComment });

const StoredEpic = Schema.Struct({
  number: Schema.Finite,
  code: Schema.String,
  key: Schema.String,
  title: Schema.String,
  description: Schema.NullOr(Schema.String),
  author: Schema.String,
  authorTitle: Schema.NullOr(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  status: IssueStatus,
  counts: Schema.Struct({ issues: Schema.Finite, done: Schema.Finite }),
});

const StoredEpicAnswerBase = Schema.Struct({ epic: StoredEpic });

const StoredEpicAnswer = Schema.Struct({
  ...StoredEpicAnswerBase.fields,
  comment: Schema.optional(Schema.NullOr(StoredComment)),
});

const StoredEpicUpdateAnswer = Schema.Struct({
  epic: StoredEpic,
  comment: Schema.NullOr(StoredComment),
});

const StoredPull = Schema.Struct({
  repository: Schema.String,
  number: Schema.Finite,
  url: Schema.NullOr(Schema.String),
  state: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Finite),
});

const StoredPullsAnswer = Schema.Struct({
  pulls: Schema.Array(StoredPull),
  removed: Schema.optional(Schema.Boolean),
});

const StoredCodeAnswer = Schema.Struct({ code: Schema.String, revision: Schema.Finite });

const StoredRenameAnswer = Schema.Struct({
  project: StoredProject,
  codeRevision: Schema.Finite,
});

export type ProjectRecord = {
  readonly code: string;
  readonly title: string;
  readonly description: string | null;
  readonly ownerSession: string | null;
  readonly isGeneral: boolean;
  readonly createdAt: number;
  readonly archivedAt: number | null;

  readonly objectName: string;

  readonly counts?: ProjectStatusCounts;
};

export type ProjectStatusCounts = {
  readonly needsYou: number;
  readonly inReview: number;
  readonly done: number;
};

export type ProjectCounts = ProjectStatusCounts & { readonly epics: number };

export type SettingsAnswer = { readonly enabled: boolean };

export type DescribeAnswer = {
  readonly code: string;
  readonly schemaVersion: number;

  readonly codeRevision: number;
  readonly counts: ProjectCounts;
};

export type ProjectAnswer = { readonly project: ProjectRecord };

export type ResolveAnswer = {
  readonly code: string;
  readonly objectName: string;

  readonly codeRevision: number;

  readonly archivedAt: number | null;
};

export type CodeAnswer = { readonly code: string; readonly revision: number };

export type RenameAnswer = ProjectAnswer & { readonly codeRevision: number };

export type IssueRecord = {
  readonly number: number;
  readonly code: string;
  readonly key: string;
  readonly epicNumber: number | null;

  readonly sessionId: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly status: IssueStatus;
  readonly statusBy: string | null;
  readonly author: string;
  readonly authorTitle: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly doneAt: number | null;
};

export type CommentRecord = typeof StoredComment.Type;

export type LinkedPullRecord = typeof StoredPull.Type;

export type EpicRecord = typeof StoredEpic.Type;

export type IssueAnswer = {
  readonly issue: IssueRecord;
  readonly comment?: CommentRecord | null;
};

export type IssueThreadAnswer = {
  readonly issue: IssueRecord;
  readonly comments: CommentRecord[];
  readonly pulls: LinkedPullRecord[];

  readonly nextAfter: number | null;
};

export type IssueListAnswer = {
  readonly issues: IssueRecord[];
  readonly counts: ProjectCounts;

  readonly nextAfter: IssueCursor | null;
};

export type IssueUpdateAnswer = {
  readonly issue: IssueRecord;
  readonly comment: CommentRecord | null;
};

export type CommentAnswer = { readonly comment: CommentRecord };

export type ProjectOwnerAnswer =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly ownerSession: string | null;
      readonly isGeneral: boolean;
      readonly enabled: boolean;
      readonly archivedAt: number | null;
    };

export type OwnerReplyClaimAnswer =
  | { readonly state: "none" }
  | {
      readonly state: "claimed";
      readonly attempt: number;
      readonly session: string | null;
      readonly canRetarget: boolean;
      readonly code: string;
      readonly issue: {
        readonly number: number;
        readonly title: string;
        readonly status: IssueStatus;
      };
      readonly comment: CommentRecord;
    };

export type OwnerReplySettleAnswer = { readonly applied: boolean };

export type OwnerReplyRetryAnswer = {
  readonly commentId: number;
  readonly delivery: "pending";
};

export type EpicAnswer = {
  readonly epic: EpicRecord;
  readonly comment?: CommentRecord | null;
};

export type EpicUpdateAnswer = {
  readonly epic: EpicRecord;
  readonly comment: CommentRecord | null;
};

export type EpicThreadAnswer = {
  readonly epic: EpicRecord;
  readonly comments: CommentRecord[];

  readonly nextAfter: number | null;
};

export type EpicListAnswer = {
  readonly epics: EpicRecord[];

  readonly nextAfter: number | null;
};

export type LinkedPullsAnswer = {
  readonly pulls: readonly LinkedPullRecord[];

  readonly removed?: boolean;
};

export type IssuesAccessAnswer =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly code: string; readonly objectName: string };

type StoredResponse =
  | ProjectAnswer
  | IssueAnswer
  | IssueUpdateAnswer
  | CommentAnswer
  | CodeAnswer
  | EpicAnswer
  | EpicUpdateAnswer
  | LinkedPullsAnswer
  | OwnerReplyRetryAnswer;

type Role = { readonly kind: "directory" } | { readonly kind: "project"; readonly code: string };

function roleOf(name: string | undefined): Role | undefined {
  if (name === DIRECTORY) return { kind: "directory" };

  const match = name === undefined ? null : PROJECT_NAME.exec(name);

  return match ? { kind: "project", code: match[1] } : undefined;
}

export function projectObjectName(code: string): string {
  const upper = code.toUpperCase();

  if (!CODE.test(upper))
    throw new Error(`Expected a project code of 3 to 6 letters A-Z, not \`${code}\``);

  return `${PROJECT_PREFIX}${upper}`;
}

export function isProjectCode(value: string): boolean {
  return CODE_INPUT.test(value);
}

export function isProjectObjectName(value: string): boolean {
  return PROJECT_NAME.test(value);
}

function objectNameOf(code: string, recorded: string | null): string {
  return recorded ?? `${PROJECT_PREFIX}${code}`;
}

type ProjectRow = {
  code: string;
  title: string;
  description: string | null;
  owner_session: string | null;
  created_at: number;
  archived_at: number | null;
  object_name: string | null;
  code_revision: number;
  counts_needs_you: number | null;
  counts_in_review: number | null;
  counts_done: number | null;
  counts_at: number | null;
};

const PROJECT_COLUMNS =
  "code, title, description, owner_session, created_at, archived_at, object_name, code_revision, counts_needs_you, counts_in_review, counts_done, counts_at";

function storedCounts(row: ProjectRow): ProjectStatusCounts | undefined {
  const { counts_needs_you: needsYou, counts_in_review: inReview, counts_done: done } = row;

  if (needsYou === null || inReview === null || done === null) return undefined;

  return { needsYou, inReview, done };
}

function projectRecord(row: ProjectRow): ProjectRecord {
  const counts = storedCounts(row);

  return {
    code: row.code,
    title: row.title,
    description: row.description,
    ownerSession: row.owner_session,
    isGeneral: isGeneralProject(row),
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    objectName: objectNameOf(row.code, row.object_name),
    ...(counts !== undefined && { counts }),
  };
}

function storedRenameAnswer(stored: typeof StoredRenameAnswer.Type): RenameAnswer {
  return { ...storedProjectAnswer({ project: stored.project }), codeRevision: stored.codeRevision };
}

function storedProjectAnswer(stored: typeof StoredProjectAnswer.Type): ProjectAnswer {
  const { project } = stored;

  return {
    project: {
      code: project.code,
      title: project.title,
      description: project.description,
      ownerSession: project.ownerSession,
      isGeneral:
        project.isGeneral ??
        (project.code === GENERAL_CODE ||
          objectNameOf(project.code, project.objectName ?? null) ===
            projectObjectName(GENERAL_CODE)),
      createdAt: project.createdAt,
      archivedAt: project.archivedAt,
      objectName: objectNameOf(project.code, project.objectName ?? null),
      ...(project.counts !== undefined && {
        counts: {
          needsYou: project.counts.needsYou,
          inReview: project.counts.inReview,
          done: project.counts.done,
        },
      }),
    },
  };
}

function findProject(sql: SqlStorage, code: string): ProjectRow | undefined {
  const current = sql
    .exec<ProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM project WHERE code = ?`, code)
    .toArray()[0];

  if (current !== undefined) return current;

  return sql
    .exec<ProjectRow>(
      `SELECT p.code, p.title, p.description, p.owner_session, p.created_at, p.archived_at,
              p.object_name, p.code_revision, p.counts_needs_you, p.counts_in_review,
              p.counts_done, p.counts_at
       FROM code_alias a
       JOIN project p ON COALESCE(p.object_name, ? || p.code) = a.project_object
       WHERE a.code = ?`,
      PROJECT_PREFIX,
      code,
    )
    .toArray()[0];
}

function kept<T>(next: T | undefined, current: T): T {
  return next === undefined ? current : next;
}

function projectNotFound(code: string) {
  return new Error(`Project \`${code}\` was not found`);
}

function needsYouNeedsComment(rule: string, what = "moving an issue to `needs you`") {
  return new Error(`${rule} (failed: comment): ${what} needs a comment in the same call`);
}

export function createNeedsYouCommentError() {
  return needsYouNeedsComment(CREATE_ISSUE_RULE, "creating a `needs you` issue");
}

export async function commentRequestIdFor(requestId: string): Promise<string> {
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

function issueNotFound(code: string, number: number) {
  return new Error(`Issue \`${code}-${number}\` was not found`);
}

function epicNotFound(code: string, number: number) {
  return new Error(`Epic \`${code}-${number}\` was not found`);
}

type IssueRow = {
  number: number;
  epic_number: number | null;
  session_id: string | null;
  title: string;
  description: string | null;
  status: IssueStatus;
  status_by: string | null;
  author: string;
  author_title: string | null;
  created_at: number;
  updated_at: number;
  done_at: number | null;
};

type CommentRow = {
  id: number;
  item_kind: "issue" | "epic";
  item_number: number;
  body: string;
  author: string;
  author_title: string | null;
  created_at: number;
};

type PullRow = {
  repository: string;
  number: number;
  url: string | null;
  state: string | null;
  title: string | null;
  checked_at: number | null;
};

const ISSUE_COLUMNS =
  "number, epic_number, session_id, title, description, status, status_by, author, author_title, created_at, updated_at, done_at";

const COMMENT_COLUMNS = "id, item_kind, item_number, body, author, author_title, created_at";

function issueRecord(row: IssueRow, code: string): IssueRecord {
  return {
    number: row.number,
    code,
    key: `${code}-${row.number}`,
    epicNumber: row.epic_number,
    sessionId: row.session_id,
    title: row.title,
    description: row.description,
    status: row.status,
    statusBy: row.status_by,
    author: row.author,
    authorTitle: row.author_title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    doneAt: row.done_at,
  };
}

function commentRecord(row: CommentRow): CommentRecord {
  return {
    id: row.id,
    itemKind: row.item_kind,
    itemNumber: row.item_number,
    body: row.body,
    author: row.author,
    authorTitle: row.author_title,
    createdAt: row.created_at,
  };
}

function pullRecord(row: PullRow): LinkedPullRecord {
  return {
    repository: row.repository,
    number: row.number,
    url: row.url,
    state: row.state,
    title: row.title,
    checkedAt: row.checked_at,
  };
}

type EpicRow = {
  number: number;
  title: string;
  description: string | null;
  author: string;
  author_title: string | null;
  created_at: number;
  updated_at: number;
};

type EpicAggregateRow = EpicRow & {
  issues: number;
  done: number;
  needs_you: number;
  in_review: number;
};

const EPIC_COLUMNS = "number, title, description, author, author_title, created_at, updated_at";

function epicStatus(row: EpicAggregateRow): IssueStatus {
  if (row.needs_you > 0) return "needs you";

  if (row.in_review > 0) return "in review";

  if (row.issues > 0 && row.done === row.issues) return "done";

  return "needs you";
}

function epicRecord(row: EpicAggregateRow, code: string): EpicRecord {
  return {
    number: row.number,
    code,
    key: `${code}-${row.number}`,
    title: row.title,
    description: row.description,
    author: row.author,
    authorTitle: row.author_title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    status: epicStatus(row),
    counts: { issues: row.issues, done: row.done },
  };
}

const EPIC_AGGREGATES = `e.number, e.title, e.description, e.author, e.author_title,
  e.created_at, e.updated_at,
  (SELECT COUNT(*) FROM issue i WHERE i.epic_number = e.number) AS issues,
  (SELECT COUNT(*) FROM issue i WHERE i.epic_number = e.number AND i.status = 'done') AS done,
  (SELECT COUNT(*) FROM issue i WHERE i.epic_number = e.number AND i.status = 'needs you') AS needs_you,
  (SELECT COUNT(*) FROM issue i WHERE i.epic_number = e.number AND i.status = 'in review') AS in_review`;

function epicRow(sql: SqlStorage, number: number): EpicRow | undefined {
  return sql
    .exec<EpicRow>(`SELECT ${EPIC_COLUMNS} FROM epic WHERE number = ?`, number)
    .toArray()[0];
}

function epicAggregateRow(sql: SqlStorage, number: number): EpicAggregateRow | undefined {
  return sql
    .exec<EpicAggregateRow>(`SELECT ${EPIC_AGGREGATES} FROM epic e WHERE e.number = ?`, number)
    .toArray()[0];
}

function projectStatusCounts(sql: SqlStorage): ProjectStatusCounts {
  const counts = { needsYou: 0, inReview: 0, done: 0 };

  for (const row of sql
    .exec<{ status: string; count: number }>(
      "SELECT status, COUNT(*) AS count FROM issue GROUP BY status",
    )
    .toArray()) {
    if (row.status === "needs you") counts.needsYou = row.count;
    else if (row.status === "in review") counts.inReview = row.count;
    else if (row.status === "done") counts.done = row.count;
  }

  return counts;
}

function statusCounts(sql: SqlStorage): ProjectCounts {
  const epics =
    sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM epic").toArray()[0]?.count ?? 0;

  return { ...projectStatusCounts(sql), epics };
}

function enabledSetting(sql: SqlStorage): boolean {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", ENABLED_KEY)
    .toArray()[0]?.value;

  return stored === undefined ? true : stored === "true";
}

function currentRevision(sql: SqlStorage): number {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", REVISION_KEY)
    .toArray()[0]?.value;

  return stored !== undefined && /^[0-9]+$/.test(stored) ? Number(stored) : 0;
}

function currentCode(sql: SqlStorage, nameCode: string): string {
  const stored = sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", CODE_KEY)
    .toArray()[0]?.value;

  const upper = stored?.toUpperCase();

  return upper !== undefined && CODE.test(upper) ? upper : nameCode;
}

export type ProjectsEvent = {
  readonly type: "projects";

  readonly version: number;

  readonly codes?: readonly string[];
};

export function projectEventCodes(
  value: readonly string[] | undefined,
): readonly string[] | undefined {
  if (value === undefined) return undefined;

  const codes: string[] = [];

  for (const entry of value) {
    const code = entry.toUpperCase();

    if (!CODE.test(code)) return undefined;

    if (!codes.includes(code)) codes.push(code);
  }

  return codes.length > 0 && codes.length <= EVENT_CODES_MAX ? codes : undefined;
}

function nextNumber(sql: SqlStorage): number {
  const row = sql
    .exec<{ value: number }>(
      `INSERT INTO seq (name, value) VALUES (?, 1)
       ON CONFLICT(name) DO UPDATE SET value = value + 1
       RETURNING value`,
      ITEM_SEQUENCE,
    )
    .toArray()[0];

  if (row === undefined) throw new Error("The item sequence did not answer a number");

  return row.value;
}

function issueRow(sql: SqlStorage, number: number): IssueRow | undefined {
  return sql
    .exec<IssueRow>(`SELECT ${ISSUE_COLUMNS} FROM issue WHERE number = ?`, number)
    .toArray()[0];
}

function insertComment(
  sql: SqlStorage,
  itemKind: "issue" | "epic",
  itemNumber: number,
  body: string,
  author: string,
  authorTitle: string | null,
  at: number,
): CommentRecord {
  const row = sql
    .exec<{ id: number }>(
      `INSERT INTO comment (item_kind, item_number, body, author, author_title, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING id`,
      itemKind,
      itemNumber,
      body,
      author,
      authorTitle,
      at,
    )
    .toArray()[0];

  if (row === undefined) throw new Error("The comment did not answer an id");

  return { id: row.id, itemKind, itemNumber, body, author, authorTitle, createdAt: at };
}

type OwnerReplyRow = {
  comment_id: number;
  at: number;
  attempts: number;
  claim: number;
  session: string | null;
  rearmed: number;
  next_at: number;
  state: "pending" | "claimed" | "delivered" | "failed";
  reason: string | null;
  claimed_at: number | null;
  settled_at: number | null;
};

const OWNER_REPLY_COLUMNS =
  "comment_id, at, attempts, claim, session, rearmed, next_at, state, reason, claimed_at, settled_at";

function insertOwnerReply(sql: SqlStorage, commentId: number, at: number): void {
  sql.exec(
    `INSERT OR IGNORE INTO owner_reply (comment_id, at, attempts, next_at, state)
     VALUES (?, ?, 0, ?, ?)`,
    commentId,
    at,
    at,
    OWNER_REPLY_PENDING,
  );
}

function ownerReplyBackoff(attempts: number): number {
  return OWNER_REPLY_BACKOFF[attempts - 1] ?? OWNER_REPLY_BACKOFF_MAX;
}

function ownerReplyFailureTime(at: number, at0: number, attempts: number): number {
  return Math.min(at + ownerReplyBackoff(attempts), at0 + OWNER_REPLY_GIVE_UP);
}

type CommentReplyRow = CommentRow & {
  reply_state: string | null;
  reply_reason: string | null;
};

function ownerReplyDelivery(
  state: string | null,
  reason: string | null,
): OwnerReplyDelivery | undefined {
  if (state !== OWNER_REPLY_FAILED) return undefined;

  if (
    reason === OWNER_REPLY_UNASSIGNED ||
    reason === OWNER_REPLY_MISSING ||
    reason === OWNER_REPLY_GAVE_UP ||
    reason === OWNER_REPLY_PAUSED
  )
    return reason;

  return undefined;
}

type OwnerReplyWithComment = OwnerReplyRow & {
  author: string;
  author_title: string | null;
  item_kind: "issue" | "epic";
  item_number: number;
  body: string;
  created_at: number;
};

function ownerReplyRow(sql: SqlStorage, commentId: number): OwnerReplyWithComment | undefined {
  return sql
    .exec<OwnerReplyWithComment>(
      `SELECT ${OWNER_REPLY_COLUMNS}, c.author, c.author_title, c.item_kind, c.item_number,
              c.body, c.created_at
       FROM owner_reply r JOIN comment c ON c.id = r.comment_id
       WHERE r.comment_id = ?`,
      commentId,
    )
    .toArray()[0];
}

type OwnerReplyDueRow = OwnerReplyRow & { item_number: number };

const ONLY_FAILED_RETRY = "Only a reply that was not delivered can be retried";

function failOwnerReply(sql: SqlStorage, commentId: number, reason: string, at: number): boolean {
  return (
    sql.exec(
      `UPDATE owner_reply SET state = ?, reason = ?, claimed_at = NULL, settled_at = ?
     WHERE comment_id = ? AND state IN (?, ?)`,
      OWNER_REPLY_FAILED,
      reason,
      at,
      commentId,
      OWNER_REPLY_PENDING,
      OWNER_REPLY_CLAIMED,
    ).rowsWritten > 0
  );
}

function pruneOwnerReplies(sql: SqlStorage, at: number): void {
  sql.exec(
    `DELETE FROM owner_reply WHERE comment_id IN (
       SELECT comment_id FROM owner_reply
       WHERE (state = ? AND settled_at IS NOT NULL AND settled_at < ?)
          OR (state = ? AND settled_at IS NOT NULL AND settled_at < ?)
       LIMIT ?
     )`,
    OWNER_REPLY_DELIVERED,
    at - OWNER_REPLY_DELIVERED_KEPT,
    OWNER_REPLY_FAILED,
    at - OWNER_REPLY_FAILED_KEPT,
    OWNER_REPLY_PRUNE_MAX,
  );
}

const StoredRetryAnswer = Schema.Struct({
  commentId: Schema.Finite,
  delivery: Schema.Literals(["pending"]),
});

function pageLimit(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_LIMIT, LIMIT_MAX);
}

function replay<A>(schema: Schema.ConstraintDecoder<A>, result: string, requestId: string): A {
  const stored = Schema.decodeUnknownOption(schema)(JSON.parse(result));

  if (Option.isNone(stored))
    throw new Error(`The request \`${requestId}\` holds an invalid answer`);

  return stored.value;
}

export class Projects extends DurableObject<Env> {
  private readonly role: Role | undefined;

  private initialized = false;

  private version = SCHEMA_VERSION;

  private feedVersion = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.role = roleOf(ctx.id.name);
  }

  private createDirectoryTables(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS project (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      title TEXT NOT NULL,
      description TEXT,
      owner_session TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER,
      object_name TEXT,
      code_revision INTEGER NOT NULL DEFAULT 0,
      counts_needs_you INTEGER,
      counts_in_review INTEGER,
      counts_done INTEGER,
      counts_at INTEGER
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS member (
      public_id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      via TEXT,
      at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS code_alias (
      code TEXT PRIMARY KEY COLLATE NOCASE,
      project_object TEXT NOT NULL,
      retired_at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
  }

  private createProjectTables(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`);

    sql.exec(`CREATE TABLE IF NOT EXISTS epic (
      number INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS issue (
      number INTEGER PRIMARY KEY,
      epic_number INTEGER,
      session_id TEXT,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK(status IN ('needs you','in review','done')),
      status_by TEXT,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS comment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_kind TEXT NOT NULL CHECK(item_kind IN ('issue','epic')),
      item_number INTEGER NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      author_title TEXT,
      created_at INTEGER NOT NULL
    )`);

    sql.exec(`CREATE INDEX IF NOT EXISTS comment_item ON comment (item_kind, item_number, id)`);

    sql.exec(`CREATE TABLE IF NOT EXISTS issue_pull (
      issue_number INTEGER NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT,
      state TEXT,
      title TEXT,
      checked_at INTEGER,
      PRIMARY KEY(issue_number, repository, number)
    )`);

    sql.exec(`CREATE TABLE IF NOT EXISTS owner_reply (
      comment_id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      claim INTEGER NOT NULL DEFAULT 0,
      -- The recipient this row was claimed for, recorded once: a lease retry after an ownership
      -- change still wakes the session that may already have the prompt, never a second one.
      session TEXT,
      -- Set by the owner's Retry: a failure after a retry must reach the open issue (see settle).
      rearmed INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','claimed','delivered','failed')),
      reason TEXT,
      claimed_at INTEGER,
      settled_at INTEGER
    )`);

    sql.exec(`CREATE INDEX IF NOT EXISTS owner_reply_due ON owner_reply (state, next_at)`);

    sql.exec(`CREATE TABLE IF NOT EXISTS request (
      request_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      result TEXT NOT NULL,
      at INTEGER NOT NULL
    )`);
  }

  private columnsOf(sql: SqlStorage, table: string): ReadonlySet<string> {
    return new Set(
      sql
        .exec<{ name: string }>(`PRAGMA table_info(${table})`)
        .toArray()
        .map((row) => row.name),
    );
  }

  private upgrade(sql: SqlStorage, role: Role) {
    const stored = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", VERSION_KEY)
      .toArray()[0]?.value;

    if (stored !== undefined && !/^[1-9][0-9]*$/.test(stored))
      throw new Error(`Invalid ${VERSION_KEY} in \`${this.ctx.id.name}\``);

    const version = stored === undefined ? 1 : Number(stored);

    if (version >= SCHEMA_VERSION) return;

    if (role.kind === "project") {
      const columns = this.columnsOf(sql, "issue");

      if (!columns.has("session_id")) sql.exec("ALTER TABLE issue ADD COLUMN session_id TEXT");
    }

    if (role.kind === "directory") {
      const columns = this.columnsOf(sql, "project");

      if (!columns.has("object_name")) sql.exec("ALTER TABLE project ADD COLUMN object_name TEXT");

      if (!columns.has("code_revision"))
        sql.exec("ALTER TABLE project ADD COLUMN code_revision INTEGER NOT NULL DEFAULT 0");

      if (!columns.has("counts_needs_you"))
        sql.exec("ALTER TABLE project ADD COLUMN counts_needs_you INTEGER");

      if (!columns.has("counts_in_review"))
        sql.exec("ALTER TABLE project ADD COLUMN counts_in_review INTEGER");

      if (!columns.has("counts_done"))
        sql.exec("ALTER TABLE project ADD COLUMN counts_done INTEGER");

      if (!columns.has("counts_at")) sql.exec("ALTER TABLE project ADD COLUMN counts_at INTEGER");
    }

    sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      VERSION_KEY,
      String(SCHEMA_VERSION),
    );
  }

  private init(role: Role) {
    if (this.initialized) return;

    const sql = this.ctx.storage.sql;

    this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);

      if (role.kind === "directory") this.createDirectoryTables(sql);
      else this.createProjectTables(sql);

      this.upgrade(sql, role);

      sql.exec(
        `INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)`,
        VERSION_KEY,
        String(SCHEMA_VERSION),
      );
    });

    const stored = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", VERSION_KEY)
      .toArray()[0]?.value;

    if (stored === undefined || !/^[1-9][0-9]*$/.test(stored))
      throw new Error(`Invalid ${VERSION_KEY} in \`${this.ctx.id.name}\``);

    this.version = Number(stored);
    this.initialized = true;
  }

  private roleFor(method: string): Role {
    if (this.role === undefined)
      throw new Error(
        `${NAME_RULE}; \`${method}\` was called on \`${this.ctx.id.name ?? "(unnamed)"}\``,
      );

    return this.role;
  }

  override async fetch(request: Request): Promise<Response> {
    if (this.role?.kind !== "directory" || new URL(request.url).pathname !== FEED_PATH)
      return new Response("Not found", { status: 404 });

    this.init(this.role);

    const sql = this.ctx.storage.sql;

    if (!enabledSetting(sql)) return new Response("Not found", { status: 404 });

    const general = findProject(sql, GENERAL_CODE);

    if (general === undefined || general.archived_at !== null) {
      try {
        await this.ensureGeneralProject(Date.now(), {
          requestId: GENERAL_BOOTSTRAP_REQUEST,
          bootstrap: true,
        });
      } catch (cause) {
        console.error("projects_events_failed", exceptionDetails(cause).message);

        return new Response("The issue tracker is unavailable right now", { status: 503 });
      }
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket upgrade", { status: 426 });

    if (this.ctx.getWebSockets(FEED_TAG).length >= FEED_MAX)
      return new Response("Too many tracker connections", { status: 429 });

    const sid = signInOfRequest(request);
    const untagged = untaggedRefusal(this.env, sid, seededUpgrade(request));

    if (untagged !== undefined) return untagged;

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, socketTags(FEED_TAG, sid));
    server.serializeAttachment(signInFields({}, sid, seededUpgrade(request)));

    return new Response(null, { status: 101, webSocket: client });
  }

  async closeSocketsFor(sid: string): Promise<number> {
    if (this.role?.kind !== "directory" || !SID.test(sid)) return 0;

    return closeSignInSockets(
      this.ctx.getWebSockets(sidTag(sid)),
      SOCKET_SIGNED_OUT,
      SOCKET_SIGNED_OUT_REASON,
      REVOKED_FRAME,
    );
  }

  private signIns: SignInGuard | undefined;

  private get feedSignIns() {
    return (this.signIns ??= new SignInGuard(this.ctx, this.env, "projects"));
  }

  async announceProjects(value: typeof AnnounceProjects.Type = {}): Promise<void> {
    const { sql } = this.directory("announceProjects");

    if (!enabledSetting(sql)) {
      this.closeFeed("The issue tracker is off");

      return;
    }

    if (this.ctx.getWebSockets(FEED_TAG).length === 0) return;

    const decoded = Schema.decodeUnknownOption(AnnounceProjects)(value);
    const codes = projectEventCodes(Option.isSome(decoded) ? decoded.value.codes : undefined);
    const version = (this.feedVersion = Math.max(this.feedVersion + 1, Date.now()));

    this.sendToFeed({
      type: "projects",
      version,
      ...(codes !== undefined && { codes }),
    });
  }

  private sendToFeed(event: ProjectsEvent) {
    const body = JSON.stringify(event);

    this.feedSignIns.send(this.ctx.getWebSockets(FEED_TAG), body, { frame: true });
  }

  private closeFeed(reason: string) {
    for (const socket of this.ctx.getWebSockets(FEED_TAG)) {
      try {
        socket.close(1000, reason);
      } catch {}
    }
  }

  private priorAnswer(sql: SqlStorage, requestId: string, kind: string): string | undefined {
    const prior = sql
      .exec<{ kind: string; result: string }>(
        "SELECT kind, result FROM request WHERE request_key = ?",
        requestId,
      )
      .toArray()[0];

    if (prior === undefined) return undefined;

    if (prior.kind !== kind)
      throw new Error(`The request \`${requestId}\` already answered a \`${prior.kind}\``);

    return prior.result;
  }

  private record(
    sql: SqlStorage,
    requestId: string,
    kind: string,
    answer: StoredResponse,
    at: number,
  ): void {
    sql.exec(
      "INSERT INTO request (request_key, kind, result, at) VALUES (?, ?, ?, ?)",
      requestId,
      kind,
      JSON.stringify(answer),
      at,
    );
  }

  private directory(method: string) {
    const role = this.roleFor(method);

    if (role.kind !== "directory")
      throw new Error(
        `\`${method}\` is a directory method: \`${this.ctx.id.name}\` is a project object`,
      );

    this.init(role);

    return { sql: this.ctx.storage.sql };
  }

  private project(method: string) {
    const role = this.roleFor(method);

    if (role.kind !== "project")
      throw new Error(
        `\`${method}\` is a project method: \`${this.ctx.id.name}\` is the directory object`,
      );

    this.init(role);

    const sql = this.ctx.storage.sql;

    return {
      name: role.code,
      code: currentCode(sql, role.code),
      revision: currentRevision(sql),
      sql,
      version: this.version,
    };
  }

  private async pushProjectCounts(code: string, counts: ProjectStatusCounts, at: number) {
    try {
      await this.env.PROJECTS.getByName(DIRECTORY).recordProjectCounts({ code, counts, at });
    } catch (cause) {
      console.warn("projects_counts_failed", exceptionDetails(cause).message);
    }
  }

  async listProjects(
    value: typeof ListProjects.Type = {},
  ): Promise<{ projects: ProjectRecord[]; enabled: boolean }> {
    const { sql } = this.directory("listProjects");
    const decoded = Schema.decodeUnknownOption(ListProjects)(value);

    if (Option.isNone(decoded)) throw new Error("Expected { includeArchived?: boolean }");

    const enabled = enabledSetting(sql);

    const general = findProject(sql, GENERAL_CODE);

    if (enabled && (general === undefined || general.archived_at !== null))
      await this.ensureGeneralProject(Date.now(), {
        requestId: GENERAL_BOOTSTRAP_REQUEST,
        bootstrap: true,
      });

    const projects = sql
      .exec<ProjectRow>(
        `SELECT ${PROJECT_COLUMNS} FROM project
         ${decoded.value.includeArchived === true ? "" : "WHERE archived_at IS NULL"}
         ORDER BY code`,
      )
      .toArray()
      .map(projectRecord);

    return { projects, enabled };
  }

  async settings(): Promise<SettingsAnswer> {
    const { sql } = this.directory("settings");

    return { enabled: enabledSetting(sql) };
  }

  async setSettings(value: typeof SetSettings.Type): Promise<SettingsAnswer> {
    const { sql } = this.directory("setSettings");
    const decoded = Schema.decodeUnknownOption(SetSettings)(value);

    if (Option.isNone(decoded))
      throw new Error(`${SET_SETTINGS_RULE} (failed: ${failedFields(SetSettings.fields, value)})`);

    const enabled = decoded.value.enabled === true;

    sql.exec(
      `INSERT INTO meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ENABLED_KEY,
      enabled ? "true" : "false",
    );

    if (!enabled) this.closeFeed("The issue tracker is off");

    return { enabled };
  }

  async recordProjectCounts(value: typeof RecordProjectCounts.Type): Promise<void> {
    const { sql } = this.directory("recordProjectCounts");
    const decoded = Schema.decodeUnknownOption(RecordProjectCounts)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${RECORD_COUNTS_RULE} (failed: ${failedFields(RecordProjectCounts.fields, value)})`,
      );

    const { code, counts, at } = decoded.value;
    const row = findProject(sql, code.toUpperCase());

    if (row === undefined) throw projectNotFound(code.toUpperCase());

    sql.exec(
      `UPDATE project
       SET counts_needs_you = ?, counts_in_review = ?, counts_done = ?, counts_at = ?
       WHERE code = ? AND (counts_at IS NULL OR counts_at <= ?)`,
      counts.needsYou,
      counts.inReview,
      counts.done,
      at,
      row.code,
      at,
    );
  }

  async issuesAccess(value: typeof IssuesAccess.Type): Promise<IssuesAccessAnswer> {
    const { sql } = this.directory("issuesAccess");
    const decoded = Schema.decodeUnknownOption(IssuesAccess)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${ISSUES_ACCESS_RULE} (failed: ${failedFields(IssuesAccess.fields, value)})`,
      );

    if (!enabledSetting(sql)) return { enabled: false };

    const ids: string[] = [];

    for (const id of [decoded.value.actor, ...decoded.value.ancestors])
      if (!ids.includes(id)) ids.push(id);

    let code: string | undefined;
    let objectName: string | undefined;
    let via = "parent";

    for (const [index, id] of ids.entries()) {
      const owned = sql
        .exec<ProjectRow>(
          `SELECT ${PROJECT_COLUMNS} FROM project WHERE owner_session = ?
           ORDER BY archived_at IS NOT NULL, code LIMIT 1`,
          id,
        )
        .toArray()[0];

      if (owned === undefined) continue;

      code = owned.code;
      objectName = objectNameOf(owned.code, owned.object_name);
      via = index === 0 ? "owner" : "parent";
      break;
    }

    if (code === undefined) {
      for (const [index, id] of ids.entries()) {
        const member = sql
          .exec<{ project: string }>("SELECT project FROM member WHERE public_id = ?", id)
          .toArray()[0];

        if (member === undefined) continue;

        const joined = findProject(sql, member.project);

        if (joined === undefined) continue;

        code = joined.code;
        objectName = objectNameOf(joined.code, joined.object_name);
        via = index === 0 ? "member" : "parent";
        break;
      }
    }

    if (code === undefined || objectName === undefined) {
      const general = findProject(sql, GENERAL_CODE);

      if (general !== undefined) {
        if (general.archived_at !== null) throw new Error(GENERAL_ARCHIVED);

        code = general.code;
        objectName = objectNameOf(general.code, general.object_name);
      } else {
        const created = await this.ensureGeneralProject(Date.now(), {
          requestId: GENERAL_BOOTSTRAP_REQUEST,
          bootstrap: true,
        });

        code = created.project.code;
        objectName = created.project.objectName;
      }

      via = "general";
    }

    if (decoded.value.write)
      sql.exec(
        "INSERT OR IGNORE INTO member (public_id, project, via, at) VALUES (?, ?, ?, ?)",
        decoded.value.actor,
        code,
        via,
        Date.now(),
      );

    return { enabled: true, code, objectName };
  }

  async createProject(now: number, value: typeof CreateProject.Type): Promise<ProjectAnswer> {
    const { sql } = this.directory("createProject");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateProject)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${CREATE_PROJECT_RULE} (failed: ${failedFields(CreateProject.fields, value)})`,
      );

    const code = decoded.value.code.toUpperCase();

    if (RESERVED.has(code)) throw new Error(`\`${code}\` is a reserved project code`);

    const ownerSession = decoded.value.ownerSession;
    const owner = ownerSession === undefined ? undefined : parsePublicId(ownerSession);

    if (ownerSession !== undefined && owner === undefined)
      throw new Error(`${CREATE_PROJECT_RULE} (failed: ownerSession)`);

    if (owner !== undefined) {
      const owned = sql
        .exec<{ code: string }>("SELECT code FROM project WHERE owner_session = ? LIMIT 1", owner)
        .toArray()[0];

      if (owned !== undefined)
        throw new Error(`Session \`${owner}\` already owns project \`${owned.code}\``);
    }

    const project: ProjectRecord = {
      code,
      title: decoded.value.title,
      description: decoded.value.description ?? null,
      ownerSession: owner ?? null,
      isGeneral: false,
      createdAt: at,
      archivedAt: null,
      objectName: objectNameOf(code, null),

      counts: { needsYou: 0, inReview: 0, done: 0 },
    };

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, decoded.value.requestId, CREATE_PROJECT);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, decoded.value.requestId));

      const taken =
        sql.exec("SELECT 1 FROM project WHERE code = ?", code).toArray()[0] !== undefined;

      if (taken) throw new Error(`Project \`${code}\` already exists`);

      if (sql.exec("SELECT 1 FROM code_alias WHERE code = ?", code).toArray()[0] !== undefined)
        throw new Error(`Project code \`${code}\` was retired and cannot be reused`);

      const answer = { project };

      sql.exec(
        `INSERT INTO project (code, title, description, owner_session, created_at, archived_at,
                             object_name, code_revision, counts_needs_you, counts_in_review,
                             counts_done, counts_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?)`,
        project.code,
        project.title,
        project.description,
        project.ownerSession,
        project.createdAt,
        project.archivedAt,
        null,
        at,
      );

      this.record(sql, decoded.value.requestId, CREATE_PROJECT, answer, at);

      return answer;
    });
  }

  async ensureGeneralProject(
    now: number,
    value: typeof EnsureGeneralProject.Type,
  ): Promise<ProjectAnswer> {
    const { sql } = this.directory("ensureGeneralProject");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(EnsureGeneralProject)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${ENSURE_GENERAL_RULE} (failed: ${failedFields(EnsureGeneralProject.fields, value)})`,
      );

    const { requestId, bootstrap } = decoded.value;

    if (bootstrap === true && requestId !== GENERAL_BOOTSTRAP_REQUEST)
      throw new Error("The bootstrap request id is reserved.");

    if (bootstrap !== true && !enabledSetting(sql)) throw new Error("The issue tracker is off.");

    return this.ctx.storage.transactionSync(() => {
      const existing = findProject(sql, GENERAL_CODE);

      if (existing !== undefined) {
        if (existing.archived_at !== null) throw new Error(GENERAL_ARCHIVED);

        return { project: projectRecord(existing) };
      }

      const project: ProjectRecord = {
        code: GENERAL_CODE,
        title: GENERAL_TITLE,
        description: null,
        ownerSession: decoded.value.ownerSession ?? null,
        isGeneral: true,
        createdAt: at,
        archivedAt: null,
        objectName: objectNameOf(GENERAL_CODE, null),
        counts: { needsYou: 0, inReview: 0, done: 0 },
      };

      sql.exec(
        `INSERT INTO project (code, title, description, owner_session, created_at, archived_at,
                             object_name, code_revision, counts_needs_you, counts_in_review,
                             counts_done, counts_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?)`,
        project.code,
        project.title,
        project.description,
        project.ownerSession,
        project.createdAt,
        project.archivedAt,
        null,
        at,
      );

      const answer = { project };

      if (bootstrap === true)
        sql.exec(
          `INSERT INTO meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          GENERAL_BOOTSTRAP_KEY,
          String(at),
        );
      else this.record(sql, requestId, ENSURE_GENERAL, answer, at);

      return answer;
    });
  }

  async updateProject(now: number, value: typeof UpdateProject.Type): Promise<ProjectAnswer> {
    const { sql } = this.directory("updateProject");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(UpdateProject)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${UPDATE_PROJECT_RULE} (failed: ${failedFields(UpdateProject.fields, value)})`,
      );

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, requestId, UPDATE_PROJECT);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, requestId));

      const row = findProject(sql, code);

      if (row === undefined) throw projectNotFound(code);

      const current = projectRecord(row);
      const title = decoded.value.title ?? current.title;
      const description = kept(decoded.value.description, current.description);

      const changed = title !== current.title || description !== current.description;

      if (changed)
        sql.exec(
          "UPDATE project SET title = ?, description = ? WHERE code = ?",
          title,
          description,
          current.code,
        );

      const answer = { project: changed ? { ...current, title, description } : current };

      this.record(sql, requestId, UPDATE_PROJECT, answer, at);

      return answer;
    });
  }

  async archiveProject(now: number, value: typeof ArchiveProject.Type): Promise<ProjectAnswer> {
    return this.setArchived("archiveProject", (at) => at, now, value, ARCHIVE_PROJECT);
  }

  async unarchiveProject(now: number, value: typeof ArchiveProject.Type): Promise<ProjectAnswer> {
    return this.setArchived("unarchiveProject", () => null, now, value, UNARCHIVE_PROJECT);
  }

  private setArchived(
    method: string,
    moment: (at: number) => number | null,
    now: number,
    value: typeof ArchiveProject.Type,
    kind: string,
  ): ProjectAnswer {
    const { sql } = this.directory(method);
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(ArchiveProject)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${ARCHIVE_PROJECT_RULE} (failed: ${failedFields(ArchiveProject.fields, value)})`,
      );

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, requestId, kind);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, requestId));

      const row = findProject(sql, code);

      if (row === undefined) throw projectNotFound(code);

      if (kind === ARCHIVE_PROJECT && isGeneralProject(row))
        throw new Error(GENERAL_ARCHIVE_REFUSAL);

      const wanted = moment(at);

      const changed = wanted === null ? row.archived_at !== null : row.archived_at === null;

      if (changed) sql.exec("UPDATE project SET archived_at = ? WHERE code = ?", wanted, row.code);

      const answer = {
        project: changed ? projectRecord({ ...row, archived_at: wanted }) : projectRecord(row),
      };

      this.record(sql, requestId, kind, answer, at);

      return answer;
    });
  }

  async setProjectOwner(now: number, value: typeof SetProjectOwner.Type): Promise<ProjectAnswer> {
    const { sql } = this.directory("setProjectOwner");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(SetProjectOwner)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${SET_PROJECT_OWNER_RULE} (failed: ${failedFields(SetProjectOwner.fields, value)})`,
      );

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();
    const named = decoded.value.session;
    let session: string | null = null;

    if (named !== null) {
      const parsed = parsePublicId(named);

      if (parsed === undefined) throw new Error(`${SET_PROJECT_OWNER_RULE} (failed: session)`);

      session = parsed;
    }

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, requestId, SET_PROJECT_OWNER);

      if (prior !== undefined)
        return storedProjectAnswer(replay(StoredProjectAnswer, prior, requestId));

      const row = findProject(sql, code);

      if (row === undefined) throw projectNotFound(code);

      if (isGeneralProject(row)) throw new Error(GENERAL_OWNER_REFUSAL);

      if (row.archived_at !== null && session !== null)
        throw new Error(`Project \`${row.code}\` is archived; unarchive it first`);

      if (session !== null) {
        const owned = sql
          .exec<{ code: string }>(
            "SELECT code FROM project WHERE owner_session = ? LIMIT 1",
            session,
          )
          .toArray()[0];

        if (owned !== undefined && owned.code !== row.code)
          throw new Error(`Session \`${session}\` already owns project \`${owned.code}\``);
      }

      const changed = row.owner_session !== session;

      if (changed) {
        const object = objectNameOf(row.code, row.object_name);

        sql.exec(
          `DELETE FROM member
           WHERE project = ?
              OR project IN (SELECT code FROM code_alias WHERE project_object = ?)`,
          row.code,
          object,
        );

        sql.exec("UPDATE project SET owner_session = ? WHERE code = ?", session, row.code);
      }

      const answer = { project: projectRecord({ ...row, owner_session: session }) };

      this.record(sql, requestId, SET_PROJECT_OWNER, answer, at);

      return answer;
    });
  }

  async renameProjectCode(
    now: number,
    value: typeof RenameProjectCode.Type,
  ): Promise<RenameAnswer> {
    const { sql } = this.directory("renameProjectCode");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(RenameProjectCode)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `${RENAME_PROJECT_RULE} (failed: ${failedFields(RenameProjectCode.fields, value)})`,
      );

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();
    const newCode = decoded.value.newCode.toUpperCase();

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(sql, requestId, RENAME_PROJECT);

      if (prior !== undefined)
        return storedRenameAnswer(replay(StoredRenameAnswer, prior, requestId));

      const row = findProject(sql, code);

      if (row === undefined) throw projectNotFound(code);

      const objectName = objectNameOf(row.code, row.object_name);

      if (newCode === row.code) {
        const answer = { project: projectRecord(row), codeRevision: row.code_revision };

        this.record(sql, requestId, RENAME_PROJECT, answer, at);

        return answer;
      }

      if (RESERVED.has(newCode)) throw new Error(`\`${newCode}\` is a reserved project code`);

      if (sql.exec("SELECT 1 FROM project WHERE code = ?", newCode).toArray()[0] !== undefined)
        throw new Error(`Project \`${newCode}\` already exists`);

      const alias = sql
        .exec<{ project_object: string }>(
          "SELECT project_object FROM code_alias WHERE code = ?",
          newCode,
        )
        .toArray()[0];

      if (alias !== undefined) {
        if (alias.project_object !== objectName)
          throw new Error(`Project code \`${newCode}\` was retired by another project`);

        sql.exec("DELETE FROM code_alias WHERE code = ?", newCode);
      }

      const codeRevision = row.code_revision + 1;

      sql.exec(
        "UPDATE project SET code = ?, object_name = ?, code_revision = ? WHERE code = ?",
        newCode,
        objectName,
        codeRevision,
        row.code,
      );

      sql.exec(
        `INSERT INTO code_alias (code, project_object, retired_at) VALUES (?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           project_object = excluded.project_object,
           retired_at = excluded.retired_at`,
        row.code,
        objectName,
        at,
      );

      const answer = {
        project: projectRecord({
          ...row,
          code: newCode,
          object_name: objectName,
          code_revision: codeRevision,
        }),
        codeRevision,
      };

      this.record(sql, requestId, RENAME_PROJECT, answer, at);

      return answer;
    });
  }

  async resolve(value: typeof Resolve.Type): Promise<ResolveAnswer> {
    const { sql } = this.directory("resolve");
    const decoded = Schema.decodeUnknownOption(Resolve)(value);

    if (Option.isNone(decoded))
      throw new Error(`${RESOLVE_RULE} (failed: ${failedFields(Resolve.fields, value)})`);

    const code = decoded.value.code.toUpperCase();
    const row = findProject(sql, code);

    if (row === undefined && code === GENERAL_CODE && enabledSetting(sql)) {
      const created = await this.ensureGeneralProject(Date.now(), {
        requestId: GENERAL_BOOTSTRAP_REQUEST,
        bootstrap: true,
      });

      return {
        code: created.project.code,
        objectName: created.project.objectName,
        codeRevision: 0,
        archivedAt: created.project.archivedAt,
      };
    }

    if (row === undefined) throw projectNotFound(code);

    return {
      code: row.code,
      objectName: objectNameOf(row.code, row.object_name),
      codeRevision: row.code_revision,
      archivedAt: row.archived_at,
    };
  }

  async describe(value: typeof Describe.Type = {}): Promise<DescribeAnswer> {
    const project = this.project("describe");
    const decoded = Schema.decodeUnknownOption(Describe)(value);

    if (Option.isNone(decoded)) throw new Error("Expected { code?: 3 to 6 letters A-Z }");

    const named = decoded.value.code?.toUpperCase();

    if (named !== undefined && named !== project.code && named !== project.name)
      throw new Error(
        `This object is \`${this.ctx.id.name}\`, not \`project-${named}\`: a project answers only for its own code`,
      );

    return {
      code: project.code,
      schemaVersion: project.version,
      codeRevision: project.revision,
      counts: statusCounts(project.sql),
    };
  }

  async setCode(now: number, value: typeof SetCode.Type): Promise<CodeAnswer> {
    const project = this.project("setCode");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(SetCode)(value);

    if (Option.isNone(decoded))
      throw new Error(`${SET_CODE_RULE} (failed: ${failedFields(SetCode.fields, value)})`);

    const { requestId } = decoded.value;
    const code = decoded.value.code.toUpperCase();
    const revision = decoded.value.revision;

    if (RESERVED.has(code))
      throw new Error(`${SET_CODE_RULE} (failed: code): \`${code}\` is a reserved project code`);

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, requestId, SET_CODE);

      if (prior !== undefined) return replay(StoredCodeAnswer, prior, requestId);

      const applied = currentRevision(project.sql);

      if (revision > applied) {
        project.sql.exec(
          `INSERT INTO meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          CODE_KEY,
          code,
        );
        project.sql.exec(
          `INSERT INTO meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          REVISION_KEY,
          String(revision),
        );
      }

      const answer =
        revision > applied ? { code, revision } : { code: project.code, revision: applied };

      this.record(project.sql, requestId, SET_CODE, answer, at);

      return answer;
    });
  }

  async createIssue(now: number, value: typeof CreateIssue.Type): Promise<IssueAnswer> {
    const project = this.project("createIssue");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${CREATE_ISSUE_RULE} (failed: ${failedFields(CreateIssue.fields, value)})`);

    const input = decoded.value;

    const result = this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, CREATE_ISSUE);

      if (prior !== undefined)
        return {
          answer: storedIssueAnswer(replay(StoredIssueAnswer, prior, input.requestId)),
          counts: projectStatusCounts(project.sql),
        };

      if (input.epicNumber !== undefined && epicRow(project.sql, input.epicNumber) === undefined)
        throw epicNotFound(project.code, input.epicNumber);

      const status = input.status ?? "in review";

      if (status === "needs you" && input.comment === undefined) throw createNeedsYouCommentError();

      const number = nextNumber(project.sql);

      const issue: IssueRecord = {
        number,
        code: project.code,
        key: `${project.code}-${number}`,
        epicNumber: input.epicNumber ?? null,
        sessionId: null,
        title: input.title,
        description: input.description ?? null,
        status,
        statusBy: null,
        author: input.author,
        authorTitle: input.authorTitle ?? null,
        createdAt: at,
        updatedAt: at,
        doneAt: status === "done" ? at : null,
      };

      project.sql.exec(
        `INSERT INTO issue (number, epic_number, session_id, title, description, status, status_by,
                            author, author_title, created_at, updated_at, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        issue.number,
        issue.epicNumber,
        issue.sessionId,
        issue.title,
        issue.description,
        issue.status,
        issue.statusBy,
        issue.author,
        issue.authorTitle,
        issue.createdAt,
        issue.updatedAt,
        issue.doneAt,
      );

      const comment =
        input.comment === undefined
          ? null
          : insertComment(
              project.sql,
              "issue",
              number,
              input.comment,
              input.author,
              input.authorTitle ?? null,
              at,
            );

      const answer = { issue, comment };

      this.record(project.sql, input.requestId, CREATE_ISSUE, answer, at);

      return { answer, counts: projectStatusCounts(project.sql) };
    });

    await this.pushProjectCounts(project.code, result.counts, at);

    return result.answer;
  }

  async getIssue(value: typeof GetIssue.Type): Promise<IssueThreadAnswer> {
    const project = this.project("getIssue");
    const decoded = Schema.decodeUnknownOption(GetIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${GET_ISSUE_RULE} (failed: ${failedFields(GetIssue.fields, value)})`);

    const row = issueRow(project.sql, decoded.value.number);

    if (row === undefined) throw issueNotFound(project.code, decoded.value.number);

    const limit = pageLimit(decoded.value.limit);

    const rows = project.sql
      .exec<CommentReplyRow>(
        `SELECT ${COMMENT_COLUMNS}, r.state AS reply_state, r.reason AS reply_reason
         FROM comment c LEFT JOIN owner_reply r ON r.comment_id = c.id
         WHERE c.item_kind = 'issue' AND c.item_number = ? AND c.id > ?
         ORDER BY c.id
         LIMIT ?`,
        decoded.value.number,
        decoded.value.after ?? 0,
        limit + 1,
      )
      .toArray();

    const comments = rows.slice(0, limit).map(commentRecord);

    const thread = rows.slice(0, limit).map((row) => {
      const comment = commentRecord(row);
      const delivery = ownerReplyDelivery(row.reply_state, row.reply_reason);

      return delivery === undefined ? comment : { ...comment, delivery };
    });

    const pulls = project.sql
      .exec<PullRow>(
        `SELECT repository, number, url, state, title, checked_at FROM issue_pull
         WHERE issue_number = ? ORDER BY repository, number`,
        decoded.value.number,
      )
      .toArray()
      .map(pullRecord);

    return {
      issue: issueRecord(row, project.code),
      comments: thread,
      pulls,
      nextAfter: rows.length > limit ? (comments.at(-1)?.id ?? null) : null,
    };
  }

  async listIssues(value: typeof ListIssues.Type = {}): Promise<IssueListAnswer> {
    const project = this.project("listIssues");
    const decoded = Schema.decodeUnknownOption(ListIssues)(value);

    if (Option.isNone(decoded))
      throw new Error(`${LIST_ISSUES_RULE} (failed: ${failedFields(ListIssues.fields, value)})`);

    const { status, after, sessionId } = decoded.value;
    const limit = pageLimit(decoded.value.limit);

    const clauses: string[] = [];
    const bindings: (string | number)[] = [];

    if (status !== undefined) {
      clauses.push("status = ?");
      bindings.push(status);
    }

    if (sessionId !== undefined) {
      clauses.push("session_id = ?");
      bindings.push(sessionId);
    }

    if (after !== undefined) {
      clauses.push("(updated_at < ? OR (updated_at = ? AND number < ?))");
      bindings.push(after.updatedAt, after.updatedAt, after.number);
    }

    const rows = project.sql
      .exec<IssueRow>(
        `SELECT ${ISSUE_COLUMNS} FROM issue
         ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
         ORDER BY updated_at DESC, number DESC
         LIMIT ?`,
        ...bindings,
        limit + 1,
      )
      .toArray();

    const issues = rows.slice(0, limit).map((row) => issueRecord(row, project.code));
    const last = issues.at(-1);

    return {
      issues,
      counts: statusCounts(project.sql),
      nextAfter:
        rows.length > limit && last !== undefined
          ? { updatedAt: last.updatedAt, number: last.number }
          : null,
    };
  }

  async updateIssue(now: number, value: typeof UpdateIssue.Type): Promise<IssueUpdateAnswer> {
    const project = this.project("updateIssue");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(UpdateIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${UPDATE_ISSUE_RULE} (failed: ${failedFields(UpdateIssue.fields, value)})`);

    const result = this.issueWrite(project, decoded.value, at, false);

    await this.pushProjectCounts(project.code, result.counts, at);

    return result.answer;
  }

  async ownerUpdateIssue(now: number, value: typeof UpdateIssue.Type): Promise<IssueUpdateAnswer> {
    const project = this.project("ownerUpdateIssue");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(UpdateIssue)(value);

    if (Option.isNone(decoded))
      throw new Error(`${UPDATE_ISSUE_RULE} (failed: ${failedFields(UpdateIssue.fields, value)})`);

    await this.armOwnerReplyAt(at);

    const result = this.issueWrite(project, decoded.value, at, true);

    await this.armOwnerReplies();

    await this.pushProjectCounts(project.code, result.counts, at);

    return result.answer;
  }

  private issueWrite(
    project: { code: string; sql: SqlStorage },
    input: typeof UpdateIssue.Type,
    at: number,
    wake: boolean,
  ): { answer: IssueUpdateAnswer; counts: ProjectStatusCounts } {
    const result = this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, UPDATE_ISSUE);

      if (prior !== undefined)
        return {
          answer: storedUpdateAnswer(replay(StoredUpdateAnswer, prior, input.requestId)),
          counts: projectStatusCounts(project.sql),
        };

      const row = issueRow(project.sql, input.number);

      if (row === undefined) throw issueNotFound(project.code, input.number);

      const current = issueRecord(row, project.code);
      const title = input.title ?? current.title;
      const description = input.description === undefined ? current.description : input.description;
      const status = input.status ?? current.status;
      const statusChanged = status !== current.status;

      if (input.epicNumber !== undefined && input.epicNumber !== null) {
        if (epicRow(project.sql, input.epicNumber) === undefined)
          throw epicNotFound(project.code, input.epicNumber);
      }

      const epicNumber = input.epicNumber === undefined ? current.epicNumber : input.epicNumber;
      const epicChanged = epicNumber !== current.epicNumber;

      if (statusChanged && status === "needs you" && input.comment === undefined)
        throw needsYouNeedsComment(UPDATE_ISSUE_RULE);

      const comment =
        input.comment === undefined
          ? null
          : insertComment(
              project.sql,
              "issue",
              input.number,
              input.comment,
              input.by,
              input.byTitle ?? null,
              at,
            );

      const changed =
        title !== current.title ||
        description !== current.description ||
        statusChanged ||
        epicChanged;

      if (!changed && comment === null) {
        const answer = { issue: current, comment: null };

        this.record(project.sql, input.requestId, UPDATE_ISSUE, answer, at);

        return { answer, counts: projectStatusCounts(project.sql) };
      }

      const issue: IssueRecord = {
        ...current,
        epicNumber,
        title,
        description,
        status,
        statusBy: statusChanged ? input.by : current.statusBy,
        doneAt: status === "done" ? (current.doneAt ?? at) : null,
        updatedAt: Math.max(current.updatedAt, at),
      };

      project.sql.exec(
        `UPDATE issue SET epic_number = ?, title = ?, description = ?, status = ?,
                          status_by = ?, done_at = ?, updated_at = ?
         WHERE number = ?`,
        issue.epicNumber,
        issue.title,
        issue.description,
        issue.status,
        issue.statusBy,
        issue.doneAt,
        issue.updatedAt,
        input.number,
      );

      const answer = { issue, comment };

      if (wake && comment !== null && input.by === TRACKER_OWNER) {
        insertOwnerReply(project.sql, comment.id, at);
        pruneOwnerReplies(project.sql, at);
      }

      this.record(project.sql, input.requestId, UPDATE_ISSUE, answer, at);

      return { answer, counts: projectStatusCounts(project.sql) };
    });

    return result;
  }

  async linkSession(now: number, value: typeof LinkSession.Type): Promise<IssueAnswer> {
    const project = this.project("linkSession");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(LinkSession)(value);

    if (Option.isNone(decoded))
      throw new Error(`${LINK_SESSION_RULE} (failed: ${failedFields(LinkSession.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, LINK_SESSION);

      if (prior !== undefined)
        return storedIssueAnswer(replay(StoredIssueAnswer, prior, input.requestId));

      const row = issueRow(project.sql, input.number);

      if (row === undefined) throw issueNotFound(project.code, input.number);

      if (row.session_id === input.session) return { issue: issueRecord(row, project.code) };

      const updatedAt = Math.max(row.updated_at, at);

      project.sql.exec(
        "UPDATE issue SET session_id = ?, updated_at = ? WHERE number = ?",
        input.session,
        updatedAt,
        input.number,
      );

      const answer = {
        issue: issueRecord(
          { ...row, session_id: input.session, updated_at: updatedAt },
          project.code,
        ),
      };

      this.record(project.sql, input.requestId, LINK_SESSION, answer, at);

      return answer;
    });
  }

  async addComment(now: number, value: typeof AddComment.Type): Promise<CommentAnswer> {
    const project = this.project("addComment");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(AddComment)(value);

    if (Option.isNone(decoded))
      throw new Error(`${ADD_COMMENT_RULE} (failed: ${failedFields(AddComment.fields, value)})`);

    return this.commentWrite(project, decoded.value, at, false);
  }

  async ownerReply(now: number, value: typeof AddComment.Type): Promise<CommentAnswer> {
    const project = this.project("ownerReply");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(AddComment)(value);

    if (Option.isNone(decoded))
      throw new Error(`${ADD_COMMENT_RULE} (failed: ${failedFields(AddComment.fields, value)})`);

    const input = decoded.value;

    const wake =
      input.itemKind === "issue" &&
      input.author === TRACKER_OWNER &&
      !(await this.isIssueCreateComment(project.sql, input.itemNumber, input.requestId));

    if (wake) await this.armOwnerReplyAt(at);

    const answer = this.commentWrite(project, input, at, wake);

    await this.armOwnerReplies();

    return answer;
  }

  private async isIssueCreateComment(sql: SqlStorage, issue: number, requestId: string) {
    const create = sql
      .exec<{ request_key: string }>(
        `SELECT request_key FROM request
       WHERE kind = ? AND json_extract(result, '$.issue.number') = ? LIMIT 1`,
        CREATE_ISSUE,
        issue,
      )
      .toArray()[0];

    return create !== undefined && requestId === (await commentRequestIdFor(create.request_key));
  }

  private commentWrite(
    project: { code: string; sql: SqlStorage },
    input: typeof AddComment.Type,
    at: number,
    wake: boolean,
  ): CommentAnswer {
    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, ADD_COMMENT);

      if (prior !== undefined) return replay(StoredCommentAnswer, prior, input.requestId);

      if (input.itemKind === "epic") {
        if (epicRow(project.sql, input.itemNumber) === undefined)
          throw epicNotFound(project.code, input.itemNumber);
      } else if (issueRow(project.sql, input.itemNumber) === undefined)
        throw issueNotFound(project.code, input.itemNumber);

      const comment = insertComment(
        project.sql,
        input.itemKind,
        input.itemNumber,
        input.body,
        input.author,
        input.authorTitle ?? null,
        at,
      );

      if (input.itemKind === "epic")
        project.sql.exec(
          "UPDATE epic SET updated_at = MAX(updated_at, ?) WHERE number = ?",
          at,
          input.itemNumber,
        );
      else
        project.sql.exec(
          "UPDATE issue SET updated_at = MAX(updated_at, ?) WHERE number = ?",
          at,
          input.itemNumber,
        );

      if (wake && input.itemKind === "issue" && input.author === TRACKER_OWNER) {
        insertOwnerReply(project.sql, comment.id, at);
        pruneOwnerReplies(project.sql, at);
      }

      const answer = { comment };

      this.record(project.sql, input.requestId, ADD_COMMENT, answer, at);

      return answer;
    });
  }

  async createEpic(now: number, value: typeof CreateEpic.Type): Promise<EpicAnswer> {
    const project = this.project("createEpic");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(CreateEpic)(value);

    if (Option.isNone(decoded))
      throw new Error(`${CREATE_EPIC_RULE} (failed: ${failedFields(CreateEpic.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, CREATE_EPIC);

      if (prior !== undefined) return replay(StoredEpicAnswer, prior, input.requestId);

      const number = nextNumber(project.sql);

      project.sql.exec(
        `INSERT INTO epic (number, title, description, author, author_title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        number,
        input.title,
        input.description ?? null,
        input.author,
        input.authorTitle ?? null,
        at,
        at,
      );

      const comment =
        input.comment === undefined
          ? null
          : insertComment(
              project.sql,
              "epic",
              number,
              input.comment,
              input.author,
              input.authorTitle ?? null,
              at,
            );

      const row = epicAggregateRow(project.sql, number);

      if (row === undefined) throw new Error("The epic did not read back");

      const answer = { epic: epicRecord(row, project.code), comment };

      this.record(project.sql, input.requestId, CREATE_EPIC, answer, at);

      return answer;
    });
  }

  async updateEpic(now: number, value: typeof UpdateEpic.Type): Promise<EpicUpdateAnswer> {
    const project = this.project("updateEpic");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(UpdateEpic)(value);

    if (Option.isNone(decoded))
      throw new Error(`${UPDATE_EPIC_RULE} (failed: ${failedFields(UpdateEpic.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, UPDATE_EPIC);

      if (prior !== undefined) return replay(StoredEpicUpdateAnswer, prior, input.requestId);

      const row = epicRow(project.sql, input.number);

      if (row === undefined) throw epicNotFound(project.code, input.number);

      const title = input.title ?? row.title;
      const description = input.description === undefined ? row.description : input.description;

      const comment =
        input.comment === undefined
          ? null
          : insertComment(
              project.sql,
              "epic",
              input.number,
              input.comment,
              input.by,
              input.byTitle ?? null,
              at,
            );

      const changed = title !== row.title || description !== row.description;

      if (changed)
        project.sql.exec(
          "UPDATE epic SET title = ?, description = ?, updated_at = MAX(updated_at, ?) WHERE number = ?",
          title,
          description,
          at,
          input.number,
        );

      if (!changed && comment === null) {
        const current = epicAggregateRow(project.sql, input.number);

        if (current === undefined) throw epicNotFound(project.code, input.number);

        const answer = { epic: epicRecord(current, project.code), comment: null };

        this.record(project.sql, input.requestId, UPDATE_EPIC, answer, at);

        return answer;
      }

      const updated = epicAggregateRow(project.sql, input.number);

      if (updated === undefined) throw epicNotFound(project.code, input.number);

      const answer = { epic: epicRecord(updated, project.code), comment };

      this.record(project.sql, input.requestId, UPDATE_EPIC, answer, at);

      return answer;
    });
  }

  async getEpic(value: typeof GetEpic.Type): Promise<EpicThreadAnswer> {
    const project = this.project("getEpic");
    const decoded = Schema.decodeUnknownOption(GetEpic)(value);

    if (Option.isNone(decoded))
      throw new Error(`${GET_EPIC_RULE} (failed: ${failedFields(GetEpic.fields, value)})`);

    const row = epicAggregateRow(project.sql, decoded.value.number);

    if (row === undefined) throw epicNotFound(project.code, decoded.value.number);

    const limit = pageLimit(decoded.value.limit);

    const rows = project.sql
      .exec<CommentRow>(
        `SELECT ${COMMENT_COLUMNS} FROM comment
         WHERE item_kind = 'epic' AND item_number = ? AND id > ?
         ORDER BY id
         LIMIT ?`,
        decoded.value.number,
        decoded.value.after ?? 0,
        limit + 1,
      )
      .toArray();

    const comments = rows.slice(0, limit).map(commentRecord);

    return {
      epic: epicRecord(row, project.code),
      comments,
      nextAfter: rows.length > limit ? (comments.at(-1)?.id ?? null) : null,
    };
  }

  async listEpics(value: typeof ListEpics.Type = {}): Promise<EpicListAnswer> {
    const project = this.project("listEpics");
    const decoded = Schema.decodeUnknownOption(ListEpics)(value);

    if (Option.isNone(decoded))
      throw new Error(`${LIST_EPICS_RULE} (failed: ${failedFields(ListEpics.fields, value)})`);

    const limit = pageLimit(decoded.value.limit);
    const after = decoded.value.after;

    const rows = project.sql
      .exec<EpicAggregateRow>(
        `SELECT ${EPIC_AGGREGATES} FROM epic e
         ${after === undefined ? "" : "WHERE e.number < ?"}
         ORDER BY e.number DESC
         LIMIT ?`,
        ...(after === undefined ? [limit + 1] : [after, limit + 1]),
      )
      .toArray();

    const epics = rows.slice(0, limit).map((row) => epicRecord(row, project.code));
    const last = epics.at(-1);

    return {
      epics,
      nextAfter: rows.length > limit && last !== undefined ? last.number : null,
    };
  }

  async linkPull(now: number, value: typeof LinkPull.Type): Promise<LinkedPullsAnswer> {
    const project = this.project("linkPull");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(LinkPull)(value);

    if (Option.isNone(decoded))
      throw new Error(`${LINK_PULL_RULE} (failed: ${failedFields(LinkPull.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, LINK_PULL);

      if (prior !== undefined) return replay(StoredPullsAnswer, prior, input.requestId);

      if (issueRow(project.sql, input.number) === undefined)
        throw issueNotFound(project.code, input.number);

      const repository = input.repository.toLowerCase();

      const existing = project.sql
        .exec(
          "SELECT 1 FROM issue_pull WHERE issue_number = ? AND repository = ? AND number = ?",
          input.number,
          repository,
          input.pullNumber,
        )
        .toArray()[0];

      if (existing === undefined) {
        const count =
          project.sql
            .exec<{ count: number }>(
              "SELECT COUNT(*) AS count FROM issue_pull WHERE issue_number = ?",
              input.number,
            )
            .toArray()[0]?.count ?? 0;

        if (count >= PULL_LINKS_MAX)
          throw new Error(`An issue links at most ${PULL_LINKS_MAX} pull requests (failed: pull)`);

        project.sql.exec(
          `INSERT INTO issue_pull (issue_number, repository, number)
           VALUES (?, ?, ?)`,
          input.number,
          repository,
          input.pullNumber,
        );
      }

      const pulls = project.sql
        .exec<PullRow>(
          `SELECT repository, number, url, state, title, checked_at FROM issue_pull
           WHERE issue_number = ? ORDER BY repository, number`,
          input.number,
        )
        .toArray()
        .map(pullRecord);

      const answer = { pulls };

      this.record(project.sql, input.requestId, LINK_PULL, answer, at);

      return answer;
    });
  }

  async unlinkPull(now: number, value: typeof UnlinkPull.Type): Promise<LinkedPullsAnswer> {
    const project = this.project("unlinkPull");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(UnlinkPull)(value);

    if (Option.isNone(decoded))
      throw new Error(`${UNLINK_PULL_RULE} (failed: ${failedFields(UnlinkPull.fields, value)})`);

    const input = decoded.value;

    return this.ctx.storage.transactionSync(() => {
      const prior = this.priorAnswer(project.sql, input.requestId, UNLINK_PULL);

      if (prior !== undefined) return replay(StoredPullsAnswer, prior, input.requestId);

      if (issueRow(project.sql, input.number) === undefined)
        throw issueNotFound(project.code, input.number);

      const repository = input.repository.toLowerCase();

      const removed =
        project.sql
          .exec(
            "SELECT 1 FROM issue_pull WHERE issue_number = ? AND repository = ? AND number = ?",
            input.number,
            repository,
            input.pullNumber,
          )
          .toArray()[0] !== undefined;

      if (removed)
        project.sql.exec(
          "DELETE FROM issue_pull WHERE issue_number = ? AND repository = ? AND number = ?",
          input.number,
          repository,
          input.pullNumber,
        );

      const pulls = project.sql
        .exec<PullRow>(
          `SELECT repository, number, url, state, title, checked_at FROM issue_pull
           WHERE issue_number = ? ORDER BY repository, number`,
          input.number,
        )
        .toArray()
        .map(pullRecord);

      const answer = { pulls, removed };

      this.record(project.sql, input.requestId, UNLINK_PULL, answer, at);

      return answer;
    });
  }

  async projectOwner(value: typeof ProjectOwner.Type): Promise<ProjectOwnerAnswer> {
    const { sql } = this.directory("projectOwner");
    const decoded = Schema.decodeUnknownOption(ProjectOwner)(value);

    if (Option.isNone(decoded)) throw new Error("Expected { project: `project-<CODE>` }");

    const match = PROJECT_NAME.exec(decoded.value.project);
    const code = match?.[1];

    if (code === undefined) throw new Error("Expected { project: `project-<CODE>` }");

    const row = sql
      .exec<ProjectRow>(
        `SELECT ${PROJECT_COLUMNS} FROM project
         WHERE object_name = ? OR (object_name IS NULL AND code = ?)
         LIMIT 1`,
        decoded.value.project,
        code,
      )
      .toArray()[0];

    if (row === undefined) return { found: false };

    return {
      found: true,
      ownerSession: row.owner_session,
      isGeneral: objectNameOf(row.code, row.object_name) === projectObjectName(GENERAL_CODE),
      enabled: enabledSetting(sql),
      archivedAt: row.archived_at,
    };
  }

  async ownerReplyClaim(
    now: number,
    value: typeof OwnerReplyRef.Type,
  ): Promise<OwnerReplyClaimAnswer> {
    const project = this.project("ownerReplyClaim");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(OwnerReplyRef)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `Expected { issue: positive integer, comment: positive integer } (failed: ${failedFields(OwnerReplyRef.fields, value)})`,
      );

    const { issue, comment, session: resolved } = decoded.value;

    await this.armOwnerReplyAt(at + OWNER_REPLY_LEASE);

    let failed = false;

    const answer = this.ctx.storage.transactionSync((): OwnerReplyClaimAnswer => {
      const row = ownerReplyRow(project.sql, comment);

      if (row === undefined) return { state: "none" };

      if (row.author !== TRACKER_OWNER || row.item_kind !== "issue" || row.item_number !== issue)
        return { state: "none" };

      if (row.state === OWNER_REPLY_DELIVERED || row.state === OWNER_REPLY_FAILED)
        return { state: "none" };

      if (
        row.state === OWNER_REPLY_CLAIMED &&
        row.claimed_at !== null &&
        row.claimed_at + OWNER_REPLY_LEASE > at
      )
        return { state: "none" };

      if (at - row.at >= OWNER_REPLY_GIVE_UP) {
        failed = failOwnerReply(project.sql, comment, OWNER_REPLY_GAVE_UP, at);

        return { state: "none" };
      }

      if (row.state === OWNER_REPLY_PENDING && row.next_at > at) return { state: "none" };

      const attempt = row.claim + 1;
      const session = row.session ?? resolved;
      const canRetarget = row.state === OWNER_REPLY_PENDING && row.rearmed === 1;

      project.sql.exec(
        `UPDATE owner_reply SET state = ?, claim = ?, session = ?, claimed_at = ?,
                               settled_at = NULL, rearmed = ?
         WHERE comment_id = ?`,
        OWNER_REPLY_CLAIMED,
        attempt,
        session,
        at,
        canRetarget ? 1 : 0,
        comment,
      );

      const issueRowNow = issueRow(project.sql, issue);

      if (issueRowNow === undefined) {
        failed = failOwnerReply(project.sql, comment, OWNER_REPLY_MISSING, at);

        return { state: "none" };
      }

      return {
        state: "claimed",
        attempt,
        session,
        canRetarget,
        code: project.code,
        issue: {
          number: issue,
          title: issueRowNow.title,
          status: issueRowNow.status,
        },
        comment: {
          id: row.comment_id,
          itemKind: "issue",
          itemNumber: row.item_number,
          body: row.body,
          author: row.author,
          authorTitle: row.author_title,
          createdAt: row.created_at,
        },
      };
    });

    if (failed) await this.announceOwnerReplyFailure(project.code);

    await this.armOwnerReplies();

    return answer;
  }

  async ownerReplyRetarget(
    now: number,
    value: { comment: number; attempt: number; session: string },
  ) {
    const { sql } = this.project("ownerReplyRetarget");
    const at = instant(now);

    return this.ctx.storage.transactionSync(
      () =>
        sql.exec(
          `UPDATE owner_reply SET session = ?, rearmed = 0
           WHERE comment_id = ? AND state = ? AND claim = ? AND rearmed = 1
             AND claimed_at + ? > ? AND at + ? > ?`,
          value.session,
          value.comment,
          OWNER_REPLY_CLAIMED,
          value.attempt,
          OWNER_REPLY_LEASE,
          at,
          OWNER_REPLY_GIVE_UP,
          at,
        ).rowsWritten > 0,
    );
  }

  async ownerReplySettle(
    now: number,
    value: typeof SettleOwnerReply.Type,
  ): Promise<OwnerReplySettleAnswer> {
    const project = this.project("ownerReplySettle");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(SettleOwnerReply)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `Expected { comment: positive integer, attempt: positive integer, outcome: \`delivered\` | \`none\` | \`gone\` | \`transient\` } (failed: ${failedFields(SettleOwnerReply.fields, value)})`,
      );

    const { comment, attempt, outcome } = decoded.value;

    await this.armOwnerReplyAt(at + OWNER_REPLY_LEASE);

    let failed = false;

    const applied = this.ctx.storage.transactionSync((): boolean => {
      const row = ownerReplyRow(project.sql, comment);

      if (row === undefined || row.state !== OWNER_REPLY_CLAIMED || row.claim !== attempt)
        return false;

      if (outcome === "delivered") {
        project.sql.exec(
          `UPDATE owner_reply SET state = ?, reason = NULL, claimed_at = NULL, settled_at = ?
           WHERE comment_id = ?`,
          OWNER_REPLY_DELIVERED,
          at,
          comment,
        );

        return true;
      }

      if (outcome === "none" || outcome === "gone" || outcome === "paused") {
        const terminal = {
          none: OWNER_REPLY_UNASSIGNED,
          gone: OWNER_REPLY_MISSING,
          paused: row.session === null ? OWNER_REPLY_PAUSED : OWNER_REPLY_GAVE_UP,
        } as const;

        failed = failOwnerReply(project.sql, comment, terminal[outcome], at);

        return true;
      }

      if (at - row.at >= OWNER_REPLY_GIVE_UP)
        failed = failOwnerReply(project.sql, comment, OWNER_REPLY_GAVE_UP, at);
      else {
        const attempts = row.attempts + 1;

        project.sql.exec(
          `UPDATE owner_reply SET state = ?, attempts = ?, claimed_at = NULL, next_at = ?,
                                 settled_at = NULL, rearmed = 0
           WHERE comment_id = ?`,
          OWNER_REPLY_PENDING,
          attempts,
          ownerReplyFailureTime(at, row.at, attempts),
          comment,
        );
      }

      return true;
    });

    if (failed) await this.announceOwnerReplyFailure(project.code);

    await this.armOwnerReplies();

    return { applied };
  }

  async ownerReplyRetry(
    now: number,
    value: typeof RetryOwnerReply.Type,
  ): Promise<OwnerReplyRetryAnswer> {
    const project = this.project("ownerReplyRetry");
    const at = instant(now);
    const decoded = Schema.decodeUnknownOption(RetryOwnerReply)(value);

    if (Option.isNone(decoded))
      throw new Error(
        `Expected { issue: positive integer, comment: positive integer, requestId: UUID } (failed: ${failedFields(RetryOwnerReply.fields, value)})`,
      );

    const { issue, comment, requestId } = decoded.value;

    await this.armOwnerReplyAt(at);

    const answer = this.ctx.storage.transactionSync((): OwnerReplyRetryAnswer => {
      const prior = this.priorAnswer(project.sql, requestId, RETRY_OWNER_REPLY);

      if (prior !== undefined) return replay(StoredRetryAnswer, prior, requestId);

      const row = ownerReplyRow(project.sql, comment);

      if (row === undefined || row.item_kind !== "issue" || row.item_number !== issue)
        throw new Error(`Reply \`${comment}\` was not found`);

      if (row.state !== OWNER_REPLY_FAILED) throw new Error(ONLY_FAILED_RETRY);

      project.sql.exec(
        `UPDATE owner_reply
         SET state = ?, at = ?, attempts = 0, next_at = ?, reason = NULL,
             claimed_at = NULL, settled_at = NULL, session = ?, rearmed = ?
         WHERE comment_id = ?`,
        OWNER_REPLY_PENDING,
        at,
        at,
        row.reason === OWNER_REPLY_GAVE_UP ? row.session : null,
        row.reason === OWNER_REPLY_GAVE_UP && row.session !== null ? 1 : 0,
        comment,
      );

      const rearmed: OwnerReplyRetryAnswer = { commentId: comment, delivery: "pending" };

      this.record(project.sql, requestId, RETRY_OWNER_REPLY, rearmed, at);

      return rearmed;
    });

    await this.armOwnerReplies();

    return answer;
  }

  async alarm(): Promise<void> {
    const project = this.project("alarm");
    const sql = project.sql;
    const name = this.ctx.id.name;

    if (name === undefined) return;

    const at = Date.now();

    await this.armOwnerReplyAt(at + OWNER_REPLY_LEASE);

    this.ctx.storage.transactionSync(() => pruneOwnerReplies(sql, at));

    const rows = sql
      .exec<OwnerReplyDueRow>(
        `SELECT r.comment_id, r.at, r.attempts, r.next_at, r.state, r.reason, r.claimed_at,
                r.settled_at, c.item_number
         FROM owner_reply r JOIN comment c ON c.id = r.comment_id
         WHERE (r.state = ? AND r.next_at <= ?)
            OR (r.state = ? AND COALESCE(r.claimed_at, r.at) + ? <= ?)
         ORDER BY r.next_at, r.comment_id
         LIMIT ?`,
        OWNER_REPLY_PENDING,
        at,
        OWNER_REPLY_CLAIMED,
        OWNER_REPLY_LEASE,
        at,
        OWNER_REPLY_PER_ALARM + 1,
      )
      .toArray();

    let drained = 0;

    for (const row of rows) {
      if (drained >= OWNER_REPLY_PER_ALARM) break;

      drained += 1;

      if (at - row.at >= OWNER_REPLY_GIVE_UP) {
        const failed = this.ctx.storage.transactionSync(() => {
          const current = ownerReplyRow(sql, row.comment_id);

          return (
            current !== undefined &&
            at - current.at >= OWNER_REPLY_GIVE_UP &&
            failOwnerReply(sql, row.comment_id, OWNER_REPLY_GAVE_UP, at)
          );
        });

        if (failed) await this.announceOwnerReplyFailure(project.code);

        continue;
      }

      try {
        await this.env.AGENT.getByName("owner").trackerReply({
          project: name,
          issue: row.item_number,
          comment: row.comment_id,
        });
      } catch (cause) {
        console.warn("projects_owner_reply_failed", exceptionDetails(cause).message);
      }

      const failed = this.ctx.storage.transactionSync(() =>
        this.ownerReplyRetryOrGiveUp(sql, row.comment_id, at),
      );

      if (failed) await this.announceOwnerReplyFailure(project.code);
    }

    await this.armOwnerReplies();
  }

  private ownerReplyRetryOrGiveUp(sql: SqlStorage, comment: number, at: number): boolean {
    const current = ownerReplyRow(sql, comment);

    if (current?.state !== OWNER_REPLY_PENDING || current.next_at > at) return false;

    const attempts = current.attempts + 1;

    if (at - current.at >= OWNER_REPLY_GIVE_UP)
      return failOwnerReply(sql, comment, OWNER_REPLY_GAVE_UP, at);

    sql.exec(
      `UPDATE owner_reply SET attempts = ?, next_at = ? WHERE comment_id = ? AND state = ?`,
      attempts,
      ownerReplyFailureTime(at, current.at, attempts),
      comment,
      OWNER_REPLY_PENDING,
    );

    return false;
  }

  private async announceOwnerReplyFailure(code: string) {
    await this.env.PROJECTS.getByName(DIRECTORY)
      .announceProjects({ codes: [code] })
      .catch((cause) =>
        console.warn("projects_owner_reply_announce_failed", exceptionDetails(cause).message),
      );
  }

  private async armOwnerReplyAt(when: number) {
    const current = await this.ctx.storage.getAlarm();

    if (current === null || when < current) await this.ctx.storage.setAlarm(when);
  }

  private async armOwnerReplies() {
    const due = this.nextOwnerReplyAt();

    if (due === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(due);
  }

  private nextOwnerReplyAt(): number | undefined {
    const row = this.ctx.storage.sql
      .exec<{ due: number | null }>(
        `SELECT MIN(CASE WHEN state = ? THEN next_at
                         WHEN state = ? THEN COALESCE(claimed_at, at) + ?
                    END) AS due
         FROM owner_reply`,
        OWNER_REPLY_PENDING,
        OWNER_REPLY_CLAIMED,
        OWNER_REPLY_LEASE,
      )
      .toArray()[0];

    return row?.due ?? undefined;
  }
}
